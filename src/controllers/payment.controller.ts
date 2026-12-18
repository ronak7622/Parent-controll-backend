import { Request, Response } from 'express';
import { Plan } from '../models/Plan';
import { AddonPlan } from '../models/AddonPlan';
import { Order } from '../models/Order';
import { Subscription } from '../models/Subscription';
import { User } from '../models/User';
import { config } from '../config/env';
import {
  isRazorpayConfigured,
  createRazorpayOrder,
  verifyRazorpayPaymentSignature,
  verifyRazorpaySubscriptionSignature,
  verifyRazorpayWebhookSignature,
  getAmountInSmallestUnit,
  fetchRazorpayOrderPayments,
} from '../services/razorpay.service';
import {
  isGooglePlayConfigured,
  verifySubscriptionPurchase,
  verifyProductPurchase,
  consumeProductPurchase,
  mapGoogleProductIdToInternal,
} from '../services/googlePlay.service';
import { getRedisClient } from '../services/cache.service';
import { applyEntitlement, buildPlanSnapshot, sendPlanPurchaseNotification } from '../services/entitlement.service';
import {
  EntitlementAutoRefundedError,
  PaymentMismatchError,
  withRazorpayLock,
  resolveAndGrantRazorpayOrderGroup,
  markRazorpayOrderGroupFailedOrCancelled,
  syncRazorpayOrderPaymentStatus,
  revokeRazorpayOrderEntitlement,
} from '../services/razorpayEntitlement.service';
import { ConfigService } from '../services/ConfigService';
import { StorageAccountingService } from '../services/StorageAccountingService';
import { resolveBillingRegion } from '../utils/geoRegion';
import { sendFcmTopicNotification } from '../services/fcm.service';

const formatNotifDate = (d?: Date | string | null): string => {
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

const stripLeadingPlus = (s: string): string => String(s || '').replace(/^\+\s*/, '').trim();

const formatAddonPriceLabel = (a: { label: string; amount: number; kind?: string }): string => {
  const k = String(a.kind || '').toLowerCase();
  const l = stripLeadingPlus(a.label).toLowerCase();
  if (k === 'live_addon' || k === 'live_minutes' || l.includes('live')) return 'Live Min Add-on';
  if (k === 'storage_addon' || k === 'storage' || l.includes('storage') || l.includes('gb')) return 'Storage Add-on';
  return stripLeadingPlus(a.label) || 'Add-on';
};

export const buildRichPaymentNotifBody = (opts: {
  planLabel: string;
  addons?: Array<{ label: string; amount: number; kind?: string }>;
  currency: string;
  baseAmount: number;
  orderedAt?: Date | string | null;
  statusMessage: string;
}): string => {
  const addons = (opts.addons || [])
    .map((a) => ({ ...a, label: stripLeadingPlus(a.label), amount: Number(a.amount || 0) }))
    .filter((a) => a.label.length > 0);
  const addonsAmt = addons.reduce((s, a) => s + a.amount, 0);
  const total = Number(opts.baseAmount || 0) + addonsAmt;
  const itemLine = addons.length > 0
    ? `Plan: ${stripLeadingPlus(opts.planLabel)} + ${addons.map((a) => a.label).join(' + ')}`
    : `Plan: ${stripLeadingPlus(opts.planLabel)}`;
  const priceLine = addons.length > 0
    ? `Price: Base ${opts.currency}${opts.baseAmount} + ${addons
        .map((a) => `${formatAddonPriceLabel(a)} ${opts.currency}${a.amount}`)
        .join(' + ')} = Total ${opts.currency}${total}`
    : `Total: ${opts.currency}${total}`;
  const dateStr = formatNotifDate(opts.orderedAt);
  const orderedLine = dateStr ? `Ordered: ${dateStr}` : '';
  return [itemLine, priceLine, orderedLine, opts.statusMessage].filter(Boolean).join('\n');
};

const notifyParentPaymentEvent = (
  parentUserId: string | undefined | null,
  title: string,
  body: string,
  data: Record<string, string> = {}
): void => {
  if (!parentUserId) return;
  sendFcmTopicNotification(`parent_${String(parentUserId)}`, title, body, data).catch(() => {});
};

function isTestCatalogItem(item: any, idField: 'planId' | 'addonId'): boolean {
  if (!item) return false;
  const idVal = String(item[idField] || '').toLowerCase();
  const typeVal = String(item.type || '').toLowerCase();
  return Boolean(item.isTestPlan || item.isTestAddon || typeVal === 'test' || idVal.includes('test'));
}

async function isUserAllowedForTestProduct(
  parentUserId: string,
  req: Request,
  preloadedOptions?: any
): Promise<boolean> {
  const user = await User.findById(parentUserId).lean();
  const userEmail = (user?.email || (req as any).user?.email || '').trim().toLowerCase();
  const userNormEmail = ((user as any)?.normalizedEmail || '').trim().toLowerCase();
  const options = preloadedOptions || (await ConfigService.getMergedOptions());
  const testPlanEmails = Array.isArray((options as any)?.testPlanEmails)
    ? (options as any).testPlanEmails.map((e: any) => String(e || '').trim().toLowerCase()).filter(Boolean)
    : [];
  return Boolean(
    (userEmail && testPlanEmails.includes(userEmail)) ||
    (userNormEmail && testPlanEmails.includes(userNormEmail))
  );
}

/**
 * POST /payment/razorpay/create
 * Initiates Razorpay checkout: creates a pending Order + Razorpay Order (plans, combos, or addons).
 * Enforces a smart per-user lock & live Razorpay check on any open 'processing' orders to prevent double charges.
 */
export const createRazorpayPayment = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    if (!isRazorpayConfigured()) {
      return res.status(503).json({
        success: false,
        code: 'PAYMENTS_NOT_CONFIGURED',
        message: 'Online payments are currently not configured on this server.',
      });
    }

    const { planId, addonId, storageAddonId, liveAddonId, allowStorageTrim = false } = req.body;
    const regionOptions = await ConfigService.getMergedOptions();
    // Always resolve Razorpay checkout currency/region server-side from verified client IP (prevent client region spoofing)
    const region = resolveBillingRegion(req, (regionOptions as any)?.regionTierMap).resolvedRegion;

    if (!planId && !addonId) {
      return res.status(400).json({ success: false, message: 'Either planId or addonId is required' });
    }

    return await withRazorpayLock(`create:user:${parentUserId}`, 15000, async () => {
      // ─────────────────────────────────────────────────────────────
      // 0. SMART PROCESSING GUARD: Live-reconcile any open Razorpay 'processing' orders
      //    - If captured -> grant now & block duplicate charge
      //    - If authorized/bank-pending -> block new checkout (409 PAYMENT_IN_PROGRESS)
      //    - If abandoned/failed -> mark cancelled/failed & allow immediate retry
      // ─────────────────────────────────────────────────────────────
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const openProcessing = await Order.find({
        parentUserId,
        paymentProvider: 'razorpay',
        paymentStatus: 'processing',
        status: { $nin: ['completed', 'queued', 'refunded', 'cancelled', 'failed'] },
        createdAt: { $gt: twoHoursAgo },
      }).sort({ createdAt: -1 });

      if (openProcessing.length > 0) {
        const seenOrderIds = new Set<string>();
        for (const pOrd of openProcessing) {
          const pOrderId = pOrd.providerOrderId;
          if (!pOrderId || seenOrderIds.has(pOrderId)) continue;
          seenOrderIds.add(pOrderId);

          const syncRes = await syncRazorpayOrderPaymentStatus({
            providerOrderId: pOrderId,
            parentUserId,
            treatNoPaymentAs: 'cancelled',
          });

          if (syncRes?.state === 'captured') {
            return res.status(409).json({
              success: false,
              code: 'PAYMENT_ALREADY_CAPTURED_ACTIVATED',
              message: 'Your previous payment succeeded and has now been activated!',
              subscription: syncRes.grantResult.subscription,
              order: syncRes.grantResult.order,
              totalCombinedPrice: syncRes.grantResult.totalCombinedPrice,
              isQueued: syncRes.grantResult.isQueued,
            });
          }

          if (syncRes?.state === 'in_progress') {
            const linked = openProcessing.filter((o) => o.providerOrderId === pOrderId);
            const totalPendingAmount = Number(
              (syncRes.primaryOrder.metadata as any)?.totalCombinedPrice ??
                linked.reduce((s, o) => s + Number(o.amount || 0), 0)
            );
            return res.status(409).json({
              success: false,
              code: 'PAYMENT_IN_PROGRESS',
              message:
                'A previous payment is currently confirming with your bank/UPI. Please wait for verification before starting another purchase.',
              pendingOrder: {
                providerOrderId: pOrderId,
                txnId: syncRes.primaryOrder.txnId,
                planLabel: syncRes.primaryOrder.planLabel,
                amount: totalPendingAmount,
                currency: syncRes.primaryOrder.currency,
                type: syncRes.primaryOrder.type,
                gatewayStatus: syncRes.gatewayStatus,
                createdAt: syncRes.primaryOrder.createdAt,
                reconcileBy: syncRes.primaryOrder.reconcileBy,
              },
            });
          }
        }
      }

    // ─────────────────────────────────────────────────────────────
    // 1. ADDON PAYMENT CREATION (One-time Razorpay Order)
    // ─────────────────────────────────────────────────────────────
    if (addonId) {
      const addon = await AddonPlan.findOne({ addonId, isActive: true });
      if (!addon) return res.status(404).json({ success: false, message: 'Addon plan not found' });

      if (isTestCatalogItem(addon, 'addonId')) {
        const isAllowedTester = await isUserAllowedForTestProduct(parentUserId, req, regionOptions);
        if (!isAllowedTester) {
          return res.status(403).json({
            success: false,
            code: 'FORBIDDEN_TEST_PLAN',
            message: 'This test add-on is restricted to authorized testing accounts.',
          });
        }
      }

      const currentSub = await Subscription.findOne({ parentUserId });
      const now = new Date();
      if (!currentSub || currentSub.status === 'expired' || currentSub.status === 'grace' || currentSub.isTrial || (currentSub.expireAt && currentSub.expireAt < now)) {
        return res.status(400).json({
          success: false,
          message: 'Add-on boosters can only be added to an active paid subscription.',
        });
      }

      const receipt = `rcpt_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const normRegion = region === 'IN_INR' ? 'IN_INR' : 'OTHER_USD';
      const priceSource = (addon as any).webPriceByRegion || (addon as any).priceByRegion || {};
      const basePrice = normRegion === 'IN_INR' ? (priceSource.IN_INR ?? 99) : (priceSource.OTHER_USD ?? priceSource.HIGH_USD ?? 3.99);
      const price = basePrice;
      const currency = normRegion === 'IN_INR' ? '₹' : '$';

      const { amount, currency: rzpCurrency } = getAmountInSmallestUnit(price, normRegion);
      const rzpOrder = await createRazorpayOrder({
        amount,
        currency: rzpCurrency,
        receipt,
        notes: {
          parentUserId,
          addonId: addon.addonId,
          region,
        },
      });

      // Create a 'pending' internal Order
      const internalOrder = await Order.create({
        parentUserId,
        type: addon.type === 'live_minutes' ? 'live_addon' : 'storage_addon',
        addonId: addon.addonId,
        planLabel: addon.name,
        amount: price,
        currency,
        validityStart: currentSub.startAt || now,
        validityEnd: currentSub.expireAt,
        txnId: `txn_rzp_${rzpOrder.orderId}`,
        status: 'pending',
        paymentStatus: 'processing',
        planStatus: 'processing',
        reconcileBy: new Date(Date.now() + 15 * 60 * 1000),
        paymentProvider: 'razorpay',
        providerOrderId: rzpOrder.orderId,
        autoRenew: false,
        metadata: { region, addonType: addon.type, rzpAmount: rzpOrder.amount, hadActivePlan: true },
      });

      return res.json({
        success: true,
        type: 'addon',
        orderId: rzpOrder.orderId,
        amount: rzpOrder.amount, // in paise / cents
        currency: rzpOrder.currency,
        keyId: config.razorpay.keyId,
        internalOrderId: internalOrder._id,
      });
    }

    // ─────────────────────────────────────────────────────────────
    // 2. PLAN PAYMENT CREATION (One-time Razorpay Order, Manual Renewal)
    // ─────────────────────────────────────────────────────────────
    const plan = await Plan.findOne({ planId, isActive: true });
    if (!plan) return res.status(404).json({ success: false, message: 'Plan not found' });

    // Check if user selected bundled add-ons alongside base plan
    let storageAddon: any = null;
    let storagePrice = 0;
    const normRegion = region === 'IN_INR' ? 'IN_INR' : 'OTHER_USD';
    if (storageAddonId) {
      storageAddon = await AddonPlan.findOne({ addonId: storageAddonId, isActive: true });
      if (storageAddon) {
        const sSource = (storageAddon as any).webPriceByRegion || (storageAddon as any).priceByRegion || {};
        storagePrice = normRegion === 'IN_INR' ? (sSource.IN_INR ?? 99) : (sSource.OTHER_USD ?? sSource.HIGH_USD ?? 3.99);
      }
    }

    let liveAddon: any = null;
    let livePrice = 0;
    if (liveAddonId) {
      liveAddon = await AddonPlan.findOne({ addonId: liveAddonId, isActive: true });
      if (liveAddon) {
        const lSource = (liveAddon as any).webPriceByRegion || (liveAddon as any).priceByRegion || {};
        livePrice = normRegion === 'IN_INR' ? (lSource.IN_INR ?? 99) : (lSource.OTHER_USD ?? lSource.HIGH_USD ?? 3.99);
      }
    }

    // Security Gate: If plan or any bundled add-on is a test SKU, verify user is in configs table whitelist (testPlanEmails)
    if (
      isTestCatalogItem(plan, 'planId') ||
      isTestCatalogItem(storageAddon, 'addonId') ||
      isTestCatalogItem(liveAddon, 'addonId')
    ) {
      const isAllowedTester = await isUserAllowedForTestProduct(parentUserId, req, regionOptions);
      if (!isAllowedTester) {
        return res.status(403).json({
          success: false,
          code: 'FORBIDDEN_TEST_PLAN',
          message: 'This test plan is restricted to authorized testing accounts.',
        });
      }
    }

    // Check Single Advance Queue limit
    const currentSub = await Subscription.findOne({ parentUserId });
    const now = new Date();
    const isAnyPlanActive = Boolean(currentSub && currentSub.status === 'active' && currentSub.expireAt > now);
    if (isAnyPlanActive && currentSub?.queuedPlan && (currentSub.queuedPlan as any).planSnapshot) {
      return res.status(400).json({
        success: false,
        code: 'ADVANCE_PLAN_ALREADY_QUEUED',
        message: 'An advance plan is already queued for this account.',
      });
    }

    // Pre-Payment Storage Downgrade Gate (prevents charging & auto-refunding when trim confirmation is required)
    const extraStorageBytes = storageAddon ? Number((storageAddon as any).storageBytes || 0) : 0;
    const newAllowedStorage = (plan.storageBytes || 10737418240) + extraStorageBytes;
    const currentUsageDoc = await StorageAccountingService.getStorageUsage(parentUserId);
    const currentUsedBytes = currentUsageDoc?.totalBytes || 0;
    if (newAllowedStorage < currentUsedBytes && allowStorageTrim !== true) {
      return res.status(409).json({
        success: false,
        code: 'STORAGE_DOWNGRADE_NEEDS_CONFIRM',
        message: 'Plan storage limit is smaller than current data usage.',
      });
    }

    const { durationMs, price, currency } = await buildPlanSnapshot(plan, region);

    // Exact webPriceByRegion (matches UI resolvedPrice; planPriceDiscountPercen is display-only)
    const effectivePlanPrice = price;

    const totalCombinedPrice = effectivePlanPrice + storagePrice + livePrice;
    const receipt = `rcpt_plan_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const { amount, currency: rzpCurrency } = getAmountInSmallestUnit(totalCombinedPrice, region);

    // Create a one-time Razorpay Order (MANUAL renewal / one-time purchase with bundled addons)
    const rzpOrder = await createRazorpayOrder({
      amount,
      currency: rzpCurrency,
      receipt,
      notes: {
        parentUserId,
        planId: plan.planId,
        storageAddonId: storageAddon?.addonId || '',
        liveAddonId: liveAddon?.addonId || '',
        region,
        allowStorageTrim: String(allowStorageTrim),
      },
    });

    const validityStartDt = isAnyPlanActive && currentSub ? currentSub.expireAt : now;
    const validityEndDt = new Date((isAnyPlanActive && currentSub ? currentSub.expireAt.getTime() : now.getTime()) + durationMs);

    // Create a 'pending' internal Order for the primary plan
    const internalOrder = await Order.create({
      parentUserId,
      type: 'plan',
      planId: plan.planId,
      planLabel: isAnyPlanActive ? `${plan.name} (Advance Queued)` : plan.name,
      amount: effectivePlanPrice,
      currency,
      validityStart: validityStartDt,
      validityEnd: validityEndDt,
      txnId: `txn_rzp_${rzpOrder.orderId}`,
      status: 'pending',
      paymentStatus: 'processing',
      planStatus: 'processing',
      reconcileBy: new Date(Date.now() + 15 * 60 * 1000),
      paymentProvider: 'razorpay',
      providerOrderId: rzpOrder.orderId,
      autoRenew: false,
      metadata: {
        region,
        allowStorageTrim,
        rzpAmount: rzpOrder.amount,
        hadActivePlan: isAnyPlanActive,
        totalCombinedPrice,
        bundledStorageAddonId: storageAddon?.addonId,
        bundledLiveAddonId: liveAddon?.addonId,
      },
    });

    // If storage addon was bundled, create its pending internal Order
    if (storageAddon) {
      await Order.create({
        parentUserId,
        type: 'storage_addon',
        addonId: storageAddon.addonId,
        planLabel: storageAddon.name,
        amount: storagePrice,
        currency,
        validityStart: validityStartDt,
        validityEnd: validityEndDt,
        txnId: `txn_rzp_${rzpOrder.orderId}_storage`,
        status: 'pending',
        paymentStatus: 'processing',
        planStatus: 'processing',
        reconcileBy: new Date(Date.now() + 15 * 60 * 1000),
        paymentProvider: 'razorpay',
        providerOrderId: rzpOrder.orderId,
        autoRenew: false,
        metadata: {
          region,
          parentTxnId: `txn_rzp_${rzpOrder.orderId}`,
          parentOrderId: internalOrder._id,
          isBundledWithPlan: true,
        },
      });
    }

    // If live minutes addon was bundled, create its pending internal Order
    if (liveAddon) {
      await Order.create({
        parentUserId,
        type: 'live_addon',
        addonId: liveAddon.addonId,
        planLabel: liveAddon.name,
        amount: livePrice,
        currency,
        validityStart: validityStartDt,
        validityEnd: validityEndDt,
        txnId: `txn_rzp_${rzpOrder.orderId}_live`,
        status: 'pending',
        paymentStatus: 'processing',
        planStatus: 'processing',
        reconcileBy: new Date(Date.now() + 15 * 60 * 1000),
        paymentProvider: 'razorpay',
        providerOrderId: rzpOrder.orderId,
        autoRenew: false,
        metadata: {
          region,
          parentTxnId: `txn_rzp_${rzpOrder.orderId}`,
          parentOrderId: internalOrder._id,
          isBundledWithPlan: true,
        },
      });
    }

      return res.json({
        success: true,
        type: 'plan',
        orderId: rzpOrder.orderId,
        amount: rzpOrder.amount, // in paise / cents
        currency: rzpOrder.currency,
        keyId: config.razorpay.keyId,
        internalOrderId: internalOrder._id,
        totalAmount: totalCombinedPrice,
      });
    });
  } catch (err: any) {
    console.error('[Payment] Error creating Razorpay checkout:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to create payment checkout' });
  }
};

/**
 * POST /payment/razorpay/verify
 * Validates cryptographic signature from Razorpay checkout modal and activates entitlement.
 */
export const verifyRazorpayPayment = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    if (!isRazorpayConfigured()) {
      return res.status(503).json({ success: false, message: 'Payments not configured' });
    }

    const {
      razorpay_payment_id,
      razorpay_order_id,
      razorpay_subscription_id,
      razorpay_signature,
      internalOrderId,
    } = req.body;

    if (!razorpay_payment_id || !razorpay_signature || (!razorpay_order_id && !razorpay_subscription_id)) {
      return res.status(400).json({ success: false, message: 'Missing payment signature verification parameters' });
    }

    // Strict client-to-order binding check (prevents paying low-value order and passing high-value internalOrderId)
    if (internalOrderId) {
      const clientOrder = await Order.findOne({ _id: internalOrderId, parentUserId }).lean();
      if (!clientOrder) {
        return res.status(404).json({
          success: false,
          code: 'ORDER_NOT_FOUND',
          message: 'Order not found for this account.',
        });
      }
      if (razorpay_order_id && clientOrder.providerOrderId && clientOrder.providerOrderId !== razorpay_order_id) {
        return res.status(400).json({
          success: false,
          code: 'ORDER_MISMATCH',
          message: 'Razorpay order ID does not match the requested order.',
        });
      }
      if (
        razorpay_subscription_id &&
        clientOrder.providerSubscriptionId &&
        clientOrder.providerSubscriptionId !== razorpay_subscription_id
      ) {
        return res.status(400).json({
          success: false,
          code: 'ORDER_MISMATCH',
          message: 'Razorpay subscription ID does not match the requested order.',
        });
      }
    }

    // ─────────────────────────────────────────────────────────────
    // 1. DEDUPLICATION GUARD: Guard against webhook-before-verify race (includes 'queued' advance plans)
    // ─────────────────────────────────────────────────────────────
    const alreadyApplied = await Order.findOne({
      parentUserId,
      status: { $in: ['completed', 'queued'] },
      $or: [
        { providerPaymentId: razorpay_payment_id },
        ...(razorpay_order_id ? [{ providerOrderId: razorpay_order_id }] : []),
      ],
    });

    if (alreadyApplied) {
      const currentSub = await Subscription.findOne({ parentUserId });
      const primaryApplied = razorpay_order_id
        ? (await Order.findOne({ parentUserId, providerOrderId: razorpay_order_id, type: 'plan' })) || alreadyApplied
        : alreadyApplied;
      const isQueued = primaryApplied.status === 'queued';
      return res.json({
        success: true,
        message: 'Payment already verified and applied.',
        subscription: currentSub,
        order: primaryApplied,
        totalCombinedPrice: Number((primaryApplied.metadata as any)?.totalCombinedPrice ?? primaryApplied.amount ?? 0),
        isQueued,
        planStatus: isQueued ? 'pending_to_active' : 'active',
        paymentStatus: 'paid',
        activatesOn: (primaryApplied as any).activatesOn,
      });
    }

    // ─────────────────────────────────────────────────────────────
    // 2. SIGNATURE VERIFICATION
    // ─────────────────────────────────────────────────────────────
    let isValid = false;
    let isSubscription = false;

    if (razorpay_subscription_id) {
      isSubscription = true;
      isValid = verifyRazorpaySubscriptionSignature(razorpay_subscription_id, razorpay_payment_id, razorpay_signature);
    } else if (razorpay_order_id) {
      isValid = verifyRazorpayPaymentSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature);
    }

    if (!isValid) {
      await markRazorpayOrderGroupFailedOrCancelled({
        providerOrderId: razorpay_order_id,
        internalOrderId,
        parentUserId,
        targetState: 'failed',
        reason: 'Invalid Razorpay signature',
        paymentId: razorpay_payment_id,
      });
      return res.status(400).json({
        success: false,
        code: 'INVALID_SIGNATURE',
        message: 'Payment verification failed: invalid signature.',
      });
    }

    // ─────────────────────────────────────────────────────────────
    // 3. ATOMIC ORDER GROUP RESOLUTION (Plans, Combos, Add-ons, Advance Queued)
    // ─────────────────────────────────────────────────────────────
    let resolvedOrderId = razorpay_order_id;
    if (!resolvedOrderId && internalOrderId) {
      const ord = await Order.findOne({ _id: internalOrderId, parentUserId }).lean();
      resolvedOrderId = ord?.providerOrderId;
    }

    try {
      const grantResult = await resolveAndGrantRazorpayOrderGroup({
        providerOrderId: resolvedOrderId || String(internalOrderId || razorpay_payment_id),
        paymentId: razorpay_payment_id,
        providerSubscriptionId: razorpay_subscription_id,
        isSubscription,
        parentUserIdHint: parentUserId,
        internalOrderIdHint: internalOrderId,
        platform: 'web',
        verifyPaymentViaGateway: true,
      });

      if (!grantResult) {
        return res.status(404).json({ success: false, message: 'Matching order not found' });
      }

      return res.json({
        success: true,
        message: 'Payment verified successfully and entitlement applied.',
        subscription: grantResult.subscription,
        order: grantResult.order,
        totalCombinedPrice: grantResult.totalCombinedPrice,
        isQueued: grantResult.isQueued,
        planStatus: grantResult.planStatus,
        paymentStatus: 'paid',
        activatesOn: (grantResult.order as any)?.activatesOn,
      });
    } catch (grantErr: any) {
      if (grantErr instanceof PaymentMismatchError) {
        return res.status(400).json({
          success: false,
          code: grantErr.code,
          message: grantErr.message,
        });
      }
      if (grantErr instanceof EntitlementAutoRefundedError) {
        return res.status(500).json({
          success: false,
          code: 'ENTITLEMENT_FAILED_REFUNDED',
          message: 'Payment was captured but activating your subscription failed. A refund has been automatically initiated.',
        });
      }
      throw grantErr;
    }
  } catch (err: any) {
    console.error('[Payment] Error verifying Razorpay payment:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Payment verification failed' });
  }
};

/**
 * POST /payment/razorpay/cancel
 * Client invokes this when user closes/cancels Razorpay checkout modal without completing payment.
 */
export const cancelRazorpayPayment = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const { internalOrderId, providerOrderId } = req.body;
    if (!internalOrderId && !providerOrderId) {
      return res.status(400).json({ success: false, message: 'OrderId required to cancel' });
    }

    const query: any = { parentUserId };
    if (internalOrderId) query._id = internalOrderId;
    else if (providerOrderId) query.providerOrderId = providerOrderId;

    const primaryOrder = await Order.findOne(query);
    if (!primaryOrder) {
      return res.json({ success: true, message: 'No pending order found or already resolved' });
    }

    await markRazorpayOrderGroupFailedOrCancelled({
      providerOrderId: primaryOrder.providerOrderId || providerOrderId,
      internalOrderId: primaryOrder._id.toString(),
      parentUserId,
      targetState: 'cancelled',
      reason: 'Payment was cancelled before completion. No amount was charged.',
    });

    return res.json({ success: true, message: 'Payment cancelled successfully' });
  } catch (err: any) {
    console.error('[Payment] Error cancelling Razorpay order:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to cancel order' });
  }
};

/**
 * POST /payment/razorpay/fail
 * Client invokes this immediately when Razorpay modal emits 'payment.failed',
 * so order history updates immediately without waiting for webhook/15-min reconciliation.
 */
export const failRazorpayPayment = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const { internalOrderId, providerOrderId, paymentId, reason } = req.body || {};
    if (!internalOrderId && !providerOrderId) {
      return res.status(400).json({ success: false, message: 'OrderId required to mark failure' });
    }

    await markRazorpayOrderGroupFailedOrCancelled({
      providerOrderId,
      internalOrderId,
      parentUserId,
      targetState: 'failed',
      reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'Payment transaction failed',
      paymentId: typeof paymentId === 'string' ? paymentId : undefined,
    });

    notifyParentPaymentEvent(
      parentUserId,
      '❌ Payment Failed',
      'Your recent payment could not be completed. No amount was charged — tap to retry.',
      { type: 'PAYMENT_FAILED', route: 'purchase_history' }
    );

    return res.json({ success: true, message: 'Order marked as failed' });
  } catch (err: any) {
    console.error('[Payment] Error marking Razorpay failure:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to update order status' });
  }
};

/**
 * POST /payment/razorpay/check-pending
 * Checks live Razorpay payment status for any 'processing' Razorpay orders owned by the user.
 * Safely activates 'captured' orders and leaves active <15m checkouts untouched unless settled/failed.
 */
export const checkPendingRazorpayOrders = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });
    if (!isRazorpayConfigured()) {
      return res.json({ success: true, resolvedCount: 0, stillProcessing: false });
    }

    const openOrders = await Order.find({
      parentUserId,
      paymentProvider: 'razorpay',
      paymentStatus: 'processing',
      status: { $nin: ['completed', 'queued', 'refunded', 'cancelled', 'failed'] },
    }).sort({ createdAt: -1 }).limit(10);

    let resolvedCount = 0;
    let activatedOrder: any = null;
    let activatedSubscription: any = null;
    let stillProcessing = false;
    const now = new Date();
    const seen = new Set<string>();

    for (const ord of openOrders) {
      const pOrderId = ord.providerOrderId;
      if (!pOrderId || seen.has(pOrderId)) continue;
      seen.add(pOrderId);

      const isPastReconcileDeadline = ord.reconcileBy ? now > ord.reconcileBy : (now.getTime() - ord.createdAt.getTime() > 15 * 60 * 1000);
      if (isPastReconcileDeadline) {
        const syncRes = await syncRazorpayOrderPaymentStatus({
          providerOrderId: pOrderId,
          parentUserId,
          treatNoPaymentAs: 'failed',
        });
        if (syncRes?.state === 'captured') {
          resolvedCount++;
          activatedOrder = syncRes.grantResult.order;
          activatedSubscription = syncRes.grantResult.subscription;
        } else if (syncRes?.state === 'in_progress') {
          stillProcessing = true;
        } else {
          resolvedCount++;
        }
      } else {
        // Within 15m window: check live payments without prematurely cancelling an open checkout modal
        const payments = await fetchRazorpayOrderPayments(pOrderId);
        const hasCaptured = payments.some((p: any) => p?.status === 'captured');
        const hasFailedOnly = payments.length > 0 && payments.every((p: any) => p?.status === 'failed');
        if (hasCaptured || hasFailedOnly) {
          const syncRes = await syncRazorpayOrderPaymentStatus({
            providerOrderId: pOrderId,
            parentUserId,
            treatNoPaymentAs: 'failed',
          });
          if (syncRes?.state === 'captured') {
            resolvedCount++;
            activatedOrder = syncRes.grantResult.order;
            activatedSubscription = syncRes.grantResult.subscription;
          } else if (syncRes?.state === 'failed') {
            resolvedCount++;
          }
        } else {
          stillProcessing = true;
        }
      }
    }

    return res.json({
      success: true,
      resolvedCount,
      stillProcessing,
      activatedOrder,
      subscription: activatedSubscription,
    });
  } catch (err: any) {
    console.error('[Payment] Error checking pending Razorpay orders:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to check pending orders' });
  }
};

/**
 * POST /payment/razorpay/webhook
 * Handles asynchronous server-to-server webhook notifications from Razorpay.
 * Idempotent, signature-protected, handles ALL 7 active events:
 * order.paid, payment.captured, payment.authorized, payment.failed,
 * refund.created, refund.processed, refund.failed.
 */
export const handleRazorpayWebhook = async (req: Request, res: Response) => {
  try {
    const signature = req.headers['x-razorpay-signature'] as string;
    if (!signature) {
      return res.status(400).json({ success: false, message: 'Missing webhook signature' });
    }

    const rawBody = (req as any).rawBody;
    if (!rawBody) {
      console.warn('[Razorpay Webhook] Raw request body missing for signature verification; rejecting.');
      return res.status(400).json({ success: false, message: 'Invalid payload verification' });
    }

    const isValid = verifyRazorpayWebhookSignature(rawBody, signature);
    if (!isValid) {
      console.warn('[Razorpay Webhook] Invalid webhook signature detected');
      return res.status(400).json({ success: false, message: 'Invalid webhook signature' });
    }

    const event = req.body.event;
    const payload = req.body.payload || {};

    console.log(`[Razorpay Webhook] Received verified event: ${event}`);

    // ─────────────────────────────────────────────────────────────
    // EVENT 1: order.paid / payment.captured (Plans, Combos, Addons, Advance Queued)
    // ─────────────────────────────────────────────────────────────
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
            console.error('[Razorpay Webhook] Error resolving order:', orderId, whErr?.message);
          }
        }
      }
    }

    // ─────────────────────────────────────────────────────────────
    // EVENT 2: payment.authorized (Track authorized payment awaiting capture)
    // ─────────────────────────────────────────────────────────────
    else if (event === 'payment.authorized') {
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
    }

    // ─────────────────────────────────────────────────────────────
    // EVENT 3: payment.failed
    // ─────────────────────────────────────────────────────────────
    else if (event === 'payment.failed') {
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
    }

    // ─────────────────────────────────────────────────────────────
    // EVENT 4: refund.created (Combo-safe updateMany + surgical entitlement revocation)
    // ─────────────────────────────────────────────────────────────
    else if (event === 'refund.created') {
      const refundEntity = payload.refund?.entity;
      const paymentId = refundEntity?.payment_id;
      const orderId = refundEntity?.notes?.order_id || payload.payment?.entity?.order_id;
      const refundId = refundEntity?.id;
      const refundAmt = typeof refundEntity?.amount === 'number' ? refundEntity.amount / 100 : undefined;
      const refundReason = refundEntity?.notes?.reason || 'Refund initiated at gateway';

      const refundFilter: any =
        paymentId && orderId
          ? { $or: [{ providerPaymentId: paymentId }, { providerOrderId: orderId }] }
          : paymentId
          ? { providerPaymentId: paymentId }
          : orderId
          ? { providerOrderId: orderId }
          : null;

      if (refundFilter) {
        const matchingOrders = await Order.find(refundFilter);
        await revokeRazorpayOrderEntitlement(matchingOrders);
        const nowRev = new Date();
        const expectedRefundBy = new Date(nowRev.getTime() + 7 * 24 * 60 * 60 * 1000);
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
          },
        });
        if (matchingOrders.length > 0) {
          const pOrd: any = matchingOrders.find((o: any) => o.type === 'plan' || o.type === 'trial') || matchingOrders[0];
          const addonOrds = matchingOrders.filter((o: any) => String(o._id) !== String(pOrd._id));
          const curr = pOrd?.currency || '₹';
          const isAddonRefund = pOrd?.type === 'storage_addon' || pOrd?.type === 'live_addon';
          notifyParentPaymentEvent(
            String(pOrd.parentUserId),
            isAddonRefund
              ? `💸 Booster Refund Initiated: ${pOrd.planLabel || 'Booster'}`
              : `💸 Refund Initiated: ${pOrd.planLabel || 'Plan'}`,
            buildRichPaymentNotifBody({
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
    }

    // ─────────────────────────────────────────────────────────────
    // EVENT 5: refund.processed
    // ─────────────────────────────────────────────────────────────
    else if (event === 'refund.processed') {
      const refundEntity = payload.refund?.entity;
      const paymentId = refundEntity?.payment_id;
      const orderId = refundEntity?.notes?.order_id || payload.payment?.entity?.order_id;
      const refundId = refundEntity?.id;
      const refundAmt = typeof refundEntity?.amount === 'number' ? refundEntity.amount / 100 : undefined;

      const refundFilter: any =
        paymentId && orderId
          ? { $or: [{ providerPaymentId: paymentId }, { providerOrderId: orderId }] }
          : paymentId
          ? { providerPaymentId: paymentId }
          : orderId
          ? { providerOrderId: orderId }
          : null;

      if (refundFilter) {
        const matchingOrders = await Order.find(refundFilter);
        // Ensure surgical revocation runs even if refund.processed arrives before refund.created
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
          notifyParentPaymentEvent(
            String(pOrd.parentUserId),
            `✅ Refund Processed: ${pOrd.planLabel || 'Plan'}`,
            buildRichPaymentNotifBody({
              planLabel: pOrd.planLabel || 'Protection Plan',
              addons: addonOrds.map((a: any) => ({
                label: String(a.planLabel || ''),
                amount: Number(a.amount || 0),
                kind: String(a.type || ''),
              })),
              currency: curr,
              baseAmount: Number(pOrd.amount || 0),
              orderedAt: pOrd.createdAt,
              statusMessage: `Refund${refundId ? ` (#${refundId})` : ''} was processed on ${formatNotifDate(completedAt)}. It will reflect in your bank/UPI shortly.`,
            }),
            { type: 'REFUND_PROCESSED', route: 'purchase_history', txnId: String(pOrd.txnId || '') }
          );
        }
      }
    }

    // ─────────────────────────────────────────────────────────────
    // EVENT 6: refund.failed
    // ─────────────────────────────────────────────────────────────
    else if (event === 'refund.failed') {
      const refundEntity = payload.refund?.entity;
      const paymentId = refundEntity?.payment_id;
      const orderId = refundEntity?.notes?.order_id || payload.payment?.entity?.order_id;
      const refundId = refundEntity?.id;
      const refundAmt = typeof refundEntity?.amount === 'number' ? refundEntity.amount / 100 : undefined;
      const reason = refundEntity?.notes?.reason || refundEntity?.status_reason || 'Refund failed at gateway';

      const refundFilter: any =
        paymentId && orderId
          ? { $or: [{ providerPaymentId: paymentId }, { providerOrderId: orderId }] }
          : paymentId
          ? { providerPaymentId: paymentId }
          : orderId
          ? { providerOrderId: orderId }
          : null;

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
          notifyParentPaymentEvent(
            String(pOrd.parentUserId),
            `⚠️ Refund Action Needed: ${pOrd.planLabel || 'Plan'}`,
            buildRichPaymentNotifBody({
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
    }

    return res.json({ success: true, received: true });
  } catch (err: any) {
    console.error('[Razorpay Webhook] Error processing webhook:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Webhook processing failed' });
  }
};

// ══════════════════════════════════════════════════════════════════════
// GOOGLE PLAY CONTROLLER IMPLEMENTATION
// ══════════════════════════════════════════════════════════════════════

/**
 * In-memory fallback messageId deduplication set (up to 5000 items)
 */
const resolveGoogleBillingRegion = async (
  req: Request,
  region?: unknown,
  currencyCode?: unknown
) => {
  const configOptions = await ConfigService.getMergedOptions();
  const explicitRegionOverride =
    typeof region === 'string' && region.trim().length > 0
      ? region.trim()
      : typeof currencyCode === 'string' && currencyCode.trim().toUpperCase() === 'INR'
        ? 'IN_INR'
        : typeof currencyCode === 'string' && currencyCode.trim().length > 0
          ? 'OTHER_USD'
          : undefined;
  return resolveBillingRegion(req, configOptions.regionTierMap, explicitRegionOverride).resolvedRegion;
};

const processedPubsubMessages = new Set<string>();

/**
 * Activates or advance-queues a Google Play plan purchase along with any bundled combo add-ons,
 * updating existing 'processing' main/child orders when a pending purchase is approved.
 */
async function fulfillGooglePlayPlanPurchase(params: {
  parentUserId: string;
  planId: string;
  comboAddonIds: string[];
  normRegion: string;
  productId: string;
  purchaseToken: string;
  verificationOrderId?: string;
  allowStorageTrim?: boolean;
  existingMainOrderId?: string;
}) {
  const {
    parentUserId,
    planId,
    comboAddonIds,
    normRegion,
    productId,
    purchaseToken,
    verificationOrderId,
    allowStorageTrim,
    existingMainOrderId,
  } = params;

  const plan = await Plan.findOne({ planId, isActive: true });
  if (!plan) return null;

  const bundledAddons = comboAddonIds.length > 0
    ? await AddonPlan.find({ addonId: { $in: comboAddonIds }, isActive: true }).lean()
    : [];

  const extraStorageBytes = bundledAddons
    .filter((a: any) => a.type !== 'live_minutes' && (a.storageBytes || 0) > 0)
    .reduce((sum: number, a: any) => sum + Number(a.storageBytes || 0), 0);

  const getAddonAppPrice = (a: any) => {
    const src = a?.appPriceByRegion || a?.priceByRegion || {};
    return normRegion === 'IN_INR' ? Number(src.IN_INR ?? 0) : Number(src.OTHER_USD ?? src.HIGH_USD ?? 0);
  };
  const storageAddonDoc: any = bundledAddons.find((a: any) => a.type !== 'live_minutes');
  const liveAddonDoc: any = bundledAddons.find((a: any) => a.type === 'live_minutes');

  const result = await applyEntitlement({
    parentUserId,
    type: 'plan',
    planId: plan.planId,
    region: normRegion as any,
    platform: 'app',
    paymentProvider: 'google_play',
    providerOrderId: verificationOrderId,
    providerPurchaseToken: purchaseToken,
    providerSubscriptionId: purchaseToken,
    autoRenew: false,
    allowStorageTrim,
    existingOrderId: existingMainOrderId,
    extraStorageBytes,
    skipNotification: bundledAddons.length > 0,
    queuedStorageAddon: storageAddonDoc
      ? {
          addonId: storageAddonDoc.addonId,
          name: storageAddonDoc.name,
          storageBytes: Number(storageAddonDoc.storageBytes || 0),
          price: getAddonAppPrice(storageAddonDoc),
        }
      : undefined,
    queuedLiveAddon: liveAddonDoc
      ? {
          addonId: liveAddonDoc.addonId,
          name: liveAddonDoc.name,
          liveMinutes: Number(liveAddonDoc.liveMinutes || 0),
          price: getAddonAppPrice(liveAddonDoc),
        }
      : undefined,
  });

  // Consume ONLY after main entitlement succeeds (preserves Play token if storage confirmation was needed)
  await consumeProductPurchase(productId, purchaseToken).catch((e) =>
    console.warn('[GooglePlay] consumeProductPurchase warning (plan):', e?.message)
  );

  const parentTxnId = (result.order as any)?.txnId || verificationOrderId || purchaseToken;
  let latestSubscription = result.subscription;
  if (bundledAddons.length > 0) {
    if (result.isQueued) {
      for (const a of bundledAddons as any[]) {
        const addonType = a.type === 'live_minutes' ? 'live_addon' : 'storage_addon';
        const aPrice = getAddonAppPrice(a);
        const aCurr = normRegion === 'IN_INR' ? '₹' : '$';
        const updatedPendingAddon = await Order.findOneAndUpdate(
          {
            parentUserId,
            addonId: a.addonId,
            'metadata.parentTxnId': parentTxnId,
            status: { $in: ['pending', 'processing'] },
          },
          {
            $set: {
              type: addonType,
              planLabel: `${a.name} (Advance Queued)`,
              amount: aPrice,
              currency: aCurr,
              validityStart: (result.order as any)?.validityStart || new Date(),
              validityEnd: (result.order as any)?.validityEnd || new Date(),
              status: 'queued',
              paymentStatus: 'paid',
              planStatus: 'pending_to_active',
              paymentProvider: 'google_play',
              providerOrderId: verificationOrderId,
              providerPurchaseToken: purchaseToken,
              autoRenew: false,
              'metadata.queued': true,
            },
          },
          { new: true }
        ).catch(() => null);

        if (!updatedPendingAddon) {
          await Order.create({
            parentUserId,
            type: addonType,
            addonId: a.addonId,
            planLabel: `${a.name} (Advance Queued)`,
            amount: aPrice,
            currency: aCurr,
            validityStart: (result.order as any)?.validityStart || new Date(),
            validityEnd: (result.order as any)?.validityEnd || new Date(),
            txnId: `${parentTxnId}_${a.addonId}`,
            status: 'queued',
            paymentStatus: 'paid',
            planStatus: 'pending_to_active',
            paymentProvider: 'google_play',
            providerOrderId: verificationOrderId,
            providerPurchaseToken: purchaseToken,
            autoRenew: false,
            metadata: { region: normRegion, parentTxnId, queued: true },
          }).catch((e) => console.warn('[GooglePlay Combo] Queued addon order warning:', e?.message));
        }
      }
    } else {
      for (const a of bundledAddons as any[]) {
        try {
          const pendingChildAddon = await Order.findOne({
            parentUserId,
            addonId: a.addonId,
            'metadata.parentTxnId': parentTxnId,
            status: { $in: ['pending', 'processing'] },
          }).select('_id').lean();
          const addonRes = await applyEntitlement({
            parentUserId,
            type: a.type === 'live_minutes' ? 'live_addon' : 'storage_addon',
            addonId: a.addonId,
            region: normRegion as any,
            platform: 'app',
            paymentProvider: 'google_play',
            providerOrderId: verificationOrderId,
            providerPurchaseToken: purchaseToken,
            autoRenew: false,
            customTxnId: `${parentTxnId}_${a.addonId}`,
            parentTxnId,
            existingOrderId: pendingChildAddon?._id ? String(pendingChildAddon._id) : undefined,
          });
          latestSubscription = addonRes.subscription;
        } catch (aErr: any) {
          console.error('[GooglePlay Combo] Bundled addon applyEntitlement failed:', aErr?.message);
        }
      }
    }
  }

  const totalCombinedPrice =
    Number((result.order as any)?.amount ?? 0) +
    bundledAddons.reduce((s: number, a: any) => s + getAddonAppPrice(a), 0);

  if (bundledAddons.length > 0) {
    const curr = (result.order as any)?.currency || (normRegion === 'IN_INR' ? '₹' : '$');
    const baseAmt = Number((result.order as any)?.amount ?? 0);
    const notifAddons = bundledAddons.map((a: any) => ({
      label: String(a.name || 'Add-on'),
      amount: getAddonAppPrice(a),
      kind: a.type === 'live_minutes' ? 'live_addon' : 'storage_addon',
    }));
    const vStart = (result.order as any)?.validityStart ? new Date((result.order as any).validityStart) : new Date();
    const vEnd = (result.order as any)?.validityEnd ? new Date((result.order as any).validityEnd) : new Date();
    sendPlanPurchaseNotification({
      parentUserId,
      kind: result.isQueued ? 'queued' : 'active',
      planName: plan.name,
      priceFormatted: `${curr}${totalCombinedPrice}`,
      activeDate: vStart,
      expiryDate: vEnd,
      currency: curr,
      baseAmount: baseAmt,
      addons: notifAddons,
    }).catch(() => {});
  }

  return {
    subscription: latestSubscription,
    order: result.order,
    totalCombinedPrice,
    isQueued: result.isQueued,
    comboApplied: bundledAddons.length > 0,
  };
}

export const verifyGooglePayment = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    if (!isGooglePlayConfigured()) {
      return res.status(503).json({
        success: false,
        code: 'PAYMENTS_NOT_CONFIGURED',
        message: 'Google Play billing is currently not configured on this server.',
      });
    }

    const { productId, purchaseToken, type, allowStorageTrim = false, region, currencyCode } = req.body;

    if (!productId || !purchaseToken) {
      return res.status(400).json({
        success: false,
        message: 'Both productId and purchaseToken are required',
      });
    }

    // 1. Resolve internal product mapping (supports standalone SKUs and <planId>__<addonId1>[__<addonId2>] combos)
    const mapped = mapGoogleProductIdToInternal(productId);
    const comboAddonIds = mapped?.addonIds || [];
    const resolvedType = comboAddonIds.length > 0 ? 'plan' : (mapped?.type || type || 'plan');
    const internalId = mapped?.internalId || productId;

    // Serialize concurrent verification calls on the exact same purchaseToken across all accounts
    return await withRazorpayLock(`gplay:${purchaseToken}`, 30000, async () => {
      // 2. GLOBAL Cross-Account Deduplication Check (WITHOUT parentUserId filter!)
      // Prevents one Google Play purchaseToken from being redeemed across multiple accounts.
      const anyAppliedOrder = await Order.findOne({
        providerPurchaseToken: purchaseToken,
        status: { $in: ['completed', 'queued', 'refunded'] },
      }).sort({ createdAt: 1 });

      if (anyAppliedOrder) {
        if (String(anyAppliedOrder.parentUserId) !== String(parentUserId)) {
          return res.status(403).json({
            success: false,
            code: 'PURCHASE_TOKEN_ALREADY_USED',
            message: 'This Google Play purchase belongs to another account and cannot be reused.',
          });
        }
        if (anyAppliedOrder.status === 'refunded') {
          return res.status(403).json({
            success: false,
            code: 'PURCHASE_REFUNDED',
            message: 'This Google Play purchase has been refunded or voided.',
          });
        }
        const currentSub = await Subscription.findOne({ parentUserId });
        return res.json({
          success: true,
          message: 'Google Play purchase already verified and applied.',
          subscription: currentSub,
          order: anyAppliedOrder,
          isQueued: anyAppliedOrder.status === 'queued',
          comboApplied: comboAddonIds.length > 0,
        });
      }

      // Also check if another account has an active pending/processing record for this token
      const otherPendingOrder = await Order.findOne({
        providerPurchaseToken: purchaseToken,
        parentUserId: { $ne: parentUserId },
        paymentStatus: 'processing',
        createdAt: { $gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      }).lean();
      if (otherPendingOrder) {
        return res.status(403).json({
          success: false,
          code: 'PURCHASE_TOKEN_ALREADY_USED',
          message: 'This Google Play purchase is already bound to another account.',
        });
      }

      // Reuse a processing order that was recorded for this user while this purchase was pending (if any)
      const pendingOrder =
        (await Order.findOne({ parentUserId, providerPurchaseToken: purchaseToken, 'metadata.parentTxnId': { $exists: false } })) ||
        (await Order.findOne({ parentUserId, providerPurchaseToken: purchaseToken }));

      // 3. Verify product purchase with Google Play Developer API (purchases.products.get)
      // In manual renewal / one-time consumable model, ALL items (plans, addons, combos) are consumable products
      const verification = await verifyProductPurchase(productId, purchaseToken);
      if (!verification.valid) {
        if (pendingOrder) {
          await Order.updateOne(
            { _id: pendingOrder._id },
            { $set: { status: 'failed', paymentStatus: 'failed', planStatus: 'in_active', failureReason: 'Google Play product verification failed' } }
          );
        }
        return res.status(400).json({
          success: false,
          code: 'INVALID_PURCHASE_TOKEN',
          message: 'Google Play product verification failed. Purchase is not valid or canceled.',
        });
      }

      // Reject already-consumed tokens that have no completed/queued order for this account
      // (blocks replay even if another account was deleted after consuming the purchase)
      if (verification.consumptionState === 1) {
        if (pendingOrder) {
          await Order.updateOne(
            { _id: pendingOrder._id },
            { $set: { status: 'failed', paymentStatus: 'failed', planStatus: 'in_active', failureReason: 'Purchase token already consumed' } }
          );
        }
        return res.status(400).json({
          success: false,
          code: 'PURCHASE_ALREADY_CONSUMED',
          message: 'This Google Play purchase has already been redeemed and consumed.',
        });
      }

    const normRegion = await resolveGoogleBillingRegion(req, region, currencyCode);

    if (resolvedType === 'addon') {
      const addon = await AddonPlan.findOne({ addonId: internalId, isActive: true });
      if (!addon) {
        return res.status(404).json({ success: false, message: `Add-on not found for productId: ${productId}` });
      }

      const result = await applyEntitlement({
        parentUserId,
        type: addon.type === 'live_minutes' ? 'live_addon' : 'storage_addon',
        addonId: addon.addonId,
        region: normRegion,
        platform: 'app',
        paymentProvider: 'google_play',
        providerOrderId: verification.orderId,
        providerPurchaseToken: purchaseToken,
        autoRenew: false,
        existingOrderId: pendingOrder?._id?.toString(),
      });

      await consumeProductPurchase(productId, purchaseToken).catch((e) =>
        console.warn('[GooglePlay] consumeProductPurchase warning (addon):', e?.message)
      );

      return res.json({
        success: true,
        subscription: result.subscription,
        order: result.order,
        isQueued: false,
      });
    } else {
      // One-time plan purchase (single plan OR combo <planId>__<addonId1>[__<addonId2>])
      let fulfilled: Awaited<ReturnType<typeof fulfillGooglePlayPlanPurchase>>;
      try {
        fulfilled = await fulfillGooglePlayPlanPurchase({
          parentUserId,
          planId: internalId,
          comboAddonIds,
          normRegion,
          productId,
          purchaseToken,
          verificationOrderId: verification.orderId,
          allowStorageTrim,
          existingMainOrderId: pendingOrder?._id?.toString(),
        });
      } catch (entErr: any) {
        if (String(entErr?.message || '').includes('STORAGE_DOWNGRADE_NEEDS_CONFIRM')) {
          return res.status(409).json({
            success: false,
            code: 'STORAGE_DOWNGRADE_NEEDS_CONFIRM',
            message: entErr.message,
          });
        }
        throw entErr;
      }

      if (!fulfilled) {
        return res.status(404).json({ success: false, message: `Plan not found for productId: ${productId}` });
      }

      return res.json({
        success: true,
        subscription: fulfilled.subscription,
        order: fulfilled.order,
        totalCombinedPrice: fulfilled.totalCombinedPrice,
        isQueued: fulfilled.isQueued,
        comboApplied: fulfilled.comboApplied,
      });
    }
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      return res.status(403).json({
        success: false,
        code: 'PURCHASE_TOKEN_ALREADY_USED',
        message: 'This Google Play purchase has already been applied to an account.',
      });
    }
    console.error('[GooglePlay Verify] Error:', err);
    return res.status(500).json({
      success: false,
      message: err?.message || 'Google Play payment verification failed',
    });
  }
};

/**
 * POST /payment/google/pending
 * Records a 'processing' order when a Google Play purchase enters PENDING state,
 * so it shows up in purchase history with processing status (parity with Razorpay).
 * Idempotent by purchaseToken. The real validity/amount are finalized on verify.
 */
export const recordGooglePendingPurchase = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const { productId, purchaseToken, type, region, currencyCode } = req.body;
    if (!productId || !purchaseToken) {
      return res.status(400).json({ success: false, message: 'productId and purchaseToken are required' });
    }

    // Global check: reject if this purchaseToken is already recorded on a different account
    const existing = await Order.findOne({ providerPurchaseToken: purchaseToken });
    if (existing) {
      if (String(existing.parentUserId) !== String(parentUserId)) {
        return res.status(403).json({
          success: false,
          code: 'PURCHASE_TOKEN_ALREADY_USED',
          message: 'This Google Play purchase belongs to another account.',
        });
      }
      return res.json({ success: true, order: existing, alreadyRecorded: true });
    }

    const mapped = mapGoogleProductIdToInternal(productId);
    const comboAddonIds = mapped?.addonIds || [];
    const resolvedType = comboAddonIds.length > 0 ? 'plan' : (mapped?.type || type || 'plan');
    const internalId = mapped?.internalId || productId;
    const normRegion = await resolveGoogleBillingRegion(req, region, currencyCode);

    let orderType: 'plan' | 'storage_addon' | 'live_addon' = 'plan';
    let planLabel = 'Purchase';
    let amount = 0;
    const currency = normRegion === 'IN_INR' ? '₹' : '$';
    let planIdVal: string | undefined;
    let addonIdVal: string | undefined;

    if (resolvedType === 'addon') {
      const addon = await AddonPlan.findOne({ addonId: internalId, isActive: true });
      if (addon) {
        orderType = addon.type === 'live_minutes' ? 'live_addon' : 'storage_addon';
        planLabel = addon.name;
        addonIdVal = addon.addonId;
        const priceSource = (addon as any).appPriceByRegion || (addon as any).priceByRegion || {};
        amount = normRegion === 'IN_INR' ? (priceSource.IN_INR ?? 0) : (priceSource.OTHER_USD ?? priceSource.HIGH_USD ?? 0);
      }
    } else {
      const plan = await Plan.findOne({ planId: internalId, isActive: true });
      if (plan) {
        orderType = 'plan';
        planLabel = plan.name;
        planIdVal = plan.planId;
        const priceSource = (plan as any).appPriceByRegion || (plan as any).priceByRegion || {};
        amount = normRegion === 'IN_INR' ? (priceSource.IN_INR ?? 0) : (priceSource.OTHER_USD ?? priceSource.HIGH_USD ?? 0);
      }
    }

    const now = new Date();
    const mainPendingTxnId = `txn_gplay_pending_${purchaseToken.substring(0, 20)}_${Date.now()}`;
    const order = await Order.create({
      parentUserId,
      type: orderType,
      planId: planIdVal,
      addonId: addonIdVal,
      planLabel,
      amount,
      currency,
      validityStart: now,
      validityEnd: now,
      txnId: mainPendingTxnId,
      status: 'pending',
      paymentStatus: 'processing',
      planStatus: 'processing',
      reconcileBy: new Date(now.getTime() + 15 * 60 * 1000),
      paymentProvider: 'google_play',
      providerPurchaseToken: purchaseToken,
      metadata: {
        region: normRegion,
        productId,
        ...(comboAddonIds.length > 0 ? { comboAddonIds } : {}),
      },
    });

    const pendingAddons: Array<{ label: string; amount: number; kind?: string }> = [];
    if (orderType === 'plan' && comboAddonIds.length > 0) {
      const bundledDocs = await AddonPlan.find({ addonId: { $in: comboAddonIds }, isActive: true }).lean();
      for (const a of bundledDocs as any[]) {
        const aType = a.type === 'live_minutes' ? 'live_addon' : 'storage_addon';
        const pSrc = a.appPriceByRegion || a.priceByRegion || {};
        const aAmt = normRegion === 'IN_INR' ? Number(pSrc.IN_INR ?? 0) : Number(pSrc.OTHER_USD ?? pSrc.HIGH_USD ?? 0);
        if (a.name) pendingAddons.push({ label: String(a.name), amount: aAmt, kind: aType });
        await Order.create({
          parentUserId,
          type: aType,
          addonId: a.addonId,
          planLabel: a.name,
          amount: aAmt,
          currency,
          validityStart: now,
          validityEnd: now,
          txnId: `${mainPendingTxnId}_${a.type === 'live_minutes' ? 'live' : 'storage'}`,
          status: 'pending',
          paymentStatus: 'processing',
          planStatus: 'processing',
          reconcileBy: new Date(now.getTime() + 15 * 60 * 1000),
          paymentProvider: 'google_play',
          metadata: {
            region: normRegion,
            parentTxnId: mainPendingTxnId,
            bundledWithPlan: true,
          },
        }).catch(() => {});
      }
    }

    notifyParentPaymentEvent(
      String(parentUserId),
      `⏳ Payment Processing: ${planLabel}`,
      buildRichPaymentNotifBody({
        planLabel,
        addons: pendingAddons,
        currency,
        baseAmount: amount,
        orderedAt: now,
        statusMessage: 'Confirming with Google Play. Your plan will activate automatically once confirmed.',
      }),
      { type: 'PAYMENT_PENDING', route: 'purchase_history', txnId: mainPendingTxnId }
    );

    return res.json({ success: true, order });
  } catch (err: any) {
    console.error('[GooglePlay Pending] Error:', err?.message);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to record pending purchase' });
  }
};

/**
 * POST /payment/google/failed
 * Records a 'failed' order when a Google Play purchase fails/declines (e.g. BillingResponse.billingUnavailable),
 * so the user sees an accurate failed attempt in Purchase History.
 * Deduplicates rapid retries within a 10s window for 10M+ scale safety.
 */
export const recordGoogleFailedPurchase = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const { productId, errorReason, type, region, currencyCode } = req.body;
    if (!productId) {
      return res.status(400).json({ success: false, message: 'productId is required' });
    }

    // 10-second deduplication guard per user + productId so double-events/retries don't spam DB
    const recentDup = await Order.findOne({
      parentUserId,
      paymentProvider: 'google_play',
      status: 'failed',
      'metadata.productId': String(productId),
      createdAt: { $gte: new Date(Date.now() - 10_000) },
    }).lean();
    if (recentDup) {
      return res.json({ success: true, order: recentDup, deduplicated: true });
    }

    const mapped = mapGoogleProductIdToInternal(productId);
    const comboAddonIds = mapped?.addonIds || [];
    const resolvedType = comboAddonIds.length > 0 ? 'plan' : (mapped?.type || type || 'plan');
    const internalId = mapped?.internalId || productId;
    const normRegion = await resolveGoogleBillingRegion(req, region, currencyCode);

    let orderType: 'plan' | 'storage_addon' | 'live_addon' = 'plan';
    let planLabel = 'Purchase';
    let amount = 0;
    const currency = normRegion === 'IN_INR' ? '₹' : '$';
    let planIdVal: string | undefined;
    let addonIdVal: string | undefined;

    if (resolvedType === 'addon') {
      const addon = await AddonPlan.findOne({ addonId: internalId, isActive: true }).lean();
      if (addon) {
        orderType = (addon as any).type === 'live_minutes' ? 'live_addon' : 'storage_addon';
        planLabel = (addon as any).name;
        addonIdVal = (addon as any).addonId;
        const priceSource = (addon as any).appPriceByRegion || (addon as any).priceByRegion || {};
        amount = normRegion === 'IN_INR' ? (priceSource.IN_INR ?? 0) : (priceSource.OTHER_USD ?? priceSource.HIGH_USD ?? 0);
      }
    } else {
      const plan = await Plan.findOne({ planId: internalId, isActive: true }).lean();
      if (plan) {
        orderType = 'plan';
        planLabel = (plan as any).name;
        planIdVal = (plan as any).planId;
        const priceSource = (plan as any).appPriceByRegion || (plan as any).priceByRegion || {};
        amount = normRegion === 'IN_INR' ? (priceSource.IN_INR ?? 0) : (priceSource.OTHER_USD ?? priceSource.HIGH_USD ?? 0);
      }
    }

    const now = new Date();
    const cleanReason = typeof errorReason === 'string' ? errorReason.trim().slice(0, 200) : 'Google Play payment declined';
    const mainFailedTxnId = `txn_gplay_failed_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const order = await Order.create({
      parentUserId,
      type: orderType,
      planId: planIdVal,
      addonId: addonIdVal,
      planLabel,
      amount,
      currency,
      validityStart: now,
      validityEnd: now,
      txnId: mainFailedTxnId,
      status: 'failed',
      paymentStatus: 'failed',
      planStatus: 'in_active',
      failedAt: now,
      failureReason: cleanReason,
      paymentProvider: 'google_play',
      metadata: {
        region: normRegion,
        productId: String(productId),
        errorReason: cleanReason,
        ...(comboAddonIds.length > 0 ? { comboAddonIds } : {}),
      },
    });

    const failedAddons: Array<{ label: string; amount: number; kind?: string }> = [];
    if (orderType === 'plan' && comboAddonIds.length > 0) {
      const bundledDocs = await AddonPlan.find({ addonId: { $in: comboAddonIds }, isActive: true }).lean();
      for (const a of bundledDocs as any[]) {
        const aType = a.type === 'live_minutes' ? 'live_addon' : 'storage_addon';
        const pSrc = a.appPriceByRegion || a.priceByRegion || {};
        const aAmt = normRegion === 'IN_INR' ? Number(pSrc.IN_INR ?? 0) : Number(pSrc.OTHER_USD ?? pSrc.HIGH_USD ?? 0);
        if (a.name) failedAddons.push({ label: String(a.name), amount: aAmt, kind: aType });
        await Order.create({
          parentUserId,
          type: aType,
          addonId: a.addonId,
          planLabel: a.name,
          amount: aAmt,
          currency,
          validityStart: now,
          validityEnd: now,
          txnId: `${mainFailedTxnId}_${a.type === 'live_minutes' ? 'live' : 'storage'}`,
          status: 'failed',
          paymentStatus: 'failed',
          planStatus: 'in_active',
          failedAt: now,
          failureReason: cleanReason,
          paymentProvider: 'google_play',
          metadata: {
            region: normRegion,
            parentTxnId: mainFailedTxnId,
            bundledWithPlan: true,
          },
        }).catch(() => {});
      }
    }

    notifyParentPaymentEvent(
      String(parentUserId),
      `❌ Payment Failed: ${planLabel}`,
      buildRichPaymentNotifBody({
        planLabel,
        addons: failedAddons,
        currency,
        baseAmount: amount,
        orderedAt: now,
        statusMessage: 'Payment was declined by your card/bank. No amount was charged (if debited, auto-refund in 5-7 business days). Tap to retry.',
      }),
      { type: 'PAYMENT_FAILED', route: 'purchase_history', txnId: mainFailedTxnId }
    );

    return res.json({ success: true, order });
  } catch (err: any) {
    console.error('[GooglePlay Failed] Error:', err?.message);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to record failed purchase' });
  }
};

/**
 * POST /payment/google/webhook
 * Receives Real-Time Developer Notifications (RTDN) pushed via Cloud Pub/Sub.
 * Idempotent by Pub/Sub message.messageId.
 * Manual renewal architecture: auto-renew subscription renewals are removed.
 * Handles VOIDED_PURCHASE notifications to mark orders refunded and revoke entitlements.
 */
export const handleGooglePlayWebhook = async (req: Request, res: Response) => {
  try {
    // 1. Optional Pub/Sub verification token check
    if (config.googlePlay.pubsubVerificationToken) {
      const token = req.query.token || req.headers['x-goog-pubsub-token'];
      if (token !== config.googlePlay.pubsubVerificationToken) {
        return res.status(403).json({ success: false, message: 'Invalid Pub/Sub verification token' });
      }
    }

    const { message } = req.body || {};
    if (!message || !message.data) {
      return res.status(400).json({ success: false, message: 'Invalid Pub/Sub payload: missing message.data' });
    }

    const messageId = message.messageId;

    // 2. Idempotency check on Pub/Sub messageId
    if (messageId) {
      const redis = getRedisClient();
      if (redis) {
        const isNew = await redis.set(`google:pubsub:${messageId}`, '1', 'EX', 86400, 'NX');
        if (!isNew) {
          return res.status(200).json({ success: true, message: 'Duplicate messageId ignored' });
        }
      } else {
        if (processedPubsubMessages.has(messageId)) {
          return res.status(200).json({ success: true, message: 'Duplicate messageId ignored' });
        }
        processedPubsubMessages.add(messageId);
        if (processedPubsubMessages.size > 5000) {
          const firstKey = processedPubsubMessages.values().next().value;
          if (firstKey) processedPubsubMessages.delete(firstKey);
        }
      }
    }

    // 3. Decode base64 notification payload
    let notification: any;
    try {
      const decodedStr = Buffer.from(message.data, 'base64').toString('utf8');
      notification = JSON.parse(decodedStr);
    } catch (parseErr) {
      console.error('[GooglePlay Webhook] Failed to decode Pub/Sub data base64:', parseErr);
      return res.status(200).json({ success: false, message: 'Payload parse error' });
    }

    // 4. Handle test notifications (sent by Play Console when setting up Pub/Sub)
    if (notification.testNotification) {
      console.log('[GooglePlay Webhook] Received Play Console testNotification');
      return res.status(200).json({ success: true, test: true });
    }

    // 5. Handle Voided Purchase Notifications (Refunds / Chargebacks / Revocations)
    if (notification.voidedPurchaseNotification) {
      const { purchaseToken, orderId } = notification.voidedPurchaseNotification;
      console.log(`[GooglePlay Webhook] voidedPurchaseNotification orderId=${orderId}`);

      const filter: any = {};
      if (orderId && purchaseToken) {
        filter.$or = [{ providerPurchaseToken: purchaseToken }, { providerOrderId: orderId }];
      } else if (orderId) {
        filter.providerOrderId = orderId;
      } else if (purchaseToken) {
        filter.providerPurchaseToken = purchaseToken;
      }

      if (Object.keys(filter).length > 0) {
        const lockKey = purchaseToken ? `gplay:${purchaseToken}` : `gplay:order:${orderId}`;
        await withRazorpayLock(lockKey, 30000, async () => {
          const matchingOrders = await Order.find(filter);
          if (matchingOrders.length > 0) {
            await revokeRazorpayOrderEntitlement(matchingOrders);
          } else {
            // Fallback for legacy records without Order rows
            const sub = await Subscription.findOne({
              $or: [
                ...(purchaseToken ? [{ providerRef: purchaseToken }, { providerPurchaseToken: purchaseToken }] : []),
                ...(orderId ? [{ providerOrderId: orderId }] : []),
              ],
            });
            if (sub) {
              if (sub.queuedPlan && ((sub.queuedPlan as any).txnId?.includes(orderId || purchaseToken) || (sub.queuedPlan as any).providerPurchaseToken === purchaseToken)) {
                await Subscription.updateOne(
                  { _id: sub._id },
                  { $unset: { queuedPlan: 1 }, $set: { lastPaymentSyncAt: new Date() } }
                );
              } else if (sub.status === 'active' || sub.status === 'grace') {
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
              }
            }
          }

          const nowVoid = new Date();
          await Order.updateMany(filter, {
            $set: {
              status: 'refunded',
              paymentStatus: 'refunded',
              planStatus: 'in_active',
              refundInfo: {
                at: nowVoid,
                startedAt: nowVoid,
                expectedBy: new Date(nowVoid.getTime() + 7 * 24 * 60 * 60 * 1000),
                status: 'created',
                reason: 'Google Play refund/void',
              },
            },
          });

          if (matchingOrders.length > 0) {
            const pOrd: any = matchingOrders.find((o: any) => o.type === 'plan' || o.type === 'trial') || matchingOrders[0];
            const relatedAddons = pOrd?.txnId
              ? await Order.find({ parentUserId: pOrd.parentUserId, 'metadata.parentTxnId': pOrd.txnId }).lean()
              : [];
            const addonOrds = [
              ...matchingOrders.filter((o: any) => String(o._id) !== String(pOrd._id)),
              ...relatedAddons.filter((a: any) => !matchingOrders.some((m: any) => String(m._id) === String(a._id))),
            ];
            const curr = pOrd?.currency || '₹';
            const isAddonVoid = pOrd?.type === 'storage_addon' || pOrd?.type === 'live_addon';
            notifyParentPaymentEvent(
              String(pOrd.parentUserId),
              isAddonVoid
                ? `⚠️ Booster Cancelled & Refunded: ${pOrd.planLabel || 'Booster'}`
                : `⚠️ Plan Cancelled & Refunded: ${pOrd.planLabel || 'Plan'}`,
              buildRichPaymentNotifBody({
                planLabel: pOrd.planLabel || 'Protection Plan',
                addons: addonOrds.map((a: any) => ({
                  label: String(a.planLabel || ''),
                  amount: Number(a.amount || 0),
                  kind: String(a.type || ''),
                })),
                currency: curr,
                baseAmount: Number(pOrd.amount || 0),
                orderedAt: pOrd.createdAt,
                statusMessage: isAddonVoid
                  ? 'Payment was voided/refunded by Google Play (bank credit may take 3-7 business days). Extra quota from this booster has been removed.'
                  : 'Payment was voided/refunded by Google Play (bank credit may take 3-7 business days). Monitoring from this plan has been paused.',
              }),
              { type: 'PLAN_REVOKED_REFUNDED', route: 'purchase_history', txnId: String(pOrd.txnId || '') }
            );
          }
        });
      }
    }

    // 6. Handle One-Time In-App Product Notifications (Purchased / Canceled)
    if (notification.oneTimeProductNotification) {
      const { notificationType, purchaseToken, sku } = notification.oneTimeProductNotification;
      console.log(`[GooglePlay Webhook] One-time product notificationType=${notificationType}`);

      if (notificationType === 1) { // ONE_TIME_PRODUCT_PURCHASED
        await withRazorpayLock(`gplay:${purchaseToken}`, 30000, async () => {
          const existingOrder = await Order.findOne({
            providerPurchaseToken: purchaseToken,
            status: { $in: ['completed', 'queued', 'refunded'] },
          });

          if (!existingOrder) {
            const verification = await verifyProductPurchase(sku, purchaseToken);
            if (verification.valid && verification.consumptionState !== 1) {
              const pendingOrder =
                (await Order.findOne({
                  $or: [
                    { providerPurchaseToken: purchaseToken },
                    { providerOrderId: verification.orderId },
                  ],
                  'metadata.parentTxnId': { $exists: false },
                })) ||
                (await Order.findOne({
                  $or: [
                    { providerPurchaseToken: purchaseToken },
                    { providerOrderId: verification.orderId },
                  ],
                }));

              const parentUserId = pendingOrder?.parentUserId;
              if (parentUserId) {
                const mapped = mapGoogleProductIdToInternal(sku);
                const comboAddonIds = mapped?.addonIds || [];
                const normRegion = (pendingOrder?.metadata as any)?.region || 'OTHER_USD';
                if (mapped?.type === 'addon' && comboAddonIds.length === 0) {
                  const addon = await AddonPlan.findOne({ addonId: mapped.internalId, isActive: true });
                  if (addon) {
                    await applyEntitlement({
                      parentUserId,
                      type: addon.type === 'live_minutes' ? 'live_addon' : 'storage_addon',
                      addonId: addon.addonId,
                      region: normRegion,
                      platform: 'app',
                      paymentProvider: 'google_play',
                      providerOrderId: verification.orderId,
                      providerPurchaseToken: purchaseToken,
                      autoRenew: false,
                      existingOrderId: String(pendingOrder._id),
                    });
                    await consumeProductPurchase(sku, purchaseToken).catch(() => {});
                  }
                } else {
                  const planId = mapped?.internalId || sku;
                  await fulfillGooglePlayPlanPurchase({
                    parentUserId: String(parentUserId),
                    planId,
                    comboAddonIds,
                    normRegion,
                    productId: sku,
                    purchaseToken,
                    verificationOrderId: verification.orderId,
                    existingMainOrderId: String(pendingOrder._id),
                  }).catch((e) =>
                    console.error('[GooglePlay Webhook] fulfillGooglePlayPlanPurchase error:', e?.message)
                  );
                }
              }
            }
          }
        });
      } else if (notificationType === 2) { // ONE_TIME_PRODUCT_CANCELED (pending purchase cancelled before completion)
        const pendingMatches = await Order.find({
          providerPurchaseToken: purchaseToken,
          status: { $nin: ['completed', 'queued', 'refunded'] },
        }).lean();
        await Order.updateMany(
          {
            providerPurchaseToken: purchaseToken,
            status: { $nin: ['completed', 'queued', 'refunded'] },
          },
          {
            $set: {
              status: 'cancelled',
              paymentStatus: 'cancelled',
              planStatus: 'in_active',
              failedAt: new Date(),
              failureReason: 'Google Play pending purchase was cancelled before completion.',
            },
          }
        );
        if (pendingMatches.length > 0) {
          const pOrd: any = pendingMatches.find((o: any) => o.type === 'plan' || o.type === 'trial') || pendingMatches[0];
          const bundledCancelled = pOrd?.txnId
            ? await Order.find({ parentUserId: pOrd.parentUserId, 'metadata.parentTxnId': pOrd.txnId }).lean()
            : [];
          if (bundledCancelled.length > 0) {
            await Order.updateMany(
              { parentUserId: pOrd.parentUserId, 'metadata.parentTxnId': pOrd.txnId, status: { $nin: ['completed', 'queued', 'refunded'] } },
              { $set: { status: 'cancelled', paymentStatus: 'cancelled', planStatus: 'in_active', failedAt: new Date(), failureReason: 'Google Play pending purchase was cancelled before completion.' } }
            ).catch(() => {});
          }
          const addonOrds = [
            ...pendingMatches.filter((o: any) => String(o._id) !== String(pOrd._id)),
            ...bundledCancelled.filter((a: any) => !pendingMatches.some((m: any) => String(m._id) === String(a._id))),
          ];
          const curr = pOrd?.currency || '₹';
          notifyParentPaymentEvent(
            String(pOrd.parentUserId),
            `❌ Payment Cancelled: ${pOrd.planLabel || 'Plan'}`,
            buildRichPaymentNotifBody({
              planLabel: pOrd.planLabel || 'Protection Plan',
              addons: addonOrds.map((a: any) => ({
                label: String(a.planLabel || ''),
                amount: Number(a.amount || 0),
                kind: String(a.type || ''),
              })),
              currency: curr,
              baseAmount: Number(pOrd.amount || 0),
              orderedAt: pOrd.createdAt,
              statusMessage: 'Pending payment was cancelled before completion. If any amount was debited, it will be auto-refunded within 5-7 business days.',
            }),
            { type: 'PAYMENT_CANCELLED', route: 'purchase_history', txnId: String(pOrd.txnId || '') }
          );
        }
      }
    }

    // 7. Handle Legacy Subscription Notifications (Revocation only, NO auto-renew)
    if (notification.subscriptionNotification) {
      const { notificationType, purchaseToken } = notification.subscriptionNotification;
      console.log(`[GooglePlay Webhook] Subscription notificationType=${notificationType} (Manual renewal mode - auto-renew suppressed)`);

      if (notificationType === 12) { // SUBSCRIPTION_REVOKED
        const revokedNow = new Date();
        await Subscription.updateMany(
          {
            $or: [
              { providerRef: purchaseToken },
              { providerSubscriptionId: purchaseToken },
            ],
          },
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
        const revokedOrders = await Order.find({ providerPurchaseToken: purchaseToken }).lean();
        const nowSubRev = new Date();
        await Order.updateMany(
          { providerPurchaseToken: purchaseToken },
          {
            $set: {
              status: 'refunded',
              paymentStatus: 'refunded',
              planStatus: 'in_active',
              refundInfo: {
                at: nowSubRev,
                startedAt: nowSubRev,
                expectedBy: new Date(nowSubRev.getTime() + 7 * 24 * 60 * 60 * 1000),
                status: 'created',
                reason: 'Google Play refund/void',
              },
            },
          }
        );
        if (revokedOrders.length > 0) {
          const pOrd: any = revokedOrders.find((o: any) => o.type === 'plan' || o.type === 'trial') || revokedOrders[0];
          const addonOrds = revokedOrders.filter((o: any) => String(o._id) !== String(pOrd._id));
          const curr = pOrd?.currency || '₹';
          notifyParentPaymentEvent(
            String(pOrd.parentUserId),
            `⚠️ Plan Cancelled & Refunded: ${pOrd.planLabel || 'Plan'}`,
            buildRichPaymentNotifBody({
              planLabel: pOrd.planLabel || 'Protection Plan',
              addons: addonOrds.map((a: any) => ({
                label: String(a.planLabel || ''),
                amount: Number(a.amount || 0),
                kind: String(a.type || ''),
              })),
              currency: curr,
              baseAmount: Number(pOrd.amount || 0),
              orderedAt: pOrd.createdAt,
              statusMessage: 'Refunded/reversed by Google Play or your bank. Monitoring from this plan has been paused.',
            }),
            { type: 'PLAN_REVOKED_REFUNDED', route: 'purchase_history', txnId: String(pOrd.txnId || '') }
          );
        }
      }
    }

    return res.status(200).json({ success: true, processed: true });
  } catch (err: any) {
    console.error('[GooglePlay Webhook] Error:', err);
    return res.status(200).json({ success: false, message: err?.message || 'Webhook processing failed' });
  }
};
