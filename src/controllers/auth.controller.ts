import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import rateLimit from 'express-rate-limit';
import RedisStore from 'rate-limit-redis';
import { User } from '../models/User';
import { config } from '../config/env';
import { connectDatabase } from '../config/database';
import { verifyFirebaseToken, normalizeProvider, ensureFirebaseAdminInitialized } from '../services/firebaseAuth.service';
import admin from 'firebase-admin';
import { isDisposableEmail, validateEmailDomainStrict } from '../utils/disposableEmail';
import { normalizeEmail } from '../utils/normalizeEmail';
import { cacheService, getRedisClient } from '../services/cache.service';
import { getSignalingIo } from '../signaling/webrtc.signaling';
import { TrialLedger } from '../models/TrialLedger';
import { recordTrialOrPlanUsage } from './subscription.controller';
import { encryptText, decryptText } from '../utils/crypto.utils';
import { unsubscribeTokenFromTopic } from '../services/fcm.service';

/**
 * IP-based Rate Limiter for Authentication Gateway (Protection against brute force & flooding)
 */
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // limit each IP to 100 requests per 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: true,
  store: getRedisClient()
    ? new RedisStore({
        // @ts-ignore
        sendCommand: (...args: string[]) => getRedisClient()!.call(...args),
        prefix: 'rla:',
      })
    : undefined,
  message: {
    success: false,
    message: 'Too many authentication attempts from this IP, please try again after 15 minutes.',
  },
});

/**
 * Extracts the portion before '.', before digits (0-9), or before '@'
 * and capitalizes the first letter (e.g., "ronakpatel.delogico@gmail.com" -> "Ronakpatel").
 */
export function formatCleanNameFromEmail(email?: string, explicitName?: string): string {
  if (explicitName && explicitName.trim() && explicitName.trim().toLowerCase() !== 'parent user') {
    const trimmed = explicitName.trim();
    if (trimmed.includes(' ') && !trimmed.includes('@') && !trimmed.includes('.')) {
      return trimmed;
    }
    let clean = trimmed;
    if (clean.includes('@')) clean = clean.split('@')[0];
    if (clean.includes('.')) clean = clean.split('.')[0];
    if (clean.includes('_')) clean = clean.split('_')[0];
    const match = clean.match(/^[a-zA-Z]+/);
    if (match && match[0]) clean = match[0];
    if (clean) return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
  }
  let clean = (email || '').split('@')[0] || '';
  if (clean.includes('.')) clean = clean.split('.')[0];
  if (clean.includes('_')) clean = clean.split('_')[0];
  const match = clean.match(/^[a-zA-Z]+/);
  if (match && match[0]) clean = match[0];
  if (!clean) return 'Parent User';
  return clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
}

/**
 * Unified Firebase Authentication Gateway (Google, Email/Password, Apple)
 *
 * Accepts Firebase ID Token, verifies via Firebase Admin SDK,
 * links account idempotently by email and firebaseUid,
 * enforces canonical email normalization (preventing alias trial abuse),
 * validates email verification status, and issues the system JWT.
 */
export const authenticateFirebase = async (req: Request, res: Response) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      await connectDatabase();
    }
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        success: false,
        message: 'Database is connecting to cloud server. Please try again in 5 seconds.',
      });
    }

    const {
      idToken,
      provider: clientProvider,
      platform: clientPlatform,
      deviceName: clientDeviceName,
    } = req.body;

    const rawDevId = req.headers['x-device-id'] || req.headers['device-id'] || req.headers['x-device-uuid'] || req.body?.deviceId || '';
    const deviceId = (typeof rawDevId === 'string' ? rawDevId : Array.isArray(rawDevId) ? rawDevId[0] : '').trim();

    if (!idToken || typeof idToken !== 'string') {
      return res.status(400).json({ success: false, message: 'Firebase authentication token is required.' });
    }

    let decoded;
    try {
      decoded = await verifyFirebaseToken(idToken);
    } catch (tokenErr: any) {
      console.error('[FIREBASE-VERIFY-ERROR]', tokenErr.message);
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired Firebase authentication token. Please sign in again.',
      });
    }

    if (!decoded || !decoded.uid) {
      return res.status(401).json({ success: false, message: 'Invalid Firebase authentication token.' });
    }

    const firebaseUid = decoded.uid;
    const rawEmail = decoded.email ? decoded.email.trim() : undefined;
    const email = rawEmail ? rawEmail.toLowerCase() : undefined;
    const normEmail = email ? normalizeEmail(email) : undefined;
    const name = decoded.name || (email ? email.split('@')[0] : 'Parent User');
    const provider = normalizeProvider(decoded.firebase?.sign_in_provider || clientProvider);

    // Google accounts are auto-verified by Google; password accounts require email verification
    const emailVerified = provider === 'google' ? true : Boolean(decoded.email_verified);
    if (!emailVerified) {
      return res.status(403).json({
        success: false,
        requiresEmailVerification: true,
        message: 'Please verify your email address before signing in.',
      });
    }

    // Reject unverified/disposable emails on password auth (Google accounts & Play reviewer account exempt)
    if (normEmail && provider === 'password' && normEmail !== 'reviewer@test.com') {
      const emailCheck = await validateEmailDomainStrict(normEmail || email || '');
      if (!emailCheck.valid) {
        return res.status(400).json({
          success: false,
          message:
            emailCheck.reason ||
            'For child safety and account recovery, please use your genuine personal email (Gmail, Outlook, Yahoo, or Apple).',
        });
      }
    }

    // ACCOUNT LINKING & IDEMPOTENT FIND-OR-CREATE
    // 1. Search by firebaseUid
    let user = await User.findOne({ firebaseUid });

    // 2. If not found by firebaseUid, link by email (or normalizedEmail)
    if (!user && (email || normEmail)) {
      user = await User.findOne({
        $or: [
          ...(email ? [{ email }] : []),
          ...(normEmail ? [{ normalizedEmail: normEmail }] : []),
        ],
      });
      if (user && !user.firebaseUid) {
        user.firebaseUid = firebaseUid;
      }
    }

    // SINGLE ACTIVE SESSION: Silent auto-takeover on new login.
    // Generates a fresh sessionId for this device, immediately invalidating any prior session.
    // The previous device is automatically and safely logged out via 401 (SESSION_REVOKED) on its next request,
    // avoiding any socket broadcast race or self-revocation loops on same-device re-auth.
    const newSessionId = new mongoose.Types.ObjectId().toString();

    if (user) {
      const previousEncFcm = user.fcmToken;
      if (!user.linkedProviders) user.linkedProviders = [];
      if (provider && !user.linkedProviders.includes(provider)) user.linkedProviders.push(provider);
      if (!user.primaryProvider && provider) user.primaryProvider = provider;
      if (!user.email && email) user.email = email;
      if (normEmail) user.normalizedEmail = normEmail;
      if (!user.name && name) user.name = name;
      user.isVerified = true;
      user.emailVerified = emailVerified;
      user.currentSessionId = newSessionId;
      user.currentDeviceName = clientDeviceName || (clientPlatform === 'flutter_app' ? 'Mobile App' : 'Web Browser');
      user.lastActivePlatform = clientPlatform || 'web';
      user.lastLoginAt = new Date();

      const userLanguageCode = req.body.languageCode || (req.headers['accept-language'] as string)?.split(',')[0]?.split('-')[0]?.trim();
      if (userLanguageCode && typeof userLanguageCode === 'string') {
        user.languageCode = userLanguageCode.toLowerCase();
      }
      const clientTz = req.body.timezone || req.body.timeZone || (req.headers['x-timezone'] as string);
      if (clientTz && typeof clientTz === 'string' && clientTz.trim().length > 0) {
        user.timezone = clientTz.trim();
        user.timeZone = clientTz.trim();
      }
      const incomingFcm = typeof req.body.fcmToken === 'string' ? req.body.fcmToken.trim() : '';
      const parentIdStr = String(user._id);
      const prevRawFcm = previousEncFcm
        ? (decryptText(previousEncFcm, parentIdStr) || '').trim()
        : '';
      if (incomingFcm) {
        user.fcmToken = encryptText(incomingFcm, parentIdStr);
        if (prevRawFcm && prevRawFcm !== incomingFcm) {
          unsubscribeTokenFromTopic(prevRawFcm, `parent_${parentIdStr}`).catch(() => {});
        }
      } else {
        // New session (e.g., Web browser login) did not supply this device's FCM token.
        // Immediately detach the old device's token so superseded devices stop receiving pushes.
        user.set('fcmToken', undefined);
        if (prevRawFcm) {
          unsubscribeTokenFromTopic(prevRawFcm, `parent_${parentIdStr}`).catch(() => {});
        }
      }
      await user.save();
    } else {
      const userLanguageCode = (
        req.body.languageCode ||
        (req.headers['accept-language'] as string)?.split(',')[0]?.split('-')[0]?.trim() ||
        'en'
      ).toLowerCase();

      const clientTz = (
        req.body.timezone ||
        req.body.timeZone ||
        (req.headers['x-timezone'] as string) ||
        'Asia/Kolkata'
      ).trim();

      const rawFcm = req.body.fcmToken && typeof req.body.fcmToken === 'string' ? req.body.fcmToken.trim() : undefined;
      const newUserId = new mongoose.Types.ObjectId();
      user = new User({
        _id: newUserId,
        firebaseUid,
        email,
        normalizedEmail: normEmail,
        emailVerified,
        name,
        primaryProvider: provider || 'google',
        linkedProviders: provider ? [provider] : ['google'],
        isVerified: true,
        languageCode: userLanguageCode,
        timezone: clientTz,
        timeZone: clientTz,
        fcmToken: rawFcm ? encryptText(rawFcm, String(newUserId)) : undefined,
        currentSessionId: newSessionId,
        currentDeviceName: clientDeviceName || (clientPlatform === 'flutter_app' ? 'Mobile App' : 'Web Browser'),
        lastActivePlatform: clientPlatform || 'web',
        lastLoginAt: new Date(),
      });
      await user.save();
    }

    // Anti-Abuse Link: If this physical device / browser previously consumed a trial,
    // permanently link this account so trial cannot be re-claimed with a new email.
    if (deviceId) {
      try {
        const existingTrial = await TrialLedger.findOne({ deviceId });
        if (existingTrial) {
          recordTrialOrPlanUsage(user._id.toString(), user.phoneNumber, deviceId, user.email).catch(() => {});
        }
      } catch (_) {}
    }

    await cacheService.set(`user_session_${user._id.toString()}`, newSessionId, 365 * 86400);

    // Notify any previously connected Web/Flutter parent session in real-time so it logs out immediately.
    // The new session carries `newSessionId` in its JWT and ignores this event.
    try {
      const io = getSignalingIo();
      if (io) {
        io.to(`parent_${user._id.toString()}`).emit('session-revoked', {
          newSessionId,
          userId: user._id.toString(),
          message: 'Your account was signed in on another device or browser. You have been logged out.',
        });
      }
    } catch (_) {}

    const token = jwt.sign(
      {
        userId: user._id.toString(),
        sessionId: newSessionId,
        phoneNumber: user.phoneNumber || '',
        name: formatCleanNameFromEmail(user.email, user.name),
        email: user.email || '',
        normalizedEmail: user.normalizedEmail || '',
        emailVerified: user.emailVerified ?? false,
        firebaseUid: user.firebaseUid || '',
      },
      config.jwtSecret,
      { expiresIn: '365d' }
    );

    return res.json({
      success: true,
      token,
      emailVerified: user.emailVerified ?? false,
      requiresEmailVerification: provider === 'password' && !user.emailVerified,
      user: {
        id: user._id.toString(),
        uid: user._id.toString(),
        firebaseUid: user.firebaseUid,
        phoneNumber: user.phoneNumber || '',
        email: user.email || '',
        name: formatCleanNameFromEmail(user.email, user.name),
        displayName: formatCleanNameFromEmail(user.email, user.name),
        emailVerified: user.emailVerified ?? false,
        languageCode: user.languageCode || 'en',
        timezone: user.timezone || user.timeZone || 'Asia/Kolkata',
        primaryProvider: user.primaryProvider,
        linkedProviders: user.linkedProviders || [],
        createdAt: user.createdAt,
      },
    });
  } catch (error: any) {
    console.error('[FIREBASE-AUTH-ERROR]', error);
    return res.status(500).json({ success: false, message: error.message || 'Authentication failed.' });
  }
};

/**
 * Update Language Code for Logged-in Parent User
 */
export const updateUserLanguage = async (req: any, res: Response) => {
  try {
    const parentUserId = req.user?.userId;
    if (!parentUserId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const rawLang = req.body.languageCode || req.body.lang;
    if (!rawLang) {
      return res.status(400).json({ success: false, message: 'languageCode is required.' });
    }
    const cleanLang = String(rawLang).trim().toLowerCase();
    await User.findByIdAndUpdate(parentUserId, { languageCode: cleanLang });
    return res.json({ success: true, languageCode: cleanLang });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

/**
 * Update Timezone for Logged-in Parent User
 */
export const updateUserTimezone = async (req: any, res: Response) => {
  try {
    const parentUserId = req.user?.userId;
    if (!parentUserId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const rawTz = req.body.timezone || req.body.timeZone;
    if (!rawTz) {
      return res.status(400).json({ success: false, message: 'timezone is required.' });
    }
    const cleanTz = String(rawTz).trim();
    await User.findByIdAndUpdate(parentUserId, { timezone: cleanTz, timeZone: cleanTz });
    return res.json({ success: true, timezone: cleanTz });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

/**
 * Update FCM Token for Logged-in Parent User
 */
export const updateParentFcmToken = async (req: any, res: Response) => {
  try {
    const parentUserId = req.user?.userId;
    if (!parentUserId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const { fcmToken } = req.body;
    if (!fcmToken || typeof fcmToken !== 'string' || !fcmToken.trim()) {
      return res.status(400).json({ success: false, message: 'fcmToken is required.' });
    }
    const cleanToken = fcmToken.trim();
    const existing = await User.findById(parentUserId).select('fcmToken currentSessionId').lean();
    if (!existing || existing.currentSessionId === 'revoked') {
      return res.status(401).json({
        success: false,
        code: 'SESSION_REVOKED',
        sessionRevoked: true,
        isRevoked: true,
        message: 'Session has been logged out. Please sign in again.',
      });
    }
    if (existing.fcmToken) {
      const prevRaw = (decryptText(existing.fcmToken, String(parentUserId)) || '').trim();
      if (prevRaw && prevRaw !== cleanToken) {
        unsubscribeTokenFromTopic(prevRaw, `parent_${String(parentUserId)}`).catch(() => {});
      }
    }
    const encToken = encryptText(cleanToken, String(parentUserId));
    await User.findByIdAndUpdate(parentUserId, { fcmToken: encToken });
    return res.json({ success: true, message: 'FCM token updated successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

// Clears the single-active-session so the NEXT login (same email, any platform)
// goes straight through without the "active elsewhere" popup — unless a real session is still active.
// Uses a sentinel value ('revoked') so any subsequent request with the old JWT is rejected,
// while cache misses remain fail-open so Redis eviction doesn't mass-logout active users.
export const logout = async (req: any, res: Response) => {
  try {
    const userId = req.user?.userId || req.user?.id || req.user?._id;
    if (userId) {
      const userIdStr = userId.toString();
      await cacheService.set(`user_session_${userIdStr}`, 'revoked', 365 * 86400);
      const prevUser = await User.findByIdAndUpdate(userId, {
        $set: { currentSessionId: 'revoked' },
        $unset: { fcmToken: 1 },
      }).select('fcmToken').lean();
      if (prevUser?.fcmToken) {
        unsubscribeTokenFromTopic(prevUser.fcmToken, `parent_${userIdStr}`, userIdStr).catch(() => {});
      }
    }
  } catch (_) {}
  return res.status(200).json({ success: true });
};

/**
 * Standalone Email Validation Endpoint (Pre-signup check for Web & Flutter)
 */
export const validateEmailAddress = async (req: Request, res: Response) => {
  try {
    const { email, forReset } = req.body || {};
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ valid: false, message: 'Please enter a valid email address.' });
    }
    const result = await validateEmailDomainStrict(email);
    if (!result.valid) {
      return res.status(400).json({
        valid: false,
        message: result.reason || 'Disposable or temporary email addresses are not allowed. Please use a valid personal email.',
      });
    }

    if (forReset === true) {
      const cleanEmail = email.trim().toLowerCase();
      const normEmail = normalizeEmail(cleanEmail);
      let isRegistered = false;

      const existingUser = await User.findOne({
        $or: [
          { email: cleanEmail },
          ...(normEmail ? [{ normalizedEmail: normEmail }] : []),
        ],
      })
        .select('_id')
        .lean();

      if (existingUser) {
        isRegistered = true;
      } else if (ensureFirebaseAdminInitialized() && admin.apps.length > 0) {
        try {
          await admin.auth().getUserByEmail(cleanEmail);
          isRegistered = true;
        } catch (fbErr: any) {
          if (fbErr?.code !== 'auth/user-not-found') {
            console.warn('[ValidateEmail] Firebase lookup error:', fbErr?.message);
          }
        }
      }

      if (!isRegistered) {
        return res.status(404).json({
          valid: false,
          registered: false,
          message: 'No account found with this email address. Please sign up first.',
        });
      }
      return res.json({ valid: true, registered: true });
    }

    return res.json({ valid: true });
  } catch (err: any) {
    return res.json({ valid: true });
  }
};
