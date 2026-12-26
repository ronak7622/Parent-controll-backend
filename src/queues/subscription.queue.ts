import { Queue, Worker, Job } from 'bullmq';
import mongoose from 'mongoose';
import { config } from '../config/env';
import { Subscription } from '../models/Subscription';
import { Device } from '../models/Device';
import { User } from '../models/User';
import { sendFcmTopicNotification, sendLocalizedFcmTopicNotification } from '../services/fcm.service';
import { formatRelativeDateTimeForNotification } from '../config/notificationTemplates';
import { StorageAccountingService } from '../services/StorageAccountingService';
import { cacheService, getRedisClient } from '../services/cache.service';
import { ConfigService } from '../services/ConfigService';
import { SubscriptionJob } from '../jobs/SubscriptionJob';
import { buildBullMqConnectionOptions } from './bullmqConnection';
import { isGooglePlayConfigured, listVoidedPurchases } from '../services/googlePlay.service';
import { processVoidedGooglePlayPurchase } from '../controllers/payment.controller';

let subscriptionQueue: Queue | null = null;
let subscriptionWorker: Worker | null = null;
let fallbackInterval: NodeJS.Timeout | null = null;

const connection = buildBullMqConnectionOptions();

const processSubscriptionJobs = async () => {
  await cacheService.withDistributedLock('subscription_scan', 55_000, async () => {
  const now = new Date();
  const options: Record<string, any> = await ConfigService.getMergedOptions().catch(() => ({}));

  // -----------------------------------------------------------------
  // 1. UNIFIED SUBSCRIPTION LIFECYCLE (Active, Trial, Queued, Grace, Expired & Wipe)
  // (processPendingAppRemovals & processAutoDeleteSettings run in their own locked intervals in server.ts)
  // -----------------------------------------------------------------
  try {
    await SubscriptionJob.processSubscriptionLifecycle();
  } catch (err: any) {
    console.error(`[SUBSCRIPTION-LIFECYCLE-SCAN-ERROR] ${err?.message}`);
  }

  // -----------------------------------------------------------------
  // 2. SCHEDULED BATCH FCM NOTIFICATIONS (Expiring Soon & Storage Alerts)
  // Windowed indexed queries avoid scanning all 10M Subscriptions every 60s.
  // -----------------------------------------------------------------
  try {
    const maxBeforeMs = Math.max(
      Number(options.trialExpringSoonWarNotificationBeforeTimeInMinute || 240),
      Number(options.expringSoonWarNotificationBeforeTimeInMinute || 4320)
    ) * 60 * 1000;
    const maxAfterMs = Math.max(
      Number(options.trialExpiredWarNotificationAfterTimeInMinute || 60),
      Number(options.expiredWarNotificationAfterTimeInMinute || 4320)
    ) * 60 * 1000;
    const windowMinDate = new Date(now.getTime() - maxAfterMs - 60 * 60 * 1000);
    const windowMaxDate = new Date(now.getTime() + maxBeforeMs + 60 * 60 * 1000);

    const lastSubNotifId = await cacheService.get<string>('cursor:sub_notif_scan_id');
    const subFilter: any = {
      status: { $in: ['active', 'trial', 'grace', 'expired'] },
      'queuedPlan.planSnapshot': { $exists: false },
      expireAt: { $gte: windowMinDate, $lte: windowMaxDate },
      ...(lastSubNotifId ? { _id: { $gt: lastSubNotifId } } : {}),
    };
    const subCursor = Subscription.find(subFilter)
      .sort({ _id: 1 })
      .limit(2000)
      .lean()
      .cursor({ batchSize: 200 });

    let subScannedCount = 0;
    let lastProcessedSubId: string | null = null;
    for await (const sub of subCursor as AsyncIterable<any>) {
     subScannedCount++;
     lastProcessedSubId = String(sub._id);
     try {
      const parentUserId = sub.parentUserId;
      const hasQueuedPlan = Boolean(sub.queuedPlan && sub.queuedPlan.planSnapshot);

      // ─── A1. EXPIRING SOON FCM NOTIFICATION ───
      if (!hasQueuedPlan && sub.expireAt && sub.expireAt.getTime() > now.getTime()) {
        const isTrial = sub.isTrial || sub.planSnapshot?.type === 'trial';
        const remainingMinutes = Math.round((sub.expireAt.getTime() - now.getTime()) / (60 * 1000));

        const beforeMinutes = isTrial
          ? (options.trialExpringSoonWarNotificationBeforeTimeInMinute || 240)
          : (options.expringSoonWarNotificationBeforeTimeInMinute || 4320);

        const intervalMinutes = isTrial
          ? (options.trialExpringSoonWarNotificationIntervalInMinute || 120)
          : (options.expringSoonWarNotificationIntervalInMinute || 1440);

        if (remainingMinutes <= beforeMinutes) {
          const lastExpireNotif = sub.lastExpireWarnNotificationAt ? new Date(sub.lastExpireWarnNotificationAt).getTime() : 0;
          if (now.getTime() - lastExpireNotif >= intervalMinutes * 60 * 1000) {
            const days = Math.floor(remainingMinutes / 1440);
            const hours = Math.floor((remainingMinutes % 1440) / 60);
            const mins = remainingMinutes % 60;
            const timeText = days > 0
              ? `${days} Day${days > 1 ? 's' : ''}${hours > 0 ? ` ${hours} Hr${hours > 1 ? 's' : ''}` : ''}`
              : hours > 0
                ? `${hours} Hr${hours > 1 ? 's' : ''}${mins > 0 ? ` ${mins} Min${mins > 1 ? 's' : ''}` : ''}`
                : `${mins} Min${mins > 1 ? 's' : ''}`;

            const templateKey = isTrial ? 'TRIAL_EXPIRING_SOON' : 'PLAN_EXPIRING_SOON';
            const templateParams: Record<string, string | number> = isTrial
              ? { hours: Math.max(1, Math.ceil(remainingMinutes / 60)), time: timeText }
              : { time: timeText, days: Math.max(1, Math.ceil(remainingMinutes / 1440)) };

            await sendLocalizedFcmTopicNotification(
              `parent_${parentUserId}`,
              templateKey,
              templateParams,
              undefined,
              {
                type: 'expiring_soon',
                isTrial: String(isTrial),
                remainingMinutes: String(remainingMinutes),
              }
            );

            await Subscription.updateOne({ _id: sub._id }, { $set: { lastExpireWarnNotificationAt: now } });
            console.log(`[SUBSCRIPTION-QUEUE-NOTIF] Sent Expiring Soon FCM to parent_${parentUserId} (${timeText} left)`);
          }
        }
      }

      // ─── A2. PLAN EXPIRED / GRACE PERIOD FCM NOTIFICATION ───
      if (!hasQueuedPlan && sub.expireAt && sub.expireAt.getTime() <= now.getTime()) {
        const isTrial = sub.isTrial || sub.planSnapshot?.type === 'trial';
        const minutesSinceExpiry = Math.floor((now.getTime() - sub.expireAt.getTime()) / (60 * 1000));

        const afterMinutes = isTrial
          ? (options.trialExpiredWarNotificationAfterTimeInMinute || 60)
          : (options.expiredWarNotificationAfterTimeInMinute || 4320);

        const intervalMinutes = isTrial
          ? (options.trialExpiredWarNotificationIntervalInMinute || 120)
          : (options.expiredWarNotificationIntervalInMinute || 1440);

        if (minutesSinceExpiry >= 0 && minutesSinceExpiry <= afterMinutes) {
          const lastExpireNotif = sub.lastExpireWarnNotificationAt ? new Date(sub.lastExpireWarnNotificationAt).getTime() : 0;
          if (now.getTime() - lastExpireNotif >= intervalMinutes * 60 * 1000) {
            const isPastGrace = sub.graceEndsAt ? now.getTime() >= new Date(sub.graceEndsAt).getTime() : (sub.status === 'expired');
            const remainingGraceMin = sub.graceEndsAt ? Math.max(0, Math.round((new Date(sub.graceEndsAt).getTime() - now.getTime()) / (60 * 1000))) : 0;

            const days = Math.floor(remainingGraceMin / 1440);
            const hours = Math.floor((remainingGraceMin % 1440) / 60);
            const mins = remainingGraceMin % 60;
            const graceText = days > 0
              ? `${days} Day${days > 1 ? 's' : ''}${hours > 0 ? ` ${hours} Hr${hours > 1 ? 's' : ''}` : ''}`
              : hours > 0
                ? `${hours} Hr${hours > 1 ? 's' : ''}${mins > 0 ? ` ${mins} Min${mins > 1 ? 's' : ''}` : ''}`
                : `${mins} Min${mins > 1 ? 's' : ''}`;

            const templateKey = isPastGrace
              ? (isTrial ? 'TRIAL_EXPIRED_STOPPED' : 'PLAN_EXPIRED_STOPPED')
              : (isTrial ? 'TRIAL_EXPIRED_GRACE' : 'PLAN_EXPIRED_GRACE');

            await sendLocalizedFcmTopicNotification(
              `parent_${parentUserId}`,
              templateKey,
              { graceText },
              undefined,
              {
                type: 'plan_expired',
                isTrial: String(isTrial),
                isPastGrace: String(isPastGrace),
                minutesSinceExpiry: String(minutesSinceExpiry),
              }
            );

            await Subscription.updateOne({ _id: sub._id }, { $set: { lastExpireWarnNotificationAt: now } });
            console.log(`[SUBSCRIPTION-QUEUE-NOTIF] Sent Plan Expired FCM (${templateKey}) to parent_${parentUserId} (sinceExpiry: ${minutesSinceExpiry}m)`);
          }
        }
      }
     } catch (subErr: any) {
       console.error(`[SUBSCRIPTION-NOTIF-SUB-ERROR] parent ${sub.parentUserId}: ${subErr?.message}`);
     }
    }
    if (subScannedCount >= 2000 && lastProcessedSubId) {
      await cacheService.set('cursor:sub_notif_scan_id', lastProcessedSubId, 3600).catch(() => {});
    } else if (lastSubNotifId) {
      await cacheService.del('cursor:sub_notif_scan_id').catch(() => {});
    }

    // ─── B. STORAGE USAGE FCM NOTIFICATION (10-min cooldown + active-storage scan) ───
    const storageNotifRecentlyRun = await cacheService.get<boolean>('sub_storage_notif_sweep_done');
    if (!storageNotifRecentlyRun) {
      await cacheService.set('sub_storage_notif_sweep_done', true, 600).catch(() => {});
      const { StorageUsage } = require('../models/StorageUsage');
      const warnPercentDefault = options.storageWarnNotificationPercent || options.storageWarnPercent || 80;
      const storageIntervalMin = options.storageWarnNotificationIntervalInMinute || options.storageWarnNotificationIntervalMin || 120;

      const lastStorageId = await cacheService.get<string>('cursor:sub_storage_notif_id');
      const storageCursor = StorageUsage.find({
        totalBytes: { $gt: 0 },
        ...(lastStorageId ? { _id: { $gt: lastStorageId } } : {}),
      })
        .select('parentUserId totalBytes')
        .sort({ _id: 1 })
        .limit(2000)
        .lean()
        .cursor({ batchSize: 200 });

      let storageScannedCount = 0;
      let lastProcessedStorageId: string | null = null;
      const batchUsage: any[] = [];
      const processStorageBatch = async () => {
        if (batchUsage.length === 0) return;
        const rows = batchUsage.splice(0, batchUsage.length);
        const pIds = rows.map((r) => String(r.parentUserId));
        const subs = await Subscription.find({
          parentUserId: { $in: pIds },
          status: { $in: ['active', 'trial'] },
          expireAt: { $gt: now },
        }).lean();
        const subMap = new Map<string, any>();
        for (const s of subs) subMap.set(String(s.parentUserId), s);

        for (const u of rows) {
          const pId = String(u.parentUserId);
          const sub = subMap.get(pId);
          if (!sub) continue;
          const allowedBytes = (sub.planSnapshot?.storageBytes || 10737418240) + (sub.addonStorageBytes || 0);
          const warnPercent = sub.planSnapshot?.storageWarnPercent || warnPercentDefault;
          const totalBytes = u.totalBytes || 0;
          const percent = allowedBytes > 0 ? (totalBytes / allowedBytes) * 100 : 0;

          const lastStorageNotif = sub.lastStorageWarnNotificationAt ? new Date(sub.lastStorageWarnNotificationAt).getTime() : 0;
          const canSendStorageNotif = (now.getTime() - lastStorageNotif) >= storageIntervalMin * 60 * 1000;

          if (canSendStorageNotif) {
            if (percent >= 100) {
              await sendLocalizedFcmTopicNotification(
                `parent_${pId}`,
                'STORAGE_FULL',
                {},
                undefined,
                { type: 'storage_full', percent: percent.toFixed(1) }
              );
              await Subscription.updateOne({ _id: sub._id }, { $set: { lastStorageWarnNotificationAt: now } });
              console.log(`[SUBSCRIPTION-QUEUE-NOTIF] Sent Storage 100% Full FCM to parent_${pId}`);
            } else if (percent >= warnPercent) {
              await sendLocalizedFcmTopicNotification(
                `parent_${pId}`,
                'STORAGE_WARNING',
                { percent: percent.toFixed(1) },
                undefined,
                { type: 'storage_warning', percent: percent.toFixed(1) }
              );
              await Subscription.updateOne({ _id: sub._id }, { $set: { lastStorageWarnNotificationAt: now } });
              console.log(`[SUBSCRIPTION-QUEUE-NOTIF] Sent Storage Warning (${percent.toFixed(1)}%) FCM to parent_${pId}`);
            }
          }
          if (percent < warnPercent && sub.lastStorageWarnNotificationAt) {
            await Subscription.updateOne({ _id: sub._id }, { $unset: { lastStorageWarnNotificationAt: 1 } });
          }
        }
      };

      for await (const u of storageCursor as AsyncIterable<any>) {
        storageScannedCount++;
        lastProcessedStorageId = String(u._id);
        batchUsage.push(u);
        if (batchUsage.length >= 200) {
          await processStorageBatch();
        }
      }
      await processStorageBatch();
      if (storageScannedCount >= 2000 && lastProcessedStorageId) {
        await cacheService.set('cursor:sub_storage_notif_id', lastProcessedStorageId, 7200).catch(() => {});
      } else if (lastStorageId) {
        await cacheService.del('cursor:sub_storage_notif_id').catch(() => {});
      }
    }
  } catch (err: any) {
    console.error(`[SUBSCRIPTION-NOTIF-SCAN-ERROR] ${err?.message}`);
  }

  // -----------------------------------------------------------------
  // 3. SCHEDULED BATCH DEVICE WARNINGS (Combined Multi-Device: App Removed, Critical Perms Off, Location Off)
  // Periodic FCM push notifications grouped per parent user so multiple affected devices produce ONE combined alert
  // -----------------------------------------------------------------
  try {
    const lastDevWarnId = await cacheService.get<string>('cursor:dev_warn_scan_id');
    const devCursor = Device.find({
      $or: [
        { appRemoved: true },
        { criticalPermissionsOff: true },
        { 'grantedPermissions.ACCESSIBILITY': false },
        { 'grantedPermissions.DEVICE_ADMIN': false },
      ],
      parentUserId: { $exists: true, $ne: null },
      isPaired: { $ne: false },
      isSetupComplete: true,
      ...(lastDevWarnId ? { _id: { $gt: lastDevWarnId } } : {}),
    })
      .sort({ _id: 1 })
      .limit(2000)
      .lean()
      .cursor({ batchSize: 200 });

    // Group devices by parentUserId in bounded memory chunks
    let devWarnScannedCount = 0;
    let lastProcessedDevWarnId: string | null = null;
    const devicesByParent = new Map<string, any[]>();
    for await (const dev of devCursor as AsyncIterable<any>) {
      devWarnScannedCount++;
      lastProcessedDevWarnId = String(dev._id);
      const pId = String(dev.parentUserId);
      if (!devicesByParent.has(pId)) devicesByParent.set(pId, []);
      devicesByParent.get(pId)!.push(dev);
    }
    if (devWarnScannedCount >= 2000 && lastProcessedDevWarnId) {
      await cacheService.set('cursor:dev_warn_scan_id', lastProcessedDevWarnId, 3600).catch(() => {});
    } else if (lastDevWarnId) {
      await cacheService.del('cursor:dev_warn_scan_id').catch(() => {});
    }

    // Batch-fetch all parent users once to avoid N+1 User.findById calls
    const parentIds = Array.from(devicesByParent.keys());
    const parentUsers = parentIds.length > 0
      ? await User.find({ _id: { $in: parentIds } }).select('languageCode timezone timeZone fcmToken').lean()
      : [];
    const parentUserMap = new Map<string, any>();
    for (const pu of parentUsers) {
      parentUserMap.set(String(pu._id), pu);
    }

    for (const [parentUserId, pDevs] of devicesByParent.entries()) {
      try {
        const parentUser = parentUserMap.get(parentUserId);
        const lang = parentUser?.languageCode || 'en';
        const parentTz = (parentUser as any)?.timezone || (parentUser as any)?.timeZone || 'Asia/Kolkata';
        const parentTopic = `parent_${parentUserId}`;

        // ─── 3A. APP REMOVED ALERT (Multi-Device Grouped) ───
        const removedDevs = pDevs.filter((d) => d.appRemoved === true);
        if (removedDevs.length > 0) {
          // Backfill missing appRemovedAt once so afterMin window always expires
          const missingRemovedAt = removedDevs.filter((d) => !d.appRemovedAt);
          if (missingRemovedAt.length > 0) {
            await Promise.all(
              missingRemovedAt.map((d) => {
                const anchor = d.lastSeenAt || (d as any).updatedAt || now;
                d.appRemovedAt = anchor;
                return Device.updateOne({ _id: d._id, appRemovedAt: null }, { $set: { appRemovedAt: anchor } });
              })
            );
          }

          const afterMin = Number(options.appRemovedWarNotificationAfterTimeInMinute) || 4320;
          const intervalMin = Number(options.appRemovedWarNotificationIntervalInMinute) || 1440;

          const dueRemoved = removedDevs.filter((dev) => {
            const removedAt = dev.appRemovedAt ? new Date(dev.appRemovedAt).getTime() : now.getTime();
            const minutesSinceRemoved = Math.floor((now.getTime() - removedAt) / (60 * 1000));
            if (minutesSinceRemoved < 0 || minutesSinceRemoved > afterMin) return false;
            const lastNotif = dev.appRemovedNotifiedAt ? new Date(dev.appRemovedNotifiedAt).getTime() : 0;
            return now.getTime() - lastNotif >= intervalMin * 60 * 1000;
          });

          if (dueRemoved.length > 0) {
            const devPayloadList = removedDevs.map((d) => {
              const devRemovedTime = d.appRemovedAt ? new Date(d.appRemovedAt) : now;
              const timeText = formatRelativeDateTimeForNotification(devRemovedTime, lang, parentTz);
              return {
                deviceId: String(d.deviceId),
                deviceName: d.deviceName || 'Child Device',
                appRemovedAt: devRemovedTime.toISOString(),
                timeText,
              };
            });

            if (removedDevs.length === 1) {
              const singleDev = devPayloadList[0];
              await sendLocalizedFcmTopicNotification(
                parentTopic,
                'DEVICE_APP_REMOVED',
                {
                  deviceName: singleDev.deviceName,
                  timeText: singleDev.timeText,
                  timeInfo: singleDev.timeText ? ` (${singleDev.timeText})` : '',
                },
                lang,
                {
                  type: 'APP_REMOVED',
                  deviceId: singleDev.deviceId,
                  deviceName: singleDev.deviceName,
                  appRemovedAt: singleDev.appRemovedAt,
                  timeText: singleDev.timeText,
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
                  count: removedDevs.length,
                  deviceList,
                },
                lang,
                {
                  type: 'APP_REMOVED',
                  deviceCount: String(removedDevs.length),
                  devices: JSON.stringify(devPayloadList),
                  timezone: parentTz,
                }
              );
            }

            const allRemovedIds = removedDevs.map((d) => d._id);
            await Device.updateMany({ _id: { $in: allRemovedIds } }, { $set: { appRemovedNotifiedAt: now } });
            console.log(`[DEVICE-ALERT-QUEUE] Sent App Removed FCM to parent_${parentUserId} for ${removedDevs.length} device(s) (${dueRemoved.length} due)`);
          }
        }

        // ─── 3B. CRITICAL PERMISSIONS OFF ALERT (Multi-Device Grouped) ───
        const permOffDevs = pDevs.filter(
          (d) =>
            !d.appRemoved &&
            (d.criticalPermissionsOff ||
              d.grantedPermissions?.ACCESSIBILITY === false ||
              d.grantedPermissions?.DEVICE_ADMIN === false)
        );

        if (permOffDevs.length > 0) {
          // Backfill missing criticalPermissionsOffAt once so afterMin window always expires
          const missingPermOffAt = permOffDevs.filter((d) => !d.criticalPermissionsOffAt);
          if (missingPermOffAt.length > 0) {
            await Promise.all(
              missingPermOffAt.map((d) => {
                const anchor = (d as any).adminDisabledAt || (d as any).updatedAt || now;
                d.criticalPermissionsOffAt = anchor;
                return Device.updateOne({ _id: d._id, criticalPermissionsOffAt: null }, { $set: { criticalPermissionsOffAt: anchor } });
              })
            );
          }

          const afterMin = Number(options.permissionOffWarNotificationAfterTimeInMinute) || 4320;
          const intervalMin = Number(options.permissionOffWarNotificationIntervalInMinute) || 1440;

          const duePermOff = permOffDevs.filter((dev) => {
            const offAt = dev.criticalPermissionsOffAt ? new Date(dev.criticalPermissionsOffAt).getTime() : now.getTime();
            const minutesSinceOff = Math.floor((now.getTime() - offAt) / (60 * 1000));
            if (minutesSinceOff < 0 || minutesSinceOff > afterMin) return false;
            const lastNotif = dev.criticalPermissionsNotifiedAt ? new Date(dev.criticalPermissionsNotifiedAt).getTime() : 0;
            return now.getTime() - lastNotif >= intervalMin * 60 * 1000;
          });

          if (duePermOff.length > 0) {
            const devPayloadList = permOffDevs.map((d) => {
              const devOffTime = d.criticalPermissionsOffAt ? new Date(d.criticalPermissionsOffAt) : now;
              const timeText = formatRelativeDateTimeForNotification(devOffTime, lang, parentTz);
              return {
                deviceId: String(d.deviceId),
                deviceName: d.deviceName || 'Child Device',
                criticalPermissionsOffAt: devOffTime.toISOString(),
                timeText,
                grantedPermissions: d.grantedPermissions || {},
              };
            });

            if (permOffDevs.length === 1) {
              const singleDev = devPayloadList[0];
              await sendLocalizedFcmTopicNotification(
                parentTopic,
                'DEVICE_CRITICAL_PERM_OFF',
                {
                  deviceName: singleDev.deviceName,
                  timeText: singleDev.timeText,
                  timeInfo: singleDev.timeText ? ` (${singleDev.timeText})` : '',
                },
                lang,
                {
                  type: 'CRITICAL_PERMISSIONS_OFF',
                  deviceId: singleDev.deviceId,
                  deviceName: singleDev.deviceName,
                  criticalPermissionsOffAt: singleDev.criticalPermissionsOffAt,
                  timeText: singleDev.timeText,
                  deviceCount: '1',
                  devices: JSON.stringify(devPayloadList),
                  timezone: parentTz,
                }
              );
            } else {
              const deviceList = devPayloadList.map((d) => `${d.deviceName} (${d.timeText})`).join(', ');
              await sendLocalizedFcmTopicNotification(
                parentTopic,
                'DEVICE_CRITICAL_PERM_OFF_MULTI',
                {
                  count: permOffDevs.length,
                  deviceList,
                },
                lang,
                {
                  type: 'CRITICAL_PERMISSIONS_OFF',
                  deviceCount: String(permOffDevs.length),
                  devices: JSON.stringify(devPayloadList),
                  timezone: parentTz,
                }
              );
            }

            const allPermOffIds = permOffDevs.map((d) => d._id);
            await Device.updateMany(
              { _id: { $in: allPermOffIds } },
              {
                $set: {
                  criticalPermissionsNotifiedAt: now,
                  criticalPermissionsOff: true,
                },
              }
            );
            console.log(`[DEVICE-ALERT-QUEUE] Sent Critical Perm Off FCM to parent_${parentUserId} for ${permOffDevs.length} device(s) (${duePermOff.length} due)`);
          }
        }
      } catch (parentDevErr: any) {
        console.error(`[DEVICE-ALERT-QUEUE] Error processing alerts for parent ${parentUserId}:`, parentDevErr?.message);
      }
    }
  } catch (deviceAlertErr: any) {
    console.error(`[DEVICE-ALERT-SCAN-ERROR] ${deviceAlertErr?.message}`);
  }

  // -----------------------------------------------------------------
  // 4. SCHEDULED BATCH CHILD APP CRITICAL UPDATE FCM NOTIFICATIONS (Multi-Device Grouped)
  // Fires ONLY for Critical child devices (appVersionCode < childAppMinSupportedVersion).
  // Soft-only outdated devices do NOT receive FCM notifications.
  // -----------------------------------------------------------------
  const targetChildVersion = Number(options.childAppVersion) || 100;
  const criticalCutoffVersion = Number(options.childAppMinSupportedVersion ?? 100);

  if (criticalCutoffVersion > 100) {
    try {
      const targetVersion = targetChildVersion;
      const updateIntervalMin = Number(options.childAppNeedToUpdateIntervalForNotification) || 1440;
      const redisClient = getRedisClient();
      const cursorKey = 'sub:outdated_child_scan_cursor';
      let lastCursorId: string | null = null;
      if (redisClient && redisClient.status === 'ready') {
        try {
          lastCursorId = await redisClient.get(cursorKey);
        } catch {
          lastCursorId = null;
        }
      }
      const outdatedQuery: any = {
        parentUserId: { $exists: true, $ne: null },
        isPaired: { $ne: false },
        isSetupComplete: true,
        appRemoved: { $ne: true },
        $or: [
          { appVersionCode: { $lt: criticalCutoffVersion } },
          { appVersionCode: { $exists: false } },
          { appVersionCode: null },
        ],
      };
      if (lastCursorId && /^[0-9a-fA-F]{24}$/.test(lastCursorId)) {
        outdatedQuery._id = { $gt: new mongoose.Types.ObjectId(lastCursorId) };
      }
      const outdatedCursor = Device.find(outdatedQuery)
        .select('_id deviceId deviceName parentUserId appVersionCode appVersionName childAppUpdateNotifiedAt')
        .sort({ _id: 1 })
        .limit(1000)
        .lean()
        .cursor({ batchSize: 200 });

      const outdatedByParent = new Map<string, any[]>();
      const parentActiveCache = new Map<string, boolean>();
      let scannedCount = 0;
      let maxSeenId: string | null = null;
      for await (const dev of outdatedCursor as AsyncIterable<any>) {
        scannedCount++;
        maxSeenId = String(dev._id);
        const pId = String(dev.parentUserId);
        let isActive = parentActiveCache.get(pId);
        if (typeof isActive === 'undefined') {
          isActive = Boolean(
            await Subscription.exists({
              parentUserId: pId,
              status: { $in: ['active', 'trial', 'grace'] },
            })
          );
          parentActiveCache.set(pId, isActive);
        }
        if (!isActive) continue;
        if (!outdatedByParent.has(pId)) outdatedByParent.set(pId, []);
        outdatedByParent.get(pId)!.push(dev);
      }

      if (redisClient && redisClient.status === 'ready') {
        try {
          if (scannedCount >= 1000 && maxSeenId) {
            await redisClient.set(cursorKey, maxSeenId, 'EX', 86400);
          } else {
            await redisClient.del(cursorKey);
          }
        } catch {
          // non-fatal cursor update
        }
      }

      if (outdatedByParent.size > 0) {
        const parentIds = Array.from(outdatedByParent.keys());
        const parentUsers = await User.find({ _id: { $in: parentIds } })
          .select('languageCode timezone timeZone')
          .lean();
        const parentUserMap = new Map<string, any>(
          parentUsers.map((u: any) => [String(u._id), u])
        );

        for (const [parentUserId, pOutdatedList] of outdatedByParent.entries()) {
          const dueOutdated = pOutdatedList.filter((dev) => {
            const lastNotif = dev.childAppUpdateNotifiedAt ? new Date(dev.childAppUpdateNotifiedAt).getTime() : 0;
            return now.getTime() - lastNotif >= updateIntervalMin * 60 * 1000;
          });

          if (dueOutdated.length > 0) {
            const parentUser = parentUserMap.get(parentUserId);
            const lang = parentUser?.languageCode || 'en';
            const parentTopic = `parent_${parentUserId}`;
            const versionName = options.childAppVersionName || `v${targetVersion}`;
            const childAppName = options.childAppName || 'System Update Service';

            const devPayloadList = dueOutdated.map((d) => ({
              deviceId: String(d.deviceId),
              deviceName: d.deviceName || 'Child Device',
              appVersionCode: d.appVersionCode || 0,
              appVersionName: d.appVersionName || '',
            }));

            if (dueOutdated.length === 1) {
              const dev = dueOutdated[0];
              const devName = dev.deviceName || 'Child Device';
              await sendLocalizedFcmTopicNotification(
                parentTopic,
                'CHILD_APP_UPDATE_REQUIRED',
                {
                  childName: devName,
                  childAppName,
                  deviceName: devName,
                  versionName,
                },
                lang,
                {
                  type: 'CHILD_APP_UPDATE_REQUIRED',
                  deviceId: dev.deviceId,
                  deviceName: devName,
                  versionCode: String(targetVersion),
                  versionName,
                  deviceCount: '1',
                  devices: JSON.stringify(devPayloadList),
                }
              );
            } else {
              const deviceList = dueOutdated.map((d) => d.deviceName || 'Child Device').join(', ');
              await sendLocalizedFcmTopicNotification(
                parentTopic,
                'CHILD_APP_UPDATE_REQUIRED_MULTI',
                {
                  count: dueOutdated.length,
                  childAppName,
                  deviceList,
                  versionName,
                },
                lang,
                {
                  type: 'CHILD_APP_UPDATE_REQUIRED',
                  deviceCount: String(dueOutdated.length),
                  versionCode: String(targetVersion),
                  versionName,
                  devices: JSON.stringify(devPayloadList),
                }
              );
            }

            const dueIds = dueOutdated.map((d) => d._id);
            await Device.updateMany({ _id: { $in: dueIds } }, { $set: { childAppUpdateNotifiedAt: now } });
            console.log(`[DEVICE-ALERT-QUEUE] Sent Child App Update FCM to parent_${parentUserId} for ${dueOutdated.length} due device(s)`);
          }
        }
      }
    } catch (childUpdateErr: any) {
      console.error(`[CHILD-UPDATE-ALERT-SCAN-ERROR] ${childUpdateErr?.message}`);
    }
  }
  });
};

const GPLAY_VOIDED_CURSOR_KEY = 'gplay:voided:last_scan_ms';

/**
 * Hourly safety-net reconciliation for Google Play refunds/voided purchases.
 * Real-time RTDN webhook remains primary; this catches any delayed or dropped events
 * with ~1-2 API calls/hour even at 10M+ scale.
 */
export const syncGooglePlayVoidedPurchases = async () => {
  if (!isGooglePlayConfigured()) return;

  await cacheService.withDistributedLock('gplay_voided_reconcile', 5 * 60_000, async () => {
    const endTimeMs = Date.now();
    const defaultLookbackMs = 24 * 60 * 60 * 1000; // 24h on first boot
    const overlapMs = 10 * 60 * 1000; // 10 min overlap for clock skew safety
    let startTimeMs = endTimeMs - defaultLookbackMs;

    const redis = getRedisClient();
    if (redis) {
      try {
        const saved = await redis.get(GPLAY_VOIDED_CURSOR_KEY);
        const parsed = saved ? Number(saved) : NaN;
        if (Number.isFinite(parsed) && parsed > 0 && parsed < endTimeMs) {
          startTimeMs = Math.max(endTimeMs - 29 * 24 * 60 * 60 * 1000, parsed - overlapMs);
        }
      } catch (_) {}
    }

    const voidedList = await listVoidedPurchases({ startTimeMs, endTimeMs });
    let reconciled = 0;

    for (const item of voidedList) {
      if (!item.orderId && !item.purchaseToken) continue;
      try {
        const res = await processVoidedGooglePlayPurchase({
          orderId: item.orderId,
          purchaseToken: item.purchaseToken,
          reason: 'Google Play refund/void (reconciled)',
        });
        if (res.handled) reconciled++;
      } catch (err: any) {
        console.error(`[GPLAY-VOIDED-RECONCILE-ITEM-ERR] orderId=${item.orderId}:`, err?.message);
      }
    }

    if (redis) {
      try {
        await redis.set(GPLAY_VOIDED_CURSOR_KEY, String(endTimeMs), 'EX', 30 * 24 * 60 * 60);
      } catch (_) {}
    }

    if (voidedList.length > 0 || reconciled > 0) {
      console.log(`[GPLAY-VOIDED-RECONCILE] Scanned ${voidedList.length} voided purchase(s), newly reconciled ${reconciled}.`);
    }
  });
};

export const initSubscriptionQueue = async () => {
  if (!config.redisUri) {
    console.warn('[SUBSCRIPTION-QUEUE-WARN] REDIS_URI not configured. Running in-memory interval fallback (60s).');
    if (!fallbackInterval) {
      fallbackInterval = setInterval(async () => {
        await processSubscriptionJobs().catch((e) => console.error('[SUBSCRIPTION-CRON-FALLBACK-ERR]', e?.message));
      }, 60000);
    }
    return;
  }

  try {
    subscriptionQueue = new Queue('subscription-scan', { connection });
    subscriptionWorker = new Worker(
      'subscription-scan',
      async (job: Job) => {
        console.log(`[SUBSCRIPTION-QUEUE] Running scheduled job: ${job.name}`);
        if (job.name === 'gplay-voided-purchases-job') {
          await syncGooglePlayVoidedPurchases();
          return;
        }
        await processSubscriptionJobs();
      },
      { connection }
    );

    subscriptionWorker.on('completed', (job: Job) => {
      console.log(`[SUBSCRIPTION-QUEUE] Job ${job.id} completed successfully`);
    });

    subscriptionWorker.on('failed', (job: Job | undefined, err: Error) => {
      console.error(`[SUBSCRIPTION-QUEUE] Job ${job?.id} failed:`, err.message);
    });

    const scanMs = Number(process.env.SUBSCRIPTION_SCAN_MS) || 60000;

    // BullMQ v6 Job Scheduler (replaces the deprecated repeatable-jobs API).
    // Idempotent: a single scheduler is upserted, so interval changes apply cleanly
    // on every boot without the old remove-all-then-add dance.
    await subscriptionQueue.upsertJobScheduler(
      'subscription-scan-scheduler',
      { every: scanMs },
      {
        name: 'subscription-scan-job',
        data: {},
      }
    );

    const gplayVoidedScanMs = Number(process.env.GPLAY_VOIDED_SCAN_MS) || 60 * 60 * 1000;
    await subscriptionQueue.upsertJobScheduler(
      'gplay-voided-purchases-scheduler',
      { every: gplayVoidedScanMs },
      {
        name: 'gplay-voided-purchases-job',
        data: {},
      }
    );

    // Run once shortly after boot so any delayed refund from before restart is caught immediately.
    setTimeout(() => {
      syncGooglePlayVoidedPurchases().catch((err: any) =>
        console.error('[GPLAY-VOIDED-BOOT-SYNC-ERR]', err?.message)
      );
    }, 30_000).unref();

    console.log(`[SUBSCRIPTION-QUEUE] Job Scheduler initialized. Interval: ${scanMs}ms (GPlay voided reconcile: ${gplayVoidedScanMs}ms)`);
  } catch (err: any) {
    console.warn('[SUBSCRIPTION-QUEUE-ERROR] Failed to initialize subscription queue:', err.message);
  }
};

export const closeSubscriptionQueue = async (): Promise<void> => {
  if (fallbackInterval) {
    clearInterval(fallbackInterval);
    fallbackInterval = null;
  }
  if (subscriptionWorker) {
    await subscriptionWorker.close().catch(() => {});
    subscriptionWorker = null;
  }
  if (subscriptionQueue) {
    await subscriptionQueue.close().catch(() => {});
    subscriptionQueue = null;
  }
};
