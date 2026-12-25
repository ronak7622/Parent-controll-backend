import { Subscription } from '../models/Subscription';
import { StorageUsage } from '../models/StorageUsage';
import { LiveUsage } from '../models/LiveUsage';
import { User } from '../models/User';
import { Device } from '../models/Device';
import { Order } from '../models/Order';
import { activateQueuedPlanTransition, applyEntitlement } from '../services/entitlement.service';
import { syncRazorpayOrderPaymentStatus } from '../services/razorpayEntitlement.service';
import { fetchRazorpayPaymentRefunds, fetchRazorpayRefund, isRazorpayConfigured } from '../services/razorpay.service';
import { processVerifiedRazorpayWebhookEvent } from '../queues/razorpayWebhook.queue';
import { getRedisClient, cacheService } from '../services/cache.service';
import { ConfigService } from '../services/ConfigService';
import { StorageDeleteService } from '../services/StorageDeleteService';
import { StorageAccountingService } from '../services/StorageAccountingService';
import { sendFcmDataCommand, sendFcmTopicNotification, sendLocalizedFcmTopicNotification } from '../services/fcm.service';
import { getSignalingIo } from '../signaling/webrtc.signaling';
import { toMs } from '../utils/duration';
import { sendNotificationFromOrders } from '../services/paymentNotification.service';

export class SubscriptionJob {
  /**
   * Run Subscription Expiry, Queued Plan Activation & Grace State Machine (Paginating 10M safe scan)
   */
  static async processSubscriptionLifecycle(): Promise<void> {
    await cacheService.withDistributedLock('subscription_lifecycle', 180_000, async () => {
    const now = new Date();
    try {
      const getGraceMs = (sub: any) => {
        if (sub.planSnapshot?.graceTimeInMinute && sub.planSnapshot.graceTimeInMinute > 0) {
          return sub.planSnapshot.graceTimeInMinute * 60 * 1000;
        }
        return 4320 * 60 * 1000; // 3 days (4320 minutes)
      };

      const getDurationMs = (q: any) => {
        if (q.durationMs && q.durationMs > 0) return q.durationMs;
        if (q.planSnapshot?.planDurationValueInMinute && q.planSnapshot.planDurationValueInMinute > 0) {
          return q.planSnapshot.planDurationValueInMinute * 60 * 1000;
        }
        return toMs(q.durationDays || q.planSnapshot?.dayLimit || 30, 'days');
      };

      // 1. Check for Active / Trial subs that reached expireAt:
      // If a queued advance plan exists -> auto-activate queued plan!
      // Otherwise -> transition to GRACE window
      const expiringSubs = await Subscription.find({
        status: { $in: ['active', 'trial'] },
        expireAt: { $lte: now },
      }).limit(500);

      for (const sub of expiringSubs) {
        if (sub.queuedPlan && sub.queuedPlan.planSnapshot) {
          // AUTO-ACTIVATE QUEUED ADVANCE PLAN (atomic & notifies parent once)
          const activatedSub = await activateQueuedPlanTransition({ subscription: sub, now });
          if (activatedSub) {
            console.log(`[SUBSCRIPTION-JOB] Auto-activated queued plan for parent ${sub.parentUserId}. New expiry: ${activatedSub.expireAt}`);
          }
        } else {
          // Transition to GRACE state
          sub.status = 'grace';
          const graceMs = getGraceMs(sub);
          sub.graceEndsAt = new Date(sub.expireAt.getTime() + graceMs);
          await sub.save();
          console.log(`[SUBSCRIPTION-JOB] Transitioned parent ${sub.parentUserId} to GRACE state. Grace ends at: ${sub.graceEndsAt}`);

          if (sub.graceEndsAt.getTime() > now.getTime()) {
            // Send FCM Notification to parent device (received even when parent app is killed / closed)
            try {
              const isTrial = sub.isTrial || sub.planSnapshot?.type === 'trial';
              const remainingGraceMin = Math.round((sub.graceEndsAt.getTime() - now.getTime()) / (60 * 1000));
              const days = Math.floor(remainingGraceMin / 1440);
              const hours = Math.floor((remainingGraceMin % 1440) / 60);
              const mins = remainingGraceMin % 60;
              const graceText = days > 0
                  ? `${days} Day${days > 1 ? 's' : ''}${hours > 0 ? ` ${hours} Hr${hours > 1 ? 's' : ''}` : ''}`
                  : hours > 0
                      ? `${hours} Hr${hours > 1 ? 's' : ''}${mins > 0 ? ` ${mins} Min${mins > 1 ? 's' : ''}` : ''}`
                      : `${mins} Min${mins > 1 ? 's' : ''}`;

              const templateKey = isTrial ? 'TRIAL_EXPIRED_GRACE' : 'PLAN_EXPIRED_GRACE';
              await sendLocalizedFcmTopicNotification(
                `parent_${sub.parentUserId}`,
                templateKey,
                { graceText },
                undefined,
                {
                  type: 'plan_expired_grace',
                  isTrial: String(isTrial),
                }
              );
            } catch (e: any) {
              console.error(`[SUBSCRIPTION-JOB-FCM-GRACE-ERROR] ${e?.message}`);
            }
          }
        }
      }

      // 2. Transition Grace -> Expired when graceEndsAt is reached (Purge data + Full Stop monitoring)
      // Reconciliation: Catch status='grace' with graceEndsAt <= now, AND also pick up any subscription
      // that is effectively past grace but got stuck — e.g. status in ['grace', 'expired'] with no active plan
      // where storage or data is still present.
      const postGraceSubs = await Subscription.find({
        $or: [
          { status: 'grace', graceEndsAt: { $lte: now } },
          { status: 'expired', $or: [{ addonStorageBytes: { $gt: 0 } }, { addonLiveMinutesPool: { $gt: 0 } }, { addonLiveSecondsPool: { $gt: 0 } }] },
        ],
      }).limit(500);

      // Also reconcile any parents whose StorageUsage has totalBytes > 0 without an active subscription.
      // Guarded by an hourly sweep cooldown + bounded scan + batched $in lookups so 10M active users
      // are never scanned every 60 seconds.
      const postGraceParentIds = new Set<string>(postGraceSubs.map((s) => s.parentUserId));
      const orphanSweepRecentlyDone = await cacheService.get<boolean>('sub_orphan_storage_sweep_done');
      if (!orphanSweepRecentlyDone) {
        await cacheService.set('sub_orphan_storage_sweep_done', true, 3600).catch(() => {});
        const lastOrphanStorageId = await cacheService.get<string>('cursor:sub_orphan_storage_id');
        const dirtyCursor = StorageUsage.find({
          totalBytes: { $gt: 0 },
          ...(lastOrphanStorageId ? { _id: { $gt: lastOrphanStorageId } } : {}),
        })
          .select('parentUserId')
          .sort({ _id: 1 })
          .limit(2000)
          .lean()
          .cursor({ batchSize: 200 });

        let checkedExpiredCount = 0;
        const pendingBatchIds: string[] = [];
        const flushOrphanBatch = async () => {
          if (pendingBatchIds.length === 0) return;
          const batch = pendingBatchIds.splice(0, pendingBatchIds.length);
          const subs = await Subscription.find({ parentUserId: { $in: batch } });
          const subByParent = new Map<string, any>();
          for (const s of subs) subByParent.set(String(s.parentUserId), s);

          for (const pId of batch) {
            if (checkedExpiredCount >= 200) break;
            const sub = subByParent.get(pId);
            if (!sub || sub.status === 'expired' || (sub.status === 'grace' && sub.graceEndsAt && sub.graceEndsAt.getTime() <= now.getTime())) {
              checkedExpiredCount++;
              if (sub) {
                postGraceSubs.push(sub);
                postGraceParentIds.add(sub.parentUserId);
              } else {
                const orphanDevices = await Device.find({ parentUserId: pId });
                for (const dev of orphanDevices) {
                  try {
                    await StorageDeleteService.eraseAllDeviceData(dev.deviceId, pId, true);
                    try {
                      getSignalingIo()?.to(dev.deviceId).emit('remote-command', {
                        command: 'MONITORING_STOP',
                        action: 'WIPE_LOCAL_AND_STOP',
                        deviceId: dev.deviceId,
                        status: 'expired',
                      });
                    } catch (_) {}
                    if (dev.fcmToken) {
                      await sendFcmDataCommand(dev.fcmToken, 'MONITORING_STOP', {
                        status: 'expired',
                        action: 'WIPE_LOCAL_AND_STOP',
                      }, dev.deviceId).catch(() => {});
                    }
                  } catch (devErr: any) {
                    console.error(`[SUBSCRIPTION-WIPE-ERROR] Orphan Device ${dev.deviceId} (${pId}): ${devErr?.message}`);
                  }
                }
                await LiveUsage.deleteMany({ parentUserId: pId }).catch(() => {});
                await StorageUsage.deleteMany({ parentUserId: pId }).catch(() => {});
                await StorageAccountingService.invalidateCache(pId);
              }
            }
          }
        };

        let orphanScannedCount = 0;
        let lastOrphanProcessedId: string | null = null;
        for await (const du of dirtyCursor as AsyncIterable<any>) {
          orphanScannedCount++;
          lastOrphanProcessedId = String(du._id);
          if (checkedExpiredCount >= 200) break;
          if (!postGraceParentIds.has(du.parentUserId)) {
            pendingBatchIds.push(String(du.parentUserId));
            if (pendingBatchIds.length >= 200) {
              await flushOrphanBatch();
            }
          }
        }
        await flushOrphanBatch();
        if (orphanScannedCount >= 2000 && lastOrphanProcessedId) {
          await cacheService.set('cursor:sub_orphan_storage_id', lastOrphanProcessedId, 7200).catch(() => {});
        } else if (lastOrphanStorageId) {
          await cacheService.del('cursor:sub_orphan_storage_id').catch(() => {});
        }
      }

      for (const sub of postGraceSubs) {
        // If a queued plan arrived, activate it atomically instead of wiping
        if (sub.queuedPlan && sub.queuedPlan.planSnapshot) {
          await activateQueuedPlanTransition({ subscription: sub, now });
          continue;
        }

        const wasGrace = sub.status === 'grace';
        sub.status = 'expired';
        // Add-ons expire at main plan validity end (no carry-forward)
        sub.addonStorageBytes = 0;
        sub.addonLiveMinutesPool = 0;
        sub.addonLiveSecondsPool = 0;
        await sub.save();

        if (wasGrace) {
          // Send FCM Notification to parent device (received even when parent app is killed / closed)
          try {
            const isTrial = sub.isTrial || sub.planSnapshot?.type === 'trial';
            const templateKey = isTrial ? 'TRIAL_EXPIRED_STOPPED' : 'PLAN_EXPIRED_STOPPED';

            await sendLocalizedFcmTopicNotification(
              `parent_${sub.parentUserId}`,
              templateKey,
              {},
              undefined,
              {
                type: 'plan_expired_stopped',
                isTrial: String(isTrial),
              }
            );
          } catch (e: any) {
            console.error(`[SUBSCRIPTION-JOB-FCM-EXPIRED-ERROR] ${e?.message}`);
          }
        }

        // Find connected devices
        const devices = await Device.find({ parentUserId: sub.parentUserId });
        const storageUsage = await StorageUsage.findOne({ parentUserId: sub.parentUserId });
        const hasData = (storageUsage && storageUsage.totalBytes > 0) || wasGrace;

        if (hasData || devices.length > 0) {
          console.warn(`[SUBSCRIPTION-JOB] Grace ended / expired reconciliation for parent ${sub.parentUserId}! Purging server media + text data (${devices.length} devices)...`);

          // FULL STOP + WIPE:
          // Server: delete all connected devices' media + text data from R2 + Mongo.
          // Keep ONLY: device-connection records + purchase history (Orders).
          for (const dev of devices) {
            try {
              await StorageDeleteService.eraseAllDeviceData(dev.deviceId, sub.parentUserId, true);
              // Send Socket.IO remote-command to child
              try {
                getSignalingIo()?.to(dev.deviceId).emit('remote-command', {
                  command: 'MONITORING_STOP',
                  action: 'WIPE_LOCAL_AND_STOP',
                  deviceId: dev.deviceId,
                  status: 'expired',
                });
              } catch (_) {}
              // Send FCM stop command to child
              if (dev.fcmToken) {
                await sendFcmDataCommand(dev.fcmToken, 'MONITORING_STOP', {
                  status: 'expired',
                  action: 'WIPE_LOCAL_AND_STOP',
                }, dev.deviceId).catch((fcmErr) => {
                  console.warn(`[FCM-WIPE-WARN] FCM to device ${dev.deviceId} failed: ${fcmErr?.message}`);
                });
              }
            } catch (e: any) {
              console.error(`[SUBSCRIPTION-WIPE-ERROR] Device ${dev.deviceId} (${sub.parentUserId}) wipe failed: ${e?.message}`);
            }
          }

          // Purge parent-scoped LiveUsage and StorageUsage documents completely
          try {
            await LiveUsage.deleteMany({ parentUserId: sub.parentUserId });
          } catch (e: any) {
            console.warn(`[SUBSCRIPTION-JOB] Error deleting LiveUsage for ${sub.parentUserId}:`, e?.message);
          }
          try {
            await StorageUsage.deleteMany({ parentUserId: sub.parentUserId });
          } catch (e: any) {
            console.warn(`[SUBSCRIPTION-JOB] Error deleting StorageUsage for ${sub.parentUserId}:`, e?.message);
          }
          await StorageAccountingService.invalidateCache(sub.parentUserId);
        }
      }

      // Clean up abandoned pending orders older than 2 hours
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await Order.updateMany(
        {
          status: 'pending',
          createdAt: { $lt: twoHoursAgo },
        },
        {
          $set: {
            status: 'failed',
            paymentStatus: 'failed',
            planStatus: 'in_active',
            failedAt: new Date(),
            failureReason: 'Checkout not completed',
          },
        }
      ).catch((err) => {
        console.error('[SUBSCRIPTION-JOB] Error cleaning up stale pending orders:', err);
      });
    } catch (err: any) {
      console.error(`[SUBSCRIPTION-JOB-ERROR] ${err?.message}`);
    }
    });
  }

  /**
   * Payment reconciliation: resolves orders stuck in 'processing' by checking Razorpay.
   * Groups combo orders by providerOrderId via syncRazorpayOrderPaymentStatus so plans + bundled addons stay in sync.
   */
  static async processPaymentReconciliation(): Promise<void> {
    await cacheService.withDistributedLock('reconcile', 110_000, async () => {
    try {
      const now = new Date();
      const stuck = await Order.find({
        paymentProvider: 'razorpay',
        paymentStatus: 'processing',
        status: { $nin: ['completed', 'queued', 'refunded', 'cancelled', 'failed'] },
        reconcileBy: { $lt: now },
      })
        .sort({ reconcileBy: 1 })
        .select('providerOrderId parentUserId')
        .limit(300)
        .lean();

      const uniqueGroups: Array<{ providerOrderId: string; parentUserId: string }> = [];
      const seenOrderIds = new Set<string>();
      for (const order of stuck) {
        const providerOrderId = order.providerOrderId;
        if (!providerOrderId || seenOrderIds.has(providerOrderId)) continue;
        seenOrderIds.add(providerOrderId);
        uniqueGroups.push({
          providerOrderId,
          parentUserId: String(order.parentUserId || ''),
        });
      }

      // Bounded parallel gateway reconciliation so 300 orders finish in seconds at 10M+ scale
      const CONCURRENCY = 10;
      for (let i = 0; i < uniqueGroups.length; i += CONCURRENCY) {
        const slice = uniqueGroups.slice(i, i + CONCURRENCY);
        await Promise.all(
          slice.map(async (grp) => {
            try {
              const syncRes = await syncRazorpayOrderPaymentStatus({
                providerOrderId: grp.providerOrderId,
                parentUserId: grp.parentUserId || undefined,
                treatNoPaymentAs: 'failed',
              });
              if (syncRes) {
                console.log(`[PAYMENT-RECONCILE] Order group ${grp.providerOrderId} -> ${syncRes.state}`);
              }
            } catch (perr: any) {
              console.error('[PAYMENT-RECONCILE] order error', grp.providerOrderId, perr?.message);
            }
          })
        );
      }

      // Google Play pending purchases that never completed -> fail after 72h
      const staleGoogle = await Order.find({
        paymentProvider: 'google_play',
        paymentStatus: 'processing',
        createdAt: { $lt: new Date(now.getTime() - 72 * 60 * 60 * 1000) },
      }).limit(200);
      for (const g of staleGoogle) {
        try {
          g.status = 'failed';
          g.paymentStatus = 'failed';
          g.planStatus = 'in_active';
          g.failedAt = new Date();
          g.failureReason = 'Google Play pending purchase did not complete in time.';
          await g.save();
          if (g.parentUserId && !(g.metadata as any)?.parentTxnId) {
            sendNotificationFromOrders({
              orders: [g],
              event: 'payment_failed',
              eventDate: g.createdAt || new Date(),
              emitSocket: true,
              socketEvent: 'payment_failed',
              socketExtra: { status: 'failed' },
            }).catch(() => {});
          }
        } catch (ge: any) {
          console.error('[PAYMENT-RECONCILE] google stale error', g._id?.toString(), ge?.message);
        }
      }
    } catch (err: any) {
      console.error('[PAYMENT-RECONCILE-JOB-ERROR]', err?.message);
    }
    });
  }

  /**
   * Fallback Cron for multi-day Razorpay refunds (when a refund.processed / refund.failed webhook was missed).
   * Polls Razorpay API for refunds still in 'created'/'pending' state after 10 minutes (up to 45 days old).
   */
  static async processPendingRefundReconciliation(): Promise<void> {
    if (!isRazorpayConfigured()) return;

    await cacheService.withDistributedLock('reconcile_refunds', 110_000, async () => {
    try {
      const now = new Date();
      const tenMinsAgo = new Date(now.getTime() - 10 * 60 * 1000);
      const fortyFiveDaysAgo = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);

      const pendingRefundOrders = await Order.find({
        paymentProvider: 'razorpay',
        paymentStatus: 'refunded',
        'refundInfo.status': { $in: ['created', 'pending'] },
        updatedAt: { $lt: tenMinsAgo, $gt: fortyFiveDaysAgo },
      })
        .sort({ updatedAt: 1 })
        .select('providerOrderId providerPaymentId refundInfo metadata')
        .limit(200)
        .lean();

      if (pendingRefundOrders.length === 0) return;

      const uniqueRefundGroups = new Map<
        string,
        { refundId?: string; paymentId?: string; orderId?: string; currentSpeed?: string }
      >();

      for (const ord of pendingRefundOrders as any[]) {
        const refundId = ord?.refundInfo?.refundId ? String(ord.refundInfo.refundId) : undefined;
        const paymentId = ord?.providerPaymentId ? String(ord.providerPaymentId) : undefined;
        const orderId = ord?.providerOrderId ? String(ord.providerOrderId) : undefined;
        const dedupeKey = refundId || paymentId || orderId;
        if (!dedupeKey || uniqueRefundGroups.has(dedupeKey)) continue;
        // Skip dispute IDs (disputes settle immediately under chargeback flow)
        if (refundId && !refundId.startsWith('rfnd_') && !paymentId) continue;
        uniqueRefundGroups.set(dedupeKey, {
          refundId,
          paymentId,
          orderId,
          currentSpeed: ord?.metadata?.refundSpeed ? String(ord.metadata.refundSpeed) : undefined,
        });
      }

      const targets = Array.from(uniqueRefundGroups.values());
      const CONCURRENCY = 5;
      for (let i = 0; i < targets.length; i += CONCURRENCY) {
        const slice = targets.slice(i, i + CONCURRENCY);
        await Promise.all(
          slice.map(async (item) => {
            try {
              let rfEntity: any = null;
              if (item.refundId && item.refundId.startsWith('rfnd_')) {
                rfEntity = await fetchRazorpayRefund(item.refundId);
              }
              if (!rfEntity && item.paymentId) {
                const list = await fetchRazorpayPaymentRefunds(item.paymentId);
                if (list.length > 0) {
                  rfEntity =
                    (item.refundId && list.find((r: any) => r?.id === item.refundId)) || list[0];
                }
              }
              if (!rfEntity) return;

              const payload = {
                refund: { entity: rfEntity },
                ...(item.orderId ? { payment: { entity: { order_id: item.orderId } } } : {}),
              };
              const rfStatus = String(rfEntity.status || '').toLowerCase();
              if (rfStatus === 'processed') {
                await processVerifiedRazorpayWebhookEvent('refund.processed', payload);
                console.log(`[REFUND-RECONCILE] Marked refund ${rfEntity.id} as processed`);
              } else if (rfStatus === 'failed') {
                await processVerifiedRazorpayWebhookEvent('refund.failed', payload);
                console.log(`[REFUND-RECONCILE] Marked refund ${rfEntity.id} as failed`);
              } else if (
                rfEntity.speed_processed &&
                rfEntity.speed_processed !== item.currentSpeed
              ) {
                await processVerifiedRazorpayWebhookEvent('refund.speed_changed', payload);
              }
            } catch (rErr: any) {
              console.error(
                '[REFUND-RECONCILE] error',
                item.refundId || item.paymentId,
                rErr?.message
              );
            }
          })
        );
      }
    } catch (err: any) {
      console.error('[REFUND-RECONCILE-JOB-ERROR]', err?.message);
    }
    });
  }

  /**
   * Run Auto-Delete Cron for parents who enabled Auto-Delete
   */
  static async processAutoDeleteSettings(): Promise<void> {
    await cacheService.withDistributedLock('auto_delete_settings', 55_000, async () => {
    try {
      const lastAutoDelDevId = await cacheService.get<string>('cursor:auto_del_dev_id');
      const autoDelDevices = await Device.find({
        autoDeleteIsEnabled: true,
        ...(lastAutoDelDevId ? { _id: { $gt: lastAutoDelDevId } } : {}),
      })
        .select('parentUserId')
        .sort({ _id: 1 })
        .limit(2000)
        .lean();
      if (autoDelDevices.length >= 2000) {
        const lastId = String((autoDelDevices[autoDelDevices.length - 1] as any)._id);
        await cacheService.set('cursor:auto_del_dev_id', lastId, 3600).catch(() => {});
      } else if (lastAutoDelDevId) {
        await cacheService.del('cursor:auto_del_dev_id').catch(() => {});
      }
      const activeDevParentIds = autoDelDevices.map((d: any) => d.parentUserId).filter(Boolean);
      const activeAutoDeleteUsers = await User.find({
        $or: [
          { autoDeleteIsEnabled: true },
          { _id: { $in: activeDevParentIds } },
        ],
      })
        .sort({ lastAutoDeletePurgeAt: 1 })
        .limit(500);

      for (const u of activeAutoDeleteUsers) {
        await StorageDeleteService.executeParentAutoDeletePurge(u._id.toString());
        await User.updateOne(
          { _id: u._id },
          { $set: { lastAutoDeletePurgeAt: new Date() } }
        ).catch(() => {});
      }
    } catch (err: any) {
      console.error(`[AUTO-DELETE-JOB-ERROR] ${err?.message}`);
    }
    });
  }
}
