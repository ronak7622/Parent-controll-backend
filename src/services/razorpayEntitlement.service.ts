import crypto from 'crypto';
import { AddonPlan } from '../models/AddonPlan';
import { Device } from '../models/Device';
import { LiveUsage } from '../models/LiveUsage';
import { Order, IOrder } from '../models/Order';
import { Subscription } from '../models/Subscription';
import { getRedisClient } from './cache.service';
import { applyEntitlement } from './entitlement.service';
import { sendFcmDataCommand } from './fcm.service';
import { getSignalingIo } from '../signaling/webrtc.signaling';
import { config } from '../config/env';
import { fetchRazorpayOrderPayments, fetchRazorpayPayment, refundRazorpayPayment } from './razorpay.service';
import { sendNotificationFromOrders } from './paymentNotification.service';

/**
 * Emits real-time WebSocket update to parent dashboard room so open tabs
 * update immediately even when browser push permissions are disabled.
 */
export function emitParentSubscriptionUpdate(
  parentUserId: string | undefined | null,
  payload: Record<string, any> = {}
): void {
  if (!parentUserId) return;
  try {
    getSignalingIo()
      ?.to(`parent_${String(parentUserId)}`)
      .emit('subscription-updated', {
        ...payload,
        timestamp: new Date().toISOString(),
      });
  } catch {}
}

export class EntitlementAutoRefundedError extends Error {
  public readonly code = 'ENTITLEMENT_FAILED_REFUNDED';
  constructor(message: string) {
    super(message);
    this.name = 'EntitlementAutoRefundedError';
  }
}

export class PaymentMismatchError extends Error {
  public readonly code = 'PAYMENT_MISMATCH';
  constructor(message: string) {
    super(message);
    this.name = 'PaymentMismatchError';
  }
}

const inProcessQueues = new Map<string, Promise<unknown>>();

/**
 * Concurrency-safe distributed + in-process lock keyed by orderId or userId.
 * Prevents duplicate /verify, webhook, reconciliation, and double-click races at 10M+ scale.
 */
export async function withRazorpayLock<T>(
  lockKey: string,
  ttlMs: number,
  fn: () => Promise<T>
): Promise<T> {
  const prev = inProcessQueues.get(lockKey) || Promise.resolve();
  let releaseLocal!: () => void;
  const currentPromise = new Promise<void>((res) => {
    releaseLocal = res;
  });
  const chained = prev.then(() => currentPromise).catch(() => currentPromise);
  inProcessQueues.set(lockKey, chained);

  await prev.catch(() => {});

  const redis = getRedisClient();
  const redisKey = `rzp:lock:${lockKey}`;
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex').slice(0, 6)}`;
  let acquiredRedis = false;

  try {
    if (config.env === 'production' && config.redisUri && (!redis || redis.status !== 'ready')) {
      const err: any = new Error('Payment lock service temporarily unavailable; please retry.');
      err.status = 503;
      err.statusCode = 503;
      throw err;
    }
    if (redis && redis.status === 'ready') {
      for (let i = 0; i < 50; i++) {
        try {
          const ok = await redis.set(redisKey, token, 'PX', ttlMs, 'NX');
          if (ok === 'OK') {
            acquiredRedis = true;
            break;
          }
        } catch (redisErr) {
          throw new Error('Payment lock service temporarily unavailable; please retry.');
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!acquiredRedis) {
        throw new Error('Payment processing is busy; please retry momentarily.');
      }
    }
    return await fn();
  } finally {
    if (redis && acquiredRedis) {
      try {
        await redis.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          1,
          redisKey,
          token
        );
      } catch {}
    }
    releaseLocal();
    if (inProcessQueues.get(lockKey) === chained) {
      inProcessQueues.delete(lockKey);
    }
  }
}

export interface ResolveGrantParams {
  providerOrderId: string;
  paymentId?: string;
  paymentMethod?: string;
  providerSubscriptionId?: string;
  isSubscription?: boolean;
  parentUserIdHint?: string;
  internalOrderIdHint?: string;
  platform?: 'web' | 'app';
  paymentAmountSmallestUnit?: number;
  paymentCurrency?: string;
  verifyPaymentViaGateway?: boolean;
}

export interface ResolveGrantResult {
  alreadyCompleted: boolean;
  subscription: any;
  order: IOrder;
  isQueued: boolean;
  planStatus: 'active' | 'pending_to_active';
  totalCombinedPrice: number;
}

/**
 * Atomically & idempotently resolves an entire Razorpay order group (single plan, addon, or plan+addons combo),
 * handling immediate activation, Advance Queued plan+addons, and auto-refund across ALL linked orders on failure.
 */
export async function resolveAndGrantRazorpayOrderGroup(
  params: ResolveGrantParams
): Promise<ResolveGrantResult | null> {
  const {
    providerOrderId,
    paymentId,
    paymentMethod,
    providerSubscriptionId,
    isSubscription = false,
    parentUserIdHint,
    internalOrderIdHint,
    platform = 'web',
    paymentAmountSmallestUnit,
    paymentCurrency,
    verifyPaymentViaGateway = false,
  } = params;

  return withRazorpayLock(`order:${providerOrderId}`, 30000, async () => {
    const query: any = { providerOrderId };
    if (parentUserIdHint) query.parentUserId = parentUserIdHint;

    let allOrders = await Order.find(query).sort({ createdAt: 1 });
    if (allOrders.length === 0 && internalOrderIdHint) {
      const fallback = await Order.findOne({
        _id: internalOrderIdHint,
        ...(parentUserIdHint ? { parentUserId: parentUserIdHint } : {}),
      });
      if (fallback) allOrders = [fallback];
    }

    if (allOrders.length === 0) return null;

    // Always treat the 'plan' order (if present) as the primary order so combo orders never resolve addon-first
    const primaryOrder = allOrders.find((o) => o.type === 'plan') || allOrders[0];
    const linkedAddons = allOrders.filter(
      (o) =>
        o._id.toString() !== primaryOrder._id.toString() &&
        (o.type === 'storage_addon' || o.type === 'live_addon')
    );

    const totalCombinedPrice = Number(
      (primaryOrder.metadata as any)?.totalCombinedPrice ??
        allOrders.reduce((s, o) => s + Number(o.amount || 0), 0)
    );

    const primaryDone = primaryOrder.status === 'completed' || primaryOrder.status === 'queued';
    const allAddonsDone = linkedAddons.every(
      (a) => a.status === 'completed' || a.status === 'queued'
    );

    if (primaryDone && allAddonsDone) {
      const currentSub = await Subscription.findOne({ parentUserId: primaryOrder.parentUserId });
      const isQueued = primaryOrder.status === 'queued';
      return {
        alreadyCompleted: true,
        subscription: currentSub,
        order: primaryOrder,
        isQueued,
        planStatus: isQueued ? 'pending_to_active' : 'active',
        totalCombinedPrice,
      };
    }

    const now = new Date();
    const region = (primaryOrder.metadata as any)?.region || 'OTHER_USD';

    // Strict Amount, Currency & Order-Ownership verification before granting entitlement
    let verifiedPayAmt = paymentAmountSmallestUnit;
    let verifiedPayCurr = paymentCurrency;
    let resolvedPayMethod = paymentMethod;

    if (paymentId && verifyPaymentViaGateway) {
      const rzpPay = await fetchRazorpayPayment(paymentId);
      if (rzpPay) {
        if (rzpPay.order_id && providerOrderId && rzpPay.order_id !== providerOrderId) {
          throw new PaymentMismatchError('Gateway payment order ID does not match requested order.');
        }
        if (rzpPay.status && rzpPay.status !== 'captured') {
          throw new PaymentMismatchError(`Gateway payment is not captured yet (state: ${rzpPay.status})`);
        }
        if (typeof rzpPay.amount === 'number') verifiedPayAmt = rzpPay.amount;
        if (typeof rzpPay.currency === 'string') verifiedPayCurr = rzpPay.currency;
        if (!resolvedPayMethod && typeof rzpPay.method === 'string') resolvedPayMethod = rzpPay.method;
      }
    }

    const expectedRzpAmount = Number((primaryOrder.metadata as any)?.rzpAmount || 0);
    const expectedRzpCurrency = primaryOrder.currency === '₹' ? 'INR' : 'USD';
    if (expectedRzpAmount > 0 && typeof verifiedPayAmt !== 'number') {
      throw new PaymentMismatchError('Unable to verify paid amount from payment gateway. Please retry shortly.');
    }
    if (expectedRzpAmount > 0 && typeof verifiedPayAmt === 'number' && verifiedPayAmt !== expectedRzpAmount) {
      throw new PaymentMismatchError(
        `Paid amount (${verifiedPayAmt}) does not match expected order amount (${expectedRzpAmount}).`
      );
    }
    if (verifyPaymentViaGateway && paymentId && !verifiedPayCurr) {
      throw new PaymentMismatchError('Unable to verify paid currency from payment gateway. Please retry shortly.');
    }
    if (verifiedPayCurr && String(verifiedPayCurr).toUpperCase() !== expectedRzpCurrency) {
      throw new PaymentMismatchError(
        `Paid currency (${verifiedPayCurr}) does not match expected order currency (${expectedRzpCurrency}).`
      );
    }

    // Mark un-finalized orders as processing with latest payment reference & clear stale failure fields
    for (const o of allOrders) {
      if (o.status !== 'completed' && o.status !== 'queued' && o.status !== 'refunded') {
        if (paymentId) o.providerPaymentId = paymentId;
        if (resolvedPayMethod) o.paymentMethod = resolvedPayMethod;
        o.failedAt = undefined;
        o.failureReason = undefined;
        if (o._id.toString() === primaryOrder._id.toString()) {
          o.status = 'processing';
        }
        await o.save().catch(() => {});
      }
    }

    try {
      const linkedStorageOrd = linkedAddons.find((a) => a.type === 'storage_addon');
      const linkedLiveOrd = linkedAddons.find((a) => a.type === 'live_addon');
      const [storageAddonDoc, liveAddonDoc] = await Promise.all([
        linkedStorageOrd?.addonId
          ? AddonPlan.findOne({ addonId: linkedStorageOrd.addonId }).lean()
          : Promise.resolve(null),
        linkedLiveOrd?.addonId
          ? AddonPlan.findOne({ addonId: linkedLiveOrd.addonId }).lean()
          : Promise.resolve(null),
      ]);

      const result = await applyEntitlement({
        parentUserId: primaryOrder.parentUserId,
        type: primaryOrder.type || (isSubscription ? 'plan' : 'storage_addon'),
        planId: primaryOrder.planId,
        addonId: primaryOrder.addonId,
        region,
        platform,
        paymentProvider: 'razorpay',
        providerOrderId,
        providerPaymentId: paymentId,
        providerSubscriptionId,
        autoRenew: isSubscription,
        allowStorageTrim: Boolean((primaryOrder.metadata as any)?.allowStorageTrim),
        existingOrderId: primaryOrder._id.toString(),
        extraStorageBytes: storageAddonDoc ? Number((storageAddonDoc as any).storageBytes || 0) : 0,
        queuedStorageAddon: storageAddonDoc
          ? {
              addonId: (storageAddonDoc as any).addonId,
              name: (storageAddonDoc as any).name,
              storageBytes: Number((storageAddonDoc as any).storageBytes || 0),
              price: Number(linkedStorageOrd?.amount || 0),
            }
          : undefined,
        queuedLiveAddon: liveAddonDoc
          ? {
              addonId: (liveAddonDoc as any).addonId,
              name: (liveAddonDoc as any).name,
              liveMinutes: Number((liveAddonDoc as any).liveMinutes || 0),
              price: Number(linkedLiveOrd?.amount || 0),
            }
          : undefined,
      });

      const planStatusVal: 'active' | 'pending_to_active' = result.isQueued
        ? 'pending_to_active'
        : 'active';
      const activatesOnVal = result.isQueued ? (result.subscription as any)?.expireAt : undefined;

      if ((result.order as any)?._id) {
        await Order.findByIdAndUpdate((result.order as any)._id, {
          $set: {
            paymentStatus: 'paid',
            planStatus: planStatusVal,
            activatedAt: now,
            ...(paymentId ? { providerPaymentId: paymentId } : {}),
            ...(resolvedPayMethod ? { paymentMethod: resolvedPayMethod } : {}),
            ...(activatesOnVal ? { activatesOn: activatesOnVal } : {}),
          },
          $unset: { failedAt: 1, failureReason: 1 },
        }).catch(() => {});
      }
      (result.order as any).paymentStatus = 'paid';
      (result.order as any).planStatus = planStatusVal;
      (result.order as any).activatedAt = now;
      (result.order as any).failedAt = undefined;
      (result.order as any).failureReason = undefined;
      if (paymentId) (result.order as any).providerPaymentId = paymentId;
      if (resolvedPayMethod) (result.order as any).paymentMethod = resolvedPayMethod;
      if (activatesOnVal) (result.order as any).activatesOn = activatesOnVal;

      let latestSubscription: any = result.subscription;
      if (linkedAddons.length > 0) {
        for (const addonOrd of linkedAddons) {
          if (addonOrd.status === 'completed' || addonOrd.status === 'queued') {
            continue;
          }
          if (result.isQueued) {
            addonOrd.status = 'queued';
            addonOrd.paymentStatus = 'paid';
            addonOrd.planStatus = 'pending_to_active';
            addonOrd.failedAt = undefined;
            addonOrd.failureReason = undefined;
            if (paymentId) addonOrd.providerPaymentId = paymentId;
            if (resolvedPayMethod) addonOrd.paymentMethod = resolvedPayMethod;
            addonOrd.activatedAt = now;
            if (activatesOnVal) (addonOrd as any).activatesOn = activatesOnVal;
            if ((result.order as any)?.validityStart) {
              addonOrd.validityStart = (result.order as any).validityStart;
            }
            if ((result.order as any)?.validityEnd) {
              addonOrd.validityEnd = (result.order as any).validityEnd;
            }
            if (addonOrd.planLabel && !addonOrd.planLabel.includes('Advance Queued')) {
              addonOrd.planLabel = `${addonOrd.planLabel} (Advance Queued)`;
            }
            addonOrd.metadata = { ...(addonOrd.metadata || {}), queued: true };
            await addonOrd.save().catch(() => {});
          } else {
            try {
              const addonRes = await applyEntitlement({
                parentUserId: addonOrd.parentUserId,
                type: addonOrd.type,
                addonId: addonOrd.addonId,
                region: (addonOrd.metadata as any)?.region || region,
                platform,
                paymentProvider: 'razorpay',
                providerOrderId,
                providerPaymentId: paymentId,
                existingOrderId: addonOrd._id.toString(),
                parentTxnId: String(result.order?.txnId || primaryOrder.txnId || ''),
                skipNotification: true,
              });
              latestSubscription = addonRes.subscription;
              addonOrd.status = 'completed';
              addonOrd.paymentStatus = 'paid';
              addonOrd.planStatus = 'active';
              addonOrd.failedAt = undefined;
              addonOrd.failureReason = undefined;
              addonOrd.activatedAt = now;
              if (paymentId) addonOrd.providerPaymentId = paymentId;
              if (resolvedPayMethod) addonOrd.paymentMethod = resolvedPayMethod;
              await addonOrd.save().catch(() => {});
            } catch (aErr: any) {
              console.error('[RazorpayEntitlement] Linked addon apply failed:', aErr?.message);
              throw aErr;
            }
          }
        }
      }

      emitParentSubscriptionUpdate(primaryOrder.parentUserId, {
        event: result.isQueued ? 'payment_queued' : 'payment_activated',
        txnId: String(result.order?.txnId || primaryOrder.txnId || ''),
        providerOrderId,
        status: result.isQueued ? 'queued' : 'completed',
      });

      return {
        alreadyCompleted: false,
        subscription: latestSubscription,
        order: result.order,
        isQueued: result.isQueued,
        planStatus: planStatusVal,
        totalCombinedPrice,
      };
    } catch (grantErr: any) {
      console.error('[RazorpayEntitlement] applyEntitlement failed for order', providerOrderId, grantErr?.message);
      if (paymentId) {
        try {
          await refundRazorpayPayment(
            paymentId,
            undefined,
            `Entitlement grant failure: ${grantErr?.message || 'Unknown error'}`
          );
          await Order.updateMany(
            { _id: { $in: allOrders.map((o) => o._id) } },
            {
              $set: {
                status: 'refunded',
                paymentStatus: 'refunded',
                planStatus: 'in_active',
                ...(paymentId ? { providerPaymentId: paymentId } : {}),
                refundInfo: {
                  amount: totalCombinedPrice,
                  startedAt: now,
                  at: now,
                  reason: 'Payment received but activation failed - auto-refund initiated',
                  status: 'created',
                },
                failureReason: `Entitlement grant failed: ${grantErr?.message || 'Unknown error'}. Auto-refunded.`,
              },
            }
          );
          sendNotificationFromOrders({
            orders: allOrders,
            event: 'auto_refund_initiated',
            eventDate: now,
            emitSocket: true,
            socketEvent: 'auto_refunded',
            socketExtra: {
              providerOrderId,
              status: 'refunded',
            },
          }).catch(() => {});
          throw new EntitlementAutoRefundedError(
            grantErr?.message || 'Payment captured but activation failed; auto-refund initiated.'
          );
        } catch (rfErr: any) {
          if (rfErr instanceof EntitlementAutoRefundedError) throw rfErr;
          console.error('[RazorpayEntitlement] Automatic refund failed:', rfErr?.message);
        }
      }
      throw grantErr;
    }
  });
}

/**
 * Transitions all un-finalized orders for a Razorpay order group to 'failed' or 'cancelled'.
 */
export async function markRazorpayOrderGroupFailedOrCancelled(params: {
  providerOrderId?: string;
  internalOrderId?: string;
  parentUserId?: string;
  targetState: 'failed' | 'cancelled';
  reason: string;
  paymentId?: string;
  paymentMethod?: string;
  directCheckoutFailed?: boolean;
}): Promise<number> {
  const {
    providerOrderId,
    internalOrderId,
    parentUserId,
    targetState,
    reason,
    paymentId,
    paymentMethod,
    directCheckoutFailed,
  } = params;

  const filter: any = {
    status: { $nin: ['completed', 'queued', 'refunded'] },
  };
  if (parentUserId) filter.parentUserId = parentUserId;
  if (providerOrderId && internalOrderId) {
    filter.$or = [{ providerOrderId }, { _id: internalOrderId }];
  } else if (providerOrderId) {
    filter.providerOrderId = providerOrderId;
  } else if (internalOrderId) {
    filter._id = internalOrderId;
  } else {
    return 0;
  }

  const transitionFilter = {
    ...filter,
    status: { $nin: ['completed', 'queued', 'refunded', 'failed', 'cancelled'] },
  };
  const affectedOrders = await Order.find(transitionFilter).lean();

  const updateRes = await Order.updateMany(filter, {
    $set: {
      status: targetState,
      paymentStatus: targetState,
      planStatus: 'in_active',
      failedAt: new Date(),
      failureReason: reason,
      ...(paymentId ? { providerPaymentId: paymentId } : {}),
      ...(paymentMethod ? { paymentMethod } : {}),
      ...(directCheckoutFailed ? { 'metadata.directCheckoutFailed': true } : {}),
    },
  });

  if (affectedOrders.length > 0 && (updateRes.modifiedCount || 0) > 0) {
    try {
      const pOrd: any =
        affectedOrders.find((o: any) => o.type === 'plan' || o.type === 'trial') || affectedOrders[0];
      const addonOrds = affectedOrders.filter((o: any) => String(o._id) !== String(pOrd._id));
      const isCanc = targetState === 'cancelled';
      await sendNotificationFromOrders({
        orders: [pOrd, ...addonOrds],
        event: isCanc ? 'payment_cancelled' : 'payment_failed',
        eventDate: pOrd.createdAt || new Date(),
        emitSocket: true,
        socketEvent: isCanc ? 'payment_cancelled' : 'payment_failed',
        socketExtra: {
          providerOrderId: String(pOrd.providerOrderId || ''),
          status: targetState,
        },
      });
    } catch (_) {}
  }

  return updateRes.modifiedCount || 0;
}

export type RazorpayLiveSyncResult =
  | { state: 'captured'; grantResult: ResolveGrantResult }
  | { state: 'in_progress'; gatewayStatus: string; primaryOrder: IOrder }
  | { state: 'failed'; reason: string }
  | { state: 'abandoned'; reason: string };

/**
 * Queries Razorpay directly for a 'processing' order group and reconciles DB immediately.
 * Used both by 2-minute cron AND by smart pre-checkout check so users are never falsely stuck.
 */
export async function syncRazorpayOrderPaymentStatus(params: {
  providerOrderId: string;
  parentUserId?: string;
  treatNoPaymentAs?: 'failed' | 'cancelled';
}): Promise<RazorpayLiveSyncResult | null> {
  const { providerOrderId, parentUserId, treatNoPaymentAs = 'cancelled' } = params;

  const allOrders = await Order.find({
    providerOrderId,
    ...(parentUserId ? { parentUserId } : {}),
  }).sort({ createdAt: 1 });

  if (allOrders.length === 0) return null;
  const primaryOrder = allOrders.find((o) => o.type === 'plan') || allOrders[0];

  const payments = await fetchRazorpayOrderPayments(providerOrderId);
  const captured = payments.find((p: any) => p?.status === 'captured');
  if (captured) {
    const grantResult = await resolveAndGrantRazorpayOrderGroup({
      providerOrderId,
      paymentId: captured.id,
      paymentMethod: captured.method,
      paymentAmountSmallestUnit: typeof captured.amount === 'number' ? captured.amount : undefined,
      paymentCurrency: typeof captured.currency === 'string' ? captured.currency : undefined,
      parentUserIdHint: primaryOrder.parentUserId,
      platform: 'web',
    });
    if (grantResult) {
      return { state: 'captured', grantResult };
    }
  }

  const now = new Date();
  const pendingAttempt = payments.find(
    (p: any) => p?.status === 'authorized' || p?.status === 'created'
  );

  if (pendingAttempt) {
    const maxWindowMs =
      pendingAttempt.status === 'authorized' ? 60 * 60 * 1000 : 15 * 60 * 1000;
    const hardDeadline = new Date(primaryOrder.createdAt.getTime() + maxWindowMs);
    if (now <= hardDeadline) {
      await Order.updateMany(
        {
          providerOrderId,
          status: { $nin: ['completed', 'queued', 'refunded'] },
        },
        {
          $set: {
            reconcileBy: new Date(now.getTime() + 5 * 60 * 1000),
            ...(pendingAttempt.id ? { providerPaymentId: pendingAttempt.id } : {}),
            ...(pendingAttempt.method ? { paymentMethod: pendingAttempt.method } : {}),
            'metadata.gatewayStatus': pendingAttempt.status,
          },
        }
      );
      return {
        state: 'in_progress',
        gatewayStatus: pendingAttempt.status,
        primaryOrder,
      };
    }

    const reason =
      'Payment authorized at bank/UPI but not captured in time; automatically reversed by gateway.';
    await markRazorpayOrderGroupFailedOrCancelled({
      providerOrderId,
      parentUserId: primaryOrder.parentUserId,
      targetState: 'failed',
      reason,
      paymentId: pendingAttempt.id,
      paymentMethod: pendingAttempt.method,
    });
    return { state: 'failed', reason };
  }

  const failedAttempt = payments.find((p: any) => p?.status === 'failed');
  if (failedAttempt) {
    const reason = failedAttempt.error_description || 'Payment failed at gateway.';
    await markRazorpayOrderGroupFailedOrCancelled({
      providerOrderId,
      parentUserId: primaryOrder.parentUserId,
      targetState: 'failed',
      reason,
      paymentId: failedAttempt.id,
      paymentMethod: failedAttempt.method,
    });
    return { state: 'failed', reason };
  }

  const abandonedReason =
    treatNoPaymentAs === 'failed'
      ? 'Payment not received by gateway; any debit is auto-reversed by the bank.'
      : 'Previous checkout session was closed before payment completion.';
  await markRazorpayOrderGroupFailedOrCancelled({
    providerOrderId,
    parentUserId: primaryOrder.parentUserId,
    targetState: treatNoPaymentAs,
    reason: abandonedReason,
  });
  return { state: treatNoPaymentAs === 'failed' ? 'failed' : 'abandoned', reason: abandonedReason };
}

/**
 * Surgically revokes subscription/queued/addon entitlements ONLY for refunded orders that had
 * actually applied entitlement to Subscription (safe against auto-refunds from failed grants).
 */
export async function revokeRazorpayOrderEntitlement(refundedOrders: IOrder[]): Promise<void> {
  if (!refundedOrders || refundedOrders.length === 0) return;

  const byUser = new Map<string, IOrder[]>();
  for (const ord of refundedOrders) {
    if (!ord.parentUserId) continue;
    const list = byUser.get(ord.parentUserId) || [];
    list.push(ord);
    byUser.set(ord.parentUserId, list);
  }

  for (const [parentUserId, userOrders] of byUser.entries()) {
    const sub = await Subscription.findOne({ parentUserId });
    if (!sub) continue;

    let planExpiredByThisRefund = false;
    const planOrders = userOrders.filter((o) => o.type === 'plan');

    for (const po of planOrders) {
      if (po.status !== 'completed' && po.status !== 'queued') continue;

      const refs = new Set(
        [po.txnId, po.providerOrderId, po.providerPaymentId, po.providerPurchaseToken].filter(
          Boolean
        ) as string[]
      );

      // 1. Queued advance plan matches this refunded order
      const queuedTxn = (sub.queuedPlan as any)?.txnId;
      if (sub.queuedPlan && queuedTxn && refs.has(queuedTxn)) {
        await Subscription.updateOne(
          { _id: sub._id },
          { $unset: { queuedPlan: 1 }, $set: { lastPaymentSyncAt: new Date() } }
        );
        emitParentSubscriptionUpdate(parentUserId, {
          event: 'queued_plan_revoked',
          txnId: String(po.txnId || ''),
          status: 'refunded',
        });
        continue;
      }

      // 2. Currently active plan matches this refunded order
      const matchesActive =
        (sub.txnId && refs.has(sub.txnId)) ||
        (sub.providerRef && refs.has(sub.providerRef));
      if (matchesActive && (sub.status === 'active' || sub.status === 'grace')) {
        const revokedNow = new Date();
        await Subscription.updateOne(
          { _id: sub._id },
          {
            $set: {
              status: 'expired',
              expireAt: revokedNow,
              graceEndsAt: revokedNow,
              autoRenew: false,
              addonStorageBytes: 0,
              addonLiveMinutesPool: 0,
              addonLiveSecondsPool: 0,
              lastPaymentSyncAt: revokedNow,
            },
          }
        );
        planExpiredByThisRefund = true;
        // Stop child device monitoring immediately when an active paid plan is refunded/revoked
        try {
          await LiveUsage.deleteMany({ parentUserId }).catch(() => {});
          const devices = await Device.find({ parentUserId }).select('deviceId fcmToken').lean();
          const io = getSignalingIo();
          for (const dev of devices as any[]) {
            try {
              io?.to(dev.deviceId).emit('remote-command', {
                command: 'MONITORING_STOP',
                action: 'STOP_REVOKED',
                deviceId: dev.deviceId,
                status: 'expired',
              });
            } catch {}
            if (dev.fcmToken) {
              sendFcmDataCommand(
                dev.fcmToken,
                'MONITORING_STOP',
                { status: 'expired', action: 'STOP_REVOKED' },
                dev.deviceId
              ).catch(() => {});
            }
          }
        } catch {}
        emitParentSubscriptionUpdate(parentUserId, {
          event: 'plan_revoked',
          txnId: String(po.txnId || ''),
          status: 'refunded',
        });
      }
    }

    if (planExpiredByThisRefund) continue;

    // 3. Standalone completed add-ons refunded (when base plan remains active)
    const standaloneAddons = userOrders.filter(
      (o) =>
        (o.type === 'storage_addon' || o.type === 'live_addon') &&
        o.status === 'completed' &&
        !(o.metadata as any)?.queued &&
        !(o.metadata as any)?.isBundledWithPlan &&
        o.addonId
    );

    if (standaloneAddons.length > 0 && (sub.status === 'active' || sub.status === 'trial' || sub.status === 'grace')) {
      let storageDelta = 0;
      let liveMinDelta = 0;
      for (const ao of standaloneAddons) {
        const addonDoc: any = await AddonPlan.findOne({ addonId: ao.addonId }).lean();
        if (!addonDoc) continue;
        if (ao.type === 'storage_addon') {
          storageDelta += Number(addonDoc.storageBytes || 0);
        } else {
          liveMinDelta += Number(addonDoc.liveMinutes || 0);
        }
      }

      if (storageDelta > 0 || liveMinDelta > 0) {
        const freshSub = await Subscription.findById(sub._id);
        if (freshSub) {
          const nextStorage = Math.max(0, Number(freshSub.addonStorageBytes || 0) - storageDelta);
          const nextLiveMin = Math.max(0, Number(freshSub.addonLiveMinutesPool || 0) - liveMinDelta);
          const curLiveSec =
            freshSub.addonLiveSecondsPool !== undefined
              ? Number(freshSub.addonLiveSecondsPool)
              : Number(freshSub.addonLiveMinutesPool || 0) * 60;
          const nextLiveSec = Math.max(0, curLiveSec - liveMinDelta * 60);

          await Subscription.updateOne(
            { _id: freshSub._id },
            {
              $set: {
                addonStorageBytes: nextStorage,
                addonLiveMinutesPool: nextLiveMin,
                addonLiveSecondsPool: nextLiveSec,
                lastPaymentSyncAt: new Date(),
              },
            }
          );
          emitParentSubscriptionUpdate(parentUserId, {
            event: 'addon_revoked',
            status: 'refunded',
          });
        }
      }
    }
  }
}
