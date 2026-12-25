import { hashId } from '../utils/privacy';
import { hashSecret, verifySecret, verifySecretAsync, encryptText, decryptText, encryptDeterministic, decryptDeterministic } from '../utils/crypto.utils';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { AuthRequest } from '../middleware/auth';
import { User } from '../models/User';
import { Device, enrichDeviceWithOnlineStatus, isDeviceFresh } from '../models/Device';
import { AppLimit } from '../models/AppLimit';
import { AppBlockRule } from '../models/AppBlockRule';
import { BrowserHistory } from '../models/BrowserHistory';
import { YouTubeHistory } from '../models/YouTubeHistory';
import { YouTubeSession } from '../models/YouTubeSession';
import { CallLog } from '../models/CallLog';
import { CallRecording } from '../models/CallRecording';
import { MediaCapture } from '../models/MediaCapture';
import { AppUsage } from '../models/AppUsage';
import { AppSession } from '../models/AppSession';
import { Contact } from '../models/Contact';
import { ChildNotification } from '../models/ChildNotification';
import { LocationLog } from '../models/LocationLog';
import { DrivingTrip } from '../models/DrivingTrip';
import { KeyboardLog } from '../models/KeyboardLog';
import { WifiLog } from '../models/wifi-log.model';
import { InternetLog } from '../models/internet-log.model';
import { ScheduleConfig } from '../models/ScheduleConfig';
import { sendFcmDataCommand, sendFcmDirectNotification, sendFcmTopicNotification, sendLocalizedFcmTopicNotification, validateFcmTokenUnregistered } from '../services/fcm.service';
import { formatRelativeDateTimeForNotification } from '../config/notificationTemplates';
import { ConfigService } from '../services/ConfigService';
import { getSignalingIo, isChildOnline, sendCommandAndWaitAck } from '../signaling/webrtc.signaling';
import { cacheService, getRedisClient } from '../services/cache.service';

// "1h 5m" / "45m" / "30s"
const formatDurationShort = (totalSeconds: number): string => {
  const sec = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
};

// Child sends its local time ("04:35 PM"); fall back to child device's timezone (or IST last-resort)
const resolveEventTime = (localTime?: string, deviceTz?: string): string => {
  if (localTime && String(localTime).trim()) return String(localTime).trim();
  const tz = (deviceTz || '').trim() || 'Asia/Kolkata';
  try {
    return new Date().toLocaleTimeString('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: true });
  } catch {
    return new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
  }
};

// Per-code pairing brute-force protection (works across IP rotation via Redis, with in-memory fallback)
const PAIRING_CODE_MAX_FAILS = 10;
const PAIRING_CODE_FAIL_WINDOW_SEC = 15 * 60;
const localPairingFailMap = new Map<string, { count: number; resetAt: number }>();
const LOCAL_PAIRING_FAIL_MAX_ENTRIES = 10_000;

const incrementFailCounter = async (key: string, windowSec: number): Promise<number> => {
  try {
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, windowSec);
      }
      return count;
    }
  } catch {}
  const now = Date.now();
  const entry = localPairingFailMap.get(key);
  if (!entry || now >= entry.resetAt) {
    if (localPairingFailMap.size >= LOCAL_PAIRING_FAIL_MAX_ENTRIES) {
      for (const [k, v] of localPairingFailMap.entries()) {
        if (now >= v.resetAt) localPairingFailMap.delete(k);
        if (localPairingFailMap.size < LOCAL_PAIRING_FAIL_MAX_ENTRIES) break;
      }
      if (localPairingFailMap.size >= LOCAL_PAIRING_FAIL_MAX_ENTRIES) {
        const oldestKey = localPairingFailMap.keys().next().value;
        if (oldestKey !== undefined) localPairingFailMap.delete(oldestKey);
      }
    }
    localPairingFailMap.set(key, { count: 1, resetAt: now + windowSec * 1000 });
    return 1;
  }
  entry.count += 1;
  return entry.count;
};

const getFailCounter = async (key: string): Promise<number> => {
  try {
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
      const val = await redis.get(key);
      return val ? Number(val) || 0 : 0;
    }
  } catch {}
  const entry = localPairingFailMap.get(key);
  if (!entry || Date.now() >= entry.resetAt) return 0;
  return entry.count;
};

const isPairingLookupLocked = async (code: string): Promise<boolean> => {
  const codeHash = crypto.createHash('sha256').update(code.trim()).digest('hex').slice(0, 16);
  const codeFails = await getFailCounter(`pairing:code:fails:${codeHash}`);
  return codeFails >= PAIRING_CODE_MAX_FAILS;
};

const recordPairingLookupFailure = async (code: string): Promise<void> => {
  const codeHash = crypto.createHash('sha256').update(code.trim()).digest('hex').slice(0, 16);
  await incrementFailCounter(`pairing:code:fails:${codeHash}`, PAIRING_CODE_FAIL_WINDOW_SEC);
};

/**
 * Generate/Register 6-digit Pairing Code for Child device
 */
export const generatePairingCode = async (req: any, res: Response) => {
  try {
    const { deviceId, code: customCode, deviceName, deviceModel, deviceBrand } = req.body;
    const parentUserId = req.user?.userId;
    if (!parentUserId) {
      return res.status(401).json({ success: false, message: 'Parent authentication required' });
    }

    // Prefer server-generated 6-digit CSPRNG code, but honor a valid client-supplied 6-digit code
    // (used by live Flutter parent_app builds that display/poll the locally generated code).
    // Collision check below guarantees no clash with another parent's active pairing session.
    const sanitizedCustomCode = (typeof customCode === 'string' && /^\d{6}$/.test(customCode.trim()))
      ? customCode.trim()
      : null;
    let code = sanitizedCustomCode || crypto.randomInt(100000, 1000000).toString();
    let encCode = encryptDeterministic(code, 'system_pairing');
    const pairingCodeExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
    const isObjId = mongoose.isValidObjectId(deviceId);
    const isRealDeviceId = (deviceId && !deviceId.startsWith('session_')) || isObjId;

    if (isRealDeviceId) {
      const updated = await Device.findOneAndUpdate(
        {
          $and: [
            { $or: [{ deviceId }, ...(isObjId ? [{ _id: deviceId }] : [])] },
            { parentUserId },
          ],
        },
        {
          pairingCode: encCode,
          pairingCodeExpiresAt,
          reconnectSetupPending: true,
          ...(deviceName && deviceName !== 'Child Device' ? { deviceName } : {}),
          ...(deviceModel ? { deviceModel } : {}),
          ...(deviceBrand ? { deviceBrand } : {}),
          lastSeenAt: new Date(),
        },
        { upsert: false, new: true }
      );
      if (!updated) {
        return res.status(403).json({ success: false, message: 'Unauthorized or device not found' });
      }
    } else {
      // Retry on rare 6-digit collision with another parent's active pairing code session
      let collisionFound = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const existingConflict = await Device.findOne({
          pairingCode: { $in: [code, encCode] },
          parentUserId: { $ne: parentUserId },
          pairingCodeExpiresAt: { $gt: new Date() },
        }).select('_id').lean();
        if (!existingConflict) {
          collisionFound = false;
          break;
        }
        collisionFound = true;
        code = crypto.randomInt(100000, 1000000).toString();
        encCode = encryptDeterministic(code, 'system_pairing');
      }
      if (collisionFound) {
        return res.status(409).json({
          success: false,
          message: 'This pairing code is currently in use. Please generate a new code.',
        });
      }

      if (parentUserId) {
        await Device.deleteMany({
          parentUserId,
          isPaired: false,
          deviceId: { $regex: /^session_/ },
        });
      }
      const targetDeviceId = `session_${crypto.randomUUID()}`;
      await Device.findOneAndUpdate(
        {
          pairingCode: { $in: [code, encCode] },
          $or: [
            { parentUserId },
            { parentUserId: null },
            { pairingCodeExpiresAt: { $lte: new Date() } },
          ],
        },
        {
          deviceId: targetDeviceId,
          deviceName: deviceName || 'Child Device',
          deviceModel: deviceModel || '',
          deviceBrand: deviceBrand || '',
          pairingCode: encCode,
          pairingCodeExpiresAt,
          isPaired: false,
          parentUserId: parentUserId || null,
          isOnline: true,
          lastSeenAt: new Date(),
        },
        { upsert: true, new: true }
      );
    }

    console.log(`[PAIRING] Session registered${isRealDeviceId ? ` for device hash=${hashId(deviceId)}` : ''}`);

    return res.json({
      success: true,
      code,
      pairingCode: code,
      expiresInMinutes: 15,
    });
  } catch (error: any) {
    console.error('[PAIRING] Error registering code:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Check Pairing Status (Called by Parent App & Child App polling)
 */
export const checkPairingStatus = async (req: any, res: Response) => {
  try {
    const { code } = req.params;
    if (typeof code !== 'string' || code.trim().length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid pairing code' });
    }
    const isAuthenticatedParent = Boolean(req.user?.userId);
    if (!isAuthenticatedParent && (await isPairingLookupLocked(code))) {
      return res.status(429).json({
        success: false,
        isPaired: false,
        isSetupComplete: false,
        message: 'Too many invalid pairing lookup attempts. Please wait and try again.',
      });
    }
    const encCode = encryptDeterministic(code, 'system_pairing');
    const devices = await Device.find({
      $or: [
        { pairingCode: { $in: [code, encCode] } },
        ...(isAuthenticatedParent ? [{ deviceId: code }] : []),
      ],
      isPaired: true,
    }).sort({ updatedAt: -1 });

    if (devices && devices.length > 0) {
      const targetDevice = devices.find(d => d.deviceId && !d.deviceId.startsWith('session_')) || devices[0];
      if (isAuthenticatedParent && targetDevice.parentUserId && String(targetDevice.parentUserId) !== String(req.user.userId)) {
        return res.status(403).json({ success: false, message: 'Forbidden: Device belongs to another account' });
      }
      if (targetDevice.pairingCodeExpiresAt && targetDevice.pairingCodeExpiresAt.getTime() < Date.now()) {
        return res.json({
          success: true,
          isPaired: false,
          isSetupComplete: false,
        });
      }
      const brand = targetDevice.deviceBrand || '';
      const model = targetDevice.deviceModel || '';
      const modelName = `${brand} ${model}`.trim();
      const devName = targetDevice.deviceName && targetDevice.deviceName !== 'Child Device' && targetDevice.deviceName !== 'Unknown Device'
        ? targetDevice.deviceName
        : (modelName.length > 0 ? modelName : 'Child Device');

      const gp = targetDevice.grantedPermissions || {};
      const isAppHiddenVal = typeof gp.HIDE_APP !== 'undefined'
        ? Boolean(gp.HIDE_APP)
        : (typeof gp.isAppHidden !== 'undefined' ? Boolean(gp.isAppHidden) : (targetDevice.isAppHidden ?? true));
      const secureAppVal = typeof gp.SECURE_OUR_APP !== 'undefined'
        ? Boolean(gp.SECURE_OUR_APP)
        : (typeof gp.secureOurChildApp !== 'undefined' ? Boolean(gp.secureOurChildApp) : (targetDevice.secureOurChildApp ?? true));

      // Security hardening: never issue a deviceToken or disclose device metadata on unauthenticated GET /device/pair-status/:code.
      // Device tokens are issued only via authenticated POST /device/pair and POST /device/setup-complete.
      if (!isAuthenticatedParent) {
        return res.json({
          success: true,
          isPaired: true,
          isSetupComplete: !!targetDevice.isSetupComplete,
        });
      }

      return res.json({
        success: true,
        isPaired: true,
        isSetupComplete: !!targetDevice.isSetupComplete,
        deviceId: targetDevice.deviceId,
        deviceName: devName,
        deviceBrand: brand,
        deviceModel: model,
        secureOurChildApp: secureAppVal,
        isAppHidden: isAppHiddenVal,
        parentUid: targetDevice.parentUserId ? targetDevice.parentUserId.toString() : 'parent',
        grantedPermissions: gp,
      });
    }

    if (!isAuthenticatedParent) {
      await recordPairingLookupFailure(code);
    }

    return res.json({
      success: true,
      isPaired: false,
      isSetupComplete: false,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Child App completes permissions setup
 */
export const completeChildSetup = async (req: any, res: Response) => {
  try {
    const { deviceId, code, secretCode, secureOurChildApp, isAppHidden, deviceName, appVersionCode, appVersionName, languageCode } = req.body;
    const targetId = deviceId || code;

    if (typeof targetId !== 'string' || !targetId.trim()) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }

    const encTargetId = encryptDeterministic(targetId, 'system_pairing');
    const initialDevice = await Device.findOne({
      $or: [{ deviceId: targetId }, { pairingCode: { $in: [targetId, encTargetId] } }],
    });

    if (!initialDevice) {
      return res.status(404).json({ success: false, message: 'Device not found' });
    }

    // Security gate: require matching Bearer token when setup is already complete (allows initial/reconnect setup seamlessly)
    let isAuthorizedSetupCaller = false;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded = jwt.verify(authHeader.split(' ')[1], config.jwtSecret, { algorithms: ['HS256'] }) as any;
        if (decoded?.kind === 'device' && decoded?.deviceId === initialDevice.deviceId) {
          isAuthorizedSetupCaller = true;
        } else if (decoded?.userId && initialDevice.parentUserId && String(initialDevice.parentUserId) === String(decoded.userId)) {
          isAuthorizedSetupCaller = true;
        }
      } catch {
        return res.status(401).json({ success: false, message: 'Invalid setup authorization token' });
      }
    }
    const isInitialOrReconnectPending = !initialDevice.isSetupComplete || Boolean(initialDevice.reconnectSetupPending);
    const trimmedCode = typeof code === 'string' ? code.trim() : '';
    if (!isAuthorizedSetupCaller && trimmedCode && await isPairingLookupLocked(trimmedCode)) {
      return res.status(429).json({ success: false, message: 'Too many invalid pairing attempts. Please try again later.' });
    }
    const hasMatchingCode = Boolean(
      trimmedCode &&
      initialDevice.isPaired === true &&
      initialDevice.pairingCode &&
      (trimmedCode === initialDevice.pairingCode ||
        encryptDeterministic(trimmedCode, 'system_pairing') === initialDevice.pairingCode) &&
      initialDevice.pairingCodeExpiresAt &&
      initialDevice.pairingCodeExpiresAt.getTime() >= Date.now()
    );
    if (!isAuthorizedSetupCaller && !(isInitialOrReconnectPending && hasMatchingCode)) {
      if (trimmedCode) {
        await recordPairingLookupFailure(trimmedCode);
      }
      return res.status(401).json({ success: false, message: 'Device authorization required for setup completion' });
    }

    const queryFilters: any[] = [{ deviceId: targetId }, { pairingCode: targetId }];
    if (initialDevice.pairingCode) queryFilters.push({ pairingCode: initialDevice.pairingCode });
    if (initialDevice.deviceId) queryFilters.push({ deviceId: initialDevice.deviceId });

    const updateFields: any = {
      isSetupComplete: true,
      reconnectSetupPending: false,
      isPaired: true,
      pairingCodeExpiresAt: new Date(0),
      appRemoved: false,
      appRemovedAt: null,
      appRemovedNotifiedAt: null,
      adminDisabledPendingRemoval: false,
      adminDisabledAt: null,
      fcmUnregisteredAt: null,
      criticalPermissionsOff: false,
      criticalPermissionsOffAt: null,
      criticalPermissionsNotifiedAt: null,
    };
    const effectiveDevId = targetId || initialDevice.deviceId;
    if (secretCode) {
      updateFields.secretCode = encryptDeterministic(String(secretCode).trim(), effectiveDevId);
    } else if (!initialDevice.secretCode || initialDevice.secretCode.trim().length === 0) {
      const fallbackPin = initialDevice.pairingCode
        ? (decryptDeterministic(initialDevice.pairingCode, 'system_pairing') || initialDevice.pairingCode)
        : (targetId || '000000');
      updateFields.secretCode = encryptDeterministic(fallbackPin, effectiveDevId);
    }
    if (typeof secureOurChildApp !== 'undefined') updateFields.secureOurChildApp = Boolean(secureOurChildApp);
    if (typeof isAppHidden !== 'undefined') updateFields.isAppHidden = Boolean(isAppHidden);
    if (deviceName && String(deviceName).trim().length > 0) updateFields.deviceName = String(deviceName).trim();
    if (typeof appVersionCode !== 'undefined') updateFields.appVersionCode = Number(appVersionCode) || 0;
    if (typeof appVersionName !== 'undefined') updateFields.appVersionName = String(appVersionName).trim();
    if (languageCode) updateFields.languageCode = String(languageCode).trim().toLowerCase();

    await Device.updateOne(
      { _id: initialDevice._id },
      { $set: updateFields }
    );

    const updatedDevice = await Device.findById(initialDevice._id) || initialDevice;

    console.log(`[SETUP-COMPLETE] Permissions setup completed for device ${hashId(updatedDevice.deviceId)}`);

    // Real-time broadcast to signaling server so parent app is notified immediately
    try {
      const io = getSignalingIo();
      if (io) {
        const payload = {
          deviceId: updatedDevice.deviceId,
          isSetupComplete: true,
          pairingCode: updatedDevice.pairingCode,
        };
        io.to(updatedDevice.deviceId).emit('setup-complete', payload);
        if (updatedDevice.pairingCode) {
          io.to(updatedDevice.pairingCode).emit('setup-complete', payload);
        }
        if (updatedDevice.parentUserId) {
          io.to(`user_${updatedDevice.parentUserId}`).emit('setup-complete', payload);
          io.to(`parent_${updatedDevice.parentUserId}`).emit('setup-complete', payload);
        }
      }
    } catch (e: any) {
      console.warn(`[SETUP-COMPLETE-SOCKET-WARN] ${e?.message}`);
    }

    const deviceToken = jwt.sign(
      { deviceId: updatedDevice.deviceId, kind: 'device' },
      config.jwtSecret,
      { expiresIn: (process.env.JWT_DEVICE_TTL || '365d').trim() as any }
    );

    const options = await ConfigService.getMergedOptions();

    const safeUpdatedDevice: Record<string, any> =
      typeof (updatedDevice as any)?.toObject === 'function'
        ? (updatedDevice as any).toObject()
        : { ...(updatedDevice as any) };
    delete safeUpdatedDevice.fcmToken;
    delete safeUpdatedDevice.secretCode;
    delete safeUpdatedDevice.pairingCode;
    delete safeUpdatedDevice.installedApps;

    return res.json({
      success: true,
      message: 'Setup completed successfully',
      isSetupComplete: true,
      deviceId: updatedDevice.deviceId,
      deviceToken,
      device: safeUpdatedDevice,
      allowDeveloperModeOnChildApp: Boolean(options.allowDeveloperModeOnChildApp),
      allowDeveloperMode: Boolean(options.allowDeveloperModeOnChildApp),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Check Setup Status (Called by Parent App when clicking "Done")
 */
export const checkSetupStatus = async (req: any, res: Response) => {
  try {
    const { code } = req.params;
    if (typeof code !== 'string' || code.trim().length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid pairing code' });
    }
    const parentUserId = req.user?.userId;
    if (!parentUserId && (await isPairingLookupLocked(code))) {
      return res.status(429).json({
        success: false,
        isPaired: false,
        isSetupComplete: false,
        message: 'Too many invalid pairing lookup attempts. Please wait and try again.',
      });
    }

    const encCode = encryptDeterministic(code, 'system_pairing');
    const isObjId = mongoose.isValidObjectId(code);
    const devices = await Device.find({
      $or: [
        { pairingCode: { $in: [code, encCode] } },
        ...(parentUserId ? [{ deviceId: code }, ...(isObjId ? [{ _id: code }] : [])] : []),
      ],
    });

    if (devices && devices.length > 0) {
      const targetDevice = devices.find(d => d.deviceId && !d.deviceId.startsWith('session_')) || devices[0];
      if (parentUserId && targetDevice.parentUserId && String(targetDevice.parentUserId) !== String(parentUserId)) {
        return res.status(403).json({ success: false, message: 'Forbidden: Device belongs to another account' });
      }
      const isComplete = devices.some(d => d.isSetupComplete === true && !d.reconnectSetupPending);
      const isPaired = devices.some(d => d.isPaired === true);

      // Read-only endpoint: never mutate or claim device ownership inside GET /device/setup-status/:code.
      // Unauthenticated callers receive only minimal pairing/setup state to prevent metadata disclosure.
      if (!parentUserId) {
        return res.json({
          success: true,
          isPaired,
          isSetupComplete: isComplete,
        });
      }

      const gp = targetDevice.grantedPermissions || {};
      const isAppHiddenVal = typeof gp.HIDE_APP !== 'undefined'
        ? Boolean(gp.HIDE_APP)
        : (typeof gp.isAppHidden !== 'undefined' ? Boolean(gp.isAppHidden) : (targetDevice.isAppHidden ?? true));
      const secureAppVal = typeof gp.SECURE_OUR_APP !== 'undefined'
        ? Boolean(gp.SECURE_OUR_APP)
        : (typeof gp.secureOurChildApp !== 'undefined' ? Boolean(gp.secureOurChildApp) : (targetDevice.secureOurChildApp ?? true));

      const rawSetupSecret = typeof targetDevice.secretCode === 'string' ? targetDevice.secretCode.trim() : '';
      const plainSetupSecret = (rawSetupSecret && !rawSetupSecret.startsWith('scrypt:'))
        ? decryptDeterministic(rawSetupSecret, targetDevice.deviceId)
        : '';

      return res.json({
        success: true,
        isPaired,
        isSetupComplete: isComplete,
        deviceId: targetDevice.deviceId,
        deviceName: targetDevice.deviceName,
        deviceBrand: targetDevice.deviceBrand,
        deviceModel: targetDevice.deviceModel,
        ...(plainSetupSecret && !plainSetupSecret.startsWith('scrypt:') ? { secretCode: plainSetupSecret } : {}),
        secureOurChildApp: secureAppVal,
        isAppHidden: isAppHiddenVal,
        grantedPermissions: gp,
        appVersionCode: targetDevice.appVersionCode || 0,
        appVersionName: targetDevice.appVersionName || '',
      });
    }

    if (!parentUserId) {
      await recordPairingLookupFailure(code);
    }

    return res.json({
      success: false,
      isPaired: false,
      isSetupComplete: false,
      message: 'Device session not found',
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Pair Device using 6-Digit Code (Called by Parent App)
 */
export const pairDeviceWithCode = async (req: AuthRequest, res: Response) => {
  try {
    const parentUserId = req.user?.userId;
    const { code } = req.body;

    if (typeof code !== 'string' || code.trim().length === 0) {
      return res.status(400).json({ success: false, message: 'Pairing code is required' });
    }
    const normalizedCode = code.trim();
    if (await isPairingLookupLocked(normalizedCode)) {
      return res.status(429).json({
        success: false,
        message: 'Too many invalid pairing attempts. Please wait and try again.',
      });
    }

    const encCode = encryptDeterministic(normalizedCode, 'system_pairing');
    const device = await Device.findOne({
      pairingCode: { $in: [normalizedCode, encCode] },
    });

    if (!device) {
      await recordPairingLookupFailure(normalizedCode);
      return res.status(400).json({ success: false, message: 'Invalid or expired pairing code.' });
    }
    if (device.pairingCodeExpiresAt && device.pairingCodeExpiresAt.getTime() < Date.now()) {
      return res.status(400).json({ success: false, message: 'Invalid or expired pairing code.' });
    }
    if (device.isPaired === true && device.isSetupComplete === true && !device.reconnectSetupPending) {
      return res.status(400).json({ success: false, message: 'This pairing code has already been used.' });
    }

    // Device Limit Enforcement Check
    if (parentUserId) {
      const { Subscription } = require('../models/Subscription');
      const now = new Date();
      const sub = await Subscription.findOne({
        parentUserId,
        $or: [
          { status: { $in: ['active', 'trial'] }, expireAt: { $gt: now } },
          { status: 'grace', graceEndsAt: { $gt: now } },
        ],
      }).lean();
      const deviceLimit = sub?.planSnapshot?.deviceLimit || 1;
      const existingPairedCount = await Device.countDocuments({
        parentUserId,
        isPaired: true,
        deviceId: { $ne: device.deviceId },
      });
      if (existingPairedCount >= deviceLimit) {
        return res.status(403).json({
          success: false,
          message: `Device connection limit reached (${deviceLimit} device max for your current subscription plan). Please upgrade your plan to pair more devices.`,
        });
      }
    }

    const previousParentUserId = device.parentUserId ? device.parentUserId.toString() : null;
    const newParentUserId = parentUserId ? parentUserId.toString() : null;

    const updateFields: Record<string, any> = {
      parentUserId: parentUserId as any,
      isPaired: true,
      isOnline: true,
      lastSeenAt: new Date(),
      appRemoved: false,
      appRemovedAt: null,
      appRemovedNotifiedAt: null,
      adminDisabledPendingRemoval: false,
      adminDisabledAt: null,
    };
    if (!device.secretCode || device.secretCode.trim().length === 0) {
      const fallbackPin = code || (device.pairingCode ? (decryptDeterministic(device.pairingCode, 'system_pairing') || device.pairingCode) : '000000');
      updateFields.secretCode = encryptDeterministic(fallbackPin, device.deviceId);
    }

    // Atomic claim prevents concurrent requests from claiming the same or just-expired pairing code
    const claimedDevice = await Device.findOneAndUpdate(
      {
        _id: device._id,
        pairingCode: device.pairingCode,
        $and: [
          {
            $or: [
              { isPaired: { $ne: true } },
              { isSetupComplete: { $ne: true } },
              { reconnectSetupPending: true },
            ],
          },
          {
            $or: [
              { pairingCodeExpiresAt: null },
              { pairingCodeExpiresAt: { $exists: false } },
              { pairingCodeExpiresAt: { $gt: new Date() } },
            ],
          },
        ],
      },
      { $set: updateFields },
      { new: true }
    );
    if (!claimedDevice) {
      return res.status(400).json({ success: false, message: 'This pairing code has already been used.' });
    }

    // Post-claim atomic device limit re-check to prevent concurrent pairings from exceeding plan quota
    if (parentUserId) {
      const { Subscription } = require('../models/Subscription');
      const now = new Date();
      const sub = await Subscription.findOne({
        parentUserId,
        $or: [
          { status: { $in: ['active', 'trial'] }, expireAt: { $gt: now } },
          { status: 'grace', graceEndsAt: { $gt: now } },
        ],
      }).lean();
      const deviceLimit = sub?.planSnapshot?.deviceLimit || 1;
      const totalPairedAfterClaim = await Device.countDocuments({
        parentUserId,
        isPaired: true,
      });
      if (totalPairedAfterClaim > deviceLimit) {
        await Device.findOneAndUpdate(
          { _id: claimedDevice._id, parentUserId: parentUserId as any },
          {
            $set: {
              parentUserId: device.parentUserId ?? null,
              isPaired: device.isPaired ?? false,
              isOnline: device.isOnline ?? false,
              appRemoved: device.appRemoved ?? false,
              appRemovedAt: device.appRemovedAt ?? null,
              appRemovedNotifiedAt: device.appRemovedNotifiedAt ?? null,
              adminDisabledPendingRemoval: device.adminDisabledPendingRemoval ?? false,
              adminDisabledAt: device.adminDisabledAt ?? null,
            },
          }
        );
        return res.status(403).json({
          success: false,
          message: `Device connection limit reached (${deviceLimit} device max for your current subscription plan). Please upgrade your plan to pair more devices.`,
        });
      }
    }

    if (previousParentUserId && newParentUserId && previousParentUserId !== newParentUserId) {
      console.log(`[PAIRING-CODE-OWNERSHIP-TRANSFER] Device hash=${hashId(device.deviceId)} transferred from parent hash=${hashId(previousParentUserId)} to parent hash=${hashId(newParentUserId)}. Archiving historical records for prior parent.`);
      await archiveDeviceDataForPreviousParent(device.deviceId, previousParentUserId);
    }

    console.log(`[PAIRING-SUCCESS] Parent hash=${hashId(parentUserId)} paired with device hash=${hashId(claimedDevice.deviceId)}`);

    const deviceData = claimedDevice.toObject();
    delete deviceData.installedApps;
    delete deviceData.fcmToken;
    delete deviceData.secretCode;
    delete deviceData.pairingCode;

    return res.json({
      success: true,
      message: 'Child device paired successfully.',
      device: deviceData,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Child Device registers or verifies Pairing Code directly
 */
export const pairChildDevice = async (req: any, res: Response) => {
  try {
    const { deviceId, code, pairingCode, deviceName, deviceModel, deviceBrand, osType, fcmToken, parentUserId, appVersionCode, appVersionName, languageCode } = req.body;
    if (!deviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required.' });
    }

    const rawCode = code || pairingCode;
    let inputCode = rawCode ? String(rawCode).trim() : null;
    if (inputCode) {
      if (inputCode.startsWith('child_protect_pair:')) {
        inputCode = inputCode.replace('child_protect_pair:', '').trim();
      }
      if (inputCode.startsWith('{')) {
        try {
          const parsed = JSON.parse(inputCode);
          if (parsed.code) inputCode = String(parsed.code).trim();
          else if (parsed.pairingCode) inputCode = String(parsed.pairingCode).trim();
        } catch {}
      }
    }
    // Security: never trust client-supplied req.body.parentUserId on no-code path.
    // Ownership transfers require a verified pairing code.
    let targetParentUserId: any = null;

    const defaultDevName = `${deviceBrand || ''} ${deviceModel || ''}`.trim();
    const finalDevName = deviceName && deviceName !== 'Child Device' ? deviceName : (defaultDevName.length > 0 ? defaultDevName : 'Child Device');

    let codeRecord: any = null;
    if (!inputCode) {
      // Security gate: without a valid 6-digit pairingCode, caller MUST prove identity via deviceToken or owning parent JWT
      let authorizedNoCode = false;
      const authHeader = req.headers?.authorization;
      if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        try {
          const dec = jwt.verify(authHeader.slice(7), config.jwtSecret, { algorithms: ['HS256'] }) as any;
          if (dec?.kind === 'device' && dec?.deviceId === deviceId) {
            authorizedNoCode = true;
          } else if (dec?.userId) {
            const owned = await Device.findOne({ deviceId, parentUserId: dec.userId }).select('_id').lean();
            if (owned) authorizedNoCode = true;
          }
        } catch {}
      }
      if (!authorizedNoCode) {
        return res.status(401).json({
          success: false,
          message: 'Pairing code or valid device authorization is required.',
        });
      }
    } else {
      if (await isPairingLookupLocked(inputCode)) {
        return res.status(429).json({
          success: false,
          message: 'Too many invalid pairing attempts. Please wait and try again.',
        });
      }
      const encInputCode = encryptDeterministic(inputCode, 'system_pairing');
      codeRecord = await Device.findOne({
        pairingCode: { $in: [inputCode, encInputCode] },
      });

      if (codeRecord) {
        if (codeRecord.pairingCodeExpiresAt && codeRecord.pairingCodeExpiresAt.getTime() < Date.now()) {
          return res.status(400).json({ success: false, message: 'Invalid or expired pairing code. Please generate a new pairing code.' });
        }
        if (codeRecord.deviceId && !codeRecord.deviceId.startsWith('session_') && codeRecord.deviceId !== deviceId) {
          return res.status(403).json({
            success: false,
            code: 'DEVICE_MISMATCH',
            message: `This reconnect code is for "${codeRecord.deviceName || 'another device'}". Please scan it on that same child device.`,
          });
        }
        if (codeRecord.isPaired === true && codeRecord.isSetupComplete === true && !codeRecord.reconnectSetupPending) {
          return res.status(400).json({ success: false, message: 'This pairing code has already been used. Please generate a new pairing code.' });
        }
        if (codeRecord.parentUserId) {
          targetParentUserId = codeRecord.parentUserId;
        }
      } else {
        await recordPairingLookupFailure(inputCode);
        // If child specified a code that does not exist in backend, return 400
        return res.status(400).json({ success: false, message: 'Invalid or expired pairing code. Please check the code and ensure parent is connected.' });
      }
    }

    // Now look for existing device by REAL deviceId
    let device: any = await Device.findOne({ deviceId });
    const isCodeReconnect = Boolean(codeRecord && device && codeRecord._id.toString() === device._id.toString());
    const priorCodeRecordIsPaired = Boolean(codeRecord?.isPaired);

    // Device Limit Enforcement Check BEFORE consuming/deleting temporary codeRecord session doc
    if (targetParentUserId) {
      const { Subscription } = require('../models/Subscription');
      const now = new Date();
      const sub = await Subscription.findOne({
        parentUserId: targetParentUserId,
        $or: [
          { status: { $in: ['active', 'trial'] }, expireAt: { $gt: now } },
          { status: 'grace', graceEndsAt: { $gt: now } },
        ],
      }).lean();
      const deviceLimit = sub?.planSnapshot?.deviceLimit || 1;
      const existingPairedCount = await Device.countDocuments({
        parentUserId: targetParentUserId,
        isPaired: true,
        deviceId: { $ne: device ? device.deviceId : deviceId },
      });
      if (existingPairedCount >= deviceLimit) {
        return res.status(403).json({
          success: false,
          message: `Device connection limit reached (${deviceLimit} device max for your current subscription plan). Please upgrade your plan to pair more devices.`,
        });
      }
    }

    if (!device) {
      // First-time pairing: atomically claim the session document so concurrent requests cannot double-claim
      if (codeRecord && codeRecord.deviceId && codeRecord.deviceId.startsWith('session_')) {
        const claimed = await Device.findOneAndUpdate(
          {
            _id: codeRecord._id,
            deviceId: codeRecord.deviceId,
            pairingCode: codeRecord.pairingCode,
            $or: [
              { isPaired: { $ne: true } },
              { isSetupComplete: { $ne: true } },
              { reconnectSetupPending: true },
            ],
          },
          { $set: { deviceId, isPaired: true, lastSeenAt: new Date() } },
          { new: true }
        );
        if (!claimed) {
          return res.status(400).json({ success: false, message: 'This pairing code has already been used. Please generate a new pairing code.' });
        }
        device = claimed;
      } else {
        device = new Device({
          deviceId,
          parentUserId: targetParentUserId || null,
          osType: osType || 'android',
        });
      }
    } else {
      // Re-pairing or reconnecting existing device:
      // ALL OLD DATA (calls, sms, notifications, location, media, usage) is tied to this deviceId and remains 100% INTACT!
      // If there was a separate temporary codeRecord session document, atomically consume/delete it
      if (codeRecord && codeRecord._id.toString() !== device._id.toString()) {
        const delRes = await Device.deleteOne({ _id: codeRecord._id, pairingCode: codeRecord.pairingCode });
        if (!delRes.deletedCount) {
          return res.status(400).json({ success: false, message: 'This pairing code has already been used. Please generate a new pairing code.' });
        }
      } else if (isCodeReconnect) {
        const claimed = await Device.findOneAndUpdate(
          {
            _id: codeRecord._id,
            pairingCode: codeRecord.pairingCode,
            $or: [
              { isPaired: { $ne: true } },
              { isSetupComplete: { $ne: true } },
              { reconnectSetupPending: true },
            ],
          },
          { $set: { lastSeenAt: new Date() } },
          { new: true }
        );
        if (!claimed) {
          return res.status(400).json({ success: false, message: 'This pairing code has already been used. Please generate a new pairing code.' });
        }
        device = claimed;
      }
    }

    const previousParentUserId = device.parentUserId ? device.parentUserId.toString() : null;
    const newParentUserId = targetParentUserId ? targetParentUserId.toString() : null;

    if (previousParentUserId && newParentUserId && previousParentUserId !== newParentUserId) {
      // Security: prevent cross-account hijack of an already-paired device via another parent's session_* code.
      if (device.isPaired && codeRecord && codeRecord.deviceId && codeRecord.deviceId.startsWith('session_')) {
        return res.status(403).json({
          success: false,
          message: 'This device is already paired to another account. Please unpair it from the original account first.',
        });
      }
      console.log(`[PAIRING-OWNERSHIP-TRANSFER] Device hash=${hashId(deviceId)} transferred from parent hash=${hashId(previousParentUserId)} to parent hash=${hashId(newParentUserId)}. Archiving historical records for prior parent.`);
      await archiveDeviceDataForPreviousParent(deviceId, previousParentUserId);
    }

    if (targetParentUserId) device.parentUserId = targetParentUserId;
    if (inputCode) device.pairingCode = encryptDeterministic(inputCode, 'system_pairing');
    if (fcmToken) device.fcmToken = encryptText(fcmToken, device.deviceId);
    if (deviceBrand) device.deviceBrand = deviceBrand;
    if (deviceModel) device.deviceModel = deviceModel;
    if (osType) device.osType = osType;

    // Retain existing custom name if present
    if (!device.deviceName || device.deviceName === 'Child Device' || device.deviceName === 'Unknown Device') {
      device.deviceName = finalDevName;
    }

    const wasSetupComplete = device.isSetupComplete === true;
    device.isPaired = true;
    device.isOnline = true;
    device.lastSeenAt = new Date();

    if (wasSetupComplete) {
      // Preserve isSetupComplete, appRemoved, and criticalPermissionsOff if user exits mid-way during reconnect.
      // completeChildSetup will clear reconnectSetupPending, appRemoved, and criticalPermissionsOff once setup finishes.
      device.isSetupComplete = true;
      device.reconnectSetupPending = true;
    } else {
      device.isSetupComplete = false;
      device.reconnectSetupPending = false;
      device.appRemoved = false;
      device.appRemovedAt = null;
      device.appRemovedNotifiedAt = null;
      device.adminDisabledPendingRemoval = false;
      device.adminDisabledAt = null;
      device.grantedPermissions = {};
      device.criticalPermissionsOff = false;
      device.criticalPermissionsOffAt = null;
      device.criticalPermissionsNotifiedAt = null;
    }

    if (typeof appVersionCode !== 'undefined') device.appVersionCode = Number(appVersionCode) || 0;
    if (typeof appVersionName !== 'undefined') device.appVersionName = String(appVersionName).trim();
    if (languageCode) device.languageCode = String(languageCode).trim().toLowerCase();

    if (!device.secretCode || device.secretCode.trim().length === 0) {
      const fallbackPin = inputCode || (device.pairingCode ? (decryptDeterministic(device.pairingCode, 'system_pairing') || device.pairingCode) : '000000');
      device.secretCode = encryptDeterministic(fallbackPin, device.deviceId);
    }

    await device.save();

    // Post-save atomic device limit re-check to prevent concurrent pairings from exceeding plan quota
    if (targetParentUserId) {
      const { Subscription } = require('../models/Subscription');
      const now = new Date();
      const sub = await Subscription.findOne({
        parentUserId: targetParentUserId,
        $or: [
          { status: { $in: ['active', 'trial'] }, expireAt: { $gt: now } },
          { status: 'grace', graceEndsAt: { $gt: now } },
        ],
      }).lean();
      const deviceLimit = sub?.planSnapshot?.deviceLimit || 1;
      const totalPairedAfterSave = await Device.countDocuments({
        parentUserId: targetParentUserId,
        isPaired: true,
      });
      if (totalPairedAfterSave > deviceLimit) {
        await Device.findOneAndUpdate(
          { _id: device._id, parentUserId: targetParentUserId },
          {
            $set: {
              isPaired: priorCodeRecordIsPaired,
              ...(!priorCodeRecordIsPaired ? { isOnline: false } : {}),
              ...(previousParentUserId ? { parentUserId: previousParentUserId } : { parentUserId: null }),
            },
          }
        );
        return res.status(403).json({
          success: false,
          message: `Device connection limit reached (${deviceLimit} device max for your current subscription plan). Please upgrade your plan to pair more devices.`,
        });
      }
    }

    await cacheService.set(`dev_auth:${device.deviceId}`, 'active', 300).catch(() => {});
    console.log(`[PAIRING-SUCCESS] Child device hash=${hashId(deviceId)} paired successfully`);

    const deviceToken = jwt.sign(
      { deviceId: device.deviceId, kind: 'device' },
      config.jwtSecret,
      { expiresIn: (process.env.JWT_DEVICE_TTL || '365d').trim() as any }
    );

    const deviceData = device.toObject();
    delete deviceData.installedApps;
    delete deviceData.fcmToken;
    delete deviceData.secretCode;
    delete deviceData.pairingCode;

    const options = await ConfigService.getMergedOptions();
    const isScryptHash = typeof device.secretCode === 'string' && device.secretCode.startsWith('scrypt:');
    const plainSecret = isScryptHash
      ? (inputCode || '000000')
      : (decryptDeterministic(device.secretCode, device.deviceId) || inputCode || '000000');

    return res.json({
      success: true,
      message: 'Child device paired successfully.',
      deviceId: device.deviceId,
      deviceToken,
      device: deviceData,
      secretCode: plainSecret,
      parentUid: device.parentUserId ? device.parentUserId.toString() : 'parent',
      allowDeveloperModeOnChildApp: Boolean(options.allowDeveloperModeOnChildApp),
      allowDeveloperMode: Boolean(options.allowDeveloperModeOnChildApp),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get all paired devices for logged-in Parent
 */
export const getParentDevices = async (req: AuthRequest, res: Response) => {
  try {
    const parentUserId = req.user?.userId;
    const options = await ConfigService.getMergedOptions();
    const thresholdSec = Number(options?.onlineThresholdSeconds) || 1500;

    if (!parentUserId) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized. Parent authentication required to access devices.',
      });
    }

    const rawDevices = await Device.find({
      parentUserId,
      deviceId: { $not: /^session_/ }
    })
    .select('-installedApps -fcmToken -pairingCode')
    .sort({ updatedAt: -1 });

    const realDevices = rawDevices.filter(d => !d.deviceId.startsWith('session_'));

    const enriched = realDevices.map((d: any) => {
      const devObj = typeof d.toObject === 'function' ? d.toObject() : { ...d };
      const rawSecret = typeof devObj.secretCode === 'string' ? devObj.secretCode.trim() : '';
      if (!rawSecret || rawSecret.startsWith('scrypt:')) {
        delete devObj.secretCode;
      } else {
        const decrypted = decryptDeterministic(rawSecret, devObj.deviceId);
        if (decrypted && !decrypted.startsWith('scrypt:')) {
          devObj.secretCode = decrypted;
        } else {
          delete devObj.secretCode;
        }
      }
      return enrichDeviceWithOnlineStatus(devObj, thresholdSec);
    });

    return res.json({
      success: true,
      devices: enriched,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Update Device Settings & Restrictions (YouTube, Browser, App Block, Timers)
 */
export const updateDeviceSettings = async (req: AuthRequest, res: Response) => {
  try {
    const deviceId = req.params.deviceId || req.body.deviceId;
    if (!deviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }

    const ALLOWED_SETTINGS_KEYS = new Set([
      'deviceName',
      'youtubeBlocked',
      'youtubeShortsBlocked',
      'youtubeBlockSchedule',
      'youtubeShortsBlockSchedule',
      'youtubeRestrictedMode',
      'youtubeBlockedKeywords',
      'monitoredKeywords',
      'preventNotificationDisable',
      'preventLocationDisable',
      'locationEnabled',
      'isLocationEnabled',
      'notifyOnBlockedUrlAttempt',
      'secureOurChildApp',
      'isAppHidden',
      'languageCode',
      'browserRestrictionMode',
      'browserRestrictionsMode',
      'browserBlacklist',
      'browserWhitelist',
      'browserBlockedCategories',
      'blockedApps',
      'blockedPhoneNumbers',
      'blockedOutgoingPhoneNumbers',
      'callRecordingMode',
      'callRecordingRecordUnknown',
      'callRecordingSelectedNumbers',
      'autoDeleteIsEnabled',
      'autoDeleteMinutes',
      'autoDeleteDays',
      'autoDeleteCategories',
      'screenshotTimerMinutes',
      'frontPhotoTimerMinutes',
      'backPhotoTimerMinutes',
      'locationIntervalSeconds',
      'locationInterval',
      'timeZone',
      'timezone',
    ]);
    const updates: any = {};
    if (req.body && typeof req.body === 'object') {
      for (const k of ALLOWED_SETTINGS_KEYS) {
        if (req.body[k] !== undefined) {
          updates[k] = req.body[k];
        }
      }
      for (const helperKey of ['addBlacklist', 'addBlacklistUrls', 'removeBlacklist', 'addWhitelist', 'addWhitelistUrls', 'removeWhitelist']) {
        if (req.body[helperKey] !== undefined) {
          updates[helperKey] = req.body[helperKey];
        }
      }
    }
    const mongoUpdate: any = {};

    const mode = updates.browserRestrictionsMode || updates.browserRestrictionMode;
    if (mode) {
      updates.browserRestrictionsMode = mode;
      updates.browserRestrictionMode = mode;
    }

    if (typeof updates.locationEnabled !== 'undefined' || typeof updates.isLocationEnabled !== 'undefined') {
      const locVal = typeof updates.locationEnabled !== 'undefined' ? updates.locationEnabled : updates.isLocationEnabled;
      updates.locationEnabled = locVal;
      updates.isLocationEnabled = locVal;
    }

    const cleanId = deviceId.replace(/^session_/, '');
    const isObjId = mongoose.isValidObjectId(deviceId);
    const parentIdForFilter = req.user?.userId;
    const filter = {
      $or: [
        { deviceId },
        { pairingCode: deviceId },
        { pairingCode: cleanId },
        ...(isObjId ? [{ _id: deviceId }] : [])
      ],
      ...(parentIdForFilter ? { parentUserId: parentIdForFilter } : {})
    };

    const existingDevice = await Device.findOne(filter).select('deviceId').lean();
    if (!existingDevice) {
      return res.status(404).json({ success: false, message: 'Device not found.' });
    }
    const targetDeviceId = (existingDevice as any).deviceId || cleanId;

    const addBlacklistEntries: string[] = [];
    if (updates.addBlacklist) {
      addBlacklistEntries.push(encryptDeterministic(String(updates.addBlacklist), targetDeviceId));
      delete updates.addBlacklist;
    }
    if (updates.addBlacklistUrls && Array.isArray(updates.addBlacklistUrls)) {
      for (const u of updates.addBlacklistUrls) {
        addBlacklistEntries.push(encryptDeterministic(String(u), targetDeviceId));
      }
      delete updates.addBlacklistUrls;
    }
    if (addBlacklistEntries.length > 0) {
      mongoUpdate['$addToSet'] = mongoUpdate['$addToSet'] || {};
      mongoUpdate['$addToSet']['browserBlacklist'] =
        addBlacklistEntries.length === 1 ? addBlacklistEntries[0] : { $each: addBlacklistEntries };
    }
    if (updates.removeBlacklist) {
      const encRm = encryptDeterministic(String(updates.removeBlacklist), targetDeviceId);
      mongoUpdate['$pull'] = mongoUpdate['$pull'] || {};
      mongoUpdate['$pull']['browserBlacklist'] = { $in: [updates.removeBlacklist, encRm] };
      delete updates.removeBlacklist;
    }

    const addWhitelistEntries: string[] = [];
    if (updates.addWhitelist) {
      addWhitelistEntries.push(encryptDeterministic(String(updates.addWhitelist), targetDeviceId));
      delete updates.addWhitelist;
    }
    if (updates.addWhitelistUrls && Array.isArray(updates.addWhitelistUrls)) {
      for (const u of updates.addWhitelistUrls) {
        addWhitelistEntries.push(encryptDeterministic(String(u), targetDeviceId));
      }
      delete updates.addWhitelistUrls;
    }
    if (addWhitelistEntries.length > 0) {
      mongoUpdate['$addToSet'] = mongoUpdate['$addToSet'] || {};
      mongoUpdate['$addToSet']['browserWhitelist'] =
        addWhitelistEntries.length === 1 ? addWhitelistEntries[0] : { $each: addWhitelistEntries };
    }
    if (updates.removeWhitelist) {
      const encRm = encryptDeterministic(String(updates.removeWhitelist), targetDeviceId);
      mongoUpdate['$pull'] = mongoUpdate['$pull'] || {};
      mongoUpdate['$pull']['browserWhitelist'] = { $in: [updates.removeWhitelist, encRm] };
      delete updates.removeWhitelist;
    }
    if (Array.isArray(updates.blockedPhoneNumbers)) {
      updates.blockedPhoneNumbers = updates.blockedPhoneNumbers.map((p: string) => encryptDeterministic(String(p), targetDeviceId));
    }
    if (Array.isArray(updates.blockedOutgoingPhoneNumbers)) {
      updates.blockedOutgoingPhoneNumbers = updates.blockedOutgoingPhoneNumbers.map((p: string) => encryptDeterministic(String(p), targetDeviceId));
    }
    if (Array.isArray(updates.callRecordingSelectedNumbers)) {
      updates.callRecordingSelectedNumbers = updates.callRecordingSelectedNumbers.map((p: string) => encryptDeterministic(String(p), targetDeviceId));
    }
    if (Array.isArray(updates.youtubeBlockedKeywords)) {
      updates.youtubeBlockedKeywords = updates.youtubeBlockedKeywords.map((k: string) => encryptDeterministic(String(k), targetDeviceId));
    }
    if (Array.isArray(updates.browserBlacklist)) {
      updates.browserBlacklist = updates.browserBlacklist.map((u: string) => encryptDeterministic(String(u), targetDeviceId));
      if (mongoUpdate['$addToSet']) {
        delete mongoUpdate['$addToSet']['browserBlacklist'];
        if (Object.keys(mongoUpdate['$addToSet']).length === 0) delete mongoUpdate['$addToSet'];
      }
      if (mongoUpdate['$pull']) {
        delete mongoUpdate['$pull']['browserBlacklist'];
        if (Object.keys(mongoUpdate['$pull']).length === 0) delete mongoUpdate['$pull'];
      }
    }
    if (Array.isArray(updates.browserWhitelist)) {
      updates.browserWhitelist = updates.browserWhitelist.map((u: string) => encryptDeterministic(String(u), targetDeviceId));
      if (mongoUpdate['$addToSet']) {
        delete mongoUpdate['$addToSet']['browserWhitelist'];
        if (Object.keys(mongoUpdate['$addToSet']).length === 0) delete mongoUpdate['$addToSet'];
      }
      if (mongoUpdate['$pull']) {
        delete mongoUpdate['$pull']['browserWhitelist'];
        if (Object.keys(mongoUpdate['$pull']).length === 0) delete mongoUpdate['$pull'];
      }
    }
    if (Array.isArray(updates.monitoredKeywords)) {
      updates.monitoredKeywords = updates.monitoredKeywords.map((k: string) => encryptDeterministic(String(k), targetDeviceId));
    }
    if (updates.fcmToken) {
      updates.fcmToken = encryptText(String(updates.fcmToken), targetDeviceId);
      updates.fcmUnregisteredAt = null;
    }
    if (updates.lastSeenAt || updates.isOnline) {
      updates.fcmUnregisteredAt = null;
    }

    if (Object.keys(updates).length > 0) {
      mongoUpdate['$set'] = updates;
    }

    const device = await Device.findOneAndUpdate(
      filter,
      mongoUpdate,
      { new: true }
    );
    if (!device) {
      return res.status(404).json({ success: false, message: 'Device not found.' });
    }

    if (updates.deviceName && device.pairingCode && String(device.pairingCode).trim().length > 0 && device.parentUserId) {
      await Device.updateMany(
        { pairingCode: device.pairingCode, parentUserId: device.parentUserId },
        { $set: { deviceName: updates.deviceName } }
      );
    }

    const cfgLocOpts = (device.locationIntervalSeconds == null || !device.locationInterval)
      ? await ConfigService.getMergedOptions()
      : null;
    const defaultLocSec = Number(cfgLocOpts?.locTrackerDefaultInterval) > 0
      ? Number(cfgLocOpts?.locTrackerDefaultInterval)
      : 1800;
    const defaultLocId = defaultLocSec >= 3600 && defaultLocSec % 3600 === 0
      ? `${defaultLocSec / 3600}h`
      : defaultLocSec >= 60 && defaultLocSec % 60 === 0
      ? `${defaultLocSec / 60}m`
      : defaultLocSec < 60
      ? `${defaultLocSec}s`
      : `${Number((defaultLocSec / 60).toFixed(1))}m`;

    const restrictions = {
      youtubeBlocked: device.youtubeBlocked ?? false,
      youtubeShortsBlocked: device.youtubeShortsBlocked ?? false,
      youtubeBlockSchedule: device.youtubeBlockSchedule,
      youtubeShortsBlockSchedule: device.youtubeShortsBlockSchedule,
      youtubeRestrictedMode: device.youtubeRestrictedMode ?? false,
      youtubeBlockedKeywords: (device.youtubeBlockedKeywords || []).map((k: string) => decryptDeterministic(k, device.deviceId) || k),
      monitoredKeywords: (device.monitoredKeywords || []).map((k: string) => decryptDeterministic(k, device.deviceId) || k),
      preventNotificationDisable: device.preventNotificationDisable ?? false,
      preventLocationDisable: device.preventLocationDisable ?? true,
      preventLocationTurnOff: device.preventLocationDisable ?? true,
      isLocationEnabled: device.isLocationEnabled ?? device.locationEnabled ?? true,
      locationEnabled: device.isLocationEnabled ?? device.locationEnabled ?? true,
      locationDisabledAt: device.locationDisabledAt ?? null,
      notifyOnBlockedUrlAttempt: device.notifyOnBlockedUrlAttempt ?? true,
      browserRestrictionMode: device.browserRestrictionMode || device.browserRestrictionsMode || 'unrestricted',
      browserRestrictionsMode: device.browserRestrictionsMode || device.browserRestrictionMode || 'unrestricted',
      browserBlacklist: (device.browserBlacklist || []).map((b: string) => decryptDeterministic(b, device.deviceId) || b),
      browserWhitelist: (device.browserWhitelist || []).map((w: string) => decryptDeterministic(w, device.deviceId) || w),
      browserBlockedCategories: device.browserBlockedCategories || [],
      blockedApps: device.blockedApps || [],
      locationIntervalSeconds: device.locationIntervalSeconds ?? defaultLocSec,
      locationInterval: device.locationInterval ?? defaultLocId,
      secretCode: (() => {
        const plain = device.secretCode ? (decryptDeterministic(device.secretCode, device.deviceId) || device.secretCode) : '';
        return plain.startsWith('scrypt:') ? '' : plain;
      })(),
      secureOurChildApp: device.secureOurChildApp ?? true,
      isAppHidden: device.isAppHidden ?? false,
      hideApp: device.isAppHidden ?? false,
    };

    if (device.fcmToken) {
      const rawFcmToken = decryptText(device.fcmToken, device.deviceId);
      sendFcmDataCommand(rawFcmToken, 'UPDATE_RULES', {
        restrictions: JSON.stringify(restrictions),
      }).catch(() => {});
    }

    getSignalingIo()?.to(device.deviceId).emit('remote-command', {
      command: 'UPDATE_RULES',
      deviceId: device.deviceId,
      restrictions,
    });

    await cacheService.del([
      cacheService.keys.deviceInfo(device.deviceId),
      cacheService.keys.deviceRules(device.deviceId),
    ]);

    const deviceResponse = typeof device.toObject === 'function' ? device.toObject() : { ...device };
    delete (deviceResponse as any).fcmToken;
    delete (deviceResponse as any).secretCode;
    delete (deviceResponse as any).pairingCode;
    delete (deviceResponse as any).installedApps;
    return res.json({
      success: true,
      message: 'Device restrictions updated successfully.',
      device: deviceResponse,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Send Instant Remote Command (Live Screen, Live Camera, Live Audio, Capture Photo)
 */
export const sendRemoteCommand = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { command, actionType } = req.body || {};
    const targetCommand = typeof (command || actionType) === 'string' && (command || actionType).trim().length > 0
      ? (command || actionType).trim()
      : 'TAKE_SCREENSHOT';

    const isObjId = mongoose.isValidObjectId(deviceId);
    const device = await Device.findOne({ $or: [{ deviceId }, ...(isObjId ? [{ _id: deviceId }] : [])] });
    if (!device) {
      return res.status(404).json({ success: false, message: 'Device not found.' });
    }

    // Build sanitized payload: strip prototype-pollution keys and bound key count/value size
    // while preserving all legitimate command fields for child clients.
    const safePayload: Record<string, any> = {};
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
      const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', '$where', 'deviceId', 'command']);
      let count = 0;
      for (const [k, v] of Object.entries(req.body)) {
        if (count >= 30) break;
        if (FORBIDDEN_KEYS.has(k) || k.startsWith('$')) continue;
        try {
          const serialized = JSON.stringify(v);
          if (serialized && serialized.length <= 16384) {
            safePayload[k] = v;
            count++;
          }
        } catch {
          // skip unserializable values
        }
      }
    }
    getSignalingIo()?.to(device.deviceId).emit('remote-command', { ...safePayload, command: targetCommand, deviceId: device.deviceId });

    if (device.fcmToken) {
      const rawFcmToken = decryptText(device.fcmToken, device.deviceId);
      await sendFcmDataCommand(rawFcmToken, targetCommand, { ...safePayload, action: targetCommand });
    }

    return res.json({
      success: true,
      message: `Remote command '${targetCommand}' dispatched to child device.`,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Disconnect / Unpair Device
 */
export const disconnectDevice = async (req: any, res: Response) => {
  try {
    const deviceId = req.params.deviceId || req.body.deviceId;
    if (!deviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }

    const isObjId = mongoose.isValidObjectId(deviceId);
    const device = await Device.findOne({
      $or: [{ deviceId }, ...(isObjId ? [{ _id: deviceId }] : [])],
    });

    const targetId = device?.deviceId || deviceId;

    const isParentCall = Boolean(req.user?.userId);
    const { secretCode } = req.body || {};

    // CRITICAL: Require Secret Protection Code for BOTH parent AND child-initiated unpair/erase
    // so a compromised child device token can never permanently wipe monitoring data without the PIN.
    if (!isParentCall && !device) {
      return res.status(404).json({ success: false, message: 'Device not found.' });
    }
    if (device && device.isSetupComplete && device.secretCode && device.secretCode.trim().length > 0) {
      const now = new Date();
      if (device.secretCodeBlockedUntil && device.secretCodeBlockedUntil > now) {
        const remainingMs = device.secretCodeBlockedUntil.getTime() - now.getTime();
        const remainingHours = Math.ceil(remainingMs / (1000 * 60 * 60));
        return res.status(429).json({
          success: false,
          isBlocked: true,
          blockedUntil: device.secretCodeBlockedUntil,
          message: `Maximum attempts limit reached. Blocked for ${remainingHours} hour(s). Try again later.`,
        });
      }
      const trimmedSecret = typeof secretCode === 'string' ? secretCode.trim() : '';
      const decryptedExpected = decryptDeterministic(device.secretCode, targetId) || device.secretCode;
      const bufProvided = Buffer.from(trimmedSecret, 'utf8');
      const bufExpected = Buffer.from(decryptedExpected, 'utf8');
      const isPlainMatch =
        bufProvided.length > 0 &&
        bufProvided.length === bufExpected.length &&
        crypto.timingSafeEqual(bufProvided, bufExpected);
      const isValid = isPlainMatch
        || (device.secretCode.startsWith('scrypt:') && await verifySecretAsync(trimmedSecret, device.secretCode));
      if (!isValid) {
        const options = await ConfigService.getMergedOptions();
        const maxAttempts = Number(options.childDeviceSecretCodeMaxAttempt) > 0 ? Number(options.childDeviceSecretCodeMaxAttempt) : 5;
        const incDoc = await Device.findOneAndUpdate(
          { _id: device._id },
          { $inc: { failedSecretCodeAttempts: 1 } },
          { new: true }
        );
        const newAttempts = incDoc?.failedSecretCodeAttempts || ((device.failedSecretCodeAttempts || 0) + 1);
        if (newAttempts >= maxAttempts) {
          const blockedUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000);
          await Device.updateOne({ _id: device._id }, { $set: { secretCodeBlockedUntil: blockedUntil } });
          return res.status(429).json({
            success: false,
            isBlocked: true,
            blockedUntil,
            message: 'Maximum attempts limit reached. Blocked for 24 hours.',
          });
        }
        return res.status(isParentCall ? 400 : 403).json({
          success: false,
          remainingAttempts: maxAttempts - newAttempts,
          message: 'Incorrect 6-digit Secret Protection Code. Device disconnect cancelled.',
        });
      }
      if (device.failedSecretCodeAttempts || device.secretCodeBlockedUntil) {
        await Device.updateOne(
          { _id: device._id },
          { $set: { failedSecretCodeAttempts: 0, secretCodeBlockedUntil: null } }
        );
      }
    } else if (!isParentCall) {
      // Child token may not permanently erase all monitoring data when no secretCode is configured
      return res.status(403).json({
        success: false,
        message: 'Only the parent account can permanently disconnect this device and erase its data.',
      });
    }

    const parentUserId = (device?.parentUserId || (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id)?.toString();
    const io = getSignalingIo();

    if (io) {
      // Signal child to stop monitoring + unpair via socket
      io.to(targetId).emit('remote-command', { command: 'UNPAIR', deviceId: targetId });
      io.to(targetId).emit('device-unpaired', { deviceId: targetId });

      // Signal parent socket rooms so parent app immediately reacts in real-time
      if (parentUserId) {
        io.to(`user_${parentUserId}`).emit('device-unpaired', { deviceId: targetId });
        io.to(`parent_${parentUserId}`).emit('device-unpaired', { deviceId: targetId });
      }
    }

    if (device && device.fcmToken) {
      try {
        const rawFcmToken = decryptText(device.fcmToken, device.deviceId);
        await sendFcmDataCommand(rawFcmToken, 'UNPAIR', { action: 'UNPAIR', command: 'UNPAIR', deviceId: targetId });
      } catch (_) {}
    }

    // ✅ STEP 1: Erase ALL media (R2) + text logs + recalc parent storage accounting.
    // Covers MediaCapture, Recording, CallRecording (+ R2 bulk delete), 13 text collections,
    // and recalculateStorage() so the parent gets their storage quota back.
    // parentUserId may be undefined for device-initiated /device/unpair — eraseAllDeviceData
    // resolves it internally via resolveParentUserId(deviceId), so this is safe for both callers.
    const { StorageDeleteService } = require('../services/StorageDeleteService');
    await StorageDeleteService.eraseAllDeviceData(targetId, (req as any).user?.userId);

    // ✅ STEP 2: Remove the device record + device-config collections NOT handled above.
    await Promise.all([
      Device.deleteMany({ $or: [{ deviceId: targetId }, ...(isObjId ? [{ _id: deviceId }] : [])] }),
      AppLimit.deleteMany({ deviceId: targetId }),
      AppBlockRule.deleteMany({ deviceId: targetId }),
      Contact.deleteMany({ deviceId: targetId }),
      ScheduleConfig.deleteMany({ deviceId: targetId }),
    ]);

    if (parentUserId) {
      const { StorageAccountingService } = require('../services/StorageAccountingService');
      await StorageAccountingService.recalculateStorage(parentUserId);
    }

    await cacheService.set(`dev_auth:${targetId}`, 'revoked', 86400).catch(() => {});
    await cacheService.del([
      cacheService.keys.appLimits(targetId),
      cacheService.keys.appBlocks(targetId),
      cacheService.keys.deviceRules(targetId),
      cacheService.keys.deviceInfo(targetId),
    ]);

    console.log(`[DISCONNECT-PURGE-SUCCESS] Device hash=${hashId(targetId)}: all data + R2 media erased, storage recalculated.`);

    return res.json({
      success: true,
      message: 'Device disconnected and all associated data permanently deleted.',
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get single device details
 */
export const getDeviceDetails = async (req: any, res: Response) => {
  try {
    const { deviceId } = req.params;
    const isObjId = mongoose.isValidObjectId(deviceId);
    const device = await Device.findOne(
      { $or: [{ deviceId }, ...(isObjId ? [{ _id: deviceId }] : [])] },
      { fcmToken: 0, secretCode: 0, pairingCode: 0, installedApps: 0 }
    ).lean();
    if (!device) {
      return res.status(404).json({ success: false, message: 'Device not found' });
    }
    const options = await ConfigService.getMergedOptions();
    const thresholdSec = Number(options?.onlineThresholdSeconds) || 1500;
    const enriched = enrichDeviceWithOnlineStatus(device, thresholdSec);
    return res.json(enriched);
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Child Device: Fetch active App Limits
 */
export const getChildAppLimits = async (req: any, res: Response) => {
  try {
    const deviceId = req.params.deviceId || req.query.deviceId;
    if (!deviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }
    const limits = await cacheService.getOrFetch(
      cacheService.keys.appLimits(deviceId),
      300,
      () => AppLimit.find({ deviceId, isEnabled: true }).lean()
    );
    return res.json({ success: true, limits });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

const alertThrottleMap = new Map<string, number>();
const shouldSendAlert = (key: string, cooldownMs: number): boolean => {
  const now = Date.now();
  const last = alertThrottleMap.get(key) || 0;
  if (now - last < cooldownMs) return false;
  alertThrottleMap.set(key, now);
  if (alertThrottleMap.size > 2000) {
    for (const [k, v] of alertThrottleMap.entries()) {
      if (now - v > 3600000) alertThrottleMap.delete(k);
    }
  }
  return true;
};

/**
 * Shared atomic throttle across multiple backend cluster instances / pods.
 * 1. Primary: Redis SET key 1 PX ttlMs NX (atomic set-if-not-exists with TTL).
 * 2. Secondary fallback: MongoDB atomic findOneAndUpdate with cutoff timestamp on the rule document.
 * 3. Process fallback: In-memory Map throttle.
 */
export const shouldSendAlertShared = async (
  key: string,
  ttlMs: number,
  dbFallback?: () => Promise<boolean>
): Promise<boolean> => {
  try {
    const redis = getRedisClient();
    if (redis && redis.status === 'ready') {
      const res = await redis.set(key, '1', 'PX', ttlMs, 'NX');
      return res === 'OK';
    }
  } catch (err: any) {
    console.warn('[REDIS-ALERT-THROTTLE] Redis error, falling back:', err?.message || err);
  }

  if (dbFallback) {
    try {
      const allowed = await dbFallback();
      return allowed;
    } catch (err: any) {
      console.warn('[DB-ALERT-THROTTLE] DB atomic guard error, falling back:', err?.message || err);
    }
  }

  return shouldSendAlert(key, ttlMs);
};

/**
 * Child Device: Report App Limit Reached (Sends FCM push notification to Parent)
 */
export const reportLimitReached = async (req: any, res: Response) => {
  try {
    const { deviceId, packageName, appName, limitDurationMinutes, usedSeconds, localTime } = req.body;
    if (!deviceId || !packageName) {
      return res.status(400).json({ success: false, message: 'deviceId and packageName are required' });
    }

    // Check if this limit has notifyOnLimitReached enabled
    const limit = await AppLimit.findOne({ deviceId, packageName });
    if (limit && limit.notifyOnLimitReached === false) {
      return res.json({ success: true, message: 'Notification disabled by parent.' });
    }

    // Deduplicate / throttle: do not send more than 1 notification per 30s per app across all instances
    const throttleKey = `limit_${deviceId}_${packageName}`;
    const canSend = await shouldSendAlertShared(throttleKey, 30000, async () => {
      const now = new Date();
      const cutoff = new Date(now.getTime() - 30000);
      const updated = await AppLimit.findOneAndUpdate(
        {
          deviceId,
          packageName,
          $or: [
            { lastParentNotifiedAt: { $exists: false } },
            { lastParentNotifiedAt: null },
            { lastParentNotifiedAt: { $lt: cutoff } },
          ],
        },
        { $set: { lastParentNotifiedAt: now } },
        { new: true }
      );
      if (!limit) return true;
      return !!updated;
    });

    if (!canSend) {
      return res.json({ success: true, message: 'Limit reached push throttled (duplicate prevented).' });
    }

    const isObjId = mongoose.isValidObjectId(deviceId);
    const device = await Device.findOne({
      $or: [
        { deviceId },
        { pairingCode: deviceId },
        ...(isObjId ? [{ _id: deviceId }] : [])
      ]
    });
    const childName = device?.deviceName || 'Child Device';
    const name = appName || limit?.appName || packageName;
    const limitMinutes = Number(limitDurationMinutes || limit?.limitDurationMinutes || 0);
    const limitText = limitMinutes > 0 ? formatDurationShort(limitMinutes * 60) : 'daily';
    const usedSec = Number(usedSeconds) || limitMinutes * 60;
    const eventTime = resolveEventTime(localTime, device?.timeZone || device?.timezone);

    const title = `App Limit Reached: ${name}`;
    const body = `${childName} crossed the ${limitText} daily limit for ${name} at ${eventTime}. Used today: ${formatDurationShort(usedSec)}.`;

    // Send single push to parent user topic
    if (device?.parentUserId) {
      const parentTopic = `parent_${device.parentUserId}`;
      await sendLocalizedFcmTopicNotification(
        parentTopic,
        'LIMIT_REACHED',
        {
          appName: name,
          childName,
        },
        undefined,
        {
          type: 'APP_LIMIT_REACHED',
          deviceId,
          packageName,
          appName: name,
        }
      );
    }

    return res.json({ success: true, message: 'Limit reached reported successfully.' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Child Device: Report Blocked App Access Attempt (Sends FCM push notification to Parent)
 */
export const reportBlockedAppAttempt = async (req: any, res: Response) => {
  try {
    const { deviceId, packageName, appName, scheduleLabel, localTime } = req.body;
    if (!deviceId || !packageName) {
      return res.status(400).json({ success: false, message: 'deviceId and packageName are required' });
    }

    const rule = await AppBlockRule.findOne({ deviceId, packageName });
    if (rule && rule.notifyParentOnAccess === false) {
      return res.json({ success: true, message: 'Notification disabled by parent.' });
    }

    // Deduplicate / throttle: do not send more than 1 notification per 30s per app across all instances
    const throttleKey = `block_${deviceId}_${packageName}`;
    const canSend = await shouldSendAlertShared(throttleKey, 30000, async () => {
      const now = new Date();
      const cutoff = new Date(now.getTime() - 30000);
      const updated = await AppBlockRule.findOneAndUpdate(
        {
          deviceId,
          packageName,
          $or: [
            { lastParentNotifiedAt: { $exists: false } },
            { lastParentNotifiedAt: null },
            { lastParentNotifiedAt: { $lt: cutoff } },
          ],
        },
        { $set: { lastParentNotifiedAt: now } },
        { new: true }
      );
      if (!rule) return true;
      return !!updated;
    });

    if (!canSend) {
      return res.json({ success: true, message: 'Blocked attempt push throttled (duplicate prevented).' });
    }

    const isObjId = mongoose.isValidObjectId(deviceId);
    const device = await Device.findOne({
      $or: [
        { deviceId },
        { pairingCode: deviceId },
        ...(isObjId ? [{ _id: deviceId }] : [])
      ]
    });
    const childName = device?.deviceName || 'Child Device';
    const name = appName || rule?.appName || packageName;
    const eventTime = resolveEventTime(localTime, device?.timeZone || device?.timezone);
    const scheduleText = scheduleLabel ? ` (Block: ${scheduleLabel})` : '';

    const title = `Blocked App Opened: ${name}`;
    const body = `${childName} tried to open ${name} at ${eventTime}. It was blocked${scheduleText}.`;

    if (device?.parentUserId) {
      const parentTopic = `parent_${device.parentUserId}`;
      await sendLocalizedFcmTopicNotification(
        parentTopic,
        'BLOCKED_APP_ATTEMPT',
        {
          appName: name,
          childName,
        },
        undefined,
        {
          type: 'APP_BLOCK_ATTEMPT',
          deviceId,
          packageName,
          appName: name,
        }
      );
    }

    return res.json({ success: true, message: 'Blocked attempt reported successfully.' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Child Device: Get active App Block Rules
 */
export const getChildAppBlocks = async (req: any, res: Response) => {
  try {
    const deviceId = req.params.deviceId || req.query.deviceId;
    if (!deviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }
    const rules = await cacheService.getOrFetch(
      cacheService.keys.appBlocks(deviceId),
      300,
      () => AppBlockRule.find({ deviceId, isBlocked: true }).lean()
    );
    return res.json({ success: true, rules });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Clear All Storage Data for specific device (without unpairing device)
 */
export const clearAllDeviceData = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId parameter required' });

    const parentUserId = req.user?.userId;
    let targetId = deviceId;
    const isObjId = mongoose.isValidObjectId(deviceId);
    if (isObjId) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) targetId = dev.deviceId;
    }

    const { StorageDeleteService } = require('../services/StorageDeleteService');
    const result = await StorageDeleteService.eraseAllDeviceData(targetId, parentUserId);

    return res.json({
      success: true,
      message: 'All device data erased successfully.',
      freedBytes: result.freedBytes,
      deletedCount: result.deletedCount,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get detailed text storage breakdown for a single device
 */
export const getTextStorageBreakdown = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const date = req.query.date as string | undefined;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    const { StorageAccountingService } = require('../services/StorageAccountingService');
    const { resolveTzOffsetMinutes } = require('../utils/date.utils');
    const breakdown = await StorageAccountingService.getTextStorageBreakdown(deviceId, date, resolveTzOffsetMinutes(req));
    return res.json({ success: true, ...breakdown });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Clear text category data for a specific device
 */
export const clearTextCategoryData = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { category, date } = req.body;
    const parentUserId = req.user?.userId;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    const { StorageAccountingService } = require('../services/StorageAccountingService');
    const { resolveTzOffsetMinutes } = require('../utils/date.utils');
    await StorageAccountingService.clearTextCategoryData(deviceId, category || 'all', date, parentUserId, resolveTzOffsetMinutes(req));
    return res.json({ success: true, message: 'Text category data cleared successfully.' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Update Secret Code and Anti-Tamper Protection Setting
 */
export const updateDeviceProtection = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { secretCode, secureOurChildApp, isAppHidden, deviceName } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    const isObjId = mongoose.isValidObjectId(deviceId);
    const device = await Device.findOne({
      $or: [
        { deviceId },
        { pairingCode: deviceId },
        ...(isObjId ? [{ _id: deviceId }] : [])
      ]
    });
    if (!device) return res.status(404).json({ success: false, message: 'Device not found' });

    if (secretCode) {
      device.secretCode = encryptDeterministic(String(secretCode).trim(), device.deviceId);
      device.failedSecretCodeAttempts = 0;
      device.secretCodeBlockedUntil = null as any;
    }
    if (deviceName && String(deviceName).trim().length > 0) {
      device.deviceName = String(deviceName).trim();
    }
    if (typeof secureOurChildApp !== 'undefined') {
      device.secureOurChildApp = Boolean(secureOurChildApp);
    }
    if (typeof isAppHidden !== 'undefined') {
      const isHidingRequested = Boolean(isAppHidden);
      const isCurrentHidden = Boolean(device.isAppHidden);

      if (isHidingRequested !== isCurrentHidden) {
        // Enforce REAL-TIME presence: child socket must be live right now to hide/unhide app
        const isChildSocketLive = await isChildOnline(device.deviceId, device.pairingCode);

        if (!isChildSocketLive || device.appRemoved === true) {
          // Immediately mark device offline in DB so UI reflects reality immediately without waiting 2.5 minutes!
          await Device.updateOne({ _id: device._id }, { $set: { isOnline: false } });
          const io = getSignalingIo();
          if (io) {
            io.to(device.deviceId).emit('device-status-changed', {
              deviceId: device.deviceId,
              isOnline: false,
              lastSeenAt: device.lastSeenAt,
            });
            if (device.parentUserId) {
              io.to(`parent_${device.parentUserId}`).emit('device-status-changed', {
                deviceId: device.deviceId,
                isOnline: false,
                lastSeenAt: device.lastSeenAt,
              });
            }
          }

          return res.status(400).json({
            success: false,
            code: 'DEVICE_OFFLINE',
            error: 'DEVICE_OFFLINE',
            offline: true,
            message: 'Child device is offline or has no internet connection. App visibility cannot be changed.',
            isAppHidden: device.isAppHidden,
          });
        }

        // Verify live reachability via real-time ACK before mutating isAppHidden in DB
        const plainSecretPreview = device.secretCode
          ? decryptDeterministic(device.secretCode, device.deviceId) || device.secretCode
          : '';
        const cleanSecretPreview = plainSecretPreview.startsWith('scrypt:') ? '' : plainSecretPreview;
        const ackResult = await sendCommandAndWaitAck(
          device.deviceId,
          {
            command: 'UPDATE_RULES',
            deviceId: device.deviceId,
            restrictions: {
              secretCode: cleanSecretPreview,
              secureOurChildApp: device.secureOurChildApp,
              isAppHidden: isHidingRequested,
              hideApp: isHidingRequested,
            },
          },
          5000
        );

        if (!ackResult.ok) {
          await Device.updateOne({ _id: device._id }, { $set: { isOnline: false } });
          const io = getSignalingIo();
          if (io) {
            io.to(device.deviceId).emit('device-status-changed', {
              deviceId: device.deviceId,
              isOnline: false,
              lastSeenAt: device.lastSeenAt,
            });
            if (device.parentUserId) {
              io.to(`parent_${device.parentUserId}`).emit('device-status-changed', {
                deviceId: device.deviceId,
                isOnline: false,
                lastSeenAt: device.lastSeenAt,
              });
            }
          }

          return res.status(400).json({
            success: false,
            code: 'DEVICE_OFFLINE',
            error: 'DEVICE_OFFLINE',
            offline: true,
            message: 'Child device is offline or has no internet connection. App visibility cannot be changed.',
            isAppHidden: device.isAppHidden,
          });
        }

        device.isAppHidden = isHidingRequested;
      }
    }
    await device.save();

    if (device.deviceName && device.pairingCode && String(device.pairingCode).trim().length > 0 && device.parentUserId) {
      await Device.updateMany(
        { pairingCode: device.pairingCode, parentUserId: device.parentUserId },
        { $set: { deviceName: device.deviceName } }
      );
    }

    // Signal child device to update protection immediately
    const plainSecret = device.secretCode ? (decryptDeterministic(device.secretCode, device.deviceId) || device.secretCode) : '';
    const cleanSecret = plainSecret.startsWith('scrypt:') ? '' : plainSecret;

    const restrictions = {
      secretCode: cleanSecret,
      secureOurChildApp: device.secureOurChildApp,
      isAppHidden: device.isAppHidden,
      hideApp: device.isAppHidden,
    };
    if (device.fcmToken) {
      const rawFcmToken = decryptText(device.fcmToken, device.deviceId);
      sendFcmDataCommand(rawFcmToken, 'UPDATE_RULES', {
        restrictions: JSON.stringify(restrictions),
      }).catch(() => {});
    }
    getSignalingIo()?.to(device.deviceId).emit('remote-command', {
      command: 'UPDATE_RULES',
      deviceId: device.deviceId,
      restrictions,
    });

    if (device.parentUserId) {
      getSignalingIo()?.to(`user_${device.parentUserId}`).emit('device-updated', {
        deviceId: device.deviceId,
        isAppHidden: device.isAppHidden,
      });
    }

    return res.json({
      success: true,
      message: 'Protection settings updated successfully',
      secretCode: cleanSecret,
      secureOurChildApp: device.secureOurChildApp,
      isAppHidden: device.isAppHidden,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Child verifies Secret Protection Code before uninstalling or clearing data
 */
export const verifyChildSecretCode = async (req: any, res: Response) => {
  try {
    const { deviceId, secretCode } = req.body;
    if (!deviceId || !secretCode) {
      return res.status(400).json({ success: false, message: 'deviceId and secretCode are required' });
    }

    const isObjId = mongoose.isValidObjectId(deviceId);
    const device = await Device.findOne({
      $or: [
        { deviceId },
        { pairingCode: deviceId },
        ...(isObjId ? [{ _id: deviceId }] : [])
      ]
    });
    if (!device) return res.status(404).json({ success: false, message: 'Device not found' });
    if (!req.deviceId || device.deviceId !== req.deviceId) {
      return res.status(403).json({ success: false, message: 'Device mismatch' });
    }

    const now = new Date();
    // Check 24-hr lockout
    if (device.secretCodeBlockedUntil && device.secretCodeBlockedUntil > now) {
      const remainingMs = device.secretCodeBlockedUntil.getTime() - now.getTime();
      const remainingHours = Math.ceil(remainingMs / (1000 * 60 * 60));
      return res.json({
        success: false,
        allowed: false,
        isBlocked: true,
        blockedUntil: device.secretCodeBlockedUntil,
        message: `Maximum attempts limit reached. You are blocked for ${remainingHours} hour(s). Try again later.`,
      });
    }

    const options = await ConfigService.getMergedOptions();
    const maxAttempts = Number(options.childDeviceSecretCodeMaxAttempt) > 0 ? Number(options.childDeviceSecretCodeMaxAttempt) : 5;

    const trimmedInput = String(secretCode).trim();
    const decryptedExpected = decryptDeterministic(device.secretCode || '', device.deviceId) || (device.secretCode || '');
    const safePinMatch = (() => {
      if (trimmedInput.length === 0 || decryptedExpected.length === 0) return false;
      const a = Buffer.from(trimmedInput, 'utf8');
      const b = Buffer.from(decryptedExpected, 'utf8');
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    })();
    const isMatch = safePinMatch
      || (device.secretCode && device.secretCode.startsWith('scrypt:') && await verifySecretAsync(trimmedInput, device.secretCode));

    if (isMatch) {
      await Device.updateOne(
        { _id: device._id },
        { $set: { failedSecretCodeAttempts: 0, secretCodeBlockedUntil: null } }
      );
      return res.json({
        success: true,
        allowed: true,
        message: 'Secret Code verified successfully.',
      });
    } else {
      const incDoc = await Device.findOneAndUpdate(
        { _id: device._id },
        { $inc: { failedSecretCodeAttempts: 1 } },
        { new: true }
      );
      const newAttempts = incDoc?.failedSecretCodeAttempts || ((device.failedSecretCodeAttempts || 0) + 1);

      if (newAttempts >= maxAttempts) {
        const blockedUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        await Device.updateOne({ _id: device._id }, { $set: { secretCodeBlockedUntil: blockedUntil } });
        return res.json({
          success: false,
          allowed: false,
          isBlocked: true,
          blockedUntil,
          message: 'Maximum attempts limit reached. You are blocked for 24 hours.',
        });
      } else {
        const remaining = maxAttempts - newAttempts;
        return res.json({
          success: false,
          allowed: false,
          isBlocked: false,
          remainingAttempts: remaining,
          message: `Incorrect Secret Code. ${remaining} attempt(s) remaining before 24-hour lockout.`,
        });
      }
    }
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};



/**
 * Report App Removed / Uninstalled (Called by Child App on admin deactivation)
 */

/**
 * Multi-tenant data privacy safeguard:
 * When a child device is re-paired to a DIFFERENT parent account,
 * old parent's historical data must stay private to the old parent (never leaked to new parent, never deleted).
 * The new parent starts with a clean slate for this device.
 */
export const archiveDeviceDataForPreviousParent = async (deviceId: string, previousParentUserId: string) => {
  try {
    const archDeviceId = `arch_${previousParentUserId}_${deviceId}`;
    const filter = { deviceId };
    const update = { $set: { deviceId: archDeviceId, archivedParentUserId: previousParentUserId } };

    const modelsToArchive = [
      require('../models/CallLog').CallLog,
      require('../models/CallRecording').CallRecording,
      require('../models/ChatMessage').ChatMessage,
      require('../models/ChildMessage').ChildMessage,
      require('../models/ChildNotification').ChildNotification,
      require('../models/Contact').Contact,
      require('../models/DrivingTrip').DrivingTrip,
      require('../models/KeyboardLog').KeyboardLog,
      require('../models/LocationLog').LocationLog,
      require('../models/MediaCapture').MediaCapture,
      require('../models/Recording').Recording,
      require('../models/AppUsage').AppUsage,
      require('../models/BrowserHistory').BrowserHistory,
      require('../models/YouTubeHistory').YouTubeHistory,
      require('../models/YouTubeSession').YouTubeSession,
      require('../models/WifiLog').WifiLog,
      require('../models/InternetLog').InternetLog,
      require('../models/AppSession').AppSession,
    ];

    await Promise.allSettled(
      modelsToArchive.map((model) => {
        if (model && typeof model.updateMany === 'function') {
          return model.updateMany(filter, update);
        }
        return Promise.resolve();
      })
    );
    console.log(`[DATA-ISOLATION] Archived historical records of device hash=${hashId(deviceId)} for previous parent hash=${hashId(previousParentUserId)}.`);
  } catch (err: any) {
    console.error(`[DATA-ISOLATION-ERROR] Failed archiving data for previous parent hash=${hashId(previousParentUserId)}:`, err?.message);
  }
};

/**
 * Confirm device app removal and send localized FCM push and socket notifications
 */
export const confirmDeviceAppRemoved = async (targetDeviceId: string, reason: string = 'CONFIRMED_UNINSTALL') => {
  try {
    const stalePastDate = new Date(Date.now() - 600 * 1000); // 10 minutes in past -> guaranteed offline

    // Check if device exists
    const dev = await Device.findOne({
      $or: [{ deviceId: targetDeviceId }, { pairingCode: targetDeviceId }],
    });
    if (!dev) return null;

    // Never mark a device as "App Removed" if initial permission setup was never completed
    if (dev.isSetupComplete !== true) {
      return null;
    }

    // If device is ALREADY confirmed removed, return it without duplicate FCM blast
    if (dev.appRemoved === true) {
      return dev;
    }

    const now = new Date();
    const activeDevice = await Device.findOneAndUpdate(
      { _id: dev._id },
      {
        $set: {
          appRemoved: true,
          appRemovedAt: now,
          appRemovedNotifiedAt: now,
          adminDisabledPendingRemoval: false,
          criticalPermissionsOff: false,
          criticalPermissionsOffAt: null,
          criticalPermissionsNotifiedAt: null,
          isOnline: false,
          lastSeenAt: stalePastDate,
        },
      },
      { new: true }
    );

    if (!activeDevice) return null;

    // Send localized FCM push notification
    if (activeDevice.parentUserId) {
      const parentTopic = `parent_${activeDevice.parentUserId}`;
      try {
        const parentUser = await User.findById(activeDevice.parentUserId).select('languageCode timezone timeZone').lean();
        const lang = parentUser?.languageCode || activeDevice.languageCode || 'en';
        const parentTz = (parentUser as any)?.timezone || (parentUser as any)?.timeZone || 'Asia/Kolkata';

        // Check if multiple devices of this parent are appRemoved
        const allRemoved = await Device.find({
          parentUserId: activeDevice.parentUserId,
          appRemoved: true,
          isPaired: { $ne: false },
        }).lean();

        const devPayloadList = allRemoved.map((d) => {
          const rTime = d.appRemovedAt ? new Date(d.appRemovedAt) : new Date();
          const tText = formatRelativeDateTimeForNotification(rTime, lang, parentTz);
          return {
            deviceId: String(d.deviceId),
            deviceName: d.deviceName || 'Child Device',
            appRemovedAt: rTime.toISOString(),
            timeText: tText,
          };
        });

        if (allRemoved.length <= 1) {
          const devName = activeDevice.deviceName || 'Child Device';
          const removedTime = activeDevice.appRemovedAt || new Date();
          const timeText = formatRelativeDateTimeForNotification(removedTime, lang, parentTz);
          await sendLocalizedFcmTopicNotification(
            parentTopic,
            'DEVICE_APP_REMOVED',
            {
              deviceName: devName,
              timeText,
              timeInfo: timeText ? ` (${timeText})` : '',
            },
            lang,
            {
              type: 'APP_REMOVED',
              deviceId: activeDevice.deviceId,
              deviceName: devName,
              appRemovedAt: removedTime.toISOString(),
              timeText,
              deviceCount: '1',
              devices: JSON.stringify(devPayloadList),
              timezone: parentTz,
            }
          );
        } else {
          const deviceList = devPayloadList.map((d) => `${d.deviceName} (${d.timeText})`).join(', ');
          await sendLocalizedFcmTopicNotification(
            parentTopic,
            'DEVICE_APP_REMOVED_MULTI',
            {
              count: allRemoved.length,
              deviceList,
            },
            lang,
            {
              type: 'APP_REMOVED',
              deviceCount: String(allRemoved.length),
              devices: JSON.stringify(devPayloadList),
              timezone: parentTz,
            }
          );
          await Device.updateMany(
            { _id: { $in: allRemoved.map((d) => d._id) } },
            { $set: { appRemovedNotifiedAt: now } }
          );
        }
      } catch (e: any) {
        console.error('[CONFIRM-REMOVED] FCM topic notification error:', e.message);
      }
    }

    // Broadcast instant socket events to device and parent rooms
    try {
      const io = getSignalingIo();
      if (io) {
        const payload = {
          deviceId: activeDevice.deviceId,
          deviceName: activeDevice.deviceName,
          appRemoved: true,
          appRemovedAt: activeDevice.appRemovedAt,
          isOnline: false,
          isCriticalPermissionsOff: false,
          criticalPermissionsOff: false,
          lastSeenAt: stalePastDate.toISOString(),
        };
        const statusPayload = {
          deviceId: activeDevice.deviceId,
          isOnline: false,
          lastSeenAt: stalePastDate.toISOString(),
          appRemoved: true,
          isCriticalPermissionsOff: false,
        };

        io.to(activeDevice.deviceId).emit('device-app-removed', payload);
        io.to(activeDevice.deviceId).emit('device-status-changed', statusPayload);

        if (activeDevice.parentUserId) {
          const parentTopic = `parent_${activeDevice.parentUserId}`;
          const userTopic = `user_${activeDevice.parentUserId}`;
          io.to(parentTopic).emit('device-app-removed', payload);
          io.to(parentTopic).emit('device-status-changed', statusPayload);
          io.to(userTopic).emit('device-app-removed', payload);
          io.to(userTopic).emit('device-status-changed', statusPayload);
        }
      }
    } catch (_) {}

    console.log(`[APP-REMOVED] Confirmed removal for device hash=${hashId(activeDevice.deviceId)} (reason: ${reason})`);
    return activeDevice;
  } catch (err: any) {
    console.error('[CONFIRM-REMOVED-ERROR]', err?.message);
    return null;
  }
};

const lastFcmPresenceCheckMs = new Map<string, number>();

/**
 * Periodically verify devices where admin was disabled, pending removal, or silent >= 2 minutes:
 * - If child app is currently connected to socket, keep app installed (do not confirm removal).
 * - If child socket is disconnected and silent >= 60s (admin off) or >= 2m (general silent device),
 *   validate FCM token via dryRun (0 battery/data, 0 false positives) to catch quick uninstalls.
 * - If Device Admin is disabled and silent for >= 90s, confirm app removal.
 */
export const processPendingAppRemovals = async () => {
  await cacheService.withDistributedLock('pending_app_removals', 180_000, async () => {
    try {
      const now = Date.now();
    const twoMinutesAgo = new Date(now - 2 * 60 * 1000);

    if (lastFcmPresenceCheckMs.size > 10000) {
      lastFcmPresenceCheckMs.clear();
    }

    // Find paired devices that have completed initial setup and are not marked removed yet,
    // where admin/critical permissions are off OR device has been silent >= 2 minutes with an FCM token.
    // Use a Redis-persisted _id cursor to avoid re-scanning the same first 500 offline devices and starving others.
    const redisForCursor = getRedisClient();
    const CURSOR_KEY = 'pending_app_removals:cursor_id';
    let lastCursorId: string | null = null;
    if (redisForCursor && redisForCursor.status === 'ready') {
      lastCursorId = await redisForCursor.get(CURSOR_KEY).catch(() => null);
    }

    const baseQuery: any = {
      appRemoved: { $ne: true },
      isPaired: { $ne: false },
      isSetupComplete: true,
      $or: [
        { 'grantedPermissions.DEVICE_ADMIN': false },
        { adminDisabledPendingRemoval: true },
        { criticalPermissionsOff: true },
        { fcmUnregisteredAt: { $ne: null } },
        {
          fcmToken: { $exists: true, $nin: [null, ''] },
          lastSeenAt: { $lt: twoMinutesAgo },
        },
      ],
    };
    if (lastCursorId && /^[a-f\d]{24}$/i.test(lastCursorId)) {
      baseQuery._id = { $gt: lastCursorId };
    }

    const BATCH_LIMIT = 500;
    const candidates = await Device.find(baseQuery).sort({ _id: 1 }).limit(BATCH_LIMIT);

    if (redisForCursor && redisForCursor.status === 'ready') {
      if (candidates.length === BATCH_LIMIT) {
        const nextCursor = String(candidates[candidates.length - 1]._id);
        await redisForCursor.set(CURSOR_KEY, nextCursor, 'EX', 3600).catch(() => {});
      } else {
        await redisForCursor.del(CURSOR_KEY).catch(() => {});
      }
    }

    const processCandidate = async (dev: any) => {
      // If child device re-enabled Device Admin and Accessibility, clear stale warning flags
      if (dev.grantedPermissions?.DEVICE_ADMIN === true && dev.grantedPermissions?.ACCESSIBILITY === true) {
        if (dev.adminDisabledPendingRemoval || dev.criticalPermissionsOff) {
          await Device.updateOne(
            { _id: dev._id },
            {
              $set: {
                adminDisabledPendingRemoval: false,
                criticalPermissionsOff: false,
                criticalPermissionsOffAt: null,
                criticalPermissionsNotifiedAt: null,
              },
            }
          );
        }
      }

      // 1. Check if child is actively connected via signaling socket
      const isSocketLive = await isChildOnline(dev.deviceId, dev.pairingCode);
      if (isSocketLive) {
        lastFcmPresenceCheckMs.delete(dev.deviceId);
        if (dev.fcmUnregisteredAt) {
          await Device.updateOne({ _id: dev._id }, { $set: { fcmUnregisteredAt: null } }).catch(() => {});
        }
        return;
      }

      // 2. Check silence duration: how long has it been since last activity?
      const lastSeenMs = dev.lastSeenAt ? new Date(dev.lastSeenAt).getTime() : 0;
      const fcmUnregMs = dev.fcmUnregisteredAt ? new Date(dev.fcmUnregisteredAt).getTime() : 0;
      if (fcmUnregMs > 0 && lastSeenMs > fcmUnregMs) {
        await Device.updateOne({ _id: dev._id }, { $set: { fcmUnregisteredAt: null } }).catch(() => {});
      }
      const adminOffMs = dev.adminDisabledAt ? new Date(dev.adminDisabledAt).getTime() : 0;
      const silenceDurationSec = (now - lastSeenMs) / 1000;

      const isAdminDisabled = dev.grantedPermissions?.DEVICE_ADMIN === false || dev.adminDisabledPendingRemoval === true;

      // For normal silent devices (not admin-disabled), require >= 120s silence before FCM dryRun check
      if (!isAdminDisabled && silenceDurationSec < 120) {
        return;
      }
      // If active data arrived within the last 60 seconds, wait for next periodic scan
      if (silenceDurationSec < 60) {
        return;
      }

      // 3. Proactively validate FCM token against Google FCM registry.
      // If the app was uninstalled (even via quick Deactivate -> Yes), Google FCM returns
      // messaging/registration-token-not-registered. If phone is just off/offline, returns false.
      let fcmConfirmedInstalled = Boolean(dev.fcmToken);
      if (dev.fcmToken) {
        const redis = getRedisClient();
        const fcmCheckKey = `fcm:presence_check:${dev.deviceId}`;
        // 10M+ scalable exponential backoff: 2m -> 10m -> 30m -> 2h -> 6h
        const checkIntervalMs = isAdminDisabled
          ? 60_000
          : silenceDurationSec < 600
            ? 480_000     // 2m -> ~10m
            : silenceDurationSec < 1800
              ? 1_200_000 // ~10m -> ~30m
              : silenceDurationSec < 7200
                ? 5_400_000 // ~30m -> ~2h
                : 21_600_000; // >=2h -> every 6h

        let shouldRunFcmCheck = false;
        if (redis && redis.status === 'ready') {
          const setOk = await redis.set(fcmCheckKey, '1', 'PX', checkIntervalMs, 'NX').catch(() => null);
          shouldRunFcmCheck = setOk === 'OK';
        } else {
          const lastChecked = lastFcmPresenceCheckMs.get(dev.deviceId) || 0;
          shouldRunFcmCheck = now - lastChecked >= checkIntervalMs;
          if (shouldRunFcmCheck) lastFcmPresenceCheckMs.set(dev.deviceId, now);
        }

        if (shouldRunFcmCheck) {
          try {
            const rawFcmToken = decryptText(dev.fcmToken, dev.deviceId);
            if (!rawFcmToken || rawFcmToken.trim().length < 20) {
              fcmConfirmedInstalled = false;
              await Device.updateOne({ _id: dev._id }, { $unset: { fcmToken: 1 } }).catch(() => {});
            } else {
              const isFcmUnregistered = await validateFcmTokenUnregistered(rawFcmToken, dev.deviceId);
              if (isFcmUnregistered) {
                fcmConfirmedInstalled = false;
                if (isAdminDisabled || dev.grantedPermissions?.DEVICE_ADMIN !== true) {
                  console.log(`[VERIFY-REMOVAL] Device ${hashId(dev.deviceId)} confirmed UNINSTALLED via FCM token registry check.`);
                  await confirmDeviceAppRemoved(dev.deviceId, 'FCM_UNREGISTERED');
                  return;
                } else {
                  console.log(`[VERIFY-REMOVAL-SKIP] Device ${hashId(dev.deviceId)} has DEVICE_ADMIN=true; cleared stale FCM token without marking appRemoved.`);
                }
              }
            }
          } catch (_) {}
        }
      }

      // 4. Fallback ONLY when no valid FCM token exists to prove the app is still installed:
      // if DEVICE_ADMIN is false (or adminDisabledPendingRemoval is true),
      // socket is disconnected, and zero activity for >= 90 seconds -> confirm removal.
      const adminDisabledDurationSec = adminOffMs > 0 ? (now - adminOffMs) / 1000 : silenceDurationSec;
      if (
        !fcmConfirmedInstalled &&
        isAdminDisabled &&
        (silenceDurationSec >= 90 || adminDisabledDurationSec >= 90)
      ) {
        console.log(
          `[VERIFY-REMOVAL] Device hash=${hashId(dev.deviceId)} confirmed UNINSTALLED (Device Admin disabled, no valid FCM token, silent for ${Math.round(silenceDurationSec)}s).`
        );
        await confirmDeviceAppRemoved(dev.deviceId, 'ADMIN_DISABLED_UNINSTALLED');
        return;
      }

      // Keep DEVICE_ADMIN=true devices strictly offline/silent even if FCM token was stale/rotated;
      // Android blocks uninstall while Device Admin is active. Only clear stale fcmUnregisteredAt if needed.
      if (fcmUnregMs > 0 && dev.grantedPermissions?.DEVICE_ADMIN === true && !isAdminDisabled) {
        await Device.updateOne({ _id: dev._id }, { $set: { fcmUnregisteredAt: null } }).catch(() => {});
      }
    };

    const CONCURRENCY = 25;
    for (let i = 0; i < candidates.length; i += CONCURRENCY) {
      await Promise.allSettled(candidates.slice(i, i + CONCURRENCY).map(processCandidate));
    }
    } catch (err: any) {
      console.error('[PROCESS-PENDING-REMOVALS-ERROR]', err?.message);
    }
  });
};

export const reportAppRemoved = async (req: any, res: Response) => {
  try {
    const { deviceId } = req.params;
    const bodyDeviceId = req.body?.deviceId;
    const targetDeviceId = deviceId || bodyDeviceId;
    const reason = req.body?.reason || 'MANUAL';

    if (!targetDeviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }

    // Accurate Detection Rule:
    // If reason is ADMIN_DISABLED: The child only deactivated Device Admin in Android Settings.
    // The app is STILL INSTALLED. Do NOT mark appRemoved immediately!
    // Instead:
    // 1. Mark DEVICE_ADMIN permission as false.
    // 2. Mark criticalPermissionsOff = true, criticalPermissionsOffAt = now.
    // 3. Mark adminDisabledPendingRemoval = true, adminDisabledAt = now.
    // 4. Broadcast live status so parent sees "Critical Permission Off (Device Admin is OFF)" immediately.
    // 5. Verification job will confirm actual uninstallation after 60-90 seconds if heartbeats and socket stop.
    if (reason === 'ADMIN_DISABLED') {
      const now = new Date();
      const existingPermDev = await Device.findOne(
        { $or: [{ deviceId: targetDeviceId }, { pairingCode: targetDeviceId }] },
        { criticalPermissionsOffAt: 1 }
      ).lean();
      const updatedDevice = await Device.findOneAndUpdate(
        { $or: [{ deviceId: targetDeviceId }, { pairingCode: targetDeviceId }] },
        {
          $set: {
            'grantedPermissions.DEVICE_ADMIN': false,
            adminDisabledAt: now,
            adminDisabledPendingRemoval: true,
            criticalPermissionsOff: true,
            criticalPermissionsOffAt: existingPermDev?.criticalPermissionsOffAt || now,
          },
        },
        { new: true }
      );

      if (!updatedDevice) {
        return res.status(404).json({ success: false, message: 'Device not found' });
      }

      // Broadcast instant socket event for critical permission update
      try {
        const io = getSignalingIo();
        if (io) {
          const enriched = enrichDeviceWithOnlineStatus(updatedDevice.toObject());
          const statusPayload = {
            deviceId: updatedDevice.deviceId,
            isOnline: enriched.isOnline,
            batteryLevel: updatedDevice.batteryLevel,
            isCharging: updatedDevice.isCharging,
            isAppHidden: updatedDevice.isAppHidden,
            appRemoved: false,
            grantedPermissions: updatedDevice.grantedPermissions,
            isCriticalPermissionsOff: true,
            criticalPermissionsOffAt: updatedDevice.criticalPermissionsOffAt,
            disabledPermissionsCount: enriched.disabledPermissionsCount,
            disabledPermissionsList: enriched.disabledPermissionsList,
            lastSeen: enriched.lastSeen,
            lastSeenAt: enriched.lastSeenAt,
          };
          io.to(updatedDevice.deviceId).emit('device-status-changed', statusPayload);
          if (updatedDevice.parentUserId) {
            io.to(`parent_${updatedDevice.parentUserId}`).emit('device-status-changed', statusPayload);
            io.to(`user_${updatedDevice.parentUserId}`).emit('device-status-changed', statusPayload);
          }
        }
      } catch (_) {}

      // Schedule proactive removal verification check in 65 seconds
      setTimeout(() => {
        processPendingAppRemovals().catch((err: any) =>
          console.error('[PROACTIVE-REMOVAL-VERIFY-ERROR]', err?.message)
        );
      }, 65000).unref();

      console.log(`[ADMIN-DISABLED] Deactivated Device Admin for hash=${hashId(updatedDevice.deviceId)}. Flagged criticalPermissionsOff. Awaiting removal verification.`);
      return res.json({
        success: true,
        message: 'Device admin deactivation recorded. Pending removal verification.',
        appRemoved: false,
        isCriticalPermissionsOff: true,
      });
    }

    // Explicit uninstall / manual removal confirmed
    const activeDevice = await confirmDeviceAppRemoved(targetDeviceId, reason);
    if (!activeDevice) {
      return res.status(404).json({ success: false, message: 'Device not found' });
    }

    return res.json({
      success: true,
      message: 'App removal recorded successfully',
      appRemoved: true,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
