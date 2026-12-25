import crypto from 'crypto';
import { Plan, IPlan } from '../models/Plan';
import { AddonPlan, IAddonPlan } from '../models/AddonPlan';
import { Subscription, ISubscription, IPlanSnapshot, IQueuedPlan } from '../models/Subscription';
import { Order, IOrder } from '../models/Order';
import { Device } from '../models/Device';
import { ConfigService } from './ConfigService';
import { LiveUsage } from '../models/LiveUsage';
import { LiveUsageService } from './LiveUsageService';
import { StorageAccountingService } from './StorageAccountingService';
import { StorageDeleteService } from './StorageDeleteService';
import { sendFcmDataCommand } from './fcm.service';
import { getSignalingIo } from '../signaling/webrtc.signaling';
import { sendUnifiedPaymentNotification } from './paymentNotification.service';

export interface ApplyEntitlementParams {
  parentUserId: string;
  type: 'plan' | 'storage_addon' | 'live_addon';
  planId?: string;
  addonId?: string;
  region: string;
  paymentProvider: 'razorpay' | 'google_play' | 'trial' | 'none';
  providerOrderId?: string;
  providerPaymentId?: string;
  providerSubscriptionId?: string;
  providerPurchaseToken?: string;
  autoRenew?: boolean;
  allowStorageTrim?: boolean;
  existingOrderId?: string;
  customTxnId?: string;
  parentTxnId?: string;
  idempotencyKey?: string;
  platform?: 'web' | 'app';
  extraStorageBytes?: number;
  queuedStorageAddon?: { addonId: string; name: string; storageBytes: number; price: number };
  queuedLiveAddon?: { addonId: string; name: string; liveMinutes: number; price: number };
  skipNotification?: boolean;
}

export interface ApplyEntitlementResult {
  subscription: ISubscription;
  order: IOrder;
  isQueued: boolean;
}

export interface FeatureItemSnapshot {
  title: string;
  imageUrl?: string | null;
}

const extractFeatureTitle = (item: any): string =>
  typeof item === 'string'
    ? item.trim()
    : String(item?.title || item?.text || item?.label || item?.name || '').trim();

const extractFeatureImageUrl = (item: any): string | null =>
  typeof item === 'object' && item !== null
    ? (item.imageUrl || item.iconUrl || item.image || null)
    : null;

const mapRawFeatureList = (rawList: any[], fallbackRaw: any[]): FeatureItemSnapshot[] =>
  rawList
    .map((item: any, idx: number): FeatureItemSnapshot | null => {
      const title = extractFeatureTitle(item);
      if (!title) return null;
      const imageUrl = extractFeatureImageUrl(item) ?? extractFeatureImageUrl(fallbackRaw[idx]);
      return { title, imageUrl };
    })
    .filter((x): x is FeatureItemSnapshot => x !== null);

/**
 * Resolves localized plan name, feature items (with icons), and i18n maps from a Plan or PlanSnapshot-like source.
 */
export function resolvePlanLocalizedFields(plan: any, cleanLang = 'en'): {
  localizedName: string;
  features: string[];
  featureItems: FeatureItemSnapshot[];
  allFeatureItems: FeatureItemSnapshot[];
  featuresI18n?: Record<string, any[]>;
} {
  const lang = String(cleanLang || 'en').trim().toLowerCase() || 'en';
  const localizedName = String((plan?.nameI18n as any)?.[lang] || (plan?.nameI18n as any)?.en || plan?.name || '').trim();

  const baseFeaturesRaw: any[] = Array.isArray(plan?.features) ? plan.features : [];
  const rawLocalizedFeatures: any[] = Array.isArray((plan?.featuresI18n as any)?.[lang])
    ? (plan.featuresI18n as any)[lang]
    : baseFeaturesRaw;
  const featureItems = mapRawFeatureList(rawLocalizedFeatures, baseFeaturesRaw);
  const features = featureItems.map((f) => f.title);

  const baseAllRaw: any[] = Array.isArray(plan?.allFeatures)
    ? plan.allFeatures
    : (Array.isArray(plan?.allFeatureItems) ? plan.allFeatureItems : []);
  const rawLocalizedAll: any[] = Array.isArray((plan?.allFeaturesI18n as any)?.[lang])
    ? (plan.allFeaturesI18n as any)[lang]
    : baseAllRaw;
  const allFeatureItems = rawLocalizedAll.length > 0
    ? mapRawFeatureList(rawLocalizedAll, baseAllRaw)
    : featureItems;

  return {
    localizedName,
    features,
    featureItems,
    allFeatureItems,
    featuresI18n: plan?.featuresI18n,
  };
}

/**
 * Builds plan snapshot with proper durations, limits, and grace periods.
 */
export async function buildPlanSnapshot(
  plan: IPlan,
  region: string,
  platform: 'web' | 'app' = 'web'
): Promise<{
  planSnapshot: IPlanSnapshot;
  durationMs: number;
  durationDays: number;
  graceMs: number;
  graceDays: number;
  price: number;
  currency: string;
}> {
  const options = await ConfigService.getMergedOptions();
  const normRegion = region === 'IN_INR' || region === 'IN' ? 'IN_INR' : 'OTHER_USD';
  const priceSource = platform === 'web'
    ? ((plan as any).webPriceByRegion || (plan as any).priceByRegion || {})
    : ((plan as any).appPriceByRegion || (plan as any).priceByRegion || {});
  const price = normRegion === 'IN_INR'
    ? (priceSource.IN_INR ?? 299)
    : (priceSource.OTHER_USD ?? priceSource.HIGH_USD ?? 9.99);
  const currency = normRegion === 'IN_INR' ? '₹' : '$';

  const defaultDaysByType =
    plan.type === 'yearly' ? 365 : (plan.type === '6_months' || plan.type === 'half_yearly' ? 180 : 30);
  const durationMinutes =
    plan.planDurationValueInMinute ||
    ((plan as any).durationValue > 0
      ? (plan as any).durationValue * 1440
      : (((plan as any).dayLimit || defaultDaysByType) * 1440));
  const durationDays = Math.round(durationMinutes / 1440);
  const durationMs = durationMinutes * 60 * 1000;
  const graceTimeInMinute = plan.graceTimeInMinute || 4320;
  const graceMs = graceTimeInMinute * 60 * 1000;
  const graceDays = Math.ceil(graceTimeInMinute / 1440);

  const liveLimitPerDay = plan.liveLimitPerDayInMinutes ?? (plan as any).liveLimitPerDay ?? 60;
  const liveMinutesTotal = plan.liveLimitTotalInMinute ?? (plan as any).liveMinutesTotal ?? (liveLimitPerDay > 0 ? liveLimitPerDay * durationDays : 0);
  const resolvedFeatures = resolvePlanLocalizedFields(plan, 'en');

  const planSnapshot: IPlanSnapshot = {
    planId: plan.planId,
    name: plan.name,
    type: plan.type,
    price,
    currency,
    nameI18n: (plan as any).nameI18n,
    storageBytes: plan.storageBytes,
    liveMinutesTotal,
    liveLimitTotalInMinute: liveMinutesTotal,
    liveLimitPerDay,
    liveLimitPerDayInMinutes: liveLimitPerDay,
    liveSessionMaxMin: options.liveSessionMaxMin || 5,
    deviceLimit: plan.deviceLimit,
    dayLimit: durationDays,
    planDurationValueInMinute: durationMinutes,
    planDurationUnit: plan.planDurationUnit || 'minutes',
    graceTimeInMinute,
    planPriceDiscountPercen: plan.planPriceDiscountPercen || 0,
    durationMs,
    graceDays,
    storageWarnPercent: options.storageWarnDialogPercent || options.storageWarnNotificationPercent || 80,
    features: resolvedFeatures.features,
    featuresI18n: (plan as any).featuresI18n,
    featureItems: resolvedFeatures.featureItems,
    allFeatureItems: resolvedFeatures.allFeatureItems,
    isAllowSocialAppChatHistory: (plan as any).isAllowSocialAppChatHistory ?? false,
    isAllowLiveFeatures: (plan as any).isAllowLiveFeatures ?? true,
  };

  return { planSnapshot, durationMs, durationDays, graceMs, graceDays, price, currency };
}

function formatNotifDate(dt: Date): string {
  try {
    return dt.toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Kolkata',
    });
  } catch (_) {
    return dt.toISOString();
  }
}

export async function sendPlanPurchaseNotification(params: {
  parentUserId: string;
  kind: 'trial' | 'active' | 'queued' | 'advance_active';
  planName: string;
  priceFormatted: string;
  activeDate: Date;
  expiryDate: Date;
  currency?: string;
  baseAmount?: number;
  addons?: Array<{ label: string; amount: number; kind?: string }>;
  txnId?: string;
  activatedEarly?: boolean;
}): Promise<void> {
  try {
    const { parentUserId, kind, planName, priceFormatted, activeDate, expiryDate } = params;
    const numericFallback = Number(String(priceFormatted || '').replace(/[^0-9.]/g, '')) || 0;
    const baseAmt =
      typeof params.baseAmount === 'number' && !Number.isNaN(params.baseAmount)
        ? params.baseAmount
        : numericFallback;
    const eventMap = {
      trial: 'trial_activated',
      queued: 'advance_reserved',
      advance_active: 'advance_now_active',
      active: 'plan_activated',
    } as const;

    await sendUnifiedPaymentNotification({
      parentUserId,
      event: eventMap[kind],
      itemName: planName,
      isAddonOnly: false,
      addons: params.addons,
      currency: params.currency || '₹',
      baseAmount: baseAmt,
      activeDate,
      expiryDate,
      txnId: params.txnId,
      activatedEarly: params.activatedEarly,
      fcmType: kind === 'advance_active' ? 'advance_plan_activated' : 'plan_purchased',
    });
  } catch (err: any) {
    console.warn('[PlanNotification] Warning sending purchase notification:', err?.message);
  }
}

export async function sendAddonPurchaseNotification(params: {
  parentUserId: string;
  addonName: string;
  addonType: 'storage' | 'live_minutes';
  priceFormatted: string;
  quotaLabel: string;
  expiryDate?: Date | null;
  currency?: string;
  amount?: number;
  txnId?: string;
}): Promise<void> {
  try {
    const { parentUserId, addonName, addonType, priceFormatted, quotaLabel, expiryDate } = params;
    const numericFallback = Number(String(priceFormatted || '').replace(/[^0-9.]/g, '')) || 0;
    const currMatch = String(priceFormatted || '').match(/^([^0-9\s.,]+)/);
    await sendUnifiedPaymentNotification({
      parentUserId,
      event: 'addon_activated',
      itemName: addonName,
      isAddonOnly: true,
      addonType,
      quotaLabel,
      currency: params.currency || currMatch?.[1] || '₹',
      baseAmount: typeof params.amount === 'number' ? params.amount : numericFallback,
      expiryDate,
      txnId: params.txnId,
      fcmType: 'addon_purchased',
    });
  } catch (err: any) {
    console.warn('[AddonNotification] Warning sending purchase notification:', err?.message);
  }
}

/**
 * Atomically promotes a subscription's queued advance plan to active once its predecessor expires
 * (or grace lapses), marks queued orders active, resumes child devices, and notifies parent once.
 */
export async function activateQueuedPlanTransition(params: {
  subscription: ISubscription;
  now?: Date;
}): Promise<ISubscription | null> {
  const { subscription } = params;
  const now = params.now || new Date();
  const q = subscription?.queuedPlan;
  if (!q || !q.planSnapshot) return null;

  const dMs =
    q.durationMs && q.durationMs > 0
      ? q.durationMs
      : q.planSnapshot?.planDurationValueInMinute && q.planSnapshot.planDurationValueInMinute > 0
      ? q.planSnapshot.planDurationValueInMinute * 60 * 1000
      : (q.durationDays || q.planSnapshot?.dayLimit || 30) * 24 * 60 * 60 * 1000;
  const newStartAt = now;
  const newExpireAt = new Date(newStartAt.getTime() + dMs);
  const graceMin =
    q.planSnapshot?.graceTimeInMinute && q.planSnapshot.graceTimeInMinute > 0
      ? q.planSnapshot.graceTimeInMinute
      : 4320;
  const newGraceEndsAt = new Date(newExpireAt.getTime() + graceMin * 60 * 1000);

  const atomicFilter: any = { _id: subscription._id };
  if (q.txnId) {
    atomicFilter['queuedPlan.txnId'] = q.txnId;
  } else {
    atomicFilter['queuedPlan.planSnapshot'] = { $exists: true };
  }

  const hasStorageAddon = Boolean(
    q.storageAddon && (q.storageAddon.addonId || Number(q.storageAddon.storageBytes || 0) > 0)
  );
  const hasLiveAddon = Boolean(
    q.liveAddon && (q.liveAddon.addonId || Number(q.liveAddon.liveMinutes || 0) > 0)
  );
  const addonStorageBytes = hasStorageAddon ? Number(q.storageAddon?.storageBytes || 0) : 0;
  const addonLiveMins = hasLiveAddon ? Number(q.liveAddon?.liveMinutes || 0) : 0;

  const updatedSub = await Subscription.findOneAndUpdate(
    atomicFilter,
    {
      $set: {
        status: 'active',
        planSnapshot: q.planSnapshot,
        startAt: newStartAt,
        expireAt: newExpireAt,
        graceEndsAt: newGraceEndsAt,
        txnId: q.txnId,
        region: q.region || subscription.region,
        isTrial: false,
        planLiveMinutesUsed: 0,
        planLiveSecondsUsed: 0,
        addonStorageBytes,
        lastPurchasedStorageAddonId: hasStorageAddon ? q.storageAddon?.addonId : undefined,
        addonLiveMinutesPool: addonLiveMins,
        addonLiveSecondsPool: addonLiveMins * 60,
        lastPurchasedLiveAddonId: hasLiveAddon ? q.liveAddon?.addonId : undefined,
        autoRenew: false,
        liveTotalLimitNotified: false,
        addonLiveExhaustedNotified: false,
        lastPaymentSyncAt: now,
      },
      $unset: {
        queuedPlan: 1,
        lastExpireWarnNotificationAt: 1,
        lastStorageWarnNotificationAt: 1,
      },
    },
    { new: true }
  );

  // Another concurrent worker or status request already popped this queuedPlan
  if (!updatedSub) return null;

  const parentUserId = String(updatedSub.parentUserId);

  if (q.allowStorageTrim) {
    try {
      const newAllowedBytes = (q.planSnapshot?.storageBytes || 10737418240) + addonStorageBytes;
      const currentUsage = await StorageAccountingService.getStorageUsage(parentUserId);
      if (currentUsage && currentUsage.totalBytes > newAllowedBytes) {
        await StorageDeleteService.trimOldestExcessStorage(parentUserId, newAllowedBytes);
      }
    } catch {}
  }

  // Update queued Order documents cleanly and capture persisted prices/currency if needed
  let mainOrdDoc: any = null;
  let bundledOrdDocs: any[] = [];
  if (q.txnId) {
    const orderFilter = {
      parentUserId,
      $or: [
        { txnId: q.txnId },
        { providerPaymentId: q.txnId },
        { providerOrderId: q.txnId },
        { 'metadata.parentTxnId': q.txnId },
        { status: 'queued' },
      ],
    };
    const matchedQueued = await Order.find(orderFilter).catch(() => []);
    mainOrdDoc =
      matchedQueued.find((o: any) => o.type === 'plan' || o.txnId === q.txnId) || matchedQueued[0];
    bundledOrdDocs = matchedQueued.filter((o: any) => mainOrdDoc && String(o._id) !== String(mainOrdDoc._id));

    for (const qo of matchedQueued) {
      qo.status = 'completed';
      (qo as any).paymentStatus = 'paid';
      (qo as any).planStatus = 'active';
      (qo as any).activatedAt = now;
      (qo as any).activatesOn = undefined;
      qo.validityStart = newStartAt;
      qo.validityEnd = newExpireAt;
      if (qo.planLabel) {
        qo.planLabel = qo.planLabel.replace(/\s*\(Advance Queued\)\s*/gi, '').trim();
      }
      if (qo.metadata && typeof qo.metadata === 'object') {
        qo.metadata = { ...qo.metadata, queued: false };
      }
      await qo.save().catch(() => {});
    }
    await Order.updateMany(orderFilter, { $unset: { activatesOn: 1 } }).catch(() => {});
  }

  await sendResumeSignal(parentUserId, newExpireAt, newGraceEndsAt);
  await LiveUsage.deleteMany({ parentUserId }).catch(() => {});

  const curr =
    mainOrdDoc?.currency ||
    ((q.region || updatedSub.region) === 'IN_INR' ? '₹' : '$');
  const baseAmt =
    typeof mainOrdDoc?.amount === 'number'
      ? Number(mainOrdDoc.amount)
      : Number(q.planSnapshot?.price || 0);

  const addons: Array<{ label: string; amount: number; kind?: string }> = [];
  if (hasStorageAddon && q.storageAddon) {
    const sOrd = bundledOrdDocs.find((a: any) => a.type === 'storage_addon');
    addons.push({
      label: String(q.storageAddon.name || sOrd?.planLabel || 'Storage Add-on'),
      amount: Number(q.storageAddon.price ?? sOrd?.amount ?? 0),
      kind: 'storage_addon',
    });
  }
  if (hasLiveAddon && q.liveAddon) {
    const lOrd = bundledOrdDocs.find((a: any) => a.type === 'live_addon');
    addons.push({
      label: String(q.liveAddon.name || lOrd?.planLabel || 'Live Min Add-on'),
      amount: Number(q.liveAddon.price ?? lOrd?.amount ?? 0),
      kind: 'live_addon',
    });
  }
  const totalPrice = Math.round((baseAmt + addons.reduce((s, a) => s + a.amount, 0)) * 100) / 100;

  sendPlanPurchaseNotification({
    parentUserId,
    kind: 'advance_active',
    planName: q.planSnapshot.name || 'Protection Plan',
    priceFormatted: `${curr}${totalPrice}`,
    activeDate: newStartAt,
    expiryDate: newExpireAt,
    currency: curr,
    baseAmount: baseAmt,
    addons,
    txnId: String(q.txnId || ''),
    activatedEarly: false,
  }).catch(() => {});

  try {
    getSignalingIo()
      ?.to(`parent_${parentUserId}`)
      .emit('subscription-updated', {
        event: 'advance_plan_activated',
        txnId: String(q.txnId || ''),
        status: 'completed',
        timestamp: now.toISOString(),
      });
  } catch {}

  return updatedSub;
}

/**
 * Sends dual-path SUBSCRIPTION_RESUME to all child devices of parent.
 */
export async function sendResumeSignal(parentUserId: string, expireAt: Date, graceEndsAt: Date): Promise<void> {
  try {
    const devices = await Device.find({ parentUserId });
    for (const d of devices) {
      try {
        getSignalingIo()?.to(d.deviceId).emit('remote-command', {
          command: 'SUBSCRIPTION_RESUME',
          action: 'RESUME_AND_UPLOAD',
          deviceId: d.deviceId,
          status: 'active' });
      } catch (_) {}

      if (d.fcmToken) {
        await sendFcmDataCommand(d.fcmToken, 'SUBSCRIPTION_RESUME', {
          status: 'active',
          expireAt: expireAt.toISOString(),
          graceEndsAt: graceEndsAt.toISOString() }, d.deviceId).catch(() => {});
      }
    }
  } catch (err) {
    console.warn('[Entitlement] Failed to send resume signals to devices:', err);
  }
}

/**
 * Unified, SSOT entitlement engine helper.
 * Strictly avoids multi-document MongoDB transactions (standalone Mongo compatibility).
 * Uses atomic findOneAndUpdate + unique indexes for safe concurrency and idempotency.
 */
export async function applyEntitlement(params: ApplyEntitlementParams): Promise<ApplyEntitlementResult> {
  const {
    parentUserId,
    type,
    planId,
    addonId,
    region,
    paymentProvider,
    providerOrderId,
    providerPaymentId,
    providerSubscriptionId,
    providerPurchaseToken,
    autoRenew = false,
    allowStorageTrim = false,
    existingOrderId,
    customTxnId,
    parentTxnId,
    idempotencyKey,
    skipNotification = false } = params;

  const now = new Date();
  // ══════════════════════════════════════════════════════════════════════
  // GST COMPUTATION (Dormant by default, config-driven)
  // When gstEnabled === true AND region is IN_INR, compute reverse-breakup.
  // The customer still pays the exact same total price.
  // ══════════════════════════════════════════════════════════════════════
  const configOptions = await ConfigService.getMergedOptions();
  const isGstActive = configOptions.gstEnabled === true && (region === 'IN_INR' || !region || region === 'IN');
  const gstRate = Number(configOptions.gstRatePercent) || 18;
  const gstinVal = configOptions.gstin ? String(configOptions.gstin).trim() : undefined;

  const computeGstFields = (grossAmount: number) => {
    if (!isGstActive || grossAmount <= 0) return {};
    const baseAmount = Math.round((grossAmount / (1 + gstRate / 100)) * 100) / 100;
    const gstAmount = Math.round((grossAmount - baseAmount) * 100) / 100;
    return {
      baseAmount,
      gstAmount,
      gstRatePercent: gstRate,
      ...(gstinVal ? { gstin: gstinVal } : {}),
    };
  };
  const txnId = customTxnId || providerPaymentId || providerOrderId || `txn_${Date.now()}_${crypto.randomBytes(3).toString('hex').slice(0, 5)}`;

  // ══════════════════════════════════════════════════════════════════════
  // GUARD #3: DEDUPLICATION / IDEMPOTENCY CHECK
  // Prevent duplicate double-apply if webhook and /verify arrive together
  // ══════════════════════════════════════════════════════════════════════
  // Deduplication / Idempotency check across payment ID, purchase token, or gateway order ID (scoped by type)
  if (providerPaymentId || providerPurchaseToken || providerOrderId) {
    const existingApplied = await Order.findOne({
      parentUserId,
      type,
      ...(addonId ? { addonId } : {}),
      status: { $in: ['completed', 'queued'] },
      $or: [
        ...(providerPaymentId ? [{ providerPaymentId }] : []),
        ...(providerPurchaseToken ? [{ providerPurchaseToken }] : []),
        ...(providerOrderId ? [{ providerOrderId }] : []),
      ],
    });
    if (existingApplied) {
      const currentSub = await Subscription.findOne({ parentUserId });
      return {
        subscription: currentSub!,
        order: existingApplied,
        isQueued: existingApplied.status === 'queued',
      };
    }
  }

  // ══════════════════════════════════════════════════════════════════════
  // CASE 1: ADDON PURCHASES (Storage or Live Minutes Booster)
  // ══════════════════════════════════════════════════════════════════════
  if (type === 'storage_addon' || type === 'live_addon') {
    const addon = await AddonPlan.findOne({ addonId, isActive: true });
    if (!addon) throw new Error('Addon plan not found or inactive');

    const subscription = await Subscription.findOne({ parentUserId });
    if (!subscription || subscription.status === 'expired' || subscription.status === 'grace' || subscription.isTrial || (subscription.expireAt && subscription.expireAt < now)) {
      throw new Error('Add-on boosters can only be added to an active paid subscription.');
    }

    const normRegion = region === 'IN_INR' || region === 'IN' ? 'IN_INR' : 'OTHER_USD';
    const isWeb = (params.platform || (paymentProvider === 'razorpay' ? 'web' : 'app')) === 'web';
    const priceSource = isWeb
      ? ((addon as any).webPriceByRegion || (addon as any).priceByRegion || {})
      : ((addon as any).appPriceByRegion || (addon as any).priceByRegion || {});
    const price = normRegion === 'IN_INR'
      ? (priceSource.IN_INR ?? 99)
      : (priceSource.OTHER_USD ?? priceSource.HIGH_USD ?? 3.99);
    const currency = normRegion === 'IN_INR' ? '₹' : '$';

    const incUpdate: any = {};
    const setUpdate: any = {
      paymentProvider: subscription.paymentProvider || paymentProvider,
      lastPaymentSyncAt: now };

    if (addon.type === 'live_minutes') {
      const addedMinutes = addon.liveMinutes || 0;
      incUpdate.addonLiveMinutesPool = addedMinutes;
      if (subscription.addonLiveSecondsPool !== undefined) {
        incUpdate.addonLiveSecondsPool = addedMinutes * 60;
      } else {
        setUpdate.addonLiveSecondsPool = Math.round(((subscription.addonLiveMinutesPool || 0) + addedMinutes) * 60);
      }
      setUpdate.lastPurchasedLiveAddonId = addon.addonId;
      setUpdate.addonLiveExhaustedNotified = false;
    } else {
      incUpdate.addonStorageBytes = addon.storageBytes || 0;
      setUpdate.lastPurchasedStorageAddonId = addon.addonId;
    }

    // Atomic update preserving existing validity
    const updatedSub = await Subscription.findOneAndUpdate(
      { parentUserId },
      { $inc: incUpdate, $set: setUpdate },
      { new: true }
    );

    if (!updatedSub) throw new Error('Failed to update subscription with add-on');

    // Update or create Order (retrying without providerPurchaseToken on E11000 so child combo orders never stay stuck in processing)
    const baseAddonOrderSet: Record<string, any> = {
      status: 'completed',
      paymentStatus: 'paid',
      planStatus: 'active',
      paymentProvider,
      providerOrderId,
      providerPaymentId,
      autoRenew: false,
      activatedAt: now,
      validityStart: updatedSub.startAt || now,
      validityEnd: updatedSub.expireAt,
      ...computeGstFields(price),
    };
    const fullAddonOrderSet: Record<string, any> = {
      ...baseAddonOrderSet,
      ...(providerPurchaseToken ? { providerPurchaseToken } : {}),
    };
    const fallbackAddonOrderSet: Record<string, any> = {
      ...baseAddonOrderSet,
      ...(providerPurchaseToken ? { 'metadata.providerPurchaseTokenRef': providerPurchaseToken } : {}),
    };

    const runAddonOrderUpdate = async (fn: (fields: Record<string, any>) => Promise<IOrder | null>): Promise<IOrder | null> => {
      try {
        return await fn(fullAddonOrderSet);
      } catch (err: any) {
        if (err?.code === 11000 && providerPurchaseToken) {
          return await fn(fallbackAddonOrderSet);
        }
        throw err;
      }
    };

    let order: IOrder | null = null;
    if (existingOrderId) {
      order = await runAddonOrderUpdate((fields) =>
        Order.findByIdAndUpdate(
          existingOrderId,
          { $set: fields, $unset: { failedAt: 1, failureReason: 1 } },
          { new: true }
        )
      );
    }

    if (!order && parentTxnId) {
      const childTxnCandidates = [
        `${parentTxnId}_${addon.type === 'live_minutes' ? 'live' : 'storage'}`,
        `${parentTxnId}_${addon.addonId}`,
      ];
      order = await runAddonOrderUpdate((fields) =>
        Order.findOneAndUpdate(
          {
            parentUserId,
            addonId: addon.addonId,
            $or: [
              { 'metadata.parentTxnId': parentTxnId },
              { txnId: { $in: childTxnCandidates } },
            ],
            status: { $in: ['pending', 'processing', 'completed', 'queued'] },
          },
          { $set: fields, $unset: { failedAt: 1, failureReason: 1 } },
          { new: true }
        )
      );
    }

    if (!order && providerOrderId) {
      const expectedAddonType = addon.type === 'live_minutes' ? 'live_addon' : 'storage_addon';
      order = await runAddonOrderUpdate((fields) =>
        Order.findOneAndUpdate(
          { providerOrderId, parentUserId, addonId: addon.addonId, type: expectedAddonType },
          { $set: fields, $unset: { failedAt: 1, failureReason: 1 } },
          { new: true }
        )
      );
    }

    if (!order) {
      const createPayload = (withToken: boolean) => ({
        parentUserId,
        type: (addon.type === 'live_minutes' ? 'live_addon' : 'storage_addon') as 'live_addon' | 'storage_addon',
        addonId: addon.addonId,
        planLabel: addon.name,
        amount: price,
        currency,
        activatedAt: now,
        validityStart: updatedSub.startAt || now,
        validityEnd: updatedSub.expireAt,
        txnId,
        status: 'completed' as const,
        paymentStatus: 'paid' as const,
        planStatus: 'active' as const,
        paymentProvider,
        providerOrderId,
        providerPaymentId,
        ...(withToken && providerPurchaseToken ? { providerPurchaseToken } : {}),
        autoRenew: false,
        ...computeGstFields(price),
        metadata: {
          region,
          addonType: addon.type,
          ...(parentTxnId ? { parentTxnId } : {}),
          ...(!withToken && providerPurchaseToken ? { providerPurchaseTokenRef: providerPurchaseToken } : {}),
        },
      });
      try {
        order = await Order.create(createPayload(true));
      } catch (createErr: any) {
        if (createErr?.code === 11000 && providerPurchaseToken) {
          order = await Order.create(createPayload(false));
        } else {
          throw createErr;
        }
      }
    }

    if (!skipNotification && !parentTxnId) {
      const sBytes = Number(addon.storageBytes || 0);
      const addedQuotaLabel =
        addon.type === 'live_minutes'
          ? `+${addon.liveMinutes || 0} mins`
          : `+${sBytes >= 1000 * 1000 * 1000
              ? `${Number((sBytes / (1000 * 1000 * 1000)).toFixed(2))} GB`
              : `${Math.round(sBytes / (1000 * 1000))} MB`}`;
      sendAddonPurchaseNotification({
        parentUserId,
        addonName: addon.name,
        addonType: addon.type === 'live_minutes' ? 'live_minutes' : 'storage',
        priceFormatted: `${currency}${price}`,
        quotaLabel: addedQuotaLabel,
        expiryDate: updatedSub.expireAt,
      }).catch(() => {});
    }

    return { subscription: updatedSub, order, isQueued: false };
  }

  // ══════════════════════════════════════════════════════════════════════
  // CASE 2: MAIN PLAN PURCHASE (Manual Renewal / One-Time Validity)
  // ══════════════════════════════════════════════════════════════════════
  const currentSub = await Subscription.findOne({ parentUserId });

  // Resolve plan
  const targetPlanId = planId || currentSub?.planSnapshot?.planId;
  const plan = await Plan.findOne({ planId: targetPlanId, isActive: true });
  if (!plan) throw new Error(`Plan not found: ${targetPlanId}`);

  const isWebForPlan = (params.platform || (paymentProvider === 'razorpay' ? 'web' : 'app')) === 'web';
  const { planSnapshot, durationMs, durationDays, graceMs, price, currency } = await buildPlanSnapshot(
    plan,
    region,
    isWebForPlan ? 'web' : 'app'
  );

  // Storage Downgrade Check for new plans (includes any bundled combo storage addon bytes)
  const newAllowedStorage = (plan.storageBytes || 10737418240) + (params.extraStorageBytes || 0);
  const currentUsageDoc = await StorageAccountingService.getStorageUsage(parentUserId);
  const currentUsedBytes = currentUsageDoc?.totalBytes || 0;

  if (newAllowedStorage < currentUsedBytes && allowStorageTrim !== true) {
    throw new Error('STORAGE_DOWNGRADE_NEEDS_CONFIRM: Plan storage limit is smaller than current data usage.');
  }

  const isAnyPlanActive = Boolean(
    currentSub &&
      (currentSub.status === 'active' || currentSub.status === 'trial') &&
      currentSub.expireAt > now
  );

  // ----------------------------------------------------------------------
  // SUB-CASE 2A: ADVANCE QUEUED PLAN
  // If user already has an active plan (paid OR trial), pre-buy for the next period
  // ----------------------------------------------------------------------
  if (currentSub && isAnyPlanActive) {
    if (currentSub.queuedPlan && (currentSub.queuedPlan as any).planSnapshot) {
      throw new Error('ADVANCE_PLAN_ALREADY_QUEUED: Only 1 advance plan is allowed in queue.');
    }

    const queuedPlanData: IQueuedPlan = {
      planSnapshot,
      durationDays,
      durationMs,
      txnId,
      region,
      purchasedAt: now,
      allowStorageTrim: Boolean(allowStorageTrim),
      ...(params.queuedStorageAddon ? { storageAddon: params.queuedStorageAddon } : {}),
      ...(params.queuedLiveAddon ? { liveAddon: params.queuedLiveAddon } : {}),
    };

    const updatedSub = await Subscription.findOneAndUpdate(
      { parentUserId },
      {
        $set: {
          queuedPlan: queuedPlanData,
          autoRenew: false,
          lastPaymentSyncAt: now } },
      { new: true }
    );

    if (!updatedSub) throw new Error('Failed to queue advance plan');

    let order: IOrder | null = null;
    if (existingOrderId) {
      order = await Order.findByIdAndUpdate(
        existingOrderId,
        {
          $set: {
            status: 'queued',
            paymentStatus: 'paid',
            planStatus: 'pending_to_active',
            paymentProvider,
            providerOrderId,
            providerPaymentId,
            providerPurchaseToken,
            autoRenew: false,
            validityStart: currentSub.expireAt,
            validityEnd: new Date(currentSub.expireAt.getTime() + durationMs),
            ...computeGstFields(price) },
          $unset: { failedAt: 1, failureReason: 1 } },
        { new: true }
      );
    }

    if (!order) {
      order = await Order.create({
        parentUserId,
        type: 'plan',
        planId: plan.planId,
        planLabel: `${plan.name} (Advance Queued)`,
        amount: price,
        currency,
        validityStart: currentSub.expireAt,
        validityEnd: new Date(currentSub.expireAt.getTime() + durationMs),
        txnId,
        status: 'queued',
        paymentStatus: 'paid',
        planStatus: 'pending_to_active',
        paymentProvider,
        providerOrderId,
        providerPaymentId,
        providerPurchaseToken,
        autoRenew: false,
        ...computeGstFields(price),
        metadata: { region, queued: true } });
    }

    const queuedValidityEnd = new Date(currentSub.expireAt.getTime() + durationMs);
    const queuedAddonsList: Array<{ label: string; amount: number; kind?: string }> = [];
    if (params.queuedStorageAddon) {
      queuedAddonsList.push({
        label: String(params.queuedStorageAddon.name || 'Storage Add-on'),
        amount: Number(params.queuedStorageAddon.price || 0),
        kind: 'storage_addon',
      });
    }
    if (params.queuedLiveAddon) {
      queuedAddonsList.push({
        label: String(params.queuedLiveAddon.name || 'Live Min Add-on'),
        amount: Number(params.queuedLiveAddon.price || 0),
        kind: 'live_addon',
      });
    }
    const comboTotalPrice =
      Math.round(
        (price +
          Number(params.queuedStorageAddon?.price || 0) +
          Number(params.queuedLiveAddon?.price || 0)) *
          100
      ) / 100;
    if (!skipNotification) {
      sendPlanPurchaseNotification({
        parentUserId,
        kind: 'queued',
        planName: plan.name,
        priceFormatted: `${currency}${comboTotalPrice}`,
        activeDate: currentSub.expireAt,
        expiryDate: queuedValidityEnd,
        currency,
        baseAmount: price,
        addons: queuedAddonsList,
      }).catch(() => {});
    }

    return { subscription: updatedSub, order, isQueued: true };
  }

  // ----------------------------------------------------------------------
  // SUB-CASE 2B: IMMEDIATE PLAN ACTIVATION (Manual Renewal or First Buy)
  // When no active paid plan (trial, grace, expired, or first-time purchase)
  // ----------------------------------------------------------------------
  const startAt = now;
  const expireAt = new Date(startAt.getTime() + durationMs);
  const graceEndsAt = new Date(expireAt.getTime() + graceMs);

  const updatedSub = await Subscription.findOneAndUpdate(
    { parentUserId },
    {
      $set: {
        parentUserId,
        status: 'active',
        planSnapshot,
        planLiveMinutesUsed: 0,
        planLiveSecondsUsed: 0,
        liveTotalLimitNotified: false,
        addonStorageBytes: 0,        // Add-ons reset at period boundary
        addonLiveMinutesPool: 0,     // Add-ons reset at period boundary
        addonLiveSecondsPool: 0,
        queuedPlan: undefined,
        startAt,
        expireAt,
        graceEndsAt,
        txnId,
        idempotencyKey,
        region,
        isTrial: false,
        paymentProvider,
        providerRef: providerOrderId || providerPaymentId || providerPurchaseToken,
        autoRenew: false,
        lastPaymentSyncAt: now,
        lastExpireWarnNotificationAt: undefined,
        lastStorageWarnNotificationAt: undefined } },
    { upsert: true, new: true }
  );

  if (!updatedSub) throw new Error('Failed to save active subscription');

  // Reset live usage on fresh plan activation/renewal so previous plan/trial usage starts fresh
  await LiveUsage.deleteMany({ parentUserId }).catch(() => {});

  if (allowStorageTrim && newAllowedStorage < currentUsedBytes) {
    await StorageDeleteService.trimOldestExcessStorage(parentUserId, newAllowedStorage).catch(() => {});
  }

  let order: IOrder | null = null;
  if (existingOrderId) {
    order = await Order.findByIdAndUpdate(
      existingOrderId,
      {
        $set: {
          status: 'completed',
          paymentStatus: 'paid',
          planStatus: 'active',
          paymentProvider,
          providerOrderId,
          providerPaymentId,
          providerPurchaseToken,
          autoRenew: false,
          activatedAt: now,
          validityStart: startAt,
          validityEnd: expireAt,
          ...computeGstFields(price) },
        $unset: { failedAt: 1, failureReason: 1 } },
      { new: true }
    );
  }

  if (!order) {
    order = await Order.create({
      parentUserId,
      type: 'plan',
      planId: plan.planId,
      planLabel: plan.name,
      amount: price,
      currency,
      activatedAt: now,
      validityStart: startAt,
      validityEnd: expireAt,
      txnId,
      status: 'completed',
      paymentStatus: 'paid',
      planStatus: 'active',
      paymentProvider,
      providerOrderId,
      providerPaymentId,
      providerPurchaseToken,
      autoRenew: false,
      metadata: { region } });
  }

  // Dual-path RESUME signal to child devices
  await sendResumeSignal(parentUserId, expireAt, graceEndsAt);

  const immediateAddonsList: Array<{ label: string; amount: number; kind?: string }> = [];
  if (params.queuedStorageAddon) {
    immediateAddonsList.push({
      label: String(params.queuedStorageAddon.name || 'Storage Add-on'),
      amount: Number(params.queuedStorageAddon.price || 0),
      kind: 'storage_addon',
    });
  }
  if (params.queuedLiveAddon) {
    immediateAddonsList.push({
      label: String(params.queuedLiveAddon.name || 'Live Min Add-on'),
      amount: Number(params.queuedLiveAddon.price || 0),
      kind: 'live_addon',
    });
  }
  const immediateTotalPrice =
    Math.round(
      (price +
        Number(params.queuedStorageAddon?.price || 0) +
        Number(params.queuedLiveAddon?.price || 0)) *
        100
    ) / 100;

  if (!skipNotification) {
    sendPlanPurchaseNotification({
      parentUserId,
      kind: 'active',
      planName: plan.name,
      priceFormatted: `${currency}${immediateTotalPrice}`,
      activeDate: startAt,
      expiryDate: expireAt,
      currency,
      baseAmount: price,
      addons: immediateAddonsList,
    }).catch(() => {});
  }

  return { subscription: updatedSub, order, isQueued: false };
}
