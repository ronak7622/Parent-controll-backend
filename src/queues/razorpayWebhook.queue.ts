import { Queue, Worker, Job } from 'bullmq';
import { config } from '../config/env';
import { Order } from '../models/Order';
import { WebhookEvent } from '../models/WebhookEvent';
import { sendFcmTopicNotification } from '../services/fcm.service';
import {
  EntitlementAutoRefundedError,
  PaymentMismatchError,
  emitParentSubscriptionUpdate,
  markRazorpayOrderGroupFailedOrCancelled,
  resolveAndGrantRazorpayOrderGroup,
  revokeRazorpayOrderEntitlement,
} from '../services/razorpayEntitlement.service';

interface RazorpayWebhookJobData {
  webhookEventDocId?: string;
  eventId: string;
  event: string;
  payload: any;
}

let webhookQueue: Queue<RazorpayWebhookJobData> | null = null;
let webhookWorker: Worker<RazorpayWebhookJobData> | null = null;

const connection = {
  url: config.redisUri,
  maxRetriesPerRequest: null,
  enableOfflineQueue: false,
};

const stripPlus = (s: string) => String(s || '').replace(/^\+\s*/, '').trim();

const fmtDateIST = (d?: Date | string | null): string => {
  if (!d) return '';
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
};

const buildWebhookRichBody = (opts: {
  planLabel: string;
  addons?: Array<{ label: string; amount: number; kind?: string }>;
  currency: string;
  baseAmount: number;
  orderedAt?: Date | string | null;
  statusMessage: string;
}): string => {
  const addons = (opts.addons || [])
    .map((a) => ({ ...a, label: stripPlus(a.label), amount: Number(a.amount || 0) }))
    .filter((a) => a.label.length > 0);
  const addonsAmt = addons.reduce((s, a) => s + a.amount, 0);
  const total = Number(opts.baseAmount || 0) + addonsAmt;
  const itemLine =
    addons.length > 0
      ? `Plan: ${stripPlus(opts.planLabel)} + ${addons.map((a) => a.label).join(' + ')}`
      : `Plan: ${stripPlus(opts.planLabel)}`;
  const addonTag = (a: { label: string; kind?: string }) => {
    const k = String(a.kind || '').toLowerCase();
    const l = a.label.toLowerCase();
    if (k.includes('live') || l.includes('live')) return 'Live Min Add-on';
    if (k.includes('storage') || l.includes('storage') || l.includes('gb')) return 'Storage Add-on';
    return a.label;
  };
  const priceLine =
    addons.length > 0
      ? `Price: Base ${opts.currency}${opts.baseAmount} + ${addons
          .map((a) => `${addonTag(a)} ${opts.currency}${a.amount}`)
          .join(' + ')} = Total ${opts.currency}${total}`
      : `Total: ${opts.currency}${total}`;
  const orderedLine = fmtDateIST(opts.orderedAt) ? `Ordered: ${fmtDateIST(opts.orderedAt)}` : '';
  return [itemLine, priceLine, orderedLine, opts.statusMessage].filter(Boolean).join('\n');
};

const notifyWebhookParent = (
  parentUserId: string | undefined | null,
  title: string,
  body: string,
  data: Record<string, string> = {}
) => {
  if (!parentUserId) return;
  const uid = String(parentUserId);
  sendFcmTopicNotification(`parent_${uid}`, title, body, data).catch(() => {});
  emitParentSubscriptionUpdate(uid, {
    event: data.type || 'PAYMENT_EVENT',
    txnId: data.txnId || '',
    title,
  });
};

const buildPaymentOrderFilter = (paymentId?: string, orderId?: string) => {
  if (paymentId && orderId) {
    return { $or: [{ providerPaymentId: paymentId }, { providerOrderId: orderId }] };
  }
  if (paymentId) return { providerPaymentId: paymentId };
  if (orderId) return { providerOrderId: orderId };
  return null;
};

/**
 * Processes a verified Razorpay webhook event idempotently across all supported events:
 * - order.paid / payment.captured
 * - payment.authorized
 * - payment.failed
 * - refund.created / refund.processed / refund.failed / refund.speed_changed
 * - payment.dispute.created / payment.dispute.lost / payment.dispute.won / payment.dispute.closed
 */
export async function processVerifiedRazorpayWebhookEvent(event: string, payload: any): Promise<void> {
  // 1. order.paid / payment.captured
  if (event === 'order.paid' || event === 'payment.captured') {
    const paymentEntity = payload.payment?.entity;
    const orderEntity = payload.order?.entity;
    const orderId = orderEntity?.id || paymentEntity?.order_id;
    const paymentId = paymentEntity?.id;
    const paymentMethod = paymentEntity?.method;

    if (orderId) {
      try {
        await resolveAndGrantRazorpayOrderGroup({
          providerOrderId: orderId,
          paymentId,
          paymentMethod,
          paymentAmountSmallestUnit: typeof paymentEntity?.amount === 'number' ? paymentEntity.amount : undefined,
          paymentCurrency: typeof paymentEntity?.currency === 'string' ? paymentEntity.currency : undefined,
          platform: 'web',
        });
      } catch (whErr: any) {
        if (whErr instanceof PaymentMismatchError) {
          console.error('[Razorpay Webhook] Payment mismatch rejected:', orderId, whErr.message);
        } else if (!(whErr instanceof EntitlementAutoRefundedError)) {
          throw whErr;
        }
      }
    }
    return;
  }

  // 2. payment.authorized
  if (event === 'payment.authorized') {
    const paymentEntity = payload.payment?.entity;
    const orderId = paymentEntity?.order_id;
    const paymentId = paymentEntity?.id;
    const paymentMethod = paymentEntity?.method;

    if (orderId) {
      await Order.updateMany(
        {
          providerOrderId: orderId,
          status: { $nin: ['completed', 'queued', 'refunded', 'cancelled', 'failed'] },
        },
        {
          $set: {
            ...(paymentId ? { providerPaymentId: paymentId } : {}),
            ...(paymentMethod ? { paymentMethod } : {}),
            'metadata.authorizedAt': new Date(),
            'metadata.gatewayStatus': 'authorized',
          },
        }
      );
    }
    return;
  }

  // 3. payment.failed
  if (event === 'payment.failed') {
    const paymentEntity = payload.payment?.entity;
    const orderId = paymentEntity?.order_id;
    const paymentId = paymentEntity?.id;
    const paymentMethod = paymentEntity?.method;
    const errorDesc = paymentEntity?.error_description || 'Payment failed';

    if (orderId) {
      await markRazorpayOrderGroupFailedOrCancelled({
        providerOrderId: orderId,
        targetState: 'failed',
        reason: errorDesc,
        paymentId,
        paymentMethod,
      });
    }
    return;
  }

  // 4. refund.created
  if (event === 'refund.created') {
    const refundEntity = payload.refund?.entity;
    const paymentId = refundEntity?.payment_id;
    const orderId = refundEntity?.notes?.order_id || payload.payment?.entity?.order_id;
    const refundId = refundEntity?.id;
    const refundAmt = typeof refundEntity?.amount === 'number' ? refundEntity.amount / 100 : undefined;
    const refundReason = refundEntity?.notes?.reason || 'Refund initiated at gateway';
    const refundSpeed = refundEntity?.speed_processed || refundEntity?.speed_requested;
    const refundFilter = buildPaymentOrderFilter(paymentId, orderId);

    if (refundFilter) {
      const matchingOrders = await Order.find(refundFilter);
      await revokeRazorpayOrderEntitlement(matchingOrders);
      const nowRev = new Date();
      const expectedDays = refundSpeed === 'optimum' ? 1 : 7;
      const expectedRefundBy = new Date(nowRev.getTime() + expectedDays * 24 * 60 * 60 * 1000);
      await Order.updateMany(refundFilter, {
        $set: {
          status: 'refunded',
          paymentStatus: 'refunded',
          planStatus: 'in_active',
          ...(paymentId ? { providerPaymentId: paymentId } : {}),
          'refundInfo.refundId': refundId,
          ...(refundAmt !== undefined ? { 'refundInfo.amount': refundAmt } : {}),
          'refundInfo.startedAt': nowRev,
          'refundInfo.at': nowRev,
          'refundInfo.expectedBy': expectedRefundBy,
          'refundInfo.status': 'created',
          'refundInfo.reason': refundReason,
          ...(refundSpeed ? { 'metadata.refundSpeed': refundSpeed } : {}),
        },
      });
      if (matchingOrders.length > 0) {
        const pOrd: any = matchingOrders.find((o: any) => o.type === 'plan' || o.type === 'trial') || matchingOrders[0];
        const addonOrds = matchingOrders.filter((o: any) => String(o._id) !== String(pOrd._id));
        const curr = pOrd?.currency || '₹';
        const isAddonRefund = pOrd?.type === 'storage_addon' || pOrd?.type === 'live_addon';
        notifyWebhookParent(
          String(pOrd.parentUserId),
          isAddonRefund
            ? `💸 Booster Refund Initiated: ${pOrd.planLabel || 'Booster'}`
            : `💸 Refund Initiated: ${pOrd.planLabel || 'Plan'}`,
          buildWebhookRichBody({
            planLabel: pOrd.planLabel || 'Protection Plan',
            addons: addonOrds.map((a: any) => ({
              label: String(a.planLabel || ''),
              amount: Number(a.amount || 0),
              kind: String(a.type || ''),
            })),
            currency: curr,
            baseAmount: Number(pOrd.amount || 0),
            orderedAt: pOrd.createdAt,
            statusMessage: isAddonRefund
              ? `Refund initiated${refundId ? ` (#${refundId})` : ''}. Expected in your bank/UPI within 5-7 business days. Extra quota from this booster has been removed.`
              : `Refund initiated${refundId ? ` (#${refundId})` : ''}. Expected in your bank/UPI within 5-7 business days. Monitoring from this plan is paused.`,
          }),
          { type: 'PLAN_REVOKED_REFUNDED', route: 'purchase_history', txnId: String(pOrd.txnId || '') }
        );
      }
    }
    return;
  }

  // 5. refund.processed
  if (event === 'refund.processed') {
    const refundEntity = payload.refund?.entity;
    const paymentId = refundEntity?.payment_id;
    const orderId = refundEntity?.notes?.order_id || payload.payment?.entity?.order_id;
    const refundId = refundEntity?.id;
    const refundAmt = typeof refundEntity?.amount === 'number' ? refundEntity.amount / 100 : undefined;
    const refundFilter = buildPaymentOrderFilter(paymentId, orderId);

    if (refundFilter) {
      const matchingOrders = await Order.find(refundFilter);
      await revokeRazorpayOrderEntitlement(matchingOrders);
      const completedAt = new Date();
      await Order.updateMany(refundFilter, {
        $set: {
          status: 'refunded',
          paymentStatus: 'refunded',
          planStatus: 'in_active',
          ...(paymentId ? { providerPaymentId: paymentId } : {}),
          'refundInfo.refundId': refundId,
          ...(refundAmt !== undefined ? { 'refundInfo.amount': refundAmt } : {}),
          'refundInfo.completedAt': completedAt,
          'refundInfo.status': 'processed',
        },
      });
      if (matchingOrders.length > 0) {
        const pOrd: any = matchingOrders.find((o: any) => o.type === 'plan' || o.type === 'trial') || matchingOrders[0];
        const addonOrds = matchingOrders.filter((o: any) => String(o._id) !== String(pOrd._id));
        const curr = pOrd?.currency || '₹';
        notifyWebhookParent(
          String(pOrd.parentUserId),
          `✅ Refund Processed: ${pOrd.planLabel || 'Plan'}`,
          buildWebhookRichBody({
            planLabel: pOrd.planLabel || 'Protection Plan',
            addons: addonOrds.map((a: any) => ({
              label: String(a.planLabel || ''),
              amount: Number(a.amount || 0),
              kind: String(a.type || ''),
            })),
            currency: curr,
            baseAmount: Number(pOrd.amount || 0),
            orderedAt: pOrd.createdAt,
            statusMessage: `Refund${refundId ? ` (#${refundId})` : ''} was processed on ${fmtDateIST(completedAt)}. It will reflect in your bank/UPI shortly.`,
          }),
          { type: 'REFUND_PROCESSED', route: 'purchase_history', txnId: String(pOrd.txnId || '') }
        );
      }
    }
    return;
  }

  // 6. refund.failed
  if (event === 'refund.failed') {
    const refundEntity = payload.refund?.entity;
    const paymentId = refundEntity?.payment_id;
    const orderId = refundEntity?.notes?.order_id || payload.payment?.entity?.order_id;
    const refundId = refundEntity?.id;
    const refundAmt = typeof refundEntity?.amount === 'number' ? refundEntity.amount / 100 : undefined;
    const reason = refundEntity?.notes?.reason || refundEntity?.status_reason || 'Refund failed at gateway';
    const refundFilter = buildPaymentOrderFilter(paymentId, orderId);

    if (refundFilter) {
      const failedMatches = await Order.find(refundFilter).lean();
      await Order.updateMany(refundFilter, {
        $set: {
          'refundInfo.refundId': refundId,
          ...(refundAmt !== undefined ? { 'refundInfo.amount': refundAmt } : {}),
          'refundInfo.at': new Date(),
          'refundInfo.reason': reason,
          'refundInfo.status': 'failed',
          'refundInfo.expectedBy': new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      });
      if (failedMatches.length > 0) {
        const pOrd: any = failedMatches.find((o: any) => o.type === 'plan' || o.type === 'trial') || failedMatches[0];
        const addonOrds = failedMatches.filter((o: any) => String(o._id) !== String(pOrd._id));
        const curr = pOrd?.currency || '₹';
        notifyWebhookParent(
          String(pOrd.parentUserId),
          `⚠️ Refund Action Needed: ${pOrd.planLabel || 'Plan'}`,
          buildWebhookRichBody({
            planLabel: pOrd.planLabel || 'Protection Plan',
            addons: addonOrds.map((a: any) => ({
              label: String(a.planLabel || ''),
              amount: Number(a.amount || 0),
              kind: String(a.type || ''),
            })),
            currency: curr,
            baseAmount: Number(pOrd.amount || 0),
            orderedAt: pOrd.createdAt,
            statusMessage: `Refund${refundId ? ` (#${refundId})` : ''} could not be completed automatically. Please contact support with your Order ID.`,
          }),
          { type: 'REFUND_FAILED', route: 'purchase_history', txnId: String(pOrd.txnId || '') }
        );
      }
    }
    return;
  }

  // 7. refund.speed_changed (Instant -> Normal 5-7 business days fallback)
  if (event === 'refund.speed_changed') {
    const refundEntity = payload.refund?.entity;
    const paymentId = refundEntity?.payment_id;
    const orderId = refundEntity?.notes?.order_id || payload.payment?.entity?.order_id;
    const refundId = refundEntity?.id;
    const speedProcessed = refundEntity?.speed_processed || 'normal';
    const refundFilter = buildPaymentOrderFilter(paymentId, orderId);

    if (refundFilter) {
      const expectedBy = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      const matches = await Order.find(refundFilter).lean();
      await Order.updateMany(refundFilter, {
        $set: {
          'metadata.refundSpeed': speedProcessed,
          'refundInfo.expectedBy': expectedBy,
          'refundInfo.reason': `Refund switched to standard bank processing (${speedProcessed}, 5-7 business days).`,
        },
      });
      if (matches.length > 0) {
        const pOrd: any = matches.find((o: any) => o.type === 'plan' || o.type === 'trial') || matches[0];
        emitParentSubscriptionUpdate(String(pOrd.parentUserId), {
          event: 'REFUND_SPEED_CHANGED',
          txnId: String(pOrd.txnId || ''),
          refundId: refundId || '',
        });
      }
    }
    return;
  }

  // 8. payment.dispute.* (Chargeback Created / Lost / Won / Closed)
  if (event.startsWith('payment.dispute.')) {
    const disputeEntity = payload.dispute?.entity;
    const paymentId = disputeEntity?.payment_id || payload.payment?.entity?.id;
    const orderId = payload.payment?.entity?.order_id;
    const disputeId = disputeEntity?.id;
    const reasonCode = disputeEntity?.reason_code || disputeEntity?.reason_description || 'Payment dispute / chargeback';
    const filter = buildPaymentOrderFilter(paymentId, orderId);

    if (filter) {
      const matchingOrders = await Order.find(filter);
      const pOrd: any = matchingOrders.find((o: any) => o.type === 'plan' || o.type === 'trial') || matchingOrders[0];

      if (event === 'payment.dispute.created') {
        await Order.updateMany(filter, {
          $set: {
            'metadata.disputeId': disputeId,
            'metadata.disputeStatus': 'created',
            'metadata.disputeReason': reasonCode,
            'metadata.disputeUpdatedAt': new Date(),
          },
        });
        if (pOrd) {
          emitParentSubscriptionUpdate(String(pOrd.parentUserId), {
            event: 'PAYMENT_DISPUTE_CREATED',
            txnId: String(pOrd.txnId || ''),
          });
        }
      } else if (event === 'payment.dispute.lost') {
        await revokeRazorpayOrderEntitlement(matchingOrders);
        const nowDispute = new Date();
        await Order.updateMany(filter, {
          $set: {
            status: 'refunded',
            paymentStatus: 'refunded',
            planStatus: 'in_active',
            'refundInfo.refundId': disputeId,
            'refundInfo.startedAt': nowDispute,
            'refundInfo.completedAt': nowDispute,
            'refundInfo.at': nowDispute,
            'refundInfo.status': 'processed',
            'refundInfo.reason': `Reversed due to bank chargeback / dispute (${reasonCode}).`,
            'metadata.disputeId': disputeId,
            'metadata.disputeStatus': 'lost',
            'metadata.disputeUpdatedAt': nowDispute,
          },
        });
        if (pOrd) {
          notifyWebhookParent(
            String(pOrd.parentUserId),
            `⚠️ Payment Reversed (Chargeback): ${pOrd.planLabel || 'Plan'}`,
            `Your payment (#${pOrd.txnId || ''}) was reversed due to a bank dispute/chargeback, so monitoring from this plan has been paused.`,
            { type: 'PLAN_REVOKED_REFUNDED', route: 'purchase_history', txnId: String(pOrd.txnId || '') }
          );
        }
      } else if (event === 'payment.dispute.won' || event === 'payment.dispute.closed') {
        const finalStatus = event === 'payment.dispute.won' ? 'won' : 'closed';
        await Order.updateMany(filter, {
          $set: {
            'metadata.disputeId': disputeId,
            'metadata.disputeStatus': finalStatus,
            'metadata.disputeUpdatedAt': new Date(),
          },
        });
      }
    }
  }
}

export async function enqueueOrProcessRazorpayWebhook(data: RazorpayWebhookJobData): Promise<'queued' | 'processed'> {
  if (webhookQueue) {
    try {
      await webhookQueue.add(`rzp_${data.event}`, data, {
        jobId: `rzp_${data.eventId}`,
        attempts: 5,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 500,
        removeOnFail: 1000,
      });
      return 'queued';
    } catch (qErr: any) {
      console.warn('[RazorpayWebhookQueue] Enqueue failed, falling back to inline processing:', qErr?.message);
    }
  }

  // Inline processing fallback (single-node / no-Redis mode)
  await processVerifiedRazorpayWebhookEvent(data.event, data.payload);
  if (data.webhookEventDocId) {
    await WebhookEvent.updateOne(
      { _id: data.webhookEventDocId },
      { $set: { status: 'processed', processedAt: new Date() }, $inc: { attempts: 1 } }
    ).catch(() => {});
  }
  return 'processed';
}

export async function initRazorpayWebhookQueue(): Promise<void> {
  if (!config.redisUri) {
    console.warn('[RazorpayWebhookQueue] REDIS_URI not configured; using inline verified webhook execution.');
    return;
  }
  try {
    webhookQueue = new Queue<RazorpayWebhookJobData>('razorpay-webhooks', { connection });
    webhookWorker = new Worker<RazorpayWebhookJobData>(
      'razorpay-webhooks',
      async (job: Job<RazorpayWebhookJobData>) => {
        const { event, payload, webhookEventDocId } = job.data;
        if (webhookEventDocId) {
          await WebhookEvent.updateOne(
            { _id: webhookEventDocId },
            { $set: { status: 'processing' }, $inc: { attempts: 1 } }
          ).catch(() => {});
        }
        try {
          await processVerifiedRazorpayWebhookEvent(event, payload);
          if (webhookEventDocId) {
            await WebhookEvent.updateOne(
              { _id: webhookEventDocId },
              { $set: { status: 'processed', processedAt: new Date() } }
            ).catch(() => {});
          }
        } catch (err: any) {
          if (webhookEventDocId) {
            await WebhookEvent.updateOne(
              { _id: webhookEventDocId },
              { $set: { status: 'failed', lastError: err?.message || 'Processing failed' } }
            ).catch(() => {});
          }
          throw err;
        }
      },
      {
        connection,
        concurrency: 20, // High-throughput parallel webhook worker pool for 10M+ spikes
      }
    );

    webhookWorker.on('failed', (job, err) => {
      console.error(`[RazorpayWebhookWorker] Job ${job?.id} (${job?.data?.event}) failed:`, err?.message);
    });

    console.log('[RazorpayWebhookQueue] Initialized BullMQ worker (concurrency: 20).');
  } catch (err: any) {
    console.warn('[RazorpayWebhookQueue] Failed to initialize BullMQ:', err?.message);
    webhookQueue = null;
  }
}
