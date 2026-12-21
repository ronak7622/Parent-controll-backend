import { Order } from '../models/Order';
import { sendFcmTopicNotification } from './fcm.service';
import { getSignalingIo } from '../signaling/webrtc.signaling';

export type PaymentNotifEvent =
  | 'plan_activated'
  | 'addon_activated'
  | 'trial_activated'
  | 'advance_reserved'
  | 'advance_now_active'
  | 'payment_processing'
  | 'payment_failed'
  | 'payment_cancelled'
  | 'refund_started'
  | 'auto_refund_initiated'
  | 'refund_processed'
  | 'refund_failed'
  | 'refund_speed_changed'
  | 'dispute_created'
  | 'dispute_lost';

export interface AddonNotifItem {
  label: string;
  amount: number;
  kind?: string;
}

export interface UnifiedPaymentNotifParams {
  parentUserId: string;
  event: PaymentNotifEvent;
  itemName: string;
  isAddonOnly?: boolean;
  addonType?: 'storage' | 'live_minutes';
  quotaLabel?: string;
  addons?: AddonNotifItem[];
  currency?: string;
  baseAmount?: number;
  overrideTotalAmount?: number;
  activeDate?: Date | string | null;
  expiryDate?: Date | string | null;
  eventDate?: Date | string | null;
  referenceId?: string;
  paymentProvider?: string;
  txnId?: string;
  activatedEarly?: boolean;
  fcmType?: string;
  route?: string;
  emitSocket?: boolean;
  socketEvent?: string;
  socketExtra?: Record<string, any>;
}

const cleanQueuedSuffix = (s: string): string =>
  String(s || '').replace(/\s*\(Advance Queued\)\s*/gi, '').trim();

const stripLeadingPlus = (s: string): string =>
  cleanQueuedSuffix(s).replace(/^\+\s*/, '').trim();

export function formatPaymentNotifDate(d?: Date | string | null): string {
  if (!d) return '';
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return '';
  try {
    return dt.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return dt.toISOString();
  }
}

export function formatPaymentNotifShortDate(d?: Date | string | null): string {
  if (!d) return '';
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return '';
  try {
    return dt.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return dt.toISOString().split('T')[0];
  }
}

const formatAddonTag = (a: AddonNotifItem): string => {
  const k = String(a.kind || '').toLowerCase();
  const l = String(a.label || '').toLowerCase();
  if (k.includes('live') || l.includes('live')) return 'Live Add-on';
  if (k.includes('storage') || l.includes('storage') || l.includes('gb')) return 'Storage Add-on';
  return stripLeadingPlus(a.label) || 'Add-on';
};

const formatMoney = (currency: string, val: number): string => {
  const rounded = Math.round(Number(val || 0) * 100) / 100;
  return `${currency}${rounded}`;
};

interface EventCopySpec {
  buildTitle: (name: string, p: UnifiedPaymentNotifParams) => string;
  buildTopLine: (p: UnifiedPaymentNotifParams) => string;
  priceLabel: 'Paid' | 'Amount' | 'Refund Amount' | 'Reversed Amount' | 'none';
  defaultFcmType: string;
  defaultRoute: string;
}

const EVENT_COPY_TABLE: Record<PaymentNotifEvent, EventCopySpec> = {
  plan_activated: {
    buildTitle: (name) => `🎉 Payment Successful: ${name}`,
    buildTopLine: () => 'Your payment is confirmed and your protection features are now active!',
    priceLabel: 'Paid',
    defaultFcmType: 'plan_purchased',
    defaultRoute: 'subscription',
  },
  addon_activated: {
    buildTitle: (name) => `🎉 Booster Added: ${name}`,
    buildTopLine: () => 'Your payment is confirmed and your booster quota is now active!',
    priceLabel: 'Paid',
    defaultFcmType: 'addon_purchased',
    defaultRoute: 'subscription',
  },
  trial_activated: {
    buildTitle: (name) => `🆓 Free Trial Activated: ${name}`,
    buildTopLine: () => 'Your free protection trial has started! Full safety features are now active.',
    priceLabel: 'Paid',
    defaultFcmType: 'plan_purchased',
    defaultRoute: 'subscription',
  },
  advance_reserved: {
    buildTitle: (name) => `🗓️ Advance Plan Reserved: ${name}`,
    buildTopLine: () =>
      'Your payment is confirmed! This advance plan is reserved and will activate automatically when your current plan ends.',
    priceLabel: 'Paid',
    defaultFcmType: 'plan_purchased',
    defaultRoute: 'subscription',
  },
  advance_now_active: {
    buildTitle: (name) => `🚀 Advance Plan Now Active: ${name}`,
    buildTopLine: (p) =>
      p.activatedEarly
        ? 'Your reserved advance plan is now active! All monitoring & safety features are running seamlessly.'
        : 'Your reserved advance plan has started automatically! Your protection continues uninterrupted.',
    priceLabel: 'Paid',
    defaultFcmType: 'advance_plan_activated',
    defaultRoute: 'subscription',
  },
  payment_processing: {
    buildTitle: (name) => `⏳ Payment Confirming: ${name}`,
    buildTopLine: (p) => {
      const target = p.isAddonOnly ? 'booster' : 'plan';
      return p.paymentProvider === 'google_play'
        ? `Confirming with Google Play. Your ${target} will activate automatically once confirmed.`
        : `Your payment is under bank/UPI confirmation (usually 15–30 min). Your ${target} will activate automatically once confirmed.`;
    },
    priceLabel: 'Amount',
    defaultFcmType: 'PAYMENT_PENDING',
    defaultRoute: 'purchase_history',
  },
  payment_failed: {
    buildTitle: (name) => `❌ Payment Failed: ${name}`,
    buildTopLine: () =>
      'Your payment could not be confirmed. No amount was charged (if debited, auto-refunds in 5–7 business days).',
    priceLabel: 'Amount',
    defaultFcmType: 'PAYMENT_FAILED',
    defaultRoute: 'purchase_history',
  },
  payment_cancelled: {
    buildTitle: (name) => `❌ Payment Cancelled: ${name}`,
    buildTopLine: () => 'Your payment was cancelled before completion. No amount was charged.',
    priceLabel: 'Amount',
    defaultFcmType: 'PAYMENT_CANCELLED',
    defaultRoute: 'purchase_history',
  },
  refund_started: {
    buildTitle: (name, p) =>
      p.isAddonOnly ? `💸 Booster Refund Started: ${name}` : `💸 Refund Started: ${name}`,
    buildTopLine: (p) => {
      const refTag = p.referenceId ? ` (#${p.referenceId})` : '';
      const effectTxt = p.isAddonOnly
        ? 'extra booster quota was removed'
        : 'plan benefits were paused';
      const channelTxt = p.paymentProvider === 'google_play' ? 'by Google Play' : 'in your bank/UPI';
      return `Your refund${refTag} has been initiated and ${effectTxt}. Expected ${channelTxt} within 5–7 business days.`;
    },
    priceLabel: 'Refund Amount',
    defaultFcmType: 'PLAN_REVOKED_REFUNDED',
    defaultRoute: 'purchase_history',
  },
  auto_refund_initiated: {
    buildTitle: (name) => `💸 Auto-Refund Initiated: ${name}`,
    buildTopLine: () =>
      'Your payment was received but activation could not be completed, so an automatic refund has been initiated. Expected in your bank/UPI within 5–7 business days.',
    priceLabel: 'Refund Amount',
    defaultFcmType: 'AUTO_REFUND_INITIATED',
    defaultRoute: 'purchase_history',
  },
  refund_processed: {
    buildTitle: (name, p) =>
      p.isAddonOnly ? `✅ Booster Refund Processed: ${name}` : `✅ Refund Processed: ${name}`,
    buildTopLine: (p) => {
      const refTag = p.referenceId ? ` (#${p.referenceId})` : '';
      const dtStr = formatPaymentNotifShortDate(p.eventDate) || formatPaymentNotifDate(p.eventDate);
      const onClause = dtStr ? ` on ${dtStr}` : '';
      return `Refund${refTag} was processed${onClause}. It will reflect in your bank/card within 5–7 business days.`;
    },
    priceLabel: 'Refund Amount',
    defaultFcmType: 'REFUND_PROCESSED',
    defaultRoute: 'purchase_history',
  },
  refund_failed: {
    buildTitle: (name) => `⚠️ Refund Failed: ${name}`,
    buildTopLine: (p) => {
      const refTag = p.referenceId ? ` (#${p.referenceId})` : '';
      return `Your refund${refTag} could not be completed by the bank/gateway. Please contact support with your Order ID.`;
    },
    priceLabel: 'Refund Amount',
    defaultFcmType: 'REFUND_FAILED',
    defaultRoute: 'purchase_history',
  },
  refund_speed_changed: {
    buildTitle: (name) => `⏳ Refund Timeline Updated: ${name}`,
    buildTopLine: (p) => {
      const refTag = p.referenceId ? ` (#${p.referenceId})` : '';
      return `Your refund${refTag} has moved to standard bank processing and will reach your bank/UPI within 5–7 business days.`;
    },
    priceLabel: 'Refund Amount',
    defaultFcmType: 'REFUND_SPEED_CHANGED',
    defaultRoute: 'purchase_history',
  },
  dispute_created: {
    buildTitle: (name) => `🛡️ Payment Dispute Opened: ${name}`,
    buildTopLine: (p) => {
      const refTag = p.referenceId ? ` (#${p.referenceId})` : '';
      return `A bank dispute/chargeback${refTag} was opened for this payment. Your order is currently under review.`;
    },
    priceLabel: 'Amount',
    defaultFcmType: 'PAYMENT_DISPUTE_CREATED',
    defaultRoute: 'purchase_history',
  },
  dispute_lost: {
    buildTitle: (name) => `⚠️ Payment Reversed (Chargeback): ${name}`,
    buildTopLine: (p) => {
      const refTag = p.referenceId ? ` (#${p.referenceId})` : '';
      const effectTxt = p.isAddonOnly ? 'booster quota was removed' : 'plan benefits were paused';
      return `Your payment${refTag} was reversed after a bank dispute/chargeback, so ${effectTxt}.`;
    },
    priceLabel: 'Reversed Amount',
    defaultFcmType: 'PLAN_REVOKED_REFUNDED',
    defaultRoute: 'purchase_history',
  },
};

export function buildUnifiedPaymentNotification(params: UnifiedPaymentNotifParams): {
  title: string;
  body: string;
  fcmType: string;
  route: string;
} {
  const spec = EVENT_COPY_TABLE[params.event];
  const curr = params.currency || '₹';
  const rawClean = cleanQueuedSuffix(params.itemName) || (params.isAddonOnly ? 'Booster Pack' : 'Protection Plan');
  const titleName = params.isAddonOnly ? rawClean : stripLeadingPlus(rawClean);

  const normalizedAddons = (params.addons || [])
    .map((a) => ({
      ...a,
      label: stripLeadingPlus(a.label),
      amount: Number(a.amount || 0),
    }))
    .filter((a) => a.label.length > 0);

  const baseAmt = Number(params.baseAmount || 0);
  const addonsAmt = normalizedAddons.reduce((s, a) => s + a.amount, 0);
  const computedTotal = baseAmt + addonsAmt;

  // 1. Item detail line
  let itemLine: string;
  if (params.isAddonOnly) {
    const quotaSuffix =
      params.quotaLabel && !rawClean.toLowerCase().includes(params.quotaLabel.toLowerCase())
        ? ` (${params.quotaLabel})`
        : '';
    itemLine = `• Booster: ${rawClean}${quotaSuffix}`;
  } else {
    const planKey = params.event === 'advance_now_active' ? 'Active Plan' : 'Plan';
    const joined =
      normalizedAddons.length > 0
        ? `${stripLeadingPlus(rawClean)} + ${normalizedAddons.map((a) => a.label).join(' + ')}`
        : stripLeadingPlus(rawClean);
    itemLine = `• ${planKey}: ${joined}`;
  }

  // 2. Price breakdown line
  let priceLine = '';
  if (params.event === 'trial_activated') {
    priceLine = '• Paid: Free';
  } else if (spec.priceLabel !== 'none') {
    const hasBreakup = !params.isAddonOnly && normalizedAddons.length > 0;
    const override = params.overrideTotalAmount;
    const isDifferentOverride =
      typeof override === 'number' &&
      !Number.isNaN(override) &&
      override > 0 &&
      Math.abs(override - computedTotal) > 0.01;

    if (hasBreakup) {
      const parts = [
        `Base ${formatMoney(curr, baseAmt)}`,
        ...normalizedAddons.map((a) => `${formatAddonTag(a)} ${formatMoney(curr, a.amount)}`),
      ];
      if (isDifferentOverride) {
        priceLine = `• ${spec.priceLabel}: ${formatMoney(curr, override!)} (${parts.join(' + ')} = Total ${formatMoney(curr, computedTotal)})`;
      } else {
        priceLine = `• ${spec.priceLabel}: ${parts.join(' + ')} = Total ${formatMoney(curr, computedTotal)}`;
      }
    } else {
      const effectiveAmt =
        typeof override === 'number' && !Number.isNaN(override) && override > 0
          ? override
          : computedTotal;
      priceLine = `• ${spec.priceLabel}: ${formatMoney(curr, effectiveAmt)}`;
    }
  }

  // 3. Date & Validity lines
  const dateLines: string[] = [];
  const activeStr = formatPaymentNotifDate(params.activeDate);
  const expiryStr = formatPaymentNotifDate(params.expiryDate);
  const eventStr = formatPaymentNotifDate(params.eventDate);

  if (params.event === 'advance_reserved') {
    if (activeStr) dateLines.push(`• Activates On: ${activeStr}`);
    dateLines.push(`• Valid Till: ${expiryStr || 'After current plan ends'}`);
  } else if (params.event === 'advance_now_active') {
    if (activeStr) dateLines.push(`• Started On: ${activeStr}`);
    if (expiryStr) dateLines.push(`• Valid Till: ${expiryStr}`);
  } else if (
    params.event === 'plan_activated' ||
    params.event === 'trial_activated' ||
    params.event === 'addon_activated'
  ) {
    dateLines.push(
      `• Valid Till: ${expiryStr || (params.isAddonOnly ? 'Current plan validity' : 'Active')}`
    );
  } else if (
    params.event === 'payment_processing' ||
    params.event === 'payment_failed' ||
    params.event === 'payment_cancelled'
  ) {
    if (eventStr) dateLines.push(`• Attempted: ${eventStr}`);
  } else if (params.event === 'refund_started' || params.event === 'auto_refund_initiated') {
    if (eventStr) dateLines.push(`• Initiated: ${eventStr}`);
  } else if (params.event === 'refund_processed') {
    if (eventStr) dateLines.push(`• Processed On: ${eventStr}`);
  } else if (eventStr) {
    dateLines.push(`• Updated: ${eventStr}`);
  }

  const title = spec.buildTitle(titleName, params);
  const topLine = spec.buildTopLine(params);
  const body = [topLine, itemLine, priceLine, ...dateLines].filter(Boolean).join('\n');

  return {
    title,
    body,
    fcmType: params.fcmType || spec.defaultFcmType,
    route: params.route || spec.defaultRoute,
  };
}

/**
 * Sends a Message-First + Full-Breakdown FCM notification (and optional real-time Socket update) to parent.
 */
export async function sendUnifiedPaymentNotification(
  params: UnifiedPaymentNotifParams
): Promise<void> {
  if (!params.parentUserId) return;
  const uid = String(params.parentUserId);
  const built = buildUnifiedPaymentNotification(params);

  const data: Record<string, string> = {
    type: built.fcmType,
    event: params.event,
    route: built.route,
    ...(params.txnId ? { txnId: String(params.txnId) } : {}),
    ...(params.addonType ? { addonType: params.addonType } : {}),
  };

  sendFcmTopicNotification(`parent_${uid}`, built.title, built.body, data).catch(() => {});

  if (params.emitSocket) {
    try {
      getSignalingIo()
        ?.to(`parent_${uid}`)
        .emit('subscription-updated', {
          event: params.socketEvent || built.fcmType,
          txnId: params.txnId || '',
          title: built.title,
          ...(params.socketExtra || {}),
          timestamp: new Date().toISOString(),
        });
    } catch {}
  }
}

/**
 * Resolves primary order + linked combo add-on orders from an order group and sends a unified notification.
 * Used across Razorpay / Google Play failure, cancellation, refund, and dispute flows.
 */
export async function sendNotificationFromOrders(opts: {
  orders: any[];
  event: PaymentNotifEvent;
  referenceId?: string;
  eventDate?: Date | string | null;
  overrideTotalAmount?: number;
  fcmType?: string;
  emitSocket?: boolean;
  socketEvent?: string;
  socketExtra?: Record<string, any>;
}): Promise<void> {
  const { orders } = opts;
  if (!orders || orders.length === 0) return;

  const pOrd: any =
    orders.find((o: any) => o.type === 'plan' || o.type === 'trial') || orders[0];
  if (!pOrd?.parentUserId) return;

  let addonOrds = orders.filter((o: any) => String(o._id) !== String(pOrd._id));
  if (pOrd.txnId && (pOrd.type === 'plan' || pOrd.type === 'trial')) {
    const related = await Order.find({
      parentUserId: pOrd.parentUserId,
      'metadata.parentTxnId': pOrd.txnId,
    })
      .select('_id type planLabel amount')
      .lean()
      .catch(() => []);
    for (const rel of related as any[]) {
      if (!addonOrds.some((a: any) => String(a._id) === String(rel._id))) {
        addonOrds.push(rel);
      }
    }
  }

  const isAddonOnly = pOrd.type === 'storage_addon' || pOrd.type === 'live_addon';
  const addonType =
    pOrd.type === 'live_addon'
      ? 'live_minutes'
      : pOrd.type === 'storage_addon'
      ? 'storage'
      : undefined;

  await sendUnifiedPaymentNotification({
    parentUserId: String(pOrd.parentUserId),
    event: opts.event,
    itemName: String(pOrd.planLabel || (isAddonOnly ? 'Booster Pack' : 'Protection Plan')),
    isAddonOnly,
    addonType,
    addons: isAddonOnly
      ? []
      : addonOrds.map((a: any) => ({
          label: String(a.planLabel || ''),
          amount: Number(a.amount || 0),
          kind: String(a.type || ''),
        })),
    currency: String(pOrd.currency || '₹'),
    baseAmount: Number(pOrd.amount || 0),
    overrideTotalAmount: opts.overrideTotalAmount,
    eventDate: opts.eventDate ?? pOrd.createdAt ?? new Date(),
    referenceId: opts.referenceId,
    paymentProvider: String(pOrd.paymentProvider || ''),
    txnId: String(pOrd.txnId || ''),
    fcmType: opts.fcmType,
    emitSocket: opts.emitSocket,
    socketEvent: opts.socketEvent,
    socketExtra: opts.socketExtra,
  });
}
