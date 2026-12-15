
const clearCorruptFcmToken = async (deviceId?: string) => {
  if (!deviceId) return;
  try {
    const { Device } = require('../models/Device');
    await Device.updateOne({ deviceId }, { $unset: { fcmToken: 1 } });
    console.log(`[FCM-CLEAR-INVALID] Cleared invalid/corrupt fcmToken for device ${deviceId} without marking appRemoved.`);
  } catch (err: any) {
    console.warn('[FCM-CLEAR-INVALID-WARN]', err?.message);
  }
};

const handleUnregisteredFcmToken = async (fcmToken: string, deviceId?: string) => {
  try {
    const { Device } = require('../models/Device');
    const { confirmDeviceAppRemoved } = require('../controllers/device.controller');
    const { isChildOnline } = require('../signaling/webrtc.signaling');
    const matchedDevice = deviceId
      ? await Device.findOne({ deviceId })
      : await Device.findOne({ $or: [{ fcmToken }, { fcmToken: { $regex: fcmToken.slice(-20) } }] });
    if (!matchedDevice) return;

    // Always clear the dead/unregistered fcmToken so future commands (e.g. START_RECORDING)
    // do not keep hitting the exact same unregistered token repeatedly.
    await Device.updateOne({ _id: matchedDevice._id }, { $unset: { fcmToken: 1 } }).catch(() => {});

    // Guard: if the child socket is live or sent a heartbeat within the last 90s,
    // the app is clearly still installed (token was simply stale/rotated).
    const isSocketLive = await isChildOnline(matchedDevice.deviceId, matchedDevice.pairingCode).catch(() => false);
    const lastSeenMs = matchedDevice.lastSeenAt ? new Date(matchedDevice.lastSeenAt).getTime() : 0;
    const isRecentlyActive = lastSeenMs > 0 && Date.now() - lastSeenMs < 90_000;
    if (isSocketLive || isRecentlyActive) {
      console.log(
        `[FCM-UNREGISTERED-SKIP] Device ${matchedDevice.deviceId} is online/recently active (socket=${isSocketLive}). Cleared stale fcmToken without marking appRemoved.`
      );
      return;
    }

    // Guard: while Device Admin is active, Android blocks uninstallation; an unregistered
    // token here means Google Play Services rotated/expired the token while offline/asleep.
    // Just clear the stale fcmToken without marking appRemoved or starting a false-positive timer.
    if (matchedDevice.grantedPermissions?.DEVICE_ADMIN === true && matchedDevice.adminDisabledPendingRemoval !== true) {
      console.log(
        `[FCM-UNREGISTERED-SKIP-ADMIN] Device ${matchedDevice.deviceId} has DEVICE_ADMIN=true. Cleared stale fcmToken without marking appRemoved.`
      );
      return;
    }

    if (matchedDevice.appRemoved !== true) {
      console.log(`[FCM-UNREGISTERED] Token for device ${matchedDevice.deviceId} is unregistered on FCM. Confirming app removal.`);
      await confirmDeviceAppRemoved(matchedDevice.deviceId, 'FCM_UNREGISTERED');
    }
  } catch (err: any) {
    console.warn('[FCM-UNREGISTERED-CHECK-WARN]', err?.message);
  }
};

import admin from 'firebase-admin';
import { config } from '../config/env';
import { getLocalizedNotification } from '../config/notificationTemplates';
import { User } from '../models/User';
import { decryptText } from '../utils/crypto.utils';
import { cacheService } from './cache.service';

let isFirebaseInitialized = false;

try {
  if (config.firebaseServiceAccountJson) {
    const serviceAccount = JSON.parse(config.firebaseServiceAccountJson);
    if (serviceAccount && serviceAccount.private_key) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
      });
      isFirebaseInitialized = true;
      console.log('[FCM] Firebase Admin SDK initialized successfully.');
    } else {
      console.log('[FCM-INFO] No valid private_key in Firebase Service Account. Running in mock FCM mode.');
    }
  }
} catch (error: any) {
  console.warn('[FCM-WARNING] FCM Service Account JSON not configured or invalid:', error.message);
}

export const sendFcmDataCommand = async (
  fcmToken: string,
  commandType: string,
  payload: Record<string, string> = {},
  deviceId?: string
): Promise<boolean> => {
  let effectiveToken = fcmToken;
  if (effectiveToken && effectiveToken.startsWith('enc_text:')) {
    effectiveToken = decryptText(effectiveToken, deviceId) || effectiveToken;
  }
  if (!isFirebaseInitialized || !effectiveToken) {
    console.log(`[FCM-MOCK] Command '${commandType}' triggered for token: ${effectiveToken?.substring(0, 10)}...`);
    return false;
  }

  try {
    const message: admin.messaging.Message = {
      token: effectiveToken,
      data: {
        command: commandType,
        timestamp: Date.now().toString(),
        ...payload,
      },
      android: {
        priority: 'high',
      },
    };

    await admin.messaging().send(message);
    console.log(`[FCM-SENT] High-priority command '${commandType}' sent via FCM.`);
    return true;
  } catch (error: any) {
    console.error(`[FCM-ERROR] Failed to send FCM command '${commandType}':`, error);
    const errCode = error?.code || error?.errorInfo?.code;
    if (errCode === 'messaging/registration-token-not-registered') {
      handleUnregisteredFcmToken(effectiveToken, deviceId).catch(() => {});
    } else if (errCode === 'messaging/invalid-registration-token') {
      clearCorruptFcmToken(deviceId).catch(() => {});
    }
    return false;
  }
};

/**
 * Proactively check if a device's FCM token is still valid or unregistered (uninstalled).
 * Sends a silent 60s-TTL PRESENCE_PING data message (dryRun=false):
 * - If uninstalled & online: Google Play Services rejects & invalidates the token (UNREGISTERED).
 * - If installed & sleeping: child's FirebaseMessagingService wakes up and sends a heartbeat.
 * - If offline: TTL=60s expires harmlessly without queuing or causing false positives.
 */
export const validateFcmTokenUnregistered = async (fcmToken: string, deviceId?: string): Promise<boolean> => {
  if (!isFirebaseInitialized || !fcmToken || fcmToken.trim().length < 20) return false;
  try {
    const message: admin.messaging.Message = {
      token: fcmToken,
      data: {
        type: 'PRESENCE_PING',
        command: 'PING_PRESENCE',
        timestamp: Date.now().toString(),
      },
      android: {
        priority: 'high',
        ttl: 60 * 1000,
        collapseKey: 'presence_ping',
      },
    };
    await admin.messaging().send(message);
    return false;
  } catch (error: any) {
    const errCode = error?.code || error?.errorInfo?.code;
    if (errCode === 'messaging/registration-token-not-registered') {
      console.log(`[FCM-VALIDATE] Token ${fcmToken.substring(0, 10)}... confirmed UNREGISTERED by Google FCM.`);
      await handleUnregisteredFcmToken(fcmToken, deviceId).catch(() => {});
      return true;
    }
    if (errCode === 'messaging/invalid-registration-token') {
      console.warn(`[FCM-VALIDATE] Token for device ${deviceId || 'unknown'} is malformed (invalid-registration-token). Clearing without marking appRemoved.`);
      await clearCorruptFcmToken(deviceId).catch(() => {});
      return false;
    }
    return false;
  }
};

const makeUniqueNotifTag = (): string =>
  `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

const clearParentUnregisteredFcmToken = async (parentUserId: string, expectedRawToken: string): Promise<void> => {
  try {
    const u = await User.findById(parentUserId).select('fcmToken').lean();
    if (!u?.fcmToken) return;
    const currentRaw = u.fcmToken.startsWith('enc_text:')
      ? decryptText(u.fcmToken, parentUserId) || ''
      : u.fcmToken;
    if (currentRaw === expectedRawToken) {
      await User.updateOne({ _id: parentUserId }, { $unset: { fcmToken: 1 } });
      console.log(`[FCM-PARENT-CLEAR] Cleared unregistered fcmToken for parent ${parentUserId}`);
    }
  } catch (err: any) {
    console.warn('[FCM-PARENT-CLEAR-WARN]', err?.message);
  }
};

export const unsubscribeTokenFromTopic = async (
  fcmToken: string | undefined | null,
  topic: string,
  decryptSalt?: string
): Promise<void> => {
  if (!isFirebaseInitialized || !fcmToken || !topic) return;
  try {
    const cleanToken = (fcmToken.startsWith('enc_text:')
      ? decryptText(fcmToken, decryptSalt) || ''
      : fcmToken
    ).trim();
    if (cleanToken.length < 20) return;
    await admin.messaging().unsubscribeFromTopic([cleanToken], topic);
    console.log(`[FCM-UNSUB] Unsubscribed stale token ${cleanToken.substring(0, 10)}... from topic '${topic}'`);
  } catch (err: any) {
    console.warn(`[FCM-UNSUB-WARN] Failed unsubscribing from '${topic}':`, err?.message);
  }
};

const resolveActiveParentFcmTarget = async (
  parentUserId: string
): Promise<{ token: string; languageCode?: string } | null> => {
  if (!parentUserId) return null;
  try {
    const [cachedSession, u] = await Promise.all([
      cacheService.get(`user_session_${parentUserId}`).catch(() => null),
      User.findById(parentUserId).select('languageCode fcmToken currentSessionId').lean(),
    ]);
    if (!u || u.currentSessionId === 'revoked' || cachedSession === 'revoked') {
      return null;
    }
    if (!u.fcmToken) {
      return null;
    }
    const rawToken = (u.fcmToken.startsWith('enc_text:')
      ? decryptText(u.fcmToken, parentUserId) || ''
      : u.fcmToken
    ).trim();
    if (rawToken.length < 20) {
      return null;
    }
    return { token: rawToken, languageCode: u.languageCode };
  } catch (err: any) {
    console.warn(`[FCM-PARENT-LOOKUP-WARN] parent=${parentUserId}:`, err?.message);
    return null;
  }
};

export const sendFcmDirectNotification = async (
  fcmToken: string,
  title: string,
  body: string,
  data: Record<string, string> = {},
  parentUserId?: string
): Promise<boolean> => {
  if (!isFirebaseInitialized || !fcmToken) {
    console.log(`[FCM-MOCK] Direct notification to token ${fcmToken?.substring(0, 10)}...: "${title}" - "${body}"`);
    return false;
  }
  if (!title?.trim() || !body?.trim()) {
    console.warn(`[FCM-SKIP] Refusing to send direct notification with empty title or body: title="${title}", body="${body}"`);
    return false;
  }
  try {
    const message: admin.messaging.Message = {
      token: fcmToken,
      notification: { title, body },
      data: {
        title,
        body,
        timestamp: Date.now().toString(),
        ...data,
      },
      android: {
        priority: 'high',
        notification: {
          tag: makeUniqueNotifTag(),
          sound: 'default',
          channelId: 'high_importance_channel',
          priority: 'max',
          defaultSound: true,
          defaultVibrateTimings: true,
        },
      },
      apns: {
        payload: {
          aps: {
            sound: 'default',
            badge: 1,
            contentAvailable: true,
          },
        },
      },
    };
    await admin.messaging().send(message);
    console.log(`[FCM-SENT] Direct notification sent to token ${fcmToken.substring(0, 10)}...: ${title}`);
    return true;
  } catch (error: any) {
    console.error(`[FCM-ERROR] Failed to send direct notification to token:`, error);
    const errCode = error?.code || error?.errorInfo?.code;
    if (errCode === 'messaging/registration-token-not-registered' || errCode === 'messaging/invalid-registration-token') {
      if (parentUserId) {
        clearParentUnregisteredFcmToken(parentUserId, fcmToken).catch(() => {});
      } else {
        handleUnregisteredFcmToken(fcmToken).catch(() => {});
      }
    }
    return false;
  }
};

export const sendFcmTopicNotification = async (
  topic: string,
  title: string,
  body: string,
  data: Record<string, string> = {}
): Promise<boolean> => {
  // Always route parent_<id> notifications strictly to the single active session's FCM token,
  // never as a topic broadcast that can leak onto superseded/logged-out devices.
  if (topic.startsWith('parent_')) {
    const parentUserId = topic.slice('parent_'.length);
    const target = await resolveActiveParentFcmTarget(parentUserId);
    if (!target) {
      console.log(`[FCM-SKIP] Skipping '${title}' for parent_${parentUserId}: no active session or FCM token.`);
      return false;
    }
    return sendFcmDirectNotification(target.token, title, body, data, parentUserId);
  }

  if (!isFirebaseInitialized) {
    console.log(`[FCM-MOCK] Topic '${topic}' notification: "${title}" - "${body}"`);
    return false;
  }
  if (!title?.trim() || !body?.trim()) {
    console.warn(`[FCM-SKIP] Refusing to send topic notification with empty title or body: title="${title}", body="${body}"`);
    return false;
  }
  try {
    const message: admin.messaging.Message = {
      topic,
      notification: { title, body },
      data: {
        title,
        body,
        timestamp: Date.now().toString(),
        ...data,
      },
      android: {
        priority: 'high',
        notification: {
          tag: makeUniqueNotifTag(),
          sound: 'default',
          channelId: 'high_importance_channel',
          priority: 'max',
          defaultSound: true,
          defaultVibrateTimings: true,
        },
      },
      apns: {
        payload: {
          aps: {
            sound: 'default',
            badge: 1,
            contentAvailable: true,
          },
        },
      },
    };
    await admin.messaging().send(message);
    console.log(`[FCM-SENT] Notification sent to topic '${topic}': ${title}`);
    return true;
  } catch (error) {
    console.error(`[FCM-ERROR] Failed to send notification to topic '${topic}':`, error);
    return false;
  }
};

export const sendLocalizedFcmTopicNotification = async (
  topic: string,
  templateKey: string,
  params: Record<string, string | number> = {},
  languageCode?: string,
  extraData: Record<string, string> = {}
): Promise<boolean> => {
  // Suppress per-session limit notification (only daily limit, total plan limit, and booster exhausted notifications are allowed)
  if (templateKey === 'LIVE_SESSION_CUTOFF') {
    return false;
  }

  if (topic.startsWith('parent_')) {
    const parentUserId = topic.slice('parent_'.length);
    const target = await resolveActiveParentFcmTarget(parentUserId);
    if (!target) {
      console.log(`[FCM-SKIP] Skipping '${templateKey}' for parent_${parentUserId}: no active session or FCM token.`);
      return false;
    }
    const lang = !languageCode || languageCode === 'en'
      ? (target.languageCode || 'en')
      : languageCode;
    const { title, body } = getLocalizedNotification(templateKey, lang, params);
    return sendFcmDirectNotification(
      target.token,
      title,
      body,
      { templateKey, ...extraData },
      parentUserId
    );
  }

  const { title, body } = getLocalizedNotification(templateKey, languageCode || 'en', params);
  return sendFcmTopicNotification(topic, title, body, {
    templateKey,
    ...extraData,
  });
};
