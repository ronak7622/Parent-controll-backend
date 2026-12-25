import { Queue, Worker, Job } from 'bullmq';
import { config } from '../config/env';
import { Order } from '../models/Order';
import { WebhookEvent } from '../models/WebhookEvent';
import {
  EntitlementAutoRefundedError,
  PaymentMismatchError,
  markRazorpayOrderGroupFailedOrCancelled,
  resolveAndGrantRazorpayOrderGroup,
  revokeRazorpayOrderEntitlement,
} from '../services/razorpayEntitlement.service';
import { sendNotificationFromOrders } from '../services/paymentNotification.service';
import { buildBullMqConnectionOptions } from './bullmqConnection';

interface RazorpayWebhookJobData {
  webhookEventDocId?: string;
  eventId: string;
  event: string;
  payload: any;
}

let webhookQueue: Queue<RazorpayWebhookJobData> | null = null;
let webhookWorker: Worker<RazorpayWebhookJobData> | null = null;

const connection = buildBullMqConnectionOptions();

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
      const authNow = new Date();
      const pendingNotifyOrders = await Order.find({
        providerOrderId: orderId,
        status: { $nin: ['completed', 'queued', 'refunded', 'cancelled', 'failed'] },
        'metadata.confirmNotifiedAt': { $exists: false },
      }).lean();

      const authUpd = await Order.updateMany(
        {
          providerOrderId: orderId,
          status: { $nin: ['completed', 'queued', 'refunded', 'cancelled', 'failed'] },
        },
        {
          $set: {
            ...(paymentId ? { providerPaymentId: paymentId } : {}),
            ...(paymentMethod ? { paymentMethod } : {}),
            'metadata.authorizedAt': authNow,
            'metadata.gatewayStatus': 'authorized',
            'metadata.confirmNotifiedAt': authNow,
          },
        }
      );

      if (pendingNotifyOrders.length > 0 && (authUpd.modifiedCount || 0) > 0) {
        await sendNotificationFromOrders({
          orders: pendingNotifyOrders,
          event: 'payment_processing',
          eventDate: pendingNotifyOrders[0]?.createdAt || authNow,
          emitSocket: true,
          socketEvent: 'PAYMENT_PENDING',
        });
      }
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
      const nowRev =
        typeof refundEntity?.created_at === 'number' && refundEntity.created_at > 0
          ? new Date(refundEntity.created_at * 1000)
          : new Date();
      const expectedDays = refundSpeed === 'optimum' ? 1 : 7;
      const expectedRefundBy = new Date(nowRev.getTime() + expectedDays * 24 * 60 * 60 * 1000);

      // Avoid overwriting 'processed' if webhooks arrived out-of-order, and avoid double-notifying auto-refunded orders
      const ordersForStartNotif = matchingOrders.filter((o: any) => {
        const alreadyAutoRefunded =
          o.status === 'refunded' &&
          String(o.refundInfo?.reason || '').toLowerCase().includes('auto-refund');
        const alreadyProcessed = o.refundInfo?.status === 'processed';
        const sameRefundAlreadyRecorded = refundId && o.refundInfo?.refundId === refundId;
        return !alreadyAutoRefunded && !alreadyProcessed && !sameRefundAlreadyRecorded;
      });

      await Order.updateMany(
        { ...refundFilter, 'refundInfo.status': { $ne: 'processed' } },
        {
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
        }
      );
      if (ordersForStartNotif.length > 0) {
        await sendNotificationFromOrders({
          orders: ordersForStartNotif,
          event: 'refund_started',
          referenceId: refundId,
          eventDate: nowRev,
          overrideTotalAmount: refundAmt,
          emitSocket: true,
          socketEvent: 'PLAN_REVOKED_REFUNDED',
        });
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
      const ordersToUpdate = await Order.find({
        ...refundFilter,
        'refundInfo.status': { $ne: 'processed' },
      });
      await revokeRazorpayOrderEntitlement(ordersToUpdate);
      const completedAt = new Date();
      const gatewayStartedAt =
        typeof refundEntity?.created_at === 'number' && refundEntity.created_at > 0
          ? new Date(refundEntity.created_at * 1000)
          : completedAt;

      await Order.updateMany(
        { ...refundFilter, 'refundInfo.status': { $ne: 'processed' } },
        {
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
        }
      );

      // Preserve Day-0 startedAt when refund.created ran earlier; backfill only when missing (instant / out-of-order processed webhook)
      await Order.updateMany(
        {
          ...refundFilter,
          $or: [{ 'refundInfo.startedAt': { $exists: false } }, { 'refundInfo.startedAt': null }],
        },
        {
          $set: {
            'refundInfo.startedAt': gatewayStartedAt,
            'refundInfo.at': gatewayStartedAt,
          },
        }
      );

      if (ordersToUpdate.length > 0) {
        await sendNotificationFromOrders({
          orders: ordersToUpdate,
          event: 'refund_processed',
          referenceId: refundId,
          eventDate: completedAt,
          overrideTotalAmount: refundAmt,
          emitSocket: true,
          socketEvent: 'REFUND_PROCESSED',
        });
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
      const failedMatches = await Order.find({
        ...refundFilter,
        'refundInfo.status': { $ne: 'failed' },
      }).lean();
      await Order.updateMany(
        { ...refundFilter, 'refundInfo.status': { $ne: 'failed' } },
        {
          $set: {
            'refundInfo.refundId': refundId,
            ...(refundAmt !== undefined ? { 'refundInfo.amount': refundAmt } : {}),
            'refundInfo.at': new Date(),
            'refundInfo.reason': reason,
            'refundInfo.status': 'failed',
            'refundInfo.expectedBy': new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
        }
      );
      if (failedMatches.length > 0) {
        await sendNotificationFromOrders({
          orders: failedMatches,
          event: 'refund_failed',
          referenceId: refundId,
          eventDate: new Date(),
          overrideTotalAmount: refundAmt,
          emitSocket: true,
          socketEvent: 'REFUND_FAILED',
        });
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
        await sendNotificationFromOrders({
          orders: matches,
          event: 'refund_speed_changed',
          referenceId: refundId,
          eventDate: new Date(),
          emitSocket: true,
          socketEvent: 'REFUND_SPEED_CHANGED',
          socketExtra: { refundId: refundId || '' },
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
        if (matchingOrders.length > 0) {
          await sendNotificationFromOrders({
            orders: matchingOrders,
            event: 'dispute_created',
            referenceId: disputeId,
            eventDate: new Date(),
            emitSocket: true,
            socketEvent: 'PAYMENT_DISPUTE_CREATED',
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
        if (matchingOrders.length > 0) {
          await sendNotificationFromOrders({
            orders: matchingOrders,
            event: 'dispute_lost',
            referenceId: disputeId,
            eventDate: nowDispute,
            emitSocket: true,
            socketEvent: 'PLAN_REVOKED_REFUNDED',
          });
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

export async function closeRazorpayWebhookQueue(): Promise<void> {
  if (webhookWorker) {
    await webhookWorker.close().catch(() => {});
    webhookWorker = null;
  }
  if (webhookQueue) {
    await webhookQueue.close().catch(() => {});
    webhookQueue = null;
  }
}
