import { hashId } from '../utils/privacy';
import { encryptText, decryptText, encryptDeterministic, decryptDeterministic, computeBlindIndex } from '../utils/crypto.utils';
import mongoose from 'mongoose';
import { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import AppIconCache from '../models/AppIconCache';
import { BrowserHistory } from '../models/BrowserHistory';
import { YouTubeHistory } from '../models/YouTubeHistory';
import { YouTubeSession } from '../models/YouTubeSession';
import { CallLog } from '../models/CallLog';
import { CallRecording } from '../models/CallRecording';
import { MediaCapture } from '../models/MediaCapture';
import { AppUsage } from '../models/AppUsage';
import { AppSession } from '../models/AppSession';
import { AppBlockRule } from '../models/AppBlockRule';
import { AppLimit } from '../models/AppLimit';
import { Contact } from '../models/Contact';
import { ChildNotification } from '../models/ChildNotification';
import { LocationLog } from '../models/LocationLog';
import { DrivingTrip } from '../models/DrivingTrip';
import { KeyboardLog } from '../models/KeyboardLog';
import { ChatMessage } from '../models/ChatMessage';
import { Device, enrichDeviceWithOnlineStatus } from '../models/Device';
import { getSignalingIo } from '../signaling/webrtc.signaling';
import { shouldSendAlertShared } from './device.controller';
import { uploadMediaToR2, uploadDirectBuffer, generatePresignedPutUrl, generatePresignedGetUrl, headObjectSizeR2, bulkDeleteMediaFromR2, R2UploadError, isR2Configured } from '../services/r2.service';
import { recordR2Failure } from '../services/r2Alert.service';

const sendStorageOrServerError = (res: Response, error: any) => {
  if (error instanceof R2UploadError || error?.statusCode === 503) {
    return res.status(503).json({
      success: false,
      retryable: true,
      code: 'STORAGE_UNAVAILABLE',
      message: error?.message || 'Media storage temporarily unavailable. Please retry.',
    });
  }
  return res.status(500).json({ success: false, message: error?.message || 'Internal server error' });
};
import { config } from '../config/env';
import { enqueueIngestJob } from '../queues/ingest.queue';
import { sendFcmTopicNotification, sendLocalizedFcmTopicNotification, sendFcmDirectNotification } from '../services/fcm.service';
import { User } from '../models/User';
import { formatRelativeDateTimeForNotification } from '../config/notificationTemplates';
import { isIgnoredSystemPackage } from './parent.controller';
import { getDateStringInTimeZone, parseNaiveDateInTimeZone } from '../utils/date.utils';
import { StorageAccountingService } from '../services/StorageAccountingService';
import { Subscription } from '../models/Subscription';
import { ConfigService } from '../services/ConfigService';
import { cacheService } from '../services/cache.service';

export const checkQuotaBlocked = async (deviceId: string): Promise<boolean> => {
  try {
    const parentCacheKey = `quota:parent:${deviceId}`;
    let parentUserId: string | null = await cacheService.get<string>(parentCacheKey).catch(() => null);
    if (!parentUserId) {
      parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);
      if (parentUserId) {
        await cacheService.set(parentCacheKey, parentUserId, 60).catch(() => {});
      }
    }

    if (!parentUserId) return false;
    const subCacheKey = `quota:sub:${parentUserId}`;
    let sub: any = await cacheService.get<any>(subCacheKey).catch(() => null);
    if (!sub) {
      const dbSub = await Subscription.findOne({ parentUserId }).lean();
      sub = dbSub || { __missing: true };
      await cacheService.set(subCacheKey, sub, 30).catch(() => {});
    }
    if (sub.__missing) sub = null;
    // Block uploads if no subscription, expired, or in grace period (grace is local only)
    if (!sub || (sub.status !== 'active' && sub.status !== 'trial')) return true;
    const now = new Date();
    const expireAtMs = sub.expireAt ? new Date(sub.expireAt).getTime() : 0;
    if (expireAtMs > 0 && expireAtMs <= now.getTime()) {
      if (sub.queuedPlan && sub.queuedPlan.planSnapshot) {
        // Queued advance plan will be activated
      } else {
        return true;
      }
    }
    const allowedBytes = (sub.planSnapshot?.storageBytes || 10737418240) + (sub.addonStorageBytes || 0);
    const usage = await StorageAccountingService.getStorageUsage(parentUserId);
    return (usage?.totalBytes || 0) >= allowedBytes;
  } catch {
    return false;
  }
};

// "1h 5m" / "45m" / "30s"
const formatDurationShortIngest = (totalSeconds: number): string => {
  const sec = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${sec}s`;
};

export const getLocalDateString = (d?: any, timeZone?: string): string => {
  return getDateStringInTimeZone(d ?? new Date(), timeZone);
};

/**
 * Returns true if an item falls within a previously cleared day cutoff (skipping stale re-ingest
 * while allowing new activity recorded AFTER the parent clicked Delete Day).
 */
const shouldSkipClearedDateItem = (
  itemTime: Date,
  clearedDatesSet: Set<string>,
  dateCutoffs?: Record<string, number>
): boolean => {
  const itemDateStr = getLocalDateString(itemTime);
  const cutoff = dateCutoffs?.[itemDateStr];
  if (cutoff && itemTime.getTime() <= Number(cutoff)) {
    return true;
  }
  return !cutoff && clearedDatesSet.has(itemDateStr);
};

const resolveChildTimeZone = async (deviceId?: string): Promise<string | undefined> => {
  if (!deviceId) return undefined;
  const dev = await Device.findOne({ deviceId }).select('timeZone timezone').lean();
  return (dev as any)?.timeZone || (dev as any)?.timezone;
};

/**
 * Update Heartbeat & Online Status from Child Device
 */
export const updateHeartbeat = async (req: Request, res: Response) => {
  try {
    const { deviceId, batteryLevel, isCharging, isLocationEnabled, locationEnabled, appVersionCode, appVersionName, grantedPermissions, isAppHidden, timeZone, timezone, fcmToken } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    const mongoSet: any = {
      batteryLevel: batteryLevel ?? 100,
      isCharging: isCharging ?? false,
      isOnline: true,
      lastSeenAt: new Date(),
    };
    if (typeof fcmToken === 'string' && fcmToken.trim().length > 10) {
      mongoSet.fcmToken = encryptText(fcmToken.trim(), deviceId);
    }

    if (typeof isAppHidden !== 'undefined') {
      mongoSet.isAppHidden = Boolean(isAppHidden);
    } else if (grantedPermissions && typeof (grantedPermissions as any).isAppHidden !== 'undefined') {
      mongoSet.isAppHidden = Boolean((grantedPermissions as any).isAppHidden);
    } else if (grantedPermissions && typeof (grantedPermissions as any).HIDE_APP !== 'undefined') {
      mongoSet.isAppHidden = Boolean((grantedPermissions as any).HIDE_APP);
    }

    const isObjId = mongoose.isValidObjectId(deviceId);
    const existing = await Device.findOne(
      { $or: [{ deviceId }, ...(isObjId ? [{ _id: deviceId }] : [])] },
      { appRemoved: 1, isPaired: 1, isLocationEnabled: 1, locationEnabled: 1, locationDisabledAt: 1, locationDisabledNotifiedAt: 1, criticalPermissionsOff: 1, criticalPermissionsOffAt: 1, grantedPermissions: 1, parentUserId: 1, name: 1, deviceName: 1, model: 1 }
    );

    let isLocationTurningOff = false;
    if (typeof isLocationEnabled !== 'undefined' || typeof locationEnabled !== 'undefined') {
      const locVal = Boolean(typeof isLocationEnabled !== 'undefined' ? isLocationEnabled : locationEnabled);
      mongoSet.isLocationEnabled = locVal;
      mongoSet.locationEnabled = locVal;

      if (!locVal) {
        if (!existing || existing.isLocationEnabled !== false) {
          isLocationTurningOff = true;
        }
        if (!existing?.locationDisabledAt) {
          mongoSet.locationDisabledAt = new Date();
        }
      } else {
        mongoSet.locationDisabledAt = null;
        mongoSet.locationDisabledNotifiedAt = null;
      }
    }

    if (typeof appVersionCode !== 'undefined') {
      mongoSet.appVersionCode = Number(appVersionCode) || 0;
    }
    if (typeof appVersionName !== 'undefined') {
      mongoSet.appVersionName = String(appVersionName).trim();
    }
    if (grantedPermissions && typeof grantedPermissions === 'object') {
      mongoSet.grantedPermissions = grantedPermissions;
      const accOff = (grantedPermissions as any).ACCESSIBILITY === false;
      const admOff = (grantedPermissions as any).DEVICE_ADMIN === false;
      if (accOff || admOff) {
        mongoSet.criticalPermissionsOff = true;
        if (!existing?.criticalPermissionsOffAt) {
          mongoSet.criticalPermissionsOffAt = new Date();
        }
      } else if (
        (grantedPermissions as any).ACCESSIBILITY === true &&
        (grantedPermissions as any).DEVICE_ADMIN === true
      ) {
        mongoSet.criticalPermissionsOff = false;
        mongoSet.criticalPermissionsOffAt = null;
        mongoSet.criticalPermissionsNotifiedAt = null;
      }
    }
    const rawTz = (timeZone || timezone || req.headers['x-timezone'] || '').toString().trim();
    if (rawTz) {
      mongoSet.timeZone = rawTz;
      mongoSet.timezone = rawTz;
    }

    // AUTO-RESTORE: If the device was previously marked appRemoved, but is now sending a valid authenticated
    // heartbeat, the app is clearly STILL INSTALLED & RUNNING on the child's phone!
    // Restore monitoring automatically so the parent app instantly recovers without needing manual re-pairing.
    if (existing && (existing.appRemoved === true || (existing as any).adminDisabledPendingRemoval === true)) {
      console.log(`[HEARTBEAT-AUTO-RESTORE] Device ${deviceId} sent authenticated heartbeat while marked appRemoved or adminDisabledPendingRemoval. Auto-restoring device monitoring!`);
      mongoSet.appRemoved = false;
      mongoSet.appRemovedAt = null;
      mongoSet.appRemovedNotifiedAt = null;
      mongoSet.adminDisabledPendingRemoval = false;
      mongoSet.adminDisabledAt = null;
    }

    const device = await Device.findOneAndUpdate(
      { $or: [{ deviceId }, ...(isObjId ? [{ _id: deviceId }] : [])] },
      { $set: mongoSet },
      { new: true }
    );

    if (!device) {
      return res.status(404).json({ success: false, isPaired: false, unpaired: true, command: 'UNPAIR', message: 'Device not found' });
    }

    if (device.isPaired === false) {
      return res.json({ success: false, isPaired: false, unpaired: true, command: 'UNPAIR', message: 'Device is unpaired' });
    }

    const parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);

    // Live Push Status & Permissions (match Flutter parity, minimal, idempotent, no-PII)
    try {
      const io = getSignalingIo();
      if (io && device) {
        const enriched = enrichDeviceWithOnlineStatus(typeof (device as any).toObject === 'function' ? (device as any).toObject() : device);
        const statusPayload = {
          deviceId: device.deviceId,
          isOnline: enriched.isOnline,
          batteryLevel: device.batteryLevel,
          isCharging: device.isCharging,
          isAppHidden: device.isAppHidden,
          appRemoved: enriched.appRemoved,
          grantedPermissions: device.grantedPermissions,
          isCriticalPermissionsOff: enriched.isCriticalPermissionsOff,
          disabledPermissionsCount: enriched.disabledPermissionsCount,
          disabledPermissionsList: enriched.disabledPermissionsList,
          lastSeen: enriched.lastSeen,
          lastSeenAt: enriched.lastSeenAt,
          isLocationEnabled: enriched.isLocationEnabled ?? device.isLocationEnabled ?? true,
          locationEnabled: enriched.isLocationEnabled ?? device.isLocationEnabled ?? true,
          locationDisabledAt: device.locationDisabledAt || null,
        };
        io.to(device.deviceId).emit('device-status-changed', statusPayload);
        if (parentUserId) {
          io.to(`parent_${parentUserId}`).emit('device-status-changed', statusPayload);
          io.to(`user_${parentUserId}`).emit('device-status-changed', statusPayload);
          io.to(`parent_${parentUserId}`).emit('device_protection_updated', {
            deviceId: device.deviceId,
            id: device.deviceId,
            isAppHidden: device.isAppHidden,
          });
          io.to(`user_${parentUserId}`).emit('device_protection_updated', {
            deviceId: device.deviceId,
            id: device.deviceId,
            isAppHidden: device.isAppHidden,
          });
        }
      }
    } catch (_) {}

    // Send push notification to parent when location is turned off (atomic lock prevents duplicate notifications)
    if (device.isLocationEnabled === false && !device.locationDisabledNotifiedAt && parentUserId) {
      const claimedLocOff = await Device.findOneAndUpdate(
        {
          _id: device._id,
          isLocationEnabled: false,
          $or: [
            { locationDisabledNotifiedAt: null },
            { locationDisabledNotifiedAt: { $exists: false } },
          ],
        },
        { $set: { locationDisabledNotifiedAt: new Date() } },
        { new: true }
      );
      if (claimedLocOff) {
        try {
          const parentUser = await User.findById(parentUserId);
          const parentFcm = parentUser?.fcmToken;
          const parentTopic = `parent_${parentUserId}`;
          const lang = parentUser?.languageCode || 'en';
          const parentTz = (parentUser as any)?.timezone || (parentUser as any)?.timeZone || 'Asia/Kolkata';

          const allLocOff = await Device.find({
            parentUserId,
            isLocationEnabled: false,
            appRemoved: { $ne: true },
            isPaired: { $ne: false },
          }).lean();

          const devPayloadList = allLocOff.map((d) => {
            const offTime = d.locationDisabledAt ? new Date(d.locationDisabledAt) : new Date();
            const tText = formatRelativeDateTimeForNotification(offTime, lang, parentTz);
            return {
              deviceId: String(d.deviceId),
              deviceName: d.deviceName || 'Child Device',
              locationDisabledAt: offTime.toISOString(),
              timeText: tText,
            };
          });

          if (allLocOff.length <= 1) {
            const devName = device.deviceName || (device as any).name || device.model || 'Child Device';
            const timeText = formatRelativeDateTimeForNotification(device.locationDisabledAt || new Date(), lang, parentTz);
            await sendLocalizedFcmTopicNotification(
              parentTopic,
              'DEVICE_LOCATION_OFF',
              {
                deviceName: devName,
                timeText,
                timeInfo: timeText ? ` (${timeText})` : '',
              },
              lang,
              {
                type: 'LOCATION_DISABLED',
                deviceId: String(device.deviceId || device._id),
                deviceName: devName,
                timestamp: Date.now().toString(),
                locationDisabledAt: (device.locationDisabledAt || new Date()).toISOString(),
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
              'DEVICE_LOCATION_OFF_MULTI',
              {
                count: allLocOff.length,
                deviceList,
              },
              lang,
              {
                type: 'LOCATION_DISABLED',
                deviceCount: String(allLocOff.length),
                devices: JSON.stringify(devPayloadList),
                timezone: parentTz,
              }
            );
          }
        } catch (fcmErr: any) {
          console.warn('[FCM-LOCATION-OFF-WARN]', fcmErr?.message);
        }
      }
    }
    let uploadBlocked = false;
    let isExpired = false;
    let isGrace = false;
    let subState: 'active' | 'grace' | 'expired' = 'active';
    let expiryAtStr: string | null = null;
    let graceEndsAtStr: string | null = null;
    let hasQueuedPlan = false;
    let isAllowSocialAppChatHistory = false;

    if (parentUserId) {
      const sub = await Subscription.findOne({ parentUserId });
      if (sub) {
        expiryAtStr = sub.expireAt ? sub.expireAt.toISOString() : null;
        graceEndsAtStr = sub.graceEndsAt ? sub.graceEndsAt.toISOString() : null;
        hasQueuedPlan = Boolean(sub.queuedPlan && sub.queuedPlan.planSnapshot);

        if (sub.status === 'expired') {
          subState = 'expired';
          isExpired = true;
          uploadBlocked = true;
        } else if (sub.status === 'grace') {
          subState = 'grace';
          isGrace = true;
          uploadBlocked = true; // Grace period: keep data local only, do not upload to server until renewed
        } else if (sub.status !== 'active' && sub.status !== 'trial') {
          subState = 'expired';
          isExpired = true;
          uploadBlocked = true;
        } else {
          subState = 'active';
          isAllowSocialAppChatHistory = sub.planSnapshot?.isAllowSocialAppChatHistory === true;
          const usage = await StorageAccountingService.getStorageUsage(parentUserId);
          const allowed = (sub.planSnapshot?.storageBytes || 10737418240) + (sub.addonStorageBytes || 0);
          if ((usage?.totalBytes || 0) >= allowed) {
            uploadBlocked = true;
          }
        }
      } else {
        // No subscription found
        subState = 'expired';
        isExpired = true;
        uploadBlocked = true;
      }
    }

    const options = await ConfigService.getMergedOptions();

    return res.json({
      success: true,
      isPaired: true,
      unpaired: false,
      message: 'Heartbeat updated.',
      subState,
      uploadBlocked,
      isExpired,
      isGrace,
      expiryAt: expiryAtStr,
      graceEndsAt: graceEndsAtStr,
      hasQueuedPlan,
      isAllowSocialAppChatHistory,
      allowDeveloperModeOnChildApp: Boolean(options.allowDeveloperModeOnChildApp),
      restrictions: {
        youtubeBlocked: device.youtubeBlocked ?? false,
        youtubeShortsBlocked: device.youtubeShortsBlocked ?? false,
        youtubeBlockSchedule: device.youtubeBlockSchedule,
        youtubeShortsBlockSchedule: device.youtubeShortsBlockSchedule,
        youtubeRestrictedMode: device.youtubeRestrictedMode ?? false,
        youtubeBlockedKeywords: (device.youtubeBlockedKeywords || []).map((k: string) => decryptDeterministic(k, device.deviceId) || k),
        monitoredKeywords: (device.monitoredKeywords || []).map((k: string) => decryptDeterministic(k, device.deviceId) || k),
        preventNotificationDisable: device.preventNotificationDisable ?? false,
        preventLocationDisable: device.preventLocationDisable ?? true,
        isLocationEnabled: device.isLocationEnabled ?? device.locationEnabled ?? true,
        locationEnabled: device.isLocationEnabled ?? device.locationEnabled ?? true,
        notifyOnBlockedUrlAttempt: device.notifyOnBlockedUrlAttempt ?? true,
        browserRestrictionMode: device.browserRestrictionMode || device.browserRestrictionsMode || 'unrestricted',
        browserRestrictionsMode: device.browserRestrictionsMode || device.browserRestrictionMode || 'unrestricted',
        browserBlacklist: (device.browserBlacklist || []).map((b: string) => decryptDeterministic(b, device.deviceId) || b),
        browserWhitelist: (device.browserWhitelist || []).map((w: string) => decryptDeterministic(w, device.deviceId) || w),
        browserBlockedCategories: device.browserBlockedCategories || [],
        blockedApps: device.blockedApps || [],
        blockedPhoneNumbers: (device.blockedPhoneNumbers || []).map((p: string) => decryptDeterministic(p, device.deviceId) || p),
        blockedOutgoingPhoneNumbers: (device.blockedOutgoingPhoneNumbers || []).map((p: string) => decryptDeterministic(p, device.deviceId) || p),
        allowDeveloperModeOnChildApp: Boolean(options.allowDeveloperModeOnChildApp),
        secretCode: (() => {
          const plain = device.secretCode ? (decryptDeterministic(device.secretCode, device.deviceId) || device.secretCode) : '';
          return plain.startsWith('scrypt:') ? '' : plain;
        })(),
        secureOurChildApp: device.secureOurChildApp ?? true,
        childDeviceSecretCodeMaxAttempt: options.childDeviceSecretCodeMaxAttempt ? Number(options.childDeviceSecretCodeMaxAttempt) : 5,
        subState,
        uploadBlocked,
        isExpired,
        isGrace,
        isAllowSocialAppChatHistory,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Batch Upload Browser History Logs
 */
export const ingestBrowserHistory = async (req: Request, res: Response) => {
  try {
    const rawLogsRaw = req.body.logs || req.body.events || (Array.isArray(req.body) ? req.body : []);
    const topDeviceId = req.body.deviceId;
    if (!Array.isArray(rawLogsRaw)) {
      return res.status(400).json({ success: false, message: 'Invalid payload format' });
    }
    const rawLogs = rawLogsRaw.slice(0, 500);

    const targetDeviceId = topDeviceId || (Array.isArray(rawLogs) && rawLogs.length > 0 ? rawLogs[0]?.deviceId : null);
    if (!targetDeviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }
    if (await checkQuotaBlocked(targetDeviceId)) {
      return res.status(403).json({ success: false, code: 'SUBSCRIPTION_INACTIVE', message: 'Subscription inactive or storage full. Upload rejected.' });
    }

    const device = topDeviceId ? await Device.findOne({ deviceId: topDeviceId }) : null;
    const lastClearedTime = device?.lastBrowserClearedAt ? new Date(device.lastBrowserClearedAt).getTime() : 0;
    const clearedDatesSet = new Set(device?.clearedBrowserDates || []);

    const sessionDocs: any[] = [];
    const plainDocs: any[] = [];

    for (const item of rawLogs) {
      const deviceId = item.deviceId || topDeviceId;
      if (!deviceId || !item.url) continue;

      const itemTime = item.timestamp ? new Date(item.timestamp) : new Date();
      if (lastClearedTime > 0 && itemTime.getTime() <= lastClearedTime) continue;
      if (shouldSkipClearedDateItem(itemTime, clearedDatesSet, (device as any)?.clearedBrowserDateCutoffs)) continue;

      const domainVal = String(item.domain || item.url || '').toLowerCase();
      const docData: any = {
        deviceId,
        url: encryptText(String(item.url), deviceId),
        domain: encryptDeterministic(domainVal, deviceId),
        title: item.title ? encryptText(String(item.title), deviceId) : '',
        browserPackage: item.browserPackage || 'browser',
        browserName: item.browserName || 'Browser',
        blocked: item.blocked || false,
        blockReason: item.blockReason,
        timestamp: itemTime,
      };

      if (item.sessionId) {
        docData.sessionId = item.sessionId;
        if (item.startTime) docData.startTime = new Date(item.startTime);
        if (item.endTime !== undefined) docData.endTime = item.endTime ? new Date(item.endTime) : null;
        if (typeof item.durationSeconds === 'number') docData.durationSeconds = Math.max(0, item.durationSeconds);
        if (typeof item.isCurrentlyActive === 'boolean') docData.isCurrentlyActive = item.isCurrentlyActive;
        sessionDocs.push(docData);
      } else {
        plainDocs.push(docData);
      }
    }

    const insertedOrUpdated: any[] = [];

    for (const sDoc of sessionDocs) {
      const resDoc = await BrowserHistory.findOneAndUpdate(
        { deviceId: sDoc.deviceId, sessionId: sDoc.sessionId },
        { $set: sDoc },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      if (resDoc) insertedOrUpdated.push(resDoc);
    }

    const allDocs = [...sessionDocs, ...plainDocs];
    if (allDocs.length > 0 && sessionDocs.length === 0) {
      const enqueued = await enqueueIngestJob('browser_history', { docs: allDocs });
      if (enqueued) {
        return res.status(202).json({ success: true, count: allDocs.length, queued: true });
      }
    } else if (plainDocs.length > 0 && sessionDocs.length > 0) {
      // Only enqueue remaining plainDocs so sessionDocs written above are never double-written
      const enqueued = await enqueueIngestJob('browser_history', { docs: plainDocs });
      if (enqueued) {
        return res.status(202).json({ success: true, count: allDocs.length, queued: true });
      }
    }

    if (plainDocs.length > 0) {
      const ops = plainDocs.map((d: any) => ({
        updateOne: {
          filter: { deviceId: d.deviceId, timestamp: d.timestamp, domain: d.domain },
          update: { $set: d },
          upsert: true,
        },
      }));
      await BrowserHistory.bulkWrite(ops, { ordered: false });
      insertedOrUpdated.push(...plainDocs);
    }

    const blockedDocs = insertedOrUpdated.filter((d: any) => d.blocked);
    if (blockedDocs.length > 0) {
      // Real push via FCM (works even if the parent app is backgrounded/killed), one per device
      // so a batch of several blocked URLs on the same device only sends the most recent one.
      const byDevice = new Map<string, any>();
      for (const bd of blockedDocs) byDevice.set(bd.deviceId, bd);
      for (const [deviceId, bd] of byDevice) {
        sendBlockedUrlPush(deviceId, bd).catch((err) => console.warn('[FCM] blocked-url push error:', err?.message));
      }
    }

    return res.json({ success: true, count: insertedOrUpdated.length });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

async function sendBlockedUrlPush(deviceId: string, doc: any) {
  const rawTarget = doc.url || doc.domain || '';
  const target = rawTarget ? (decryptText(String(rawTarget), deviceId) || 'a website') : 'a website';
  const cleanTarget = String(target).toLowerCase().trim();
  const cacheKey = `${deviceId}:${cleanTarget}`;

  // Cluster-safe dedup (Redis atomic SET NX, with DB/in-memory fallback) so multiple backend
  // instances don't each fire the same blocked-URL push within the 60s window.
  const allowed = await shouldSendAlertShared(`blockedpush:${cacheKey}`, 60000);
  if (!allowed) {
    console.log(`[FCM-SKIP] Duplicate blocked push skipped for ${cacheKey}`);
    return;
  }

  const device = await Device.findOne({ deviceId });
  if (!device?.parentUserId) return;
  if (device.notifyOnBlockedUrlAttempt === false) return;

  const childName = device.deviceName || 'Child Device';
  const reason = doc.blockReason ? String(doc.blockReason) : 'the Blacklist';

  // Resolve parent's timezone & format event time in parent's local timezone
  const parentUser = await User.findById(device.parentUserId).select('timezone timeZone languageCode').lean();
  const parentTz = (parentUser as any)?.timezone || (parentUser as any)?.timeZone || 'Asia/Kolkata';

  const eventTime = doc.timestamp ? new Date(doc.timestamp) : new Date();
  const timeFormatted = eventTime.toLocaleTimeString('en-US', {
    timeZone: parentTz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).toLowerCase();

  const now = new Date();
  const ymdFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: parentTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const isToday = ymdFmt.format(eventTime) === ymdFmt.format(now);
  const dateFormatted = isToday
    ? 'today'
    : new Intl.DateTimeFormat('en-GB', {
        timeZone: parentTz,
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      }).format(eventTime);

  await sendLocalizedFcmTopicNotification(
    `parent_${device.parentUserId}`,
    'BLOCKED_URL_ATTEMPT',
    {
      childName,
      url: target,
      reason,
    },
    undefined,
    {
      type: 'BLOCKED_URL_ACCESS',
      deviceId,
      url: target,
    }
  );
}

/**
 * Batch Upload YouTube History Logs
 */
export const ingestYouTubeHistory = async (req: Request, res: Response) => {
  try {
    const rawLogs = req.body.logs || req.body.events || (Array.isArray(req.body) ? req.body : []);
    const topDeviceId = req.body.deviceId;
    if (!Array.isArray(rawLogs)) {
      return res.status(400).json({ success: false, message: 'Invalid payload format' });
    }

    const targetDeviceId = topDeviceId || (Array.isArray(rawLogs) && rawLogs.length > 0 ? rawLogs[0]?.deviceId : null);
    if (!targetDeviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }
    if (await checkQuotaBlocked(targetDeviceId)) {
      return res.status(403).json({ success: false, code: 'SUBSCRIPTION_INACTIVE', message: 'Subscription inactive or storage full. Upload rejected.' });
    }

    const device = topDeviceId ? await Device.findOne({ deviceId: topDeviceId }) : null;
    const lastClearedTime = device?.lastYoutubeClearedAt ? new Date(device.lastYoutubeClearedAt).getTime() : 0;
    const clearedDatesSet = new Set(device?.clearedYoutubeDates || []);

    const docs = rawLogs.map((item: any) => {
      const itemTime = item.timestamp ? new Date(item.timestamp) : new Date();
      const devId = item.deviceId || topDeviceId;
      const rawTitle = item.title || 'YouTube Video';
      return {
        deviceId: devId,
        videoId: item.videoId,
        videoUrl: item.videoUrl ? encryptText(String(item.videoUrl), devId) : '',
        title: encryptDeterministic(String(rawTitle), devId),
        channelName: item.channelName ? encryptText(String(item.channelName), devId) : '',
        duration: item.duration,
        description: item.description ? encryptText(String(item.description), devId) : '',
        isShorts: item.isShorts || item.isShort || false,
        isVideo: item.isVideo !== false,
        watchedDurationSeconds: item.watchedDurationSeconds || 0,
        endedAt: item.endedAt ? new Date(item.endedAt) : undefined,
        source: item.source || 'YouTube App',
        blocked: item.blocked || false,
        blockReason: item.blockReason,
        timestamp: itemTime,
      };
    }).filter((d: any) => {
      if (!d.deviceId || !d.title) return false;
      if (lastClearedTime > 0 && d.timestamp.getTime() <= lastClearedTime) return false;
      if (shouldSkipClearedDateItem(d.timestamp, clearedDatesSet, (device as any)?.clearedYoutubeDateCutoffs)) return false;
      return true;
    });

    if (docs.length > 0) {
      const enqueued = await enqueueIngestJob('youtube_history', { docs });
      if (enqueued) {
        if (topDeviceId) await Device.findOneAndUpdate({ deviceId: topDeviceId }, { $set: { lastYoutubeSyncTime: new Date() } });
        return res.status(202).json({ success: true, count: docs.length, queued: true });
      }

      const ops = docs.map((d: any) => ({
        updateOne: {
          filter: { deviceId: d.deviceId, timestamp: d.timestamp, title: d.title },
          update: { $set: d },
          upsert: true,
        },
      }));
      await YouTubeHistory.bulkWrite(ops, { ordered: false });

      const blockedDocs = docs.filter((d: any) => d.blocked);
      if (blockedDocs.length > 0) {
        const byDevice = new Map<string, any>();
        for (const bd of blockedDocs) byDevice.set(bd.deviceId, bd);
        for (const [deviceId, bd] of byDevice) {
          sendYoutubeBlockedPush(deviceId, 'keyword', !!bd.isShorts, bd.blockReason).catch((err) =>
            console.warn('[FCM] blocked-youtube push error:', err?.message)
          );
        }
      }
    }

    if (topDeviceId) await Device.findOneAndUpdate({ deviceId: topDeviceId }, { $set: { lastYoutubeSyncTime: new Date() } });
    return res.json({ success: true, count: docs.length });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * - 'app': the YouTube app block is an App Management rule; its alert is sent by
 *   reportBlockedAppAttempt, which honours that rule's "notify me" toggle. Sending here too
 *   ignored the toggle (and duplicated the alert), so nothing is sent from here.
 * - 'shorts': only when the Shorts block's "Show notification while attempt" toggle is ON.
 * - 'keyword': keyword-restricted videos have no separate toggle, always notify.
 */
async function sendYoutubeBlockedPush(
  deviceId: string,
  kind: 'app' | 'shorts' | 'keyword',
  isShorts: boolean,
  blockReason?: string
) {
  if (kind === 'app') return;
  const device = await Device.findOne({ deviceId });
  if (!device?.parentUserId) return;

  if (kind === 'shorts') {
    const schedule: any = device.youtubeShortsBlockSchedule;
    if (schedule?.notifyOnAttempt !== true) return;
  }

  const childName = device.deviceName || 'Child Device';
  const timeStr = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
  const templateKey = isShorts ? 'YOUTUBE_SHORTS_BLOCKED' : 'YOUTUBE_APP_BLOCKED';

  await sendLocalizedFcmTopicNotification(
    `parent_${device.parentUserId}`,
    templateKey,
    {
      childName,
      timeStr,
    },
    undefined,
    {
      type: templateKey,
      deviceId,
      reason: blockReason || '',
    }
  );
}

/**
 * Batch Upload YouTube App Open/Close Sessions
 */
export const ingestYouTubeSession = async (req: Request, res: Response) => {
  try {
    const rawSessions = req.body.sessions || req.body.logs || (Array.isArray(req.body) ? req.body : [req.body]);
    const topDeviceId = req.body.deviceId;
    if (!Array.isArray(rawSessions)) {
      return res.status(400).json({ success: false, message: 'Invalid payload format' });
    }

    const targetDeviceId = topDeviceId || (Array.isArray(rawSessions) && rawSessions.length > 0 ? rawSessions[0]?.deviceId : null);
    if (!targetDeviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }
    if (await checkQuotaBlocked(targetDeviceId)) {
      return res.status(403).json({ success: false, code: 'SUBSCRIPTION_INACTIVE', message: 'Subscription inactive or storage full. Upload rejected.' });
    }

    const docs = rawSessions.map((item: any) => {
      const start = item.startTime ? new Date(item.startTime) : new Date();
      const end = item.endTime ? new Date(item.endTime) : new Date();
      const dateStr = (item.date && String(item.date).trim()) ? String(item.date).trim() : getLocalDateString(item.startTime || start);
      return {
        deviceId: item.deviceId || topDeviceId,
        startTime: start,
        endTime: end,
        durationSeconds: item.durationSeconds || Math.max(0, Math.floor((end.getTime() - start.getTime()) / 1000)),
        date: dateStr,
        packageName: item.packageName || 'com.google.android.youtube',
        source: item.source || 'YouTube App',
        blocked: item.blocked || false,
        blockReason: item.blockReason,
      };
    }).filter((d: any) => d.deviceId && d.startTime && d.endTime);

    if (docs.length > 0) {
      const enqueued = await enqueueIngestJob('youtube_session', { docs });
      if (enqueued) {
        if (topDeviceId) await Device.findOneAndUpdate({ deviceId: topDeviceId }, { $set: { lastYoutubeSyncTime: new Date() } });
        return res.status(202).json({ success: true, count: docs.length, queued: true });
      }

      const ops = docs.map((d: any) => ({
        updateOne: {
          filter: { deviceId: d.deviceId, startTime: d.startTime },
          update: { $set: d },
          upsert: true,
        },
      }));
      await YouTubeSession.bulkWrite(ops, { ordered: false });

      const blockedDocs = docs.filter((d: any) => d.blocked);
      if (blockedDocs.length > 0) {
        const byDevice = new Map<string, any>();
        for (const bd of blockedDocs) byDevice.set(bd.deviceId, bd);
        for (const [deviceId, bd] of byDevice) {
          const isShorts = !!(bd.blockReason && String(bd.blockReason).toLowerCase().includes('short'));
          sendYoutubeBlockedPush(deviceId, isShorts ? 'shorts' : 'app', isShorts, bd.blockReason).catch((err) =>
            console.warn('[FCM] blocked-youtube-session push error:', err?.message)
          );
        }
      }
    }

    if (topDeviceId) await Device.findOneAndUpdate({ deviceId: topDeviceId }, { $set: { lastYoutubeSyncTime: new Date() } });
    return res.json({ success: true, count: docs.length });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Upload Screenshot / Front Photo / Back Photo (Stores in Cloudflare R2, zero download fees)
 */
export const uploadCapturedMedia = async (req: Request, res: Response) => {
  try {
    const deviceId = (req as any).deviceId || req.body.deviceId;
    const type = req.body.type || 'screenshot';
    const captureType = req.body.captureType || 'manual';
    const imageBase64 = req.body.imageBase64 || req.body.base64Image;
    const timestamp = req.body.timestamp;
    const packageName = req.body.packageName;
    const appName = req.body.appName;

    if (!deviceId || typeof imageBase64 !== 'string' || imageBase64.length === 0) {
      return res.status(400).json({ success: false, message: 'Missing required media parameters (deviceId, imageBase64)' });
    }
    if (
      typeof deviceId !== 'string' ||
      deviceId.includes('/') ||
      deviceId.includes('\\') ||
      deviceId.includes('..') ||
      deviceId.includes('\0')
    ) {
      return res.status(400).json({ success: false, message: 'Invalid deviceId' });
    }
    if (typeof type !== 'string' || !ALLOWED_CAPTURE_TYPES.has(type)) {
      return res.status(400).json({ success: false, message: 'Invalid capture type' });
    }

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const buffer = Buffer.from(imageBase64.replace(/^data:image\/\w+;base64,/, ''), 'base64');
    const rawId = req.body.idempotencyKey || req.body.reqId || req.body.clientCaptureId || req.body.sessionId || timestamp;
    const fileId = (rawId && String(rawId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)) ||
      crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 32);
    const mediaUrl = await uploadDirectBuffer(buffer, `captures/${type}/${deviceId}/${fileId}.webp`, 'image/webp');

    let thumbnailUrl: string | undefined;
    let thumbBytes = 0;
    if (typeof req.body.thumbnailBase64 === 'string' && req.body.thumbnailBase64.length > 0) {
      const thumbBuffer = Buffer.from(req.body.thumbnailBase64.replace(/^data:image\/\w+;base64,/, ''), 'base64');
      thumbBytes = thumbBuffer.length;
      thumbnailUrl = await uploadDirectBuffer(thumbBuffer, `captures/thumbs/${deviceId}/${fileId}.webp`, 'image/webp');
    }

    const captureDoc = {
      deviceId,
      type: type === 'front_photo' || type === 'back_photo' ? type : 'screenshot',
      captureType: captureType === 'schedule' ? 'schedule' : 'manual',
      mediaUrl,
      thumbnailUrl: thumbnailUrl || mediaUrl,
      packageName,
      appName,
      fileSizeBytes: buffer.length + thumbBytes,
      mimeType: 'image/webp',
      timestamp: timestamp ? new Date(timestamp) : new Date(),
    };

    const capture = await MediaCapture.findOneAndUpdate(
      { deviceId, mediaUrl },
      { $set: captureDoc },
      { upsert: true, new: true }
    );

    console.log(`[MEDIA-UPLOAD] Captured ${type} uploaded for device ${deviceId}: ${mediaUrl}`);

    try {
      getSignalingIo()?.to(deviceId).emit('media-captured', {
        captureId: capture._id,
        deviceId,
        mediaUrl: capture.mediaUrl,
        thumbnailUrl: capture.thumbnailUrl,
        appName: capture.appName,
        packageName: capture.packageName,
        type: capture.type,
        timestamp: capture.timestamp,
      });
    } catch (_) {}

    return res.json({
      success: true,
      mediaUrl,
      thumbnailUrl: capture.thumbnailUrl,
      captureId: capture._id,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Batch Upload Scheduled & Offline Screenshot Captures (Chunked Sync)
 */
const MAX_MEDIA_BATCH_SIZE = 25;

export const uploadBatchCapturedMedia = async (req: Request, res: Response) => {
  try {
    const deviceId = (req as any).deviceId || req.body.deviceId;
    const { captures } = req.body;
    const rawCaptures = captures || req.body.items || (Array.isArray(req.body) ? req.body : []);

    if (!deviceId || !Array.isArray(rawCaptures)) {
      return res.status(400).json({ success: false, message: 'deviceId and captures array are required' });
    }
    if (
      typeof deviceId !== 'string' ||
      deviceId.includes('/') ||
      deviceId.includes('\\') ||
      deviceId.includes('..') ||
      deviceId.includes('\0')
    ) {
      return res.status(400).json({ success: false, message: 'Invalid deviceId' });
    }
    if (rawCaptures.length > MAX_MEDIA_BATCH_SIZE) {
      return res.status(400).json({
        success: false,
        message: `Batch exceeds maximum allowed size of ${MAX_MEDIA_BATCH_SIZE} items`,
      });
    }

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const docs: any[] = [];

    for (const item of rawCaptures) {
      const imageBase64 = item?.screenshotBase64 || item?.imageBase64 || item?.base64Image;
      if (typeof imageBase64 !== 'string' || imageBase64.length === 0) continue;

      const buffer = Buffer.from(imageBase64.replace(/^data:image\/\w+;base64,/, ''), 'base64');
      const rawId = item.idempotencyKey || item.reqId || item.clientCaptureId || item.timestamp;
      const fileId = (rawId && String(rawId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)) ||
        crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 32);
      const mediaUrl = await uploadDirectBuffer(buffer, `captures/screenshot/${deviceId}/${fileId}.webp`, 'image/webp');

      let thumbnailUrl: string | undefined;
      let thumbBytes = 0;
      if (typeof item.thumbnailBase64 === 'string' && item.thumbnailBase64.length > 0) {
        const thumbBuffer = Buffer.from(item.thumbnailBase64.replace(/^data:image\/\w+;base64,/, ''), 'base64');
        thumbBytes = thumbBuffer.length;
        thumbnailUrl = await uploadDirectBuffer(thumbBuffer, `captures/thumbs/${deviceId}/${fileId}.webp`, 'image/webp');
      }

      docs.push({
        deviceId,
        type: 'screenshot',
        captureType: item.captureType === 'SCHEDULE' || item.captureType === 'schedule' ? 'schedule' : 'manual',
        mediaUrl,
        thumbnailUrl: thumbnailUrl || mediaUrl,
        packageName: item.packageName || '',
        appName: item.appName || '',
        fileSizeBytes: buffer.length + thumbBytes,
        mimeType: 'image/webp',
        timestamp: item.timestamp ? new Date(item.timestamp) : new Date(),
      });
    }

    let insertedCount = 0;
    if (docs.length > 0) {
      const ops = docs.map((doc) => ({
        updateOne: {
          filter: { deviceId: doc.deviceId, timestamp: doc.timestamp, mediaUrl: doc.mediaUrl },
          update: { $set: doc },
          upsert: true,
        },
      }));
      await MediaCapture.bulkWrite(ops, { ordered: false });
      insertedCount = docs.length;
    }

    console.log(`[MEDIA-BATCH] Ingested ${insertedCount} batch screenshot captures for device ${deviceId}`);
    return res.json({ success: true, count: insertedCount });
  } catch (error: any) {
    return sendStorageOrServerError(res, error);
  }
};

/**
 * Security helpers for R2 direct-upload allowlisting & cross-tenant ownership checks
 */
const ALLOWED_CAPTURE_TYPES = new Set(['screenshot', 'front_photo', 'back_photo']);
const ALLOWED_IMAGE_EXTENSIONS = new Set(['webp', 'jpg', 'jpeg', 'png']);
const ALLOWED_IMAGE_MIMES = new Set(['image/webp', 'image/jpeg', 'image/jpg', 'image/png']);

export const extractNormalizedR2Key = (urlOrKey: string): string | null => {
  if (!urlOrKey || typeof urlOrKey !== 'string') return null;
  let key = urlOrKey.trim();
  if (!key) return null;

  if (key.includes('/uploads/')) {
    key = key.substring(key.indexOf('/uploads/') + '/uploads/'.length);
  } else if (key.startsWith('http://') || key.startsWith('https://')) {
    try {
      const parsed = new URL(key);
      key = parsed.pathname;
    } catch {
      return null;
    }
  }

  try {
    key = decodeURIComponent(key);
  } catch {
    return null;
  }

  key = key.replace(/^\/+/, '');
  if (!key || key.includes('\0') || key.includes('\\') || key.includes('..')) {
    return null;
  }
  return key;
};

const isOwnedDeviceR2Object = (
  urlOrKey: string,
  deviceId: string,
  allowedPrefixes: string[]
): boolean => {
  const key = extractNormalizedR2Key(urlOrKey);
  if (!key || !deviceId) return false;
  return allowedPrefixes.some((prefix) => key.startsWith(`${prefix}${deviceId}/`));
};

/**
 * Pre-Signed URL Generator for Direct Storage Upload (Bypasses backend server bandwidth & RAM)
 */
export const getPresignedUploadUrl = async (req: Request, res: Response) => {
  try {
    const {
      deviceId,
      fileType = 'image/webp',
      captureType = 'screenshot',
      type = 'screenshot',
      extension = 'webp',
      idempotencyKey,
      reqId,
      clientCaptureId,
      timestamp,
    } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    const safeType = String(type).trim().toLowerCase();
    const safeExtension = String(extension).trim().toLowerCase().replace(/^\./, '');
    const safeFileType = String(fileType).trim().toLowerCase();

    if (!ALLOWED_CAPTURE_TYPES.has(safeType)) {
      return res.status(400).json({ success: false, message: 'Invalid capture type' });
    }
    if (!ALLOWED_IMAGE_EXTENSIONS.has(safeExtension)) {
      return res.status(400).json({ success: false, message: 'Invalid file extension' });
    }
    if (!ALLOWED_IMAGE_MIMES.has(safeFileType)) {
      return res.status(400).json({ success: false, message: 'Invalid fileType MIME type' });
    }

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const effectiveDeviceId = String((req as any).deviceId || deviceId);
    const rawId = idempotencyKey || reqId || clientCaptureId || (timestamp ? String(timestamp) : '');
    const safeId = String(rawId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    const fileId = safeId || uuidv4();
    const key = `captures/${safeType}/${effectiveDeviceId}/${fileId}.${safeExtension}`;
    const presigned = await generatePresignedPutUrl(key, safeFileType, 900);

    return res.json({
      success: true,
      uploadUrl: presigned.uploadUrl,
      objectKey: presigned.objectKey,
      cdnUrl: presigned.cdnUrl,
      isDirectS3: presigned.isDirectS3,
      expiresInSeconds: 900, // 15 mins expiry
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Register Media Metadata after direct client upload to Object Storage (R2/S3)
 */
export const registerMediaMetadata = async (req: Request, res: Response) => {
  try {
    const {
      deviceId,
      objectKey,
      mediaUrl,
      thumbnailUrl,
      type = 'screenshot',
      captureType = 'manual',
      packageName,
      appName,
      fileSizeBytes,
      mimeType = 'image/webp',
      timestamp,
    } = req.body;

    if (!deviceId || (!objectKey && !mediaUrl)) {
      return res.status(400).json({ success: false, message: 'deviceId and objectKey/mediaUrl are required' });
    }

    const effectiveDeviceId = String((req as any).deviceId || deviceId);
    const allowedCapturePrefixes = [
      'captures/screenshot/',
      'captures/front_photo/',
      'captures/back_photo/',
    ];

    if (await checkQuotaBlocked(effectiveDeviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const finalMediaUrl = mediaUrl || (config.cdnPublicDomain ? `${config.cdnPublicDomain}/${objectKey}` : objectKey);
    const finalThumbUrl = thumbnailUrl || finalMediaUrl;

    if (!isOwnedDeviceR2Object(finalMediaUrl, effectiveDeviceId, allowedCapturePrefixes)) {
      return res.status(403).json({ success: false, message: 'Forbidden: invalid media object ownership or key' });
    }
    if (finalThumbUrl && finalThumbUrl !== finalMediaUrl && !isOwnedDeviceR2Object(finalThumbUrl, effectiveDeviceId, allowedCapturePrefixes)) {
      return res.status(403).json({ success: false, message: 'Forbidden: invalid thumbnail object ownership or key' });
    }

    // Authoritative size from R2 (direct presigned upload => client size can be
    // wrong/0). HEAD the object so stored size == real R2 bytes; add thumbnail.
    let finalSizeBytes = Number(fileSizeBytes) || 0;
    const r2Size = await headObjectSizeR2(finalMediaUrl);
    if (isR2Configured() && r2Size <= 0) {
      return res.status(503).json({
        success: false,
        retryable: true,
        message: 'Uploaded media not found in storage yet',
      });
    }
    if (r2Size > 0) {
      finalSizeBytes = r2Size;
      if (finalThumbUrl && finalThumbUrl !== finalMediaUrl) {
        finalSizeBytes += await headObjectSizeR2(finalThumbUrl);
      }
    }

    const captureDoc = {
      deviceId,
      type: type === 'front_photo' || type === 'back_photo' ? type : 'screenshot',
      captureType: captureType === 'schedule' || captureType === 'SCHEDULE' ? 'schedule' : 'manual',
      mediaUrl: finalMediaUrl,
      thumbnailUrl: finalThumbUrl,
      packageName,
      appName,
      fileSizeBytes: finalSizeBytes,
      mimeType,
      timestamp: timestamp ? new Date(timestamp) : new Date(),
    };

    const capture = await MediaCapture.findOneAndUpdate(
      { deviceId, mediaUrl: finalMediaUrl },
      { $set: captureDoc },
      { upsert: true, new: true }
    );
    return res.json({ success: true, captureId: capture._id, mediaUrl: finalMediaUrl });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Batch Ingest Contacts / Call Logs / Social Messages
 */
export const ingestGeneralLogs = async (req: Request, res: Response) => {
  try {
    const {
      deviceId,
      contacts,
      callLogs,
      socialMessages,
      appUsage,
      usageRecords,
      appSessions,
      replaceDate,
      isSyncingPastUsage,
      pastUsageSynced,
    } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    // 1. Always update lastUsageSyncTime & 30-day sync status on Device
    const updateData: any = { lastUsageSyncTime: new Date() };
    if (isSyncingPastUsage !== undefined) updateData.isSyncingPastUsage = Boolean(isSyncingPastUsage);
    if (pastUsageSynced !== undefined) updateData.pastUsageSynced = Boolean(pastUsageSynced);
    await Device.findOneAndUpdate({ deviceId }, { $set: updateData });

    if (Array.isArray(contacts) && contacts.length > 0) {
      const docs = contacts.slice(0, 500).map((c) => {
        const cleanNum = String(c.phoneNumber || '').trim();
        return {
          deviceId,
          name: encryptText(String(c.name || ''), deviceId),
          phoneNumber: cleanNum ? encryptDeterministic(cleanNum, deviceId) : '',
          isBlocked: c.isBlocked || false,
        };
      });
      const enqueued = await enqueueIngestJob('contacts', { docs });
      if (!enqueued) {
        const ops = docs.map((d: any) => ({
          updateOne: {
            filter: { deviceId: d.deviceId, phoneNumber: d.phoneNumber },
            update: { $set: d },
            upsert: true,
          },
        }));
        await Contact.bulkWrite(ops, { ordered: false });
      }
    }

    if (Array.isArray(callLogs) && callLogs.length > 0) {
      const docs = callLogs.slice(0, 500).map((cl) => {
        const cleanNum = String(cl.phoneNumber || '').trim();
        return {
          deviceId,
          phoneNumber: cleanNum ? encryptDeterministic(cleanNum, deviceId) : '',
          contactName: encryptText(String(cl.contactName || ''), deviceId),
          callType: cl.callType || 'incoming',
          durationSeconds: cl.durationSeconds || 0,
          isVideo: cl.isVideo === true || cl.isVideo === 'true',
          timestamp: cl.timestamp ? new Date(cl.timestamp) : new Date(),
        };
      });
      const enqueued = await enqueueIngestJob('call_logs', { docs });
      if (!enqueued) {
        const ops = docs.map((d: any) => ({
          updateOne: {
            filter: { deviceId: d.deviceId, timestamp: d.timestamp, phoneNumber: d.phoneNumber },
            update: { $set: d },
            upsert: true,
          },
        }));
        await CallLog.bulkWrite(ops, { ordered: false });
      }
    }

    const appUsageList = Array.isArray(appUsage) ? appUsage : (Array.isArray(usageRecords) ? usageRecords : []);
    if (appUsageList.length > 0) {
      // Deduplicate in memory by (packageName + date) taking the maximum duration
      const deduplicatedMap = new Map<string, any>();
      for (const au of appUsageList) {
        if (!au || !au.packageName) continue;
        const packageName = String(au.packageName).trim();
        if (isIgnoredSystemPackage(packageName)) continue;
        const date = (au.date && String(au.date).trim()) ? String(au.date).trim() : getLocalDateString(au.timestamp);
        const key = `${packageName}___${date}`;
        const duration = Number(au.usageDurationSeconds) || 0;
        const existing = deduplicatedMap.get(key);
        if (!existing || duration >= (Number(existing.usageDurationSeconds) || 0)) {
          deduplicatedMap.set(key, au);
        }
      }

      const bulkOps = Array.from(deduplicatedMap.values()).map((au: any) => {
        const date = (au.date && String(au.date).trim()) ? String(au.date).trim() : getLocalDateString(au.timestamp);
        const packageName = String(au.packageName).trim();
        const appName = au.appName ? String(au.appName).trim() : packageName;
        const appIcon = au.appIcon ? String(au.appIcon) : undefined;
        if (appIcon && packageName) {
          AppIconCache.updateOne(
            { packageName },
            { $set: { packageName, iconData: appIcon } },
            { upsert: true }
          ).catch((e) => console.warn('[APP-ICON-CACHE] Error:', e.message));
        }
        const usageDurationSeconds = Number(au.usageDurationSeconds) || 0;
        const category = au.category ? String(au.category) : undefined;
        const timestamp = au.timestamp ? new Date(au.timestamp) : new Date();

        return {
          updateOne: {
            filter: { deviceId, packageName, date },
            update: {
              $set: {
                appName,
                usageDurationSeconds,
                category,
                date,
                timestamp,
              },
            },
            upsert: true,
          },
        };
      });

      if (bulkOps.length > 0) {
        const usageDocs = bulkOps.map((op) => ({ ...op.updateOne.filter, ...op.updateOne.update.$set }));
        const enqueued = await enqueueIngestJob('app_usage', { docs: usageDocs });
        if (!enqueued) {
          await AppUsage.bulkWrite(bulkOps, { ordered: false });
        }
        console.log(`[INGEST-APP-USAGE] Device: ${deviceId}, Ingested/Queued ${bulkOps.length} usage records.`);
      }
    }

    if (Array.isArray(appSessions) && appSessions.length > 0) {
      const filteredSessions = appSessions.filter((s: any) => s && s.packageName && s.startTime && s.endTime && !isIgnoredSystemPackage(String(s.packageName)));
      const sessionOps = filteredSessions.map((s: any) => {
          const startTime = new Date(s.startTime);
          const endTime = new Date(s.endTime);
          const durationSeconds = Number(s.durationSeconds) || Math.max(0, Math.round((endTime.getTime() - startTime.getTime()) / 1000));
          const date = (s.date && String(s.date).trim()) ? String(s.date).trim() : getLocalDateString(s.startTime);
          const packageName = String(s.packageName).trim();
          const appName = s.appName ? String(s.appName).trim() : packageName;

          return {
            updateOne: {
              filter: { deviceId, packageName, startTime },
              update: {
                $set: {
                  appName,
                  endTime,
                  durationSeconds,
                  date,
                },
              },
              upsert: true,
            },
          };
        });

      if (sessionOps.length > 0) {
        await AppSession.bulkWrite(sessionOps, { ordered: false });
        console.log(`[INGEST-APP-SESSIONS] Device: ${deviceId}, Ingested ${sessionOps.length} sessions. ReplaceDate: ${replaceDate || 'none'}`);
        for (const s of filteredSessions) {
          console.log(`  -> ${s.packageName} | ${s.startTime} -> ${s.endTime} (${s.durationSeconds}s) | date=${s.date}`);
        }
      }
    }

    return res.json({ success: true, message: 'Batch logs ingested successfully.' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Ingest Call Logs from Child App
 */
export const ingestCallLogs = async (req: Request, res: Response) => {
  try {
    const rawLogsRaw = req.body.logs || req.body.callLogs || (Array.isArray(req.body) ? req.body : []);
    const topDeviceId = req.body.deviceId;

    if (!Array.isArray(rawLogsRaw) || rawLogsRaw.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid or empty call logs payload' });
    }
    const rawLogs = rawLogsRaw.slice(0, 500);

    const targetDeviceId = topDeviceId || rawLogs[0]?.deviceId;
    if (!targetDeviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }
    if (await checkQuotaBlocked(targetDeviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const docsToUpsert: any[] = [];

    // Check device's current blocked phone numbers
    const device = await Device.findOne({ deviceId: targetDeviceId });
    const rawBlocked = (device?.blockedPhoneNumbers || []).map((n: string) => {
      const dec = decryptDeterministic(n, targetDeviceId);
      return (dec || n).replace(/[^0-9]/g, '');
    });
    const blockedNumbersSet = new Set(rawBlocked);
    const lastClearedTime = device?.lastCallHistoryClearedAt ? new Date(device.lastCallHistoryClearedAt).getTime() : 0;
    const clearedDatesSet = new Set(device?.clearedCallLogDates || []);

    for (const item of rawLogs) {
      const deviceId = item.deviceId || topDeviceId;
      if (!deviceId || !item.phoneNumber) continue;

      const startTime = item.startTime ? new Date(item.startTime) : (item.timestamp ? new Date(item.timestamp) : new Date());
      // If parent previously cleared all call history, don't re-ingest background logs older than the clear time
      if (lastClearedTime > 0 && startTime.getTime() <= lastClearedTime) {
        continue;
      }

      // If parent previously deleted call history for this specific date, skip calls up to that clear time,
      // while still allowing new calls made AFTER the clear time on that same day (e.g. Today).
      if (shouldSkipClearedDateItem(startTime, clearedDatesSet, (device as any)?.clearedCallLogDateCutoffs)) {
        continue;
      }

      const cleanNum = item.phoneNumber.replace(/[^0-9]/g, '');
      const isBlocked = cleanNum.length >= 10 && blockedNumbersSet.has(cleanNum.slice(-10));
      const rawType = (item.callType || 'incoming').toLowerCase();
      const callType = isBlocked ? 'blocked' : (rawType === 'blocked' || rawType === 'rejected' ? 'missed' : rawType);

      const callId = item.callId || `${deviceId}_${item.phoneNumber}_${new Date(item.timestamp || item.startTime || Date.now()).getTime()}`;

      let endTime = item.endTime ? new Date(item.endTime) : null;
      const durationSeconds = typeof item.durationSeconds === 'number' ? Math.max(0, item.durationSeconds) : 0;
      if (!endTime && durationSeconds > 0) {
        endTime = new Date(startTime.getTime() + durationSeconds * 1000);
      }

      const isVideo = item.isVideo === true || item.isVideo === 'true';

      docsToUpsert.push({
        deviceId,
        callId,
        phoneNumber: encryptDeterministic(item.phoneNumber, deviceId),
        contactName: encryptText(item.contactName || '', deviceId),
        callType,
        startTime,
        endTime,
        durationSeconds,
        isBlocked: !!isBlocked,
        isVideo: !!isVideo,
        simDisplayName: item.simDisplayName || '',
        timestamp: startTime,
      });
    }

    if (docsToUpsert.length > 0) {
      const enqueued = await enqueueIngestJob('call_logs', { docs: docsToUpsert });
      if (enqueued) {
        return res.status(202).json({ success: true, count: docsToUpsert.length, queued: true });
      }
      await CallLog.bulkWrite(
        docsToUpsert.map((docData) => ({
          updateOne: {
            filter: { deviceId: docData.deviceId, callId: docData.callId },
            update: { $set: docData },
            upsert: true,
          },
        })),
        { ordered: false }
      );
    }

    return res.json({ success: true, count: docsToUpsert.length });
  } catch (error: any) {
    console.error('[INGEST-CALL-LOGS] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Ingest Contacts from Child App
 */
export const ingestContacts = async (req: Request, res: Response) => {
  try {
    const rawContacts = req.body.contacts || (Array.isArray(req.body) ? req.body : []);
    const topDeviceId = req.body.deviceId;
    const isFullSync = req.body.isFullSync === true;

    if (!Array.isArray(rawContacts) || (rawContacts.length === 0 && !isFullSync)) {
      return res.status(400).json({ success: false, message: 'Invalid or empty contacts payload' });
    }

    const targetDeviceId = topDeviceId || rawContacts[0]?.deviceId;
    if (!targetDeviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }

    if (await checkQuotaBlocked(targetDeviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    // If full sync and contacts array is empty, all contacts were deleted on device
    if (isFullSync && rawContacts.length === 0) {
      await Contact.deleteMany({ deviceId: targetDeviceId });
      return res.json({ success: true, count: 0, reconciled: true });
    }

    const device = await Device.findOne({ deviceId: targetDeviceId });
    const rawBlocked = (device?.blockedPhoneNumbers || []).map((n: string) => {
      const dec = decryptDeterministic(n, targetDeviceId);
      return (dec || n).replace(/[^0-9]/g, '');
    });
    const blockedNumbersSet = new Set(rawBlocked);
    const rawBlockedOutgoing = (device?.blockedOutgoingPhoneNumbers || []).map((n: string) => {
      const dec = decryptDeterministic(n, targetDeviceId);
      return (dec || n).replace(/[^0-9]/g, '');
    });
    const blockedOutgoingNumbersSet = new Set(rawBlockedOutgoing);

    const operations: any[] = [];
    const activeNumbers: string[] = [];

    // Pre-fetch existing contact photoKeys so unchanged photos are not re-uploaded as duplicate R2 objects
    const existingContacts = await Contact.find({ deviceId: targetDeviceId })
      .select('phoneNumber photoKey')
      .limit(5000)
      .lean();
    const existingPhotoByPhone = new Map<string, string>();
    for (const ec of existingContacts as any[]) {
      if (ec.phoneNumber && ec.photoKey) {
        existingPhotoByPhone.set(ec.phoneNumber, ec.photoKey);
      }
    }
    const staleContactPhotoKeys: string[] = [];

    for (const c of rawContacts) {
      const deviceId = c.deviceId || topDeviceId;
      if (!deviceId || !c.phoneNumber) continue;

      const encPhone = encryptDeterministic(c.phoneNumber, deviceId);
      activeNumbers.push(encPhone);
      activeNumbers.push(c.phoneNumber);

      const cleanNum = c.phoneNumber.replace(/[^0-9]/g, '');
      const isBlocked = c.isBlocked || (cleanNum.length >= 10 && blockedNumbersSet.has(cleanNum.slice(-10)));
      const isOutgoingBlocked = c.isOutgoingBlocked || (cleanNum.length >= 10 && blockedOutgoingNumbersSet.has(cleanNum.slice(-10)));

      let photoKey: string | undefined = undefined;
      let photoSizeBytes = 0;
      let photoUriVal = c.photoUri || '';
      const existingPhotoKey = existingPhotoByPhone.get(encPhone) || existingPhotoByPhone.get(c.phoneNumber);
      if (photoUriVal && typeof photoUriVal === 'string' && (photoUriVal.startsWith('data:image') || photoUriVal.length > 500)) {
        try {
          const cleanB64 = photoUriVal.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
          const buf = Buffer.from(cleanB64, 'base64');
          if (buf.length > 0 && buf.length <= 10 * 1024 * 1024) {
            const phoneHash = crypto.createHash('sha256').update(encPhone).digest('hex').slice(0, 12);
            const bufHash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
            const targetKey = `contact-photos/${deviceId}/${phoneHash}_${bufHash}.jpg`;
            if (existingPhotoKey === targetKey) {
              photoKey = existingPhotoKey;
            } else {
              photoKey = await uploadDirectBuffer(buf, targetKey, 'image/jpeg');
              if (existingPhotoKey && existingPhotoKey !== photoKey) {
                staleContactPhotoKeys.push(existingPhotoKey);
              }
            }
            photoSizeBytes = buf.length;
            photoUriVal = ''; // strip base64 from mongo document
          }
        } catch (e: any) {
          console.warn('[CONTACT-PHOTO] Upload error:', e.message);
        }
      }

      const docData: any = {
        deviceId,
        name: encryptText(c.name || 'Unknown Contact', deviceId),
        phoneNumber: encPhone,
        additionalPhoneNumbers: (Array.isArray(c.additionalPhoneNumbers) ? c.additionalPhoneNumbers : []).map((p: string) => encryptDeterministic(p, deviceId)),
        emails: (Array.isArray(c.emails) ? c.emails : (c.email ? [c.email] : [])).map((e: string) => encryptDeterministic(e, deviceId)),
        accountType: c.accountType || 'Device',
        photoUri: photoUriVal,
        ...(photoKey ? { photoKey, photoSizeBytes } : {}),
        firstName: c.firstName ? encryptText(c.firstName, deviceId) : '',
        middleName: c.middleName ? encryptText(c.middleName, deviceId) : '',
        lastName: c.lastName ? encryptText(c.lastName, deviceId) : '',
        nickname: c.nickname ? encryptText(c.nickname, deviceId) : '',
        company: c.company || '',
        jobTitle: c.jobTitle || '',
        department: c.department || '',
        notes: c.notes ? encryptText(c.notes, deviceId) : '',
        contactSource: c.contactSource || c.accountType || 'Device',
        phoneLabel: c.phoneLabel || 'Mobile',
        isPrimaryNumber: c.isPrimaryNumber !== undefined ? c.isPrimaryNumber : true,
        isBlocked,
        isOutgoingBlocked,
        contactCreatedDate: c.contactCreatedDate ? new Date(c.contactCreatedDate) : undefined,
        contactUpdatedDate: c.contactUpdatedDate ? new Date(c.contactUpdatedDate) : undefined,
        timestamp: c.timestamp ? new Date(c.timestamp) : new Date(),
      };

      operations.push({
        updateOne: {
          filter: { deviceId, phoneNumber: { $in: [c.phoneNumber, encPhone] } },
          update: { $set: docData },
          upsert: true,
        }
      });
    }

    if (operations.length > 0) {
      await Contact.bulkWrite(operations, { ordered: false });
    }

    if (staleContactPhotoKeys.length > 0) {
      bulkDeleteMediaFromR2(staleContactPhotoKeys).catch(() => {});
    }

    // Reconcile contacts: delete contacts on backend that no longer exist on child device (+ their R2 photos)
    if (isFullSync && activeNumbers.length > 0) {
      const removedFilter = {
        deviceId: targetDeviceId,
        phoneNumber: { $nin: activeNumbers },
      };
      const removedWithPhoto = await Contact.find({
        ...removedFilter,
        photoKey: { $exists: true, $nin: [null, ''] },
      })
        .select('photoKey')
        .lean();
      const removedPhotoKeys = removedWithPhoto.map((d: any) => d.photoKey).filter(Boolean);
      if (removedPhotoKeys.length > 0) {
        bulkDeleteMediaFromR2(removedPhotoKeys).catch(() => {});
      }
      await Contact.deleteMany(removedFilter);
    }

    return res.json({ success: true, count: operations.length, reconciled: isFullSync });
  } catch (error: any) {
    console.error('[INGEST-CONTACTS] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Ingest Call Recording from Child App
 */
const resolveCallRecordingContactName = async (
  deviceId: string,
  phoneNumber: string,
  contactName?: string
): Promise<string> => {
  if (contactName) return contactName;
  const trimmed = String(phoneNumber || '').trim();
  const cleanNum = trimmed.replace(/[^0-9]/g, '');
  const encPhone = encryptDeterministic(trimmed, deviceId);
  const contact = await Contact.findOne({
    deviceId,
    $or: [
      { phoneNumber: encPhone },
      { phoneNumber: trimmed },
      ...(cleanNum.length >= 10 ? [{ phoneNumber: { $regex: cleanNum.slice(-10) + '$' } }] : []),
    ],
  });
  return contact ? decryptText(contact.name, deviceId) || contact.name || '' : '';
};

export const ingestCallRecording = async (req: Request, res: Response) => {
  try {
    const {
      deviceId,
      phoneNumber,
      contactName,
      callType,
      durationSeconds,
      audioBase64,
      audioData,
      timestamp,
      fileSizeBytes,
    } = req.body;

    if (!deviceId || !phoneNumber) {
      return res.status(400).json({ success: false, message: 'deviceId and phoneNumber are required' });
    }

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const base64Data = audioBase64 || audioData;
    if (!base64Data) {
      return res.status(400).json({ success: false, message: 'audio data is required' });
    }

    const cleanBase64 = base64Data.replace(/^data:audio\/\w+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');

    const callRawId = req.body.idempotencyKey || req.body.sessionId || timestamp;
    const callFileId = (callRawId && String(callRawId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)) ||
      crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 32);
    const audioUrl = await uploadDirectBuffer(buffer, `recordings/call_recording/${deviceId}/${callFileId}.m4a`, 'audio/mp4');

    const resolvedContactName = await resolveCallRecordingContactName(deviceId, phoneNumber, contactName);
    const encPhone = encryptDeterministic(String(phoneNumber).trim(), deviceId);
    const encContactName = resolvedContactName ? encryptText(resolvedContactName, deviceId) : '';

    let resolvedSizeBytes = Number(fileSizeBytes) || buffer.length;
    if (audioUrl && audioUrl.startsWith('http')) {
      const r2Size = await headObjectSizeR2(audioUrl);
      if (r2Size > 0) {
        resolvedSizeBytes = r2Size;
      }
    }

    const callRecording = new CallRecording({
      deviceId,
      phoneNumber: encPhone,
      contactName: encContactName,
      callType: callType === 'outgoing' ? 'outgoing' : 'incoming',
      durationSeconds: Number(durationSeconds) || 0,
      audioUrl,
      fileSizeBytes: resolvedSizeBytes,
      timestamp: timestamp ? new Date(timestamp) : new Date(),
    });

    await callRecording.save();

    console.log(`[CALL-RECORDING] Uploaded call recording for device hash=${hashId(deviceId)}, duration: ${durationSeconds}s`);

    return res.json({
      success: true,
      message: 'Call recording ingested successfully',
      recordingId: callRecording._id,
      audioUrl,
    });
  } catch (error: any) {
    console.error('[INGEST-CALL-RECORDING] Error:', error);
    return sendStorageOrServerError(res, error);
  }
};

/**
 * Direct Streaming Ingest for Large Audio Recordings (e.g. 10 hours)
 * Streams directly from the network socket into disk, using <64KB of RAM.
 */
export const ingestCallRecordingStream = async (req: Request, res: Response) => {
  try {
    const deviceId = ((req as any).deviceId || req.headers['x-device-id']) as string;
    const rawPhone = (req.headers['x-phone-number'] as string) || '';

    if (!deviceId || !rawPhone) {
      return res.status(400).json({ success: false, message: 'x-device-id and x-phone-number headers required' });
    }

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    let phoneNumber = rawPhone;
    try {
      phoneNumber = decodeURIComponent(rawPhone).trim();
    } catch (_) {
      phoneNumber = rawPhone.replace(/%2B/gi, '+').trim();
    }

    const rawContact = (req.headers['x-contact-name'] as string) || '';
    let contactName = '';
    if (rawContact) {
      try {
        contactName = decodeURIComponent(rawContact.replace(/\+/g, ' ')).trim();
      } catch (_) {
        contactName = rawContact.replace(/\+/g, ' ').trim();
      }
    }

    const callType = (req.headers['x-call-type'] as string) === 'outgoing' ? 'outgoing' : 'incoming';
    const durationSeconds = parseInt((req.headers['x-duration-seconds'] as string) || '0', 10);
    const timestampMs = parseInt((req.headers['x-timestamp'] as string) || `${Date.now()}`, 10);

    const maxStreamBytes = 50 * 1024 * 1024; // 50 MB safety cap
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let abortedForSize = false;

    req.on('data', (chunk: Buffer) => {
      if (abortedForSize) return;
      totalBytes += chunk.length;
      if (totalBytes > maxStreamBytes) {
        abortedForSize = true;
        if (!res.headersSent) {
          res.status(413).json({ success: false, message: 'Call recording stream exceeds 50MB limit' });
        }
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', async () => {
      if (abortedForSize) return;
      try {
        const buffer = Buffer.concat(chunks);
        if (buffer.length === 0) {
          return res.status(400).json({ success: false, message: 'Empty audio stream' });
        }

        const streamRawId = req.headers['x-idempotency-key'] || timestampMs;
        const streamFileId = (streamRawId && String(streamRawId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)) ||
          crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 32);
        const audioUrl = await uploadDirectBuffer(buffer, `recordings/call_recording/${deviceId}/${streamFileId}.m4a`, 'audio/mp4');

        let fileSizeBytes = buffer.length;
        if (audioUrl && audioUrl.startsWith('http')) {
          const r2Size = await headObjectSizeR2(audioUrl);
          if (r2Size > 0) {
            fileSizeBytes = r2Size;
          }
        }

        const resolvedContactName = await resolveCallRecordingContactName(deviceId, phoneNumber, contactName);
        const encPhone = encryptDeterministic(String(phoneNumber).trim(), deviceId);
        const encContactName = resolvedContactName ? encryptText(resolvedContactName, deviceId) : '';

        const callRecording = new CallRecording({
          deviceId,
          phoneNumber: encPhone,
          contactName: encContactName,
          callType,
          durationSeconds,
          audioUrl,
          fileSizeBytes,
          timestamp: new Date(timestampMs),
        });
        await callRecording.save();

        console.log(`[CALL-RECORDING-STREAM] Uploaded call recording to R2 for device hash=${hashId(deviceId)}, duration: ${durationSeconds}s, size: ${fileSizeBytes} bytes`);
        return res.json({
          success: true,
          message: 'Call recording uploaded successfully',
          audioUrl,
          recordingId: callRecording._id,
        });
      } catch (err: any) {
        console.error('[CALL-RECORDING-STREAM] Error saving record:', err);
        if (!res.headersSent) {
          return sendStorageOrServerError(res, err);
        }
      }
    });

    req.on('error', (err) => {
      console.error('[CALL-RECORDING-STREAM] Stream error:', err);
      if (!res.headersSent) {
        return res.status(500).json({ success: false, message: err.message });
      }
    });
  } catch (error: any) {
    console.error('[CALL-RECORDING-STREAM] Error:', error);
    return sendStorageOrServerError(res, error);
  }
};

/**
 * POST /api/ingest/call-recording/presigned-url
 * Direct-to-R2 presigned PUT URL for Call Recordings (Zero backend RAM/bandwidth/disk)
 */
export const getCallRecordingPresignedUrl = async (req: Request, res: Response) => {
  try {
    const { deviceId, idempotencyKey, sessionId, timestamp } = req.body;
    if (!deviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const rawId = idempotencyKey || sessionId || (timestamp ? String(timestamp) : '');
    const safeId = String(rawId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    const fileId = safeId || uuidv4();
    const objectKey = `recordings/call_recording/${deviceId}/${fileId}.m4a`;
    const presigned = await generatePresignedPutUrl(objectKey, 'audio/mp4', 900);

    return res.json({
      success: true,
      uploadUrl: presigned.uploadUrl,
      key: presigned.objectKey,
      audioUrl: presigned.cdnUrl,
      isDirectS3: presigned.isDirectS3,
    });
  } catch (error: any) {
    console.error('[CALL-RECORDING-PRESIGNED] Error:', error);
    return sendStorageOrServerError(res, error);
  }
};

/**
 * POST /api/ingest/call-recording/complete
 * Finalize metadata after direct-to-R2 PUT for Call Recording
 */
export const completeCallRecordingUpload = async (req: Request, res: Response) => {
  try {
    const {
      deviceId,
      phoneNumber,
      contactName,
      callType,
      durationSeconds,
      audioUrl,
      key,
      fileSizeBytes,
      timestamp,
    } = req.body;

    if (!deviceId || !phoneNumber || (!audioUrl && !key)) {
      return res.status(400).json({ success: false, message: 'deviceId, phoneNumber and audioUrl/key are required' });
    }

    const effectiveDeviceId = String((req as any).deviceId || deviceId);
    if (await checkQuotaBlocked(effectiveDeviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const finalAudioUrl = audioUrl || key;
    if (!isOwnedDeviceR2Object(finalAudioUrl, effectiveDeviceId, ['recordings/call_recording/'])) {
      return res.status(403).json({ success: false, message: 'Forbidden: invalid call recording object ownership or key' });
    }
    let resolvedSizeBytes = Number(fileSizeBytes) || 0;
    const r2Size = finalAudioUrl ? await headObjectSizeR2(finalAudioUrl) : 0;
    if (isR2Configured() && r2Size <= 0) {
      recordR2Failure('CallRecordingComplete', `Missing R2 object: ${finalAudioUrl}`);
      return res.status(503).json({
        success: false,
        retryable: true,
        code: 'R2_OBJECT_MISSING',
        message: 'Uploaded call recording not found in R2 storage. Please retry.',
      });
    }
    if (r2Size > 0) {
      resolvedSizeBytes = r2Size;
    }

    const resolvedContactName = await resolveCallRecordingContactName(deviceId, phoneNumber, contactName);
    const encPhone = encryptDeterministic(String(phoneNumber).trim(), deviceId);
    const encContactName = resolvedContactName ? encryptText(resolvedContactName, deviceId) : '';

    const callRecording = new CallRecording({
      deviceId,
      phoneNumber: encPhone,
      contactName: encContactName,
      callType: callType === 'outgoing' ? 'outgoing' : 'incoming',
      durationSeconds: Number(durationSeconds) || 0,
      audioUrl: finalAudioUrl,
      fileSizeBytes: resolvedSizeBytes,
      timestamp: timestamp ? new Date(timestamp) : new Date(),
    });

    await callRecording.save();

    console.log(`[CALL-RECORDING-COMPLETE] Saved R2 call recording for device hash=${hashId(deviceId)}, duration: ${durationSeconds}s, size: ${resolvedSizeBytes} bytes`);
    return res.json({
      success: true,
      message: 'Call recording completed successfully',
      recordingId: callRecording._id,
      audioUrl: finalAudioUrl,
    });
  } catch (error: any) {
    console.error('[CALL-RECORDING-COMPLETE] Error:', error);
    return sendStorageOrServerError(res, error);
  }
};

/**
 * Dedicated Ingestion endpoint for App Sessions
 */
/**
 * Dedicated Ingestion endpoint for the Notification Center. The child batches notifications
 * locally (hourly, on manual "Sync Now", or on reconnect) instead of sending one request per
 * notification, so a chatty/repeating notification never causes a request storm.
 */
export const ingestNotifications = async (req: Request, res: Response) => {
  try {
    const { deviceId, notifications } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    // Marks that a sync actually happened, for the parent's "Last Synced" label - even calls with
    // nothing new still confirm the child is reachable and up to date.
    await Device.findOneAndUpdate({ deviceId }, { $set: { lastNotificationSyncTime: new Date() } });

    if (!Array.isArray(notifications) || notifications.length === 0) {
      return res.json({ success: true, message: 'No notifications to ingest.' });
    }

    const asStringArray = (v: any, max: number): string[] | undefined => {
      if (!Array.isArray(v) || v.length === 0) return undefined;
      return v.filter((x) => x != null).map((x) => String(x).slice(0, 500)).slice(0, max);
    };

    const validNotifications = notifications.filter((n: any) => n && n.packageName && n.timestamp).slice(0, 500);

    // Pre-check existing (deviceId, packageName, timestamp) so duplicate/retried notifications never create orphan R2 images
    const existingNotifKeys = new Set<string>();
    if (validNotifications.length > 0) {
      const existingNotifs = await ChildNotification.find({
        deviceId,
        $or: validNotifications.map((n: any) => ({
          packageName: String(n.packageName).trim(),
          timestamp: new Date(n.timestamp),
        })),
      })
        .select('packageName timestamp')
        .lean();
      for (const doc of existingNotifs as any[]) {
        const tsMs = doc.timestamp ? new Date(doc.timestamp).getTime() : 0;
        existingNotifKeys.add(`${doc.packageName}::${tsMs}`);
      }
    }
    const seenNotifBatch = new Set<string>();

    const ops: any[] = [];
    for (const n of validNotifications) {
      const timestamp = new Date(n.timestamp);
      const packageName = String(n.packageName).trim();
      const dedupeKey = `${packageName}::${timestamp.getTime()}`;
      if (existingNotifKeys.has(dedupeKey) || seenNotifBatch.has(dedupeKey)) {
        continue;
      }
      seenNotifBatch.add(dedupeKey);
      const appName = n.appName ? String(n.appName).trim() : packageName;
      const rawTitle = n.title ? String(n.title).slice(0, 500) : '';
      const rawBody = n.body ? String(n.body).slice(0, 2000) : '';
      const date = (n.date && String(n.date).trim()) || getLocalDateString(n.timestamp);

      const encryptedTitle = encryptText(rawTitle, deviceId);
      const encryptedBody = encryptText(rawBody, deviceId);

      let imageKey: string | undefined = undefined;
      let imageSizeBytes = 0;
      if (n.imageBase64 && typeof n.imageBase64 === 'string' && (n.imageBase64.startsWith('data:image') || n.imageBase64.length > 200)) {
        try {
          const cleanB64 = n.imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
          const buf = Buffer.from(cleanB64, 'base64');
          if (buf.length > 0 && buf.length <= 10 * 1024 * 1024) {
            const notifHash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
            imageKey = await uploadDirectBuffer(buf, `notifications/${deviceId}/${notifHash}.jpg`, 'image/jpeg');
            imageSizeBytes = buf.length;
          }
        } catch (e: any) {
          console.warn('[NOTIF-IMAGE] Upload error:', e.message);
        }
      }

      ops.push({
        updateOne: {
          filter: { deviceId, packageName, timestamp },
          update: {
            $setOnInsert: {
              deviceId,
              packageName,
              appName,
              timestamp,
              date,
              title: encryptedTitle,
              body: encryptedBody,
              ...(imageKey ? { imageKey, imageSizeBytes } : {}),
              isRead: false,
              subText: n.subText ? encryptText(String(n.subText).slice(0, 500), deviceId) : undefined,
              bigText: n.bigText ? encryptText(String(n.bigText).slice(0, 4000), deviceId) : undefined,
              summaryText: n.summaryText ? encryptText(String(n.summaryText).slice(0, 500), deviceId) : undefined,
              infoText: n.infoText ? encryptText(String(n.infoText).slice(0, 500), deviceId) : undefined,
              category: n.category ? String(n.category).slice(0, 100) : undefined,
              number: typeof n.number === 'number' && n.number > 0 ? n.number : undefined,
              messages: asStringArray(n.messages, 50)?.map((m: string) => encryptText(m, deviceId)),
              actionLabels: asStringArray(n.actionLabels, 10),
            },
          },
          upsert: true,
        },
      });
    }

    if (ops.length > 0) {
      const docs = ops.map((op: any) => op.updateOne.update?.$setOnInsert || op.updateOne.update?.$set || op.updateOne.update);
      const enqueued = await enqueueIngestJob('notifications', { docs });
      if (enqueued) {
        return res.status(202).json({ success: true, message: `Queued ${docs.length} notifications.`, queued: true });
      }
      await ChildNotification.bulkWrite(ops, { ordered: false });
    }

    return res.json({ success: true, message: `Ingested ${ops.length} notifications.` });
  } catch (error: any) {
    console.error('[NOTIFICATIONS] Ingest error:', error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const ingestAppSessions = async (req: Request, res: Response) => {
  try {
    const { deviceId, appSessions, replaceDate } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    if (Array.isArray(appSessions) && appSessions.length > 0) {
      const sessionOps = appSessions
        .filter((s: any) => s && s.packageName && s.startTime && s.endTime && !isIgnoredSystemPackage(String(s.packageName)))
        .map((s: any) => {
          const startTime = new Date(s.startTime);
          const endTime = new Date(s.endTime);
          const durationSeconds = Number(s.durationSeconds) || Math.max(0, Math.round((endTime.getTime() - startTime.getTime()) / 1000));
          const date = (s.date && String(s.date).trim()) ? String(s.date).trim() : getLocalDateString(s.startTime);
          const packageName = String(s.packageName).trim();
          const appName = s.appName ? String(s.appName).trim() : packageName;

          return {
            updateOne: {
              filter: { deviceId, packageName, startTime },
              update: {
                $set: {
                  appName,
                  endTime,
                  durationSeconds,
                  date,
                  sessionType: s.sessionType || 'normal',
                },
              },
              upsert: true,
            },
          };
        });

      if (sessionOps.length > 0) {
        const docs = sessionOps.map((op) => ({ ...op.updateOne.filter, ...op.updateOne.update.$set }));
        const enqueued = await enqueueIngestJob('app_sessions', { docs });
        if (enqueued) {
          await Device.findOneAndUpdate({ deviceId }, { $set: { lastUsageSyncTime: new Date() } });
          return res.status(202).json({ success: true, message: 'App sessions queued successfully', queued: true });
        }
        await AppSession.bulkWrite(sessionOps, { ordered: false });
        await Device.findOneAndUpdate({ deviceId }, { $set: { lastUsageSyncTime: new Date() } });
      }
    }

    return res.json({ success: true, message: 'App sessions ingested successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Update 30-Day Historical Sync Status from Child Device
 */
export const updateDeviceSyncStatus = async (req: Request, res: Response) => {
  try {
    const { deviceId, isSyncingPastUsage, pastUsageSynced } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const updateData: any = { lastUsageSyncTime: new Date() };
    if (isSyncingPastUsage !== undefined) updateData.isSyncingPastUsage = Boolean(isSyncingPastUsage);
    if (pastUsageSynced !== undefined) updateData.pastUsageSynced = Boolean(pastUsageSynced);

    const device = await Device.findOneAndUpdate({ deviceId }, { $set: updateData }, { new: true });
    return res.json({ success: true, device });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Ingest List of All Installed User-Facing Apps on Child Device
 */
export const ingestInstalledApps = async (req: Request, res: Response) => {
  try {
    const { deviceId, installedApps, isFinalChunk, currentPackages, uninstalledTimestamps } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    if (Array.isArray(installedApps)) {
      const cleanApps = installedApps
        .filter((a: any) => a && a.packageName)
        .map((a: any) => {
          const pkg = String(a.packageName).trim();
          if (a.appIcon && pkg) {
            AppIconCache.updateOne(
              { packageName: pkg },
              { $set: { packageName: pkg, iconData: String(a.appIcon) } },
              { upsert: true }
            ).catch((e) => console.warn('[APP-ICON-CACHE] Error:', e.message));
          }
          return {
            packageName: pkg,
            appName: a.appName ? String(a.appName).trim() : pkg,
            versionName: a.versionName ? String(a.versionName) : undefined,
            versionCode: a.versionCode ? Number(a.versionCode) : undefined,
            firstInstallTime: a.firstInstallTime ? Number(a.firstInstallTime) : undefined,
            lastUpdateTime: a.lastUpdateTime ? Number(a.lastUpdateTime) : undefined,
            permissions: Array.isArray(a.permissions) ? a.permissions.map(String) : [],
            grantedPermissions: Array.isArray(a.grantedPermissions) ? a.grantedPermissions.map(String) : [],
            isSystemApp: typeof a.isSystemApp === 'boolean' ? a.isSystemApp : undefined,
            category: a.category ? String(a.category) : undefined,
            targetSdkVersion: a.targetSdkVersion ? Number(a.targetSdkVersion) : undefined,
            minSdkVersion: a.minSdkVersion ? Number(a.minSdkVersion) : undefined,
            installerPackage: a.installerPackage ? String(a.installerPackage) : undefined,
            apkSizeBytes: a.apkSizeBytes ? Number(a.apkSizeBytes) : undefined,
            apkDownloadSizeBytes: a.apkDownloadSizeBytes ? Number(a.apkDownloadSizeBytes) : undefined,
            isEnabled: typeof a.isEnabled === 'boolean' ? a.isEnabled : undefined,
            isInstalled: true,
            uninstalledAt: null,
          };
        });

      // Upsert / merge by packageName so chunked uploads accumulate correctly
      const existingDevice = await Device.findOne(
        { deviceId },
        'installedApps deviceName model name uninstalledAppNotifiedList installedAppNotifiedList installedAppsSynced parentUserId connectedAt createdAt'
      );
      const appMap = new Map<string, any>();
      if (existingDevice && Array.isArray(existingDevice.installedApps)) {
        for (const app of existingDevice.installedApps) {
          if (app && app.packageName) {
            appMap.set(app.packageName, (app as any).toObject ? (app as any).toObject() : app);
          }
        }
      }
      const hadExistingApps = appMap.size > 0;
      const isInitialSyncComplete =
        (existingDevice as any)?.installedAppsSynced === true ||
        (hadExistingApps && (existingDevice as any)?.installedAppsSynced !== false);
      const connectedAtRaw = (existingDevice as any)?.connectedAt || (existingDevice as any)?.createdAt;
      const baselineTimeMs = connectedAtRaw ? new Date(connectedAtRaw).getTime() : 0;
      const newlyInstalledApps: any[] = [];

      for (const newApp of cleanApps) {
        const prev = appMap.get(newApp.packageName);
        const installTimeMs = Number(newApp.firstInstallTime) || 0;
        const isPreExistingApp =
          !prev &&
          baselineTimeMs > 0 &&
          installTimeMs > 0 &&
          installTimeMs < baselineTimeMs - 60_000;
        if (isInitialSyncComplete && (!prev || prev.isInstalled === false) && !isPreExistingApp && newApp.isSystemApp !== true) {
          newlyInstalledApps.push(newApp);
        }
        const definedNewApp: any = { isInstalled: true, uninstalledAt: null };
        for (const [key, val] of Object.entries(newApp)) {
          if (val !== undefined) {
            definedNewApp[key] = val;
          }
        }
        appMap.set(newApp.packageName, { ...(prev || {}), ...definedNewApp });
      }

      // Handle install-state transitions on the final chunk
      const newlyUninstalledApps: any[] = [];
      const nowMs = Date.now();
      if (isFinalChunk === true && Array.isArray(currentPackages) && currentPackages.length > 0) {
        const currentPkgSet = new Set(currentPackages.map((p: any) => String(p).trim()));

        for (const [pkg, appData] of appMap.entries()) {
          if (!currentPkgSet.has(pkg)) {
            // App was present previously, but absent from currently installed packages -> uninstalled
            if (appData.isInstalled !== false) {
              appData.isInstalled = false;
              // Set uninstalledAt using the exact timestamp recorded when ACTION_PACKAGE_REMOVED fired on child
              if (!appData.uninstalledAt) {
                const tsMap = uninstalledTimestamps && typeof uninstalledTimestamps === 'object' ? uninstalledTimestamps : {};
                const recordedTs = Number((tsMap as Record<string, any>)[pkg]);
                appData.uninstalledAt = Number.isFinite(recordedTs) && recordedTs > 0 ? recordedTs : nowMs;
              }
              newlyUninstalledApps.push(appData);
            }
          } else {
            // App is currently installed on child device
            appData.isInstalled = true;
            appData.uninstalledAt = null;
          }
        }
      }

      const nextInstalledAppsSynced =
        isFinalChunk === true ? true : (isInitialSyncComplete ? true : false);

      await Device.updateOne(
        { deviceId },
        {
          $set: {
            installedApps: Array.from(appMap.values()),
            installedAppsSynced: nextInstalledAppsSynced,
          },
        },
        { upsert: !existingDevice }
      );

      // Part 2: Dispatch single-time uninstall notifications for newly uninstalled apps
      if (newlyUninstalledApps.length > 0) {
        try {
          const parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);
          if (parentUserId) {
            const parentUser = await User.findById(parentUserId);
            const lang = parentUser?.languageCode || 'en';
            const parentTz = (parentUser as any)?.timezone || (parentUser as any)?.timeZone || 'Asia/Kolkata';
            const devName = existingDevice?.deviceName || (existingDevice as any)?.name || existingDevice?.model || 'Child Device';
            const parentTopic = `parent_${parentUserId}`;

            const notifiedList: string[] = Array.isArray((existingDevice as any)?.uninstalledAppNotifiedList)
              ? [...(existingDevice as any).uninstalledAppNotifiedList]
              : [];
            const newlyNotifiedKeys: string[] = [];

            for (const uninstalledApp of newlyUninstalledApps) {
              const pkg = uninstalledApp.packageName;
              const uTime = uninstalledApp.uninstalledAt || nowMs;
              const dedupKey = `${deviceId}_${pkg}_${uTime}`;
              if (notifiedList.includes(dedupKey)) {
                continue;
              }

              // Check if app had an AppBlockRule(isBlocked: true) or AppLimit(isEnabled: true)
              const [blockRule, appLimit] = await Promise.all([
                AppBlockRule.findOne({ deviceId, packageName: pkg, isBlocked: true }).lean(),
                AppLimit.findOne({ deviceId, packageName: pkg, isEnabled: true }).lean(),
              ]);
              const isRestricted = Boolean(blockRule || appLimit);

              const dateTimeStr = formatRelativeDateTimeForNotification(new Date(uTime), lang, parentTz);
              const templateKey = isRestricted ? 'DEVICE_APP_UNINSTALLED_RESTRICTED' : 'DEVICE_APP_UNINSTALLED';
              const appName = uninstalledApp.appName || pkg;

              await sendLocalizedFcmTopicNotification(
                parentTopic,
                templateKey,
                {
                  appName,
                  deviceName: devName,
                  childDeviceName: devName,
                  dateTime: dateTimeStr,
                },
                lang,
                {
                  type: 'APP_UNINSTALLED',
                  deviceId: String(deviceId),
                  packageName: pkg,
                  appName,
                  uninstalledAt: String(uTime),
                  isRestricted: isRestricted ? 'true' : 'false',
                  timezone: parentTz,
                }
              );

              newlyNotifiedKeys.push(dedupKey);
            }

            if (newlyNotifiedKeys.length > 0) {
              await Device.updateOne(
                { deviceId },
                { $addToSet: { uninstalledAppNotifiedList: { $each: newlyNotifiedKeys } } }
              );
            }
          }
        } catch (notifErr: any) {
          console.warn('[APP-UNINSTALL-NOTIF-WARN]', notifErr?.message);
        }
      }

      // Part 3: Dispatch single-time install notifications for newly installed non-system apps
      if (newlyInstalledApps.length > 0) {
        try {
          const parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);
          if (parentUserId) {
            const parentUser = await User.findById(parentUserId);
            const lang = parentUser?.languageCode || 'en';
            const parentTz = (parentUser as any)?.timezone || (parentUser as any)?.timeZone || 'Asia/Kolkata';
            const devName = existingDevice?.deviceName || (existingDevice as any)?.name || existingDevice?.model || 'Child Device';
            const parentTopic = `parent_${parentUserId}`;

            const notifiedInstallList: string[] = Array.isArray((existingDevice as any)?.installedAppNotifiedList)
              ? [...(existingDevice as any).installedAppNotifiedList]
              : [];
            const newlyNotifiedInstallKeys: string[] = [];

            for (const installedApp of newlyInstalledApps) {
              const pkg = installedApp.packageName;
              const iTime = installedApp.firstInstallTime || nowMs;
              const dedupKey = `${deviceId}_${pkg}_${iTime}`;
              if (notifiedInstallList.includes(dedupKey) || newlyNotifiedInstallKeys.includes(dedupKey)) {
                continue;
              }

              const dateTimeStr = formatRelativeDateTimeForNotification(new Date(iTime), lang, parentTz);
              const appName = installedApp.appName || pkg;

              await sendLocalizedFcmTopicNotification(
                parentTopic,
                'DEVICE_APP_INSTALLED',
                {
                  appName,
                  deviceName: devName,
                  childDeviceName: devName,
                  dateTime: dateTimeStr,
                },
                lang,
                {
                  type: 'APP_INSTALLED',
                  deviceId: String(deviceId),
                  packageName: pkg,
                  appName,
                  installedAt: String(iTime),
                  timezone: parentTz,
                }
              );

              newlyNotifiedInstallKeys.push(dedupKey);
            }

            if (newlyNotifiedInstallKeys.length > 0) {
              await Device.updateOne(
                { deviceId },
                { $addToSet: { installedAppNotifiedList: { $each: newlyNotifiedInstallKeys } } }
              );
            }
          }
        } catch (notifErr: any) {
          console.warn('[APP-INSTALL-NOTIF-WARN]', notifErr?.message);
        }
      }
    }

    return res.json({ success: true, message: 'Installed apps updated successfully.' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Batch Ingest Location History from Child App (5-minute periodic queue or hourly sync)
 */
export const ingestLocationHistory = async (req: Request, res: Response) => {
  try {
    const rawItems = req.body.locations || req.body.logs || req.body.data || (Array.isArray(req.body) ? req.body : [req.body]);
    const topDeviceId = req.body.deviceId;

    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid or empty location payload' });
    }

    const targetDeviceId = topDeviceId || (Array.isArray(rawItems) && rawItems.length > 0 ? rawItems[0]?.deviceId : null);
    if (!targetDeviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }
    if (await checkQuotaBlocked(targetDeviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const docsToInsert: any[] = [];
    let latestLoc: any = null;

    for (const item of rawItems) {
      const deviceId = item.deviceId || topDeviceId;
      if (!deviceId || typeof item.latitude !== 'number' || typeof item.longitude !== 'number') continue;

      const ts = item.timestamp ? new Date(item.timestamp) : new Date();
      const dateStr = (item.date && String(item.date).trim()) ? String(item.date).trim() : getLocalDateString(ts);
      const speed = typeof item.speed === 'number' ? Math.max(0, item.speed) : 0;

      const rawLocName = item.locationName || item.address || '';
      const rawLocAddr = item.locationAddress || item.locationName || item.address || '';
      const encLat = encryptText(String(item.latitude), deviceId);
      const encLng = encryptText(String(item.longitude), deviceId);
      const encLocName = rawLocName ? encryptText(String(rawLocName), deviceId) : '';
      const encLocAddr = rawLocAddr ? encryptText(String(rawLocAddr), deviceId) : '';

      const doc = {
        deviceId,
        latitude: encLat,
        longitude: encLng,
        altitude: item.altitude || 0,
        speed,
        heading: item.heading || item.bearing || 0,
        accuracy: item.accuracy || 0,
        locationName: encLocName,
        locationAddress: encLocAddr,
        activityType: item.activityType || (speed > 5 ? 'IN_VEHICLE' : (speed > 1.5 ? 'WALKING' : 'STILL')),
        isMoving: typeof item.isMoving === 'boolean' ? item.isMoving : speed > 1.5,
        isLive: !!item.isLive,
        date: dateStr,
        timestamp: ts,
      };

      docsToInsert.push(doc);

      if (!latestLoc || ts.getTime() > latestLoc.updatedAt.getTime()) {
        latestLoc = {
          latitude: encLat,
          longitude: encLng,
          altitude: item.altitude || 0,
          speed,
          heading: item.heading || item.bearing || 0,
          accuracy: item.accuracy || 0,
          address: encLocAddr,
          activityType: doc.activityType,
          isMoving: doc.isMoving,
          batteryLevel: item.batteryLevel,
          updatedAt: ts,
        };
      }
    }

    if (docsToInsert.length > 0) {
      const enqueued = await enqueueIngestJob('location_history', { docs: docsToInsert });
      if (enqueued) {
        if (latestLoc && topDeviceId) {
          await Device.findOneAndUpdate(
            { deviceId: topDeviceId },
            {
              $set: {
                lastLocation: latestLoc,
                isOnline: true,
                lastSeenAt: new Date(),
                appRemoved: false,
                appRemovedAt: null,
                appRemovedNotifiedAt: null,
              },
            }
          );
        }
        return res.status(202).json({ success: true, count: docsToInsert.length, queued: true });
      }

      const ops = docsToInsert.map((doc) => ({
        updateOne: {
          filter: { deviceId: doc.deviceId, timestamp: doc.timestamp },
          update: { $set: doc },
          upsert: true,
        },
      }));
      await LocationLog.bulkWrite(ops, { ordered: false });
    }

    const locSyncDeviceId = topDeviceId || (docsToInsert[0]?.deviceId) || targetDeviceId;
    if (locSyncDeviceId && latestLoc) {
      await Device.findOneAndUpdate(
        { deviceId: locSyncDeviceId },
        {
          $set: {
            lastLocationSyncTime: new Date(),
            lastLocation: latestLoc,
          },
        }
      );
    }

    return res.json({ success: true, count: docsToInsert.length });
  } catch (error: any) {
    console.error('[INGEST-LOCATION-HISTORY] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Ingest Real-Time Live Location Point from Child Device (High precision stream during live view)
 */
export const ingestLiveLocation = async (req: Request, res: Response) => {
  try {
    const {
      deviceId,
      latitude,
      longitude,
      altitude,
      speed,
      heading,
      accuracy,
      locationName,
      locationAddress,
      activityType,
      isMoving,
      batteryLevel,
      timestamp,
    } = req.body;

    if (!deviceId || typeof latitude !== 'number' || typeof longitude !== 'number') {
      return res.status(400).json({ success: false, message: 'deviceId, latitude, and longitude are required' });
    }

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const ts = timestamp ? new Date(timestamp) : new Date();
    const dateStr = getLocalDateString(ts);
    const speedVal = typeof speed === 'number' ? Math.max(0, speed) : 0;
    const addressStr = locationAddress || locationName || '';
    const resolvedActivity = activityType || (speedVal > 5 ? 'IN_VEHICLE' : (speedVal > 1.5 ? 'WALKING' : 'STILL'));

    const encLat = encryptText(String(latitude), deviceId);
    const encLng = encryptText(String(longitude), deviceId);
    const encAddress = addressStr ? encryptText(String(addressStr), deviceId) : '';

    const doc = new LocationLog({
      deviceId,
      latitude: encLat,
      longitude: encLng,
      altitude: altitude || 0,
      speed: speedVal,
      heading: heading || 0,
      accuracy: accuracy || 0,
      locationName: encAddress,
      locationAddress: encAddress,
      activityType: resolvedActivity,
      isMoving: typeof isMoving === 'boolean' ? isMoving : speedVal > 1.5,
      isLive: true,
      date: dateStr,
      timestamp: ts,
    });

    await doc.save();

    const lastLocObj = {
      latitude: encLat,
      longitude: encLng,
      altitude: altitude || 0,
      speed: speedVal,
      heading: heading || 0,
      accuracy: accuracy || 0,
      address: encAddress,
      activityType: resolvedActivity,
      isMoving: typeof isMoving === 'boolean' ? isMoving : speedVal > 1.5,
      batteryLevel: batteryLevel || 100,
      updatedAt: ts,
    };

    await Device.findOneAndUpdate(
      { deviceId },
      {
        $set: {
          lastLocationSyncTime: new Date(),
          lastLocation: lastLocObj,
        },
      }
    );

    return res.json({
      success: true,
      location: { ...doc.toObject(), latitude, longitude, locationName: addressStr, locationAddress: addressStr },
      lastLocation: { ...lastLocObj, latitude, longitude, address: addressStr },
    });
  } catch (error: any) {
    console.error('[INGEST-LIVE-LOCATION] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Batch Ingest Real Driving Trips from Child App
 */
export const ingestDrivingTrips = async (req: Request, res: Response) => {
  try {
    const rawTripsRaw = req.body.trips || req.body.drivingTrips || (Array.isArray(req.body) ? req.body : []);
    const topDeviceId = req.body.deviceId;
    if (!Array.isArray(rawTripsRaw) || rawTripsRaw.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid or empty driving trips payload' });
    }
    const rawTrips = rawTripsRaw.slice(0, 200);

    const targetDeviceId = topDeviceId || (Array.isArray(rawTrips) && rawTrips.length > 0 ? rawTrips[0]?.deviceId : null);
    if (!targetDeviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }
    if (await checkQuotaBlocked(targetDeviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const insertedOrUpdated: any[] = [];
    for (const item of rawTrips) {
      const deviceId = item.deviceId || topDeviceId;
      if (!deviceId || !item.tripId) continue;

      const distKm = Number(item.distanceKm) || 0;
      const durationSeconds = Number(item.durationSeconds) || 0;

      // Filter out false positive/minor trips and indoor/home walking drift
      const rawAvg = Number(item.avgSpeedKmH) || 0;
      const rawPeak = Number(item.maxSpeedKmH) || 0;
      const isMinorWalking =
        String(item.activityMode || '').toUpperCase() === 'WALKING' &&
        rawPeak <= 15 &&
        (distKm < 0.35 || (durationSeconds < 120 && rawAvg < 2.5));

      if (distKm < 0.05 || durationSeconds < 30 || isMinorWalking) {
        console.log(`[INGEST-DRIVING-TRIPS] Discarded minor/false trip ${item.tripId} (dist: ${distKm}km, dur: ${durationSeconds}s)`);
        continue;
      }

      const childTz = await resolveChildTimeZone(deviceId);
      const parseTripDate = (rawStr?: any, rawMs?: any): Date => {
        if (typeof rawMs === 'number' && rawMs > 0) {
          return new Date(rawMs < 1e11 ? rawMs * 1000 : rawMs);
        }
        if (!rawStr) return new Date();
        const str = String(rawStr).trim();
        if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?$/.test(str)) {
          return parseNaiveDateInTimeZone(str, childTz);
        }
        return new Date(str);
      };

      const startTime = parseTripDate(item.startTime, item.startTimeMs);
      const endTime = parseTripDate(item.endTime, item.endTimeMs);
      const dateStr = item.date || getLocalDateString(startTime, childTz);

      const avgSpd = Math.min(120, Number(item.avgSpeedKmH) || 0);
      const rawMaxSpd = Number(item.maxSpeedKmH) || 0;
      const maxSpd = Math.min(120, Math.max(avgSpd, rawMaxSpd));

      const rawMode = String(item.activityMode || '').toUpperCase();
      // Classify by the trip's PEAK speed, not just the average. A real drive through city traffic or
      // a short hop can have avg <= 15 km/h yet clearly be a vehicle - the old avg-only rule wrongly
      // forced those to WALKING. Nobody walks/runs faster than ~25 km/h, and we also trust the child's
      // own DRIVING call when it saw a vehicle-speed spike (max > 18). Only then fall back to avg speed.
      const activityMode =
        (maxSpd > 25 || (rawMode === 'DRIVING' && maxSpd > 18)) ? 'DRIVING'
        : (rawMode === 'WALKING' || rawMode === 'RUNNING' || avgSpd <= 15) ? 'WALKING'
        : 'DRIVING';

      const rawRoute = Array.isArray(item.routePoints) ? item.routePoints : [];
      const cleanRoute = rawRoute.filter((p: any) => p && typeof p.latitude === 'number' && typeof p.longitude === 'number');

      const startLatNum = Number(item.startLat) || 0;
      const startLngNum = Number(item.startLng) || 0;
      const endLatNum = Number(item.endLat) || 0;
      const endLngNum = Number(item.endLng) || 0;

      const calcDistMeters = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
        if (!lat1 || !lon1 || !lat2 || !lon2) return 0;
        const R = 6371000;
        const dLat = ((lat2 - lat1) * Math.PI) / 180;
        const dLon = ((lon2 - lon1) * Math.PI) / 180;
        const a =
          Math.sin(dLat / 2) * Math.sin(dLat / 2) +
          Math.cos((lat1 * Math.PI) / 180) *
            Math.cos((lat2 * Math.PI) / 180) *
            Math.sin(dLon / 2) *
            Math.sin(dLon / 2);
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      };

      const rawStops = Array.isArray(item.stops) ? item.stops : [];
      const cleanStops = rawStops
        .filter((s: any) => {
          if (!s || typeof s.latitude !== 'number' || typeof s.longitude !== 'number') return false;
          const sLat = Number(s.latitude);
          const sLng = Number(s.longitude);
          if (startLatNum && startLngNum && calcDistMeters(sLat, sLng, startLatNum, startLngNum) <= 150) return false;
          if (endLatNum && endLngNum && calcDistMeters(sLat, sLng, endLatNum, endLngNum) <= 150) return false;
          return true;
        })
        .map((s: any) => ({
          latitude: Number(s.latitude),
          longitude: Number(s.longitude),
          startTime: s.startTime ? new Date(s.startTime) : new Date(),
          endTime: s.endTime ? new Date(s.endTime) : new Date(),
          durationSeconds: Number(s.durationSeconds) || 0,
          durationText: s.durationText || '0m00s',
          address: s.address || '',
          hasWalking: s.hasWalking === true || s.hasWalking === 'true',
          startWalkTime: s.startWalkTime ? new Date(s.startWalkTime) : undefined,
          endWalkTime: s.endWalkTime ? new Date(s.endWalkTime) : undefined,
          walkDurationSeconds: Number(s.walkDurationSeconds) || 0,
          walkDurationText: s.walkDurationText || '0m00s',
          walkDistanceMeters: Number(s.walkDistanceMeters) || 0,
          walkRadiusMeters: Number(s.walkRadiusMeters) || 0,
        }));

      const encryptedRoute = cleanRoute.map((p: any) => ({
        ...p,
        latitude: encryptText(String(p.latitude), deviceId),
        longitude: encryptText(String(p.longitude), deviceId),
        address: p.address ? encryptText(String(p.address), deviceId) : '',
      }));

      const encryptedStops = cleanStops.map((s: any) => ({
        ...s,
        latitude: encryptText(String(s.latitude), deviceId),
        longitude: encryptText(String(s.longitude), deviceId),
        address: s.address ? encryptText(String(s.address), deviceId) : '',
      }));

      const docData: any = {
        deviceId,
        tripId: item.tripId,
        status: item.status || 'Completed',
        activityMode,
        distanceKm: Math.round(distKm * 100.0) / 100.0,
        durationSeconds,
        durationText: item.durationText || '0m00s',
        avgSpeedKmH: avgSpd,
        maxSpeedKmH: maxSpd,
        startTime,
        endTime,
        startAddress: item.startAddress ? encryptText(String(item.startAddress), deviceId) : '',
        endAddress: item.endAddress ? encryptText(String(item.endAddress), deviceId) : '',
        startLat: encryptText(String(startLatNum), deviceId),
        startLng: encryptText(String(startLngNum), deviceId),
        endLat: encryptText(String(endLatNum), deviceId),
        endLng: encryptText(String(endLngNum), deviceId),
        routePoints: encryptedRoute,
        stops: encryptedStops,
        date: dateStr,
      };

      const resDoc = await DrivingTrip.findOneAndUpdate(
        { deviceId, tripId: item.tripId },
        { $set: docData },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      if (resDoc) insertedOrUpdated.push(resDoc);
    }

    if (topDeviceId) {
      await Device.findOneAndUpdate({ deviceId: topDeviceId }, { $set: { lastDrivingSyncTime: new Date() } });
    }

    return res.json({ success: true, count: insertedOrUpdated.length });
  } catch (error: any) {
    console.error('[INGEST-DRIVING-TRIPS] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Batch Ingest Keyboard Logs from Child App
 */
export const ingestKeyboardLogs = async (req: Request, res: Response) => {
  try {
    const rawLogs = req.body.logs || req.body.keyboardLogs || (Array.isArray(req.body) ? req.body : []);
    const topDeviceId = req.body.deviceId;
    if (!Array.isArray(rawLogs) || rawLogs.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid or empty keyboard logs payload' });
    }

    const targetDeviceId = topDeviceId || (Array.isArray(rawLogs) && rawLogs.length > 0 ? rawLogs[0]?.deviceId : null);
    if (!targetDeviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }
    if (await checkQuotaBlocked(targetDeviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    const docsToInsert: any[] = [];
    for (const item of rawLogs) {
      const deviceId = item.deviceId || topDeviceId;
      if (!deviceId || !item.matchedKeyword) continue;

      let screenshotUrl = item.screenshotUrl || '';
      let screenshotBytes = Number(item.fileSizeBytes) || 0; // real R2 bytes of the screenshot
      // If base64 screenshot provided, upload to Cloudflare R2
      if (!screenshotUrl && item.screenshotBase64) {
        try {
          const cleanBase64 = item.screenshotBase64.replace(/^data:image\/\w+;base64,/, '');
          const buffer = Buffer.from(cleanBase64, 'base64');
          screenshotBytes = buffer.length; // exact bytes stored in R2
          const kbRawId = item.idempotencyKey || item.reqId || item.timestamp;
          const kbFileId = (kbRawId && String(kbRawId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)) ||
            crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 32);
          screenshotUrl = await uploadDirectBuffer(buffer, `keyboard-captures/${deviceId}/${kbFileId}.webp`, 'image/webp');
        } catch (e: any) {
          console.warn('[INGEST-KEYBOARD] R2 image upload warning:', e?.message);
        }
      }
      // Authoritative R2 bytes: always HEAD R2 when URL is present (unless already uploaded from buffer above)
      if (screenshotUrl && !item.screenshotBase64) {
        const r2Size = await headObjectSizeR2(screenshotUrl);
        if (r2Size > 0) {
          screenshotBytes = r2Size;
        }
      }

      if (item.appIcon && item.packageName) {
        AppIconCache.updateOne(
          { packageName: String(item.packageName).trim() },
          { $set: { packageName: String(item.packageName).trim(), iconData: String(item.appIcon) } },
          { upsert: true }
        ).catch((e) => console.warn('[APP-ICON-CACHE] Error:', e.message));
      }

      let screenshotKey = '';
      if (screenshotUrl) {
        if (screenshotUrl.includes('/uploads/')) {
          screenshotKey = screenshotUrl.substring(screenshotUrl.indexOf('/uploads/') + '/uploads/'.length);
        } else if (screenshotUrl.startsWith('http://') || screenshotUrl.startsWith('https://')) {
          try {
            const parsed = new URL(screenshotUrl);
            screenshotKey = parsed.pathname.startsWith('/') ? parsed.pathname.substring(1) : parsed.pathname;
          } catch (_e) { screenshotKey = screenshotUrl; }
        } else {
          screenshotKey = screenshotUrl;
        }
      }

      docsToInsert.push({
        deviceId,
        matchedKeyword: encryptDeterministic(String(item.matchedKeyword).trim(), deviceId),
        packageName: String(item.packageName || 'unknown').trim(),
        appName: String(item.appName || item.packageName || 'App').trim(),
        capturedText: encryptText(item.capturedText || '', deviceId),
        screenshotBase64: '',
        screenshotKey: screenshotKey || undefined,
        screenshotUrl: screenshotUrl || '',
        fileSizeBytes: screenshotUrl ? screenshotBytes : 0,
        timestamp: item.timestamp ? new Date(item.timestamp) : new Date(),
      });
    }

    const targetDevId = topDeviceId || docsToInsert[0]?.deviceId;

    if (docsToInsert.length > 0) {
      const enqueued = await enqueueIngestJob('keyboard_logs', { docs: docsToInsert });
      if (enqueued) {
        if (targetDevId) {
          await Device.findOneAndUpdate({ deviceId: targetDevId }, { $set: { lastKeyboardSyncTime: new Date() } });
        }
        return res.status(202).json({ success: true, count: docsToInsert.length, queued: true });
      }

      const ops = docsToInsert.map((d: any) => ({
        updateOne: {
          filter: {
            deviceId: d.deviceId,
            timestamp: d.timestamp,
            matchedKeyword: d.matchedKeyword,
            packageName: d.packageName,
          },
          update: { $set: d },
          upsert: true,
        },
      }));
      await KeyboardLog.bulkWrite(ops, { ordered: false });
    }

    if (targetDevId) {
      await Device.findOneAndUpdate({ deviceId: targetDevId }, { $set: { lastKeyboardSyncTime: new Date() } });
    }

    return res.json({ success: true, count: docsToInsert.length });
  } catch (error: any) {
    console.error('[INGEST-KEYBOARD-LOGS] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Batch Upload Social Chat Messages (WhatsApp, Instagram, Messenger, Facebook, Snapchat)
 */
export const ingestChatMessagesBatch = async (req: Request, res: Response) => {
  try {
    const rawEvents = req.body.messages || req.body.events || req.body.logs || (Array.isArray(req.body) ? req.body : [req.body]);
    const topDeviceId = req.body.deviceId || (Array.isArray(rawEvents) && rawEvents[0]?.deviceId) || (req as any).device?.deviceId;

    if (!topDeviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }

    if (await checkQuotaBlocked(topDeviceId)) {
      return res.status(403).json({
        success: false,
        code: 'SUBSCRIPTION_INACTIVE',
        uploadBlocked: true,
        message: 'Subscription inactive or storage full. Upload rejected.',
      });
    }

    // Gating check: Active plan must permit social chat history storage
    const parentUserId = await StorageAccountingService.resolveParentUserId(topDeviceId);
    if (parentUserId) {
      const sub = await Subscription.findOne({ parentUserId }).lean();
      if (sub && sub.planSnapshot && sub.planSnapshot.isAllowSocialAppChatHistory === false) {
        return res.status(200).json({
          success: true,
          stored: 0,
          message: 'Chat history not permitted by active plan',
        });
      }
    }

    const items = Array.isArray(rawEvents) ? rawEvents : [rawEvents];
    const docsToInsert: any[] = [];
    let lastValidTime: number = Date.now();

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== 'object') continue;
      const deviceId = item.deviceId || topDeviceId;
      const packageName = (item.packageName || '').trim();
      const contactId = (item.contactId || item.contactName || '').trim();
      const sanitizeContact = (name: string): string => {
        return name
          .replace(/\s*\(\d+\s*(?:messages?|unread(?:\s*messages?)?|new(?:\s*messages?)?|msgs?)?\)/gi, '')
          .replace(/\s*\(\d+\)$/, '')
          .trim();
      };
      const cleanContactName = sanitizeContact((item.contactName || contactId).trim().replace(/\.+$/, ''));
      const cleanContactId = sanitizeContact((item.contactId || item.contactName || '').trim().replace(/\.+$/, ''));
      const contactLower = cleanContactName.toLowerCase();
      if (
        !cleanContactName ||
        contactLower === 'chats' ||
        contactLower === 'messages' ||
        contactLower === 'communities' ||
        contactLower === 'community' ||
        contactLower === 'new community' ||
        contactLower === 'new group' ||
        contactLower === 'new broadcast' ||
        contactLower.startsWith('meta ai') ||
        contactLower === "what's up?" ||
        contactLower === "what's up" ||
        contactLower === "whats up" ||
        contactLower === 'search'
      ) {
        continue;
      }

      const contactName = cleanContactName;
      const contactNumber = (item.contactNumber || '').trim();
      let direction = item.direction === 'sent' ? 'sent' : 'received';
      const type = ['text', 'image', 'video', 'audio', 'reel', 'snap', 'call'].includes(item.type) ? item.type : 'text';
      let text = (item.text || '').trim();

      // Server-side cleaning for Facebook Messenger accessibility boilerplate
      if (packageName === 'com.facebook.orca' || packageName === 'com.facebook.katana') {
        text = text.replace(/,?\s*double tap[\s\S]*$/i, '').trim();
        text = text.replace(/[\s\n]*(delivered|seen|sent)(\s+.*)?$/i, '').trim();
        const lowerT = text.toLowerCase();
        if (
          !lowerT ||
          lowerT.startsWith('delivered') ||
          lowerT.startsWith('seen') ||
          lowerT.startsWith('sent') ||
          lowerT.startsWith('sending') ||
          lowerT.startsWith('double tap') ||
          lowerT.includes('double tap to see')
        ) {
          continue;
        }

        const replyMatch = text.match(/^(.*? replied to (?:you|[^,\n]+))[\s\n]+([\s\S]*?)[\s\n]+([A-Za-z0-9_ ]+),\s*([\s\S]*)$/);
        if (replyMatch) {
          text = replyMatch[4].trim();
        } else if (contactName && text.toLowerCase().startsWith(contactName.toLowerCase() + ',')) {
          text = text.substring(contactName.length + 1).trim();
        }
      }
      const callType = item.callType || null;
      const callDurationSec = typeof item.callDurationSec === 'number' ? item.callDurationSec : null;

      // Discard blank/empty text messages that have no content or attachment
      if (type === 'text' && !text && !callType) {
        continue;
      }

      // Defensive check: Reject obvious date divider text server-side too
      if (type === 'text' && text) {
        const lowerText = text.trim().toLowerCase();
        if (
          lowerText === 'today' ||
          lowerText === 'yesterday' ||
          /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i.test(lowerText) ||
          /^\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(\s+\d{4})?$/i.test(lowerText) ||
          /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(,?\s+\d{4})?$/i.test(lowerText) ||
          /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(lowerText)
        ) {
          continue;
        }
      }

      const orderIndex = typeof item.orderIndex === 'number' ? item.orderIndex : i;
      const capturedAt = item.capturedAt ? new Date(item.capturedAt) : new Date();

      // Resolve real timestamp: if absent, derive from lastValidTime + orderIndex gap
      let resolvedTimestamp: Date;
      if (item.timestamp) {
        resolvedTimestamp = new Date(item.timestamp);
        lastValidTime = resolvedTimestamp.getTime();
      } else {
        resolvedTimestamp = new Date(lastValidTime + (orderIndex * 1000));
      }

      // Compute normalized descriptor / text for hash
      const normalizedContent = type === 'text'
        ? text.toLowerCase()
        : `[${type}:${callType || ''}:${callDurationSec || ''}]`;

      // Stable short hash (djb2 or crypto)
      let hash = 5381;
      for (let c = 0; c < normalizedContent.length; c++) {
        hash = ((hash << 5) + hash) + normalizedContent.charCodeAt(c);
        hash |= 0;
      }
      const textHash = (hash >>> 0).toString(36);

      // Truncate timestamp to minute boundary for stable upsert
      const minuteFloor = new Date(resolvedTimestamp);
      minuteFloor.setSeconds(0, 0);

      const intraKey = item.intraKey ? String(item.intraKey).trim() : null;

      docsToInsert.push({
        deviceId,
        packageName,
        contactId: cleanContactId,
        contactName: encryptText(contactName, deviceId),
        contactNumber: contactNumber ? encryptDeterministic(contactNumber, deviceId) : '',
        direction,
        type,
        text: encryptText(text, deviceId),
        _isShortPlainText: text.trim().length <= 6,
        callType,
        callDurationSec,
        orderIndex,
        capturedAt,
        textHash,
        intraKey,
        timestamp: resolvedTimestamp,
        minuteFloor,
      });
    }

    if (docsToInsert.length > 0) {
      const ops = docsToInsert.map((d: any) => {
        const { minuteFloor, _isShortPlainText, ...docData } = d;
        const minuteCeil = new Date(minuteFloor.getTime() + 60000);
        const filter: any = {
          deviceId: d.deviceId,
          packageName: d.packageName,
          contactId: d.contactId,
          direction: d.direction,
          type: d.type,
          textHash: d.textHash,
        };
        if (d.packageName === 'com.snapchat.android') {
          // Snapchat messages have stable timeline intraKeys (snap_$gSeq).
          // Always match by (deviceId, packageName, contactId, intraKey) to update in place and guarantee 0 duplicates.
          if (d.intraKey) {
            filter.intraKey = d.intraKey;
          }
        } else if (d.packageName === 'com.instagram.android') {
          // For Instagram:
          // Unique messages (sentences/conversations, length > 6):
          // Match by (deviceId, packageName, contactId, direction, type, textHash)
          // so any prior provisional date or shifted intraKey is updated in place, preventing cross-date duplicates!
          // Short repeated tokens (e.g. "ok", "hi") still use intraKey to differentiate occurrences.
          if (_isShortPlainText && d.intraKey) {
            filter.intraKey = d.intraKey;
          }
        } else if (d.intraKey) {
          filter.intraKey = d.intraKey;
        } else {
          filter.timestamp = { $gte: minuteFloor, $lt: minuteCeil };
        }
        return {
          updateOne: {
            filter,
            update: { $set: docData },
            upsert: true,
          },
        };
      });
      await ChatMessage.bulkWrite(ops, { ordered: false });

      try {
        const parentUserId = await StorageAccountingService.resolveParentUserId(topDeviceId);
        if (parentUserId) {
          const estimatedBytes = docsToInsert.length * 300;
          await StorageAccountingService.updateStorage(parentUserId, topDeviceId, 'chat', estimatedBytes);
        }
      } catch (err: any) {
        console.warn('[INGEST-CHAT-STORAGE-WARNING]', err?.message);
      }
    }

    if (topDeviceId) {
      await Device.findOneAndUpdate({ deviceId: topDeviceId }, { $set: { lastChatSyncTime: new Date() } });
    }

    return res.json({ success: true, count: docsToInsert.length });
  } catch (error: any) {
    console.error('[INGEST-CHAT-MESSAGES] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};






