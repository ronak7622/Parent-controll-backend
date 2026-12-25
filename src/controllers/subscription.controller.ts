import { hashId } from '../utils/privacy';
import { normalizeEmail } from '../utils/normalizeEmail';
import { isDisposableEmail } from '../utils/disposableEmail';
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { Plan } from '../models/Plan';
import { AddonPlan } from '../models/AddonPlan';
import { Subscription } from '../models/Subscription';
import { TrialLedger } from '../models/TrialLedger';
import { StorageUsage } from '../models/StorageUsage';
import { LiveUsage } from '../models/LiveUsage';
import { User } from '../models/User';
import { runPricingMigration } from '../scripts/migratePricingToWebAndApp';
import { deleteFirebaseUser, deleteFirebaseUserByEmail, ensureFirebaseAdminInitialized, verifyFirebaseToken } from '../services/firebaseAuth.service';
import { getCloudflareTurnIceServers } from '../services/cloudflareTurn.service';
import { Device } from '../models/Device';
import { Order } from '../models/Order';
import { AppLimit } from '../models/AppLimit';
import { AppBlockRule } from '../models/AppBlockRule';
import { Contact } from '../models/Contact';
import { ScheduleConfig } from '../models/ScheduleConfig';
import { DeletedRecording } from '../models/DeletedRecording';
import { ConfigService, SERVER_ONLY_CONFIG_KEYS } from '../services/ConfigService';
import { StorageAccountingService } from '../services/StorageAccountingService';
import { StorageDeleteService } from '../services/StorageDeleteService';
import { LiveUsageService } from '../services/LiveUsageService';
import { sendFcmDataCommand } from '../services/fcm.service';
import { getSignalingIo } from '../signaling/webrtc.signaling';
import { cacheService } from '../services/cache.service';
import { toMs, DurationUnit } from '../utils/duration';
import { resolveBillingRegion } from '../utils/geoRegion';
import { activateQueuedPlanTransition, resolvePlanLocalizedFields, sendPlanPurchaseNotification, sendResumeSignal } from '../services/entitlement.service';
// plansI18n imported ONLY for seeding/migration – NOT used in request response path
import { PLAN_NAMES_I18N, ADDON_NAMES_I18N, localizeFeatureItem } from '../config/plansI18n';
import { SUPPORTED_LANG_CODES, normalizeLangCode } from '../utils/lang';
import { config } from '../config/env';
import jwt from 'jsonwebtoken';

let plansSeedInitialized = false;
let plansSeedPromise: Promise<void> | null = null;

/**
 * Permanently records a parent user, phone number, and/or device ID into TrialLedger
 * so that a Free Trial can never be offered or claimed again once any plan or trial is consumed.
 */
export async function recordTrialOrPlanUsage(parentUserId?: string, phoneInput?: string, deviceIdInput?: string, emailInput?: string) {
  try {
    let phoneNumber = (phoneInput || '').trim();
    let rawEmail = (emailInput || '').trim().toLowerCase();
    let normEmail = rawEmail ? normalizeEmail(rawEmail) : '';

    if ((!phoneNumber || !normEmail) && parentUserId && mongoose.isValidObjectId(parentUserId)) {
      const u = await User.findById(parentUserId).lean();
      if (!phoneNumber && u?.phoneNumber) {
        phoneNumber = u.phoneNumber.trim();
      }
      if (!rawEmail && u?.email) {
        rawEmail = u.email.trim().toLowerCase();
        normEmail = normalizeEmail(rawEmail);
      }
    }

    if (phoneNumber || parentUserId || deviceIdInput || normEmail || rawEmail) {
      await TrialLedger.findOneAndUpdate(
        {
          $or: [
            ...(normEmail ? [{ normalizedEmail: normEmail }] : []),
            ...(rawEmail ? [{ email: rawEmail }] : []),
            ...(phoneNumber ? [{ phoneNumber }] : []),
            ...(deviceIdInput ? [{ deviceId: deviceIdInput }] : []),
            ...(parentUserId ? [{ parentUserId }] : []),
          ],
        },
        {
          ...(parentUserId ? { parentUserId } : {}),
          ...(phoneNumber ? { phoneNumber } : {}),
          ...(rawEmail ? { email: rawEmail } : {}),
          ...(normEmail ? { normalizedEmail: normEmail } : {}),
          ...(deviceIdInput ? { deviceId: deviceIdInput } : {}),
          usedAt: new Date(),
        },
        { upsert: true, new: true }
      );
    }
  } catch (err) {
    console.warn('[TrialLedger] Warning recording trial or plan usage:', err);
  }
}

export const getOptionsConfig = async (req: Request, res: Response) => {
  try {
    const langQuery = Array.isArray(req.query.lang) ? req.query.lang[0] : req.query.lang;
    const rawLang = langQuery || req.headers['accept-language'] || (req as any).user?.languageCode || 'en';
    const lang = normalizeLangCode(rawLang);
    const platformRaw = (req.query.platform || req.headers['x-platform'] || '').toString().toLowerCase().trim();
    const resolvedPlatform: 'app' | 'web' = platformRaw === 'web' ? 'web' : 'app';
    const rawOptions = await ConfigService.getLocalizedOptions(lang, resolvedPlatform);
    const options: Record<string, any> = { ...rawOptions };
    for (const key of SERVER_ONLY_CONFIG_KEYS) {
      delete options[key];
    }
    // Security: Only attach paid Cloudflare TURN relay credentials for authenticated parent/device requests.
    // Unauthenticated callers still receive all public config options and STUN servers.
    let isAuthorizedForTurn = Boolean((req as any).user?.userId || (req as any).deviceId);
    if (!isAuthorizedForTurn) {
      const authHeader = String(req.headers.authorization || '');
      if (authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice(7).trim();
        try {
          const decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as any;
          if (decoded?.userId || (decoded?.kind === 'device' && decoded?.deviceId)) {
            isAuthorizedForTurn = true;
          }
        } catch {
          isAuthorizedForTurn = false;
        }
      }
    }
    if (isAuthorizedForTurn) {
      try {
        const turn = await getCloudflareTurnIceServers();
        if (turn.length > 0) {
          const stun = (options.iceServers || []).filter((s: any) => String(s.urls).startsWith('stun:'));
          options.iceServers = [...stun, ...turn];
        }
      } catch (_) {}
    } else if (Array.isArray(options.iceServers)) {
      options.iceServers = options.iceServers.filter((s: any) => String(s.urls || '').startsWith('stun:'));
    }
    return res.json({ success: true, options });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message });
  }
};

export const getPlans = async (req: Request, res: Response) => {
  try {
    const options = await ConfigService.getMergedOptions();
    const regionTierMap = options.regionTierMap || {};
    const { resolvedRegion, countryCode } = resolveBillingRegion(req, regionTierMap);

    const countryListsByRegion = {
      IN_INR: ['IN'],
      OTHER_USD: ['GLOBAL'],
    };

    const platformQuery = (req.query.platform || req.headers['x-platform'] || '').toString().toLowerCase().trim();
    const isApp = platformQuery === 'app' || platformQuery === 'android' || platformQuery === 'ios';
    const resolvedPlatform: 'web' | 'app' = isApp ? 'app' : 'web';

    // Single-flight migration & default plan/addon seeding check (runs at most once per process)
    if (!plansSeedInitialized) {
      if (!plansSeedPromise) {
        plansSeedPromise = (async () => {
          const unmigratedPlan = await Plan.findOne({ webPriceByRegion: { $exists: false } }).lean();
          if (unmigratedPlan) {
            await runPricingMigration().catch((e) => console.warn('[PricingMigration] Lazy migration error:', e));
          }
          const trialPlanExists = await Plan.findOne({ planId: 'plan_1_day_trial' }).lean();
          if (!trialPlanExists || (trialPlanExists as any).planDurationValueInMinute === undefined) {
            const LANGS = SUPPORTED_LANG_CODES;
      const makeFeatures = (deviceText: string, storageText: string) => [
        'No ads',
        deviceText,
        'Live screen mirro',
        'Live video camera',
        'Live Audio',
        'Screenshot schedule and capture silent screenshot',
        'Youtube history and Control',
        'Browser history and control',
        'Live location trakcer',
        'Location history',
        'Driving detection',
        'Call history',
        'contact management',
        'auto call recording',
        'sms message history',
        'App uses and screen time',
        'App mangement block schedule and uses time limit',
        'wifi logger',
        'internet logger',
        'keyword trackker and key logger',
        'all apps Notifications',
        'Remotly rec video audio and screen recording',
        storageText,
      ];

      // Build per-language nameI18n and featuresI18n maps for seeding
      const buildI18n = (planId: string, enFeatures: string[]) => ({
        nameI18n: Object.fromEntries(LANGS.map(l => [l, PLAN_NAMES_I18N[planId]?.[l] || ''])),
        featuresI18n: Object.fromEntries(LANGS.map(l => [
          l,
          enFeatures.map(f => l === 'en' ? f : localizeFeatureItem(f, l)),
        ])),
      });

      const trialFeatures = makeFeatures('1 device connect', '100 mb storage');
      const paidFeatures = makeFeatures('Unlimited device connect', '20 gb storage');

      const defaultPlans = [
        {
          planId: 'plan_1_day_trial',
          name: '1 Day Free Trial',
          type: 'trial',
          webPriceByRegion: { IN_INR: 0, OTHER_USD: 0 },
          appPriceByRegion: { IN_INR: 0, OTHER_USD: 0 },
          discountCompareToApp: 0,
          storageBytes: 104857600, // 100 MB
          planDurationValueInMinute: 1440,
          planDurationUnit: 'minutes',
          graceTimeInMinute: 4320,
          planPriceDiscountPercen: 0,
          liveLimitTotalInMinute: 10,
          liveLimitPerDayInMinutes: 10,
          deviceLimit: 1,
          features: trialFeatures,
          ...buildI18n('plan_1_day_trial', trialFeatures),
          isActive: true,
          isRecommended: false,
          sortOrder: 0,
          isAllowSocialAppChatHistory: false,
        },
        {
          planId: 'plan_1_month',
          name: '1 Month Plan',
          type: 'monthly',
          webPriceByRegion: { IN_INR: 1000, OTHER_USD: 24.99 },
          appPriceByRegion: { IN_INR: 1000, OTHER_USD: 24.99 },
          discountCompareToApp: 15,
          storageBytes: 21474836480, // 20 GB
          planDurationValueInMinute: 43200,
          planDurationUnit: 'minutes',
          graceTimeInMinute: 4320,
          planPriceDiscountPercen: 0,
          liveLimitTotalInMinute: 1800,
          liveLimitPerDayInMinutes: 60,
          deviceLimit: 1000, // Unlimited
          features: paidFeatures,
          ...buildI18n('plan_1_month', paidFeatures),
          isActive: true,
          sortOrder: 1,
          isAllowSocialAppChatHistory: true,
        },
        {
          planId: 'plan_6_months',
          name: '6 Months Plan',
          type: '6_months',
          webPriceByRegion: { IN_INR: 2500, OTHER_USD: 59.99 },
          appPriceByRegion: { IN_INR: 2500, OTHER_USD: 59.99 },
          discountCompareToApp: 15,
          storageBytes: 21474836480, // 20 GB
          planDurationValueInMinute: 259200,
          planDurationUnit: 'minutes',
          graceTimeInMinute: 4320,
          planPriceDiscountPercen: 15,
          liveLimitTotalInMinute: 10800,
          liveLimitPerDayInMinutes: 60,
          deviceLimit: 1000, // Unlimited
          features: paidFeatures,
          ...buildI18n('plan_6_months', paidFeatures),
          isActive: true,
          isRecommended: false,
          isDefaultSelection: true,
          sortOrder: 2,
          isAllowSocialAppChatHistory: true,
        },
        {
          planId: 'plan_1_year',
          name: '1 Year Plan',
          type: 'yearly',
          webPriceByRegion: { IN_INR: 2000, OTHER_USD: 49.99 },
          appPriceByRegion: { IN_INR: 2000, OTHER_USD: 49.99 },
          discountCompareToApp: 15,
          storageBytes: 21474836480, // 20 GB
          planDurationValueInMinute: 525600,
          planDurationUnit: 'minutes',
          graceTimeInMinute: 4320,
          planPriceDiscountPercen: 35,
          liveLimitTotalInMinute: 21900,
          liveLimitPerDayInMinutes: 60,
          deviceLimit: 1000, // Unlimited
          features: paidFeatures,
          ...buildI18n('plan_1_year', paidFeatures),
          isActive: true,
          isRecommended: true,
          sortOrder: 3,
          isAllowSocialAppChatHistory: true,
        },
        {
          planId: 'plan_3_days_test',
          name: '3 Days QA Test Plan',
          type: 'test',
          webPriceByRegion: { IN_INR: 5, OTHER_USD: 0.99 },
          appPriceByRegion: { IN_INR: 5, OTHER_USD: 0.99 },
          discountCompareToApp: 0,
          storageBytes: 10737418240, // 10 GB
          planDurationValueInMinute: 4320, // 3 days (3 * 1440 min)
          planDurationUnit: 'minutes',
          graceTimeInMinute: 1440, // 1 day grace
          planPriceDiscountPercen: 0,
          liveLimitTotalInMinute: 180, // 3 hours total
          liveLimitPerDayInMinutes: 60,
          deviceLimit: 5,
          features: makeFeatures('5 devices connect', '10 gb storage'),
          ...buildI18n('plan_3_days_test', makeFeatures('5 devices connect', '10 gb storage')),
          isActive: true,
          isTestPlan: true, // Only visible to whitelisted tester emails
          isRecommended: false,
          sortOrder: 99,
          isAllowSocialAppChatHistory: true,
        },
      ];

      for (const p of defaultPlans) {
        await Plan.findOneAndUpdate({ planId: p.planId }, { $set: p, $unset: { dayLimit: 1, liveSessionMaxMin: 1 } }, { upsert: true, new: true });
      }
    }

    const addonCount = await AddonPlan.countDocuments();
    if (addonCount === 0) {
      await AddonPlan.create([
        {
          addonId: 'addon_5gb',
          name: '+5 GB Storage Booster',
          type: 'storage',
          webPriceByRegion: { IN_INR: 99, OTHER_USD: 2.99 },
          appPriceByRegion: { IN_INR: 99, OTHER_USD: 2.99 },
          discountCompareToApp: 0,
          storageBytes: 5368709120,
          liveMinutes: 0,
          isActive: true,
        },
        {
          addonId: 'addon_20gb',
          name: '+20 GB Storage Booster',
          type: 'storage',
          webPriceByRegion: { IN_INR: 299, OTHER_USD: 7.99 },
          appPriceByRegion: { IN_INR: 299, OTHER_USD: 7.99 },
          discountCompareToApp: 0,
          storageBytes: 21474836480,
          liveMinutes: 0,
          isActive: true,
        },
        {
          addonId: 'addon_50gb',
          name: '+50 GB Storage Booster',
          type: 'storage',
          webPriceByRegion: { IN_INR: 599, OTHER_USD: 14.99 },
          appPriceByRegion: { IN_INR: 599, OTHER_USD: 14.99 },
          discountCompareToApp: 0,
          storageBytes: 53687091200,
          liveMinutes: 0,
          isActive: true,
        },
        {
          addonId: 'addon_live_60m',
          name: '+1 Hour Live Feature Booster',
          type: 'live_minutes',
          webPriceByRegion: { IN_INR: 49, OTHER_USD: 1.99 },
          appPriceByRegion: { IN_INR: 49, OTHER_USD: 1.99 },
          discountCompareToApp: 0,
          storageBytes: 0,
          liveMinutes: 60,
          isActive: true,
        },
        {
          addonId: 'addon_live_120m',
          name: '+2 Hours Live Feature Booster',
          type: 'live_minutes',
          webPriceByRegion: { IN_INR: 89, OTHER_USD: 3.49 },
          appPriceByRegion: { IN_INR: 89, OTHER_USD: 3.49 },
          discountCompareToApp: 0,
          storageBytes: 0,
          liveMinutes: 120,
          isActive: true,
        },
        {
          addonId: 'addon_live_300m',
          name: '+5 Hours Live Feature Booster',
          type: 'live_minutes',
          webPriceByRegion: { IN_INR: 199, OTHER_USD: 7.99 },
          appPriceByRegion: { IN_INR: 199, OTHER_USD: 7.99 },
          discountCompareToApp: 0,
          storageBytes: 0,
          liveMinutes: 300,
          isActive: true,
        },
      ]);
    }
          plansSeedInitialized = true;
        })().finally(() => {
          plansSeedPromise = null;
        });
      }
      await plansSeedPromise;
    }

    const plans = await Plan.find({ isActive: true }).sort({ sortOrder: 1 }).lean();
    const addons = await AddonPlan.find({ isActive: true }).lean();

    // Only trust verified authenticated identity (req.user); never unauthenticated query/body
    const authUser = (req as any).user;
    const rawDeviceId = authUser
      ? (authUser.deviceId || req.headers['x-device-id'] || req.headers['device-id'] || req.headers['x-device-uuid'] || '')
      : '';
    const deviceId = (typeof rawDeviceId === 'string' ? rawDeviceId : Array.isArray(rawDeviceId) ? rawDeviceId[0] : '').trim();

    let phone = String(authUser?.phoneNumber || authUser?.phone || '').trim();
    let email = String(authUser?.email || '').trim().toLowerCase();
    const parentUserId = authUser?.userId || authUser?.id || authUser?._id;

    if ((!phone || !email) && parentUserId && mongoose.isValidObjectId(parentUserId)) {
      const u = await User.findById(parentUserId).lean();
      if (!phone && u?.phoneNumber) {
        phone = u.phoneNumber.trim();
      }
      if (!email && u?.email) {
        email = u.email.trim().toLowerCase();
      }
    }

    const normEmail = email ? normalizeEmail(email) : '';

    let trialUsed = false;
    if (parentUserId || phone || deviceId || normEmail || email) {
      const existingLedger = await TrialLedger.findOne({
        $or: [
          ...(normEmail ? [{ normalizedEmail: normEmail }] : []),
          ...(email ? [{ email }] : []),
          ...(phone ? [{ phoneNumber: phone }] : []),
          ...(deviceId ? [{ deviceId }] : []),
          ...(parentUserId ? [{ parentUserId }] : []),
        ],
      });
      if (existingLedger) {
        trialUsed = true;
      }
    }

    // If not found in ledger yet, but parent already has or had a subscription or order,
    // mark trial as used (read-only: never write to TrialLedger from GET /api/plans):
    if (!trialUsed) {
      const parentUserIdsToCheck: string[] = [];
      if (parentUserId) parentUserIdsToCheck.push(parentUserId);
      if (email) {
        const matchingUsers = await User.find({ email }).select('_id').lean();
        matchingUsers.forEach(mu => parentUserIdsToCheck.push(mu._id.toString()));
      }
      if (parentUserIdsToCheck.length > 0) {
        const [existingSub, existingOrder] = await Promise.all([
          Subscription.findOne({ parentUserId: { $in: parentUserIdsToCheck } }).lean(),
          Order.findOne({
            parentUserId: { $in: parentUserIdsToCheck },
            status: { $in: ['completed', 'paid', 'success', 'queued'] },
          }).lean(),
        ]);
        if (existingSub || existingOrder) {
          trialUsed = true;
        }
      }
    }

    const testPlanEmails = Array.isArray((options as any).testPlanEmails)
      ? (options as any).testPlanEmails.map((e: any) => String(e || '').trim().toLowerCase()).filter(Boolean)
      : [];
    const canSeeTest = Boolean(
      (email && testPlanEmails.includes(email)) ||
      (normEmail && testPlanEmails.includes(normEmail))
    );
    const isTestPlanItem = (p: any) =>
      Boolean(p?.isTestPlan) ||
      String(p?.type || '').toLowerCase() === 'test' ||
      String(p?.planId || '').toLowerCase().includes('test');

    const visiblePlans = plans.filter((p) => {
      if (isTestPlanItem(p)) {
        return canSeeTest;
      }
      if (p.type === 'trial') {
        return !trialUsed;
      }
      return true;
    });

    // Compute monthly vs yearly savings dynamically from the plan data
    const monthlyPlan = visiblePlans.find((p) => p.type === 'monthly' && p.isRecommended) || visiblePlans.find((p) => p.type === 'monthly');
    const yearlyPlan = visiblePlans.find((p) => p.type === 'yearly');

    let dynamicSavePercent = 35; // fallback
    if (monthlyPlan && yearlyPlan) {
      const mPriceSource = resolvedPlatform === 'web'
        ? ((monthlyPlan as any).webPriceByRegion || (monthlyPlan as any).priceByRegion || {})
        : ((monthlyPlan as any).appPriceByRegion || (monthlyPlan as any).priceByRegion || {});
      const yPriceSource = resolvedPlatform === 'web'
        ? ((yearlyPlan as any).webPriceByRegion || (yearlyPlan as any).priceByRegion || {})
        : ((yearlyPlan as any).appPriceByRegion || (yearlyPlan as any).priceByRegion || {});
      const mPrice = resolvedRegion === 'IN_INR' ? (mPriceSource.IN_INR ?? 299) : (mPriceSource.OTHER_USD ?? mPriceSource.HIGH_USD ?? 9.99);
      const yPrice = resolvedRegion === 'IN_INR' ? (yPriceSource.IN_INR ?? 2000) : (yPriceSource.OTHER_USD ?? yPriceSource.HIGH_USD ?? 49.99);
      const annualizedMonthly = mPrice * 12;
      if (annualizedMonthly > 0 && yPrice < annualizedMonthly) {
        dynamicSavePercent = Math.round(((annualizedMonthly - yPrice) / annualizedMonthly) * 100);
      }
    }

    const langQuery = Array.isArray(req.query.lang) ? req.query.lang[0] : req.query.lang;
    const rawLang = langQuery || req.headers['accept-language'] || (req as any).user?.languageCode || 'en';
    const cleanLang = normalizeLangCode(rawLang);

    const formattedPlans = visiblePlans.map((p: any) => {
      const priceSource = resolvedPlatform === 'web'
        ? (p.webPriceByRegion || p.priceByRegion || {})
        : (p.appPriceByRegion || p.priceByRegion || {});
      const price = resolvedRegion === 'IN_INR'
        ? (priceSource.IN_INR ?? 299)
        : (priceSource.OTHER_USD ?? priceSource.HIGH_USD ?? 9.99);
      const currency = resolvedRegion === 'IN_INR' ? '₹' : '$';
      const durationMinutes = p.planDurationValueInMinute || (p.dayLimit ? p.dayLimit * 1440 : (p.type === 'yearly' ? 525600 : (p.type === '6_months' || p.type === 'half_yearly' ? 259200 : 43200)));
      const days = Math.round(durationMinutes / 1440);
      // Read localized name and features directly from DB fields (DB is the source of truth)
      const localizedName = (p.nameI18n as any)?.[cleanLang] || p.name;
      const extractTitle = (item: any): string =>
        typeof item === 'string' ? item.trim() : String(item?.title || item?.text || item?.label || item?.name || '').trim();
      const extractImageUrl = (item: any): string | null =>
        typeof item === 'object' && item !== null ? (item.imageUrl || item.iconUrl || item.image || null) : null;
      const baseFeaturesRaw: any[] = Array.isArray(p.features) ? p.features : [];
      const rawLocalizedFeatures: any[] = Array.isArray((p.featuresI18n as any)?.[cleanLang])
        ? (p.featuresI18n as any)[cleanLang]
        : baseFeaturesRaw;
      const localizedFeatures: string[] = rawLocalizedFeatures.map(extractTitle).filter(Boolean);
      const mapFeatureList = (rawList: any[], fallbackRaw: any[]) =>
        rawList
          .map((item: any, idx: number) => {
            const title = extractTitle(item);
            if (!title) return null;
            const imageUrl = extractImageUrl(item) ?? extractImageUrl(fallbackRaw[idx]);
            return { title, imageUrl };
          })
          .filter(Boolean);

      const featureItems = mapFeatureList(rawLocalizedFeatures, baseFeaturesRaw);
      const baseAllRaw: any[] = Array.isArray((p as any).allFeatures) ? (p as any).allFeatures : [];
      const rawLocalizedAll: any[] = Array.isArray((p as any).allFeaturesI18n?.[cleanLang])
        ? (p as any).allFeaturesI18n[cleanLang]
        : baseAllRaw;
      const allFeatureItems = rawLocalizedAll.length > 0
        ? mapFeatureList(rawLocalizedAll, baseAllRaw)
        : featureItems;
      
      // Calculate effective monthly price dynamically based on actual plan duration
      let months = days / 30;
      if (months < 1) months = 1;
      const perMonthPrice = months > 1 ? Math.round((price / months) * 100) / 100 : price;
      
      const storageGB = Math.round(p.storageBytes / (1024 * 1024 * 1024));
      const isUnlimitedDevices = (p.deviceLimit || 0) >= 1000;
      const livePerDay = p.liveLimitPerDayInMinutes || p.liveLimitPerDay || 60;
      const liveTotal = p.liveLimitTotalInMinute || p.liveMinutesTotal || (livePerDay * days);
      const discountPercen = p.planPriceDiscountPercen !== undefined ? p.planPriceDiscountPercen : (p.type === 'yearly' ? dynamicSavePercent : 0);

      const formattedPrice = Math.round(Number(price || 0) * 100) / 100;
      let billingCycleText = 'Billed monthly';
      if (p.type === 'yearly' || days >= 365) {
        billingCycleText = `Billed annually ${currency}${formattedPrice}`;
      } else if (p.type === '6_months' || p.type === 'half_yearly' || days >= 180) {
        billingCycleText = `Billed semi-annually ${currency}${formattedPrice}`;
      } else if (p.type === '3_months' || p.type === 'quarterly' || days >= 90) {
        billingCycleText = `Billed quarterly ${currency}${formattedPrice}`;
      } else if (days !== 30) {
        billingCycleText = `Billed every ${days} days (${currency}${formattedPrice})`;
      }

      const normalizedFeaturesI18n: Record<string, string[]> = {};
      if (p.featuresI18n && typeof p.featuresI18n === 'object') {
        for (const [k, arr] of Object.entries(p.featuresI18n)) {
          if (Array.isArray(arr)) {
            normalizedFeaturesI18n[k] = arr.map(extractTitle).filter(Boolean);
          }
        }
      }

      return {
        ...p,
        name: localizedName,
        features: localizedFeatures,
        featuresList: localizedFeatures,
        featuresI18n: normalizedFeaturesI18n,
        featureItems,
        allFeatureItems,
        resolvedPrice: price,
        currency,
        perMonthPrice,
        storageGB,
        planDurationValueInMinute: durationMinutes,
        planDurationUnit: p.planDurationUnit || 'minutes',
        graceTimeInMinute: p.graceTimeInMinute || 4320,
        planPriceDiscountPercen: discountPercen,
        liveLimitTotalInMinute: liveTotal,
        liveLimitPerDayInMinutes: livePerDay,
        liveSessionMaxMin: options.liveSessionMaxMin || 5,
        liveLimitPerDay: livePerDay,
        liveMinutesTotal: liveTotal,
        deviceLimit: p.deviceLimit,
        deviceLimitText: isUnlimitedDevices ? 'Unlimited' : `${p.deviceLimit} Connected Device${p.deviceLimit > 1 ? 's' : ''}`,
        liveMinutesText: `${livePerDay} Mins Daily Live`,
        dayLimit: days,
        isDefaultSelection: Boolean(p.isDefaultSelection),
        region: resolvedRegion,
        billingCycleText,
        dynamicSavePercent: discountPercen,
        webPriceByRegion: p.webPriceByRegion,
        appPriceByRegion: p.appPriceByRegion,
        discountCompareToApp: typeof p.discountCompareToApp === 'number' ? p.discountCompareToApp : 0,
      };
    });

    const visibleAddons = addons
      .filter((a: any) => {
        const isTest = Boolean(a?.isTestPlan) || String(a?.addonId || '').toLowerCase().includes('test');
        return isTest ? canSeeTest : true;
      })
      .sort((a: any, b: any) => {
        const ta = Boolean(a?.isTestPlan) ? 0 : 1;
        const tb = Boolean(b?.isTestPlan) ? 0 : 1;
        if (ta !== tb) return ta - tb;
        return (a?.sortOrder ?? 99) - (b?.sortOrder ?? 99);
      });

    const formattedAddons = visibleAddons.map((a: any) => {
      const priceSource = resolvedPlatform === 'web'
        ? (a.webPriceByRegion || a.priceByRegion || {})
        : (a.appPriceByRegion || a.priceByRegion || {});
      const price = resolvedRegion === 'IN_INR'
        ? (priceSource.IN_INR ?? 99)
        : (priceSource.OTHER_USD ?? priceSource.HIGH_USD ?? 3.99);
      const currency = resolvedRegion === 'IN_INR' ? '₹' : '$';
      const storageGB = a.storageBytes ? Math.round(a.storageBytes / (1024 * 1024 * 1024)) : 0;
      // Read localized addon name from DB field; fall back to static dict then base name
      const localizedAddonName = (a as any).nameI18n?.[cleanLang] || ADDON_NAMES_I18N[a.addonId]?.[cleanLang] || a.name;
      return {
        ...a,
        name: localizedAddonName,
        resolvedPrice: price,
        currency,
        storageGB,
        planPriceDiscountPercen: typeof a.planPriceDiscountPercen === 'number' ? a.planPriceDiscountPercen : 0,
        isTestPlan: Boolean(a.isTestPlan),
        isRecommended: Boolean(a.isRecommended),
        sortOrder: typeof a.sortOrder === 'number' ? a.sortOrder : 99,
        region: resolvedRegion,
        webPriceByRegion: a.webPriceByRegion,
        appPriceByRegion: a.appPriceByRegion,
        discountCompareToApp: typeof a.discountCompareToApp === 'number' ? a.discountCompareToApp : 0,
      };
    });

    const storageAddons = formattedAddons.filter((a) => a.type === 'storage' || !a.type);
    const liveMinutesAddons = formattedAddons.filter((a) => a.type === 'live_minutes');

    const trialOptions = options.trialPlanConfig || {
      name: '1-Day Free Trial',
      durationUnit: 'days',
      durationValue: 1,
      storageBytes: 104857600,
      liveMinutes: 10,
      deviceLimit: 1,
      features: [
        'No ads',
        '1 Connected device',
        'Live screen mirro',
        'Live video camera',
        'Live Audio',
        'Screenshot schedule and capture silent screenshot',
        'Youtube history and Control',
        'Browser history and control',
        'Live location trakcer',
        'Location history',
        'Driving detection',
        'Call history',
        'contact management',
        'auto call recording',
        'sms message history',
        'App uses and screen time',
        'App mangement block schedule and uses time limit',
        'wifi logger',
        'internet logger',
        'keyword trackker and key logger',
        'all apps Notifications',
        'Remotly rec video audio and screen recording',
        '100 MB storage',
      ],
    };

    const durationUnit = trialOptions.durationUnit || 'days';
    const durationValue = trialOptions.durationValue ?? 1;
    const durationText = durationUnit === 'hours'
      ? `${durationValue} Hour${durationValue > 1 ? 's' : ''}`
      : `${durationValue} Day${durationValue > 1 ? 's' : ''}`;

    const storageBytesVal = trialOptions.storageBytes || 104857600;
    const storageMBVal = Math.round(storageBytesVal / (1024 * 1024));
    const storageDisplay = storageMBVal >= 1024
        ? `${Math.round(storageMBVal / 1024)} GB`
        : `${storageMBVal} MB`;
    const deviceLimit = trialOptions.deviceLimit ?? 1;
    const isTrialUnlimited = deviceLimit >= 1000;
    const liveMinutes = trialOptions.liveMinutes ?? 10;

    // Prefer per-language features from trial plan's DB featuresI18n field
    const trialDbPlan = visiblePlans.find((p: any) => p.type === 'trial') as any;
    const trialFeaturesRaw: string[] = trialOptions.features || [
      'No ads',
      '1 Connected device',
      'Live screen mirro',
      'Live video camera',
      'Live Audio',
      'Screenshot schedule and capture silent screenshot',
      'Youtube history and Control',
      'Browser history and control',
      'Live location trakcer',
      'Location history',
      'Driving detection',
      'Call history',
      'contact management',
      'auto call recording',
      'sms message history',
      'App uses and screen time',
      'App mangement block schedule and uses time limit',
      'wifi logger',
      'internet logger',
      'keyword trackker and key logger',
      'all apps Notifications',
      'Remotly rec video audio and screen recording',
      '100 MB storage',
    ];
    // Use DB featuresI18n if available (DB-driven), otherwise fall back to localizeFeatureItem
    const trialFeatures: string[] = trialDbPlan?.featuresI18n?.[cleanLang] ||
      trialFeaturesRaw.map((f: string) => localizeFeatureItem(f, cleanLang));

    const trialConfig = {
      // Prefer DB nameI18n, then static dict, then base name
      name: trialDbPlan?.nameI18n?.[cleanLang] || PLAN_NAMES_I18N['plan_1_day_trial']?.[cleanLang] || trialOptions.name || `${durationText} Free Trial`,
      durationUnit,
      durationValue,
      durationText,
      dayLimit: durationUnit === 'hours' ? Math.ceil(durationValue / 24) : durationValue,
      storageBytes: storageBytesVal,
      storageMB: storageMBVal,
      storageGB: Math.round(storageBytesVal / (1024 * 1024 * 1024)),
      storageText: `${storageDisplay} Trial Storage`,
      liveMinutes,
      liveLimitPerDay: liveMinutes,
      deviceLimit,
      deviceLimitText: isTrialUnlimited ? 'Unlimited' : `${deviceLimit} Connected Device${deviceLimit > 1 ? 's' : ''}`,
      liveMinutesText: `${liveMinutes} Mins Daily Live`,
      planType: 'trial',
      features: trialFeatures,
    };

    let hasQueuedPlan = false;
    let queuedPlan: any = null;
    let activePlanExpireAt: string | null = null;
    if (parentUserId) {
      const parentSub = await Subscription.findOne({ parentUserId }).lean();
      if (parentSub && (parentSub as any).queuedPlan && (parentSub as any).queuedPlan.planSnapshot) {
        hasQueuedPlan = true;
        queuedPlan = (parentSub as any).queuedPlan;
        activePlanExpireAt = parentSub.expireAt ? parentSub.expireAt.toISOString() : null;
      }
    }

    return res.json({
      success: true,
      region: resolvedRegion,
      platform: resolvedPlatform,
      detectedCountry: countryCode,
      countryListsByRegion,
      dynamicSavePercent,
      plans: formattedPlans,
      addons: formattedAddons,
      storageAddons,
      liveMinutesAddons,
      trialUsed,
      trialEligible: !trialUsed,
      trialConfig: trialUsed ? null : trialConfig,
      hasQueuedPlan,
      queuedPlan,
      activePlanExpireAt,
      gstEnabled: options.gstEnabled === true,
      gstRatePercent: Number(options.gstRatePercent) || 18,
      gstin: options.gstin || '',
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message });
  }
};

export const subscribe = async (_req: Request, res: Response) => {
  return res.status(410).json({
    success: false,
    code: 'ENDPOINT_DEPRECATED',
    message: 'Direct unverified subscription is no longer permitted. Please use /payment/razorpay/* (web) or /payment/google/* (app).',
  });
};

export const activateTrial = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const user = await User.findById(parentUserId).lean();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    // REQUIRE EMAIL VERIFICATION for password accounts before granting trial
    if (user.primaryProvider === 'password' && !user.emailVerified) {
      return res.status(403).json({
        success: false,
        code: 'EMAIL_VERIFICATION_REQUIRED',
        message: 'Please verify your email address via the link sent to your inbox before activating the free trial.',
      });
    }

    // Use only verified authenticated DB identity for TrialLedger (never trust req.body email/phoneNumber)
    const phoneInput = user?.phoneNumber || (req as any).user?.phoneNumber || '';
    const phoneNumber = (phoneInput || '').trim();
    const emailInput = user?.email || (req as any).user?.email || '';
    const email = (emailInput || '').trim().toLowerCase();
    const normEmail = email ? normalizeEmail(email) : '';
    const rawDevId = req.headers['x-device-id'] || req.headers['device-id'] || req.headers['x-device-uuid'] || req.body?.deviceId || '';
    const deviceId = (typeof rawDevId === 'string' ? rawDevId : Array.isArray(rawDevId) ? rawDevId[0] : '').trim();
    const rawPlatform = (req.body?.platform || req.headers['x-platform'] || req.query?.platform || '').toString().toLowerCase().trim();
    const trialPlatform: 'app' | 'web' = (rawPlatform === 'app' || rawPlatform === 'android' || rawPlatform === 'ios') ? 'app' : 'web';

    // DISPOSABLE-EMAIL BLOCK: Prevent trial activation with disposable/temporary emails (check normalized)
    if (normEmail && isDisposableEmail(normEmail)) {
      return res.status(400).json({
        success: false,
        message: 'Free trial cannot be activated with a disposable or temporary email address.',
      });
    }

    // Check anti-fraud ledger (including normalizedEmail to stop user+1@ farming)
    const existingLedger = await TrialLedger.findOne({
      $or: [
        ...(normEmail ? [{ normalizedEmail: normEmail }] : []),
        ...(email ? [{ email }] : []),
        ...(phoneNumber ? [{ phoneNumber }] : []),
        ...(deviceId ? [{ deviceId }] : []),
        { parentUserId },
      ],
    });

    if (existingLedger) {
      await recordTrialOrPlanUsage(parentUserId, phoneNumber, deviceId, email);
      return res.status(400).json({
        success: false,
        message: 'Free trial has already been used on this device or account.',
      });
    }

    // Also check if user already has or had any active/expired subscription or completed order
    const [existingSub, existingOrder] = await Promise.all([
      Subscription.findOne({ parentUserId }).lean(),
      Order.findOne({
        parentUserId,
        status: { $in: ['completed', 'paid', 'success', 'queued'] },
      }).lean(),
    ]);
    if (existingSub || existingOrder) {
      await recordTrialOrPlanUsage(parentUserId, phoneNumber, deviceId, email);
      return res.status(400).json({
        success: false,
        message: 'Free trial is only available for brand new users. An existing plan was already detected.',
      });
    }

    // ATOMIC RESERVATION GUARD: Atomic insert-first prevents concurrent double-trial activation
    try {
      const atomicGuard = await TrialLedger.findOneAndUpdate(
        {
          $or: [
            ...(normEmail ? [{ normalizedEmail: normEmail }] : []),
            ...(phoneNumber ? [{ phoneNumber }] : []),
            ...(deviceId ? [{ deviceId }] : []),
            { parentUserId },
          ],
        },
        {
          $setOnInsert: {
            parentUserId,
            phoneNumber: phoneNumber || undefined,
            email: email || undefined,
            normalizedEmail: normEmail || undefined,
            deviceId: deviceId || undefined,
            usedAt: new Date(),
          },
        },
        { upsert: true, new: false }
      );

      if (atomicGuard) {
        return res.status(400).json({
          success: false,
          message: 'Free trial has already been used on this device or account.',
        });
      }
    } catch (ledgerErr: any) {
      // Catch MongoDB duplicate-key (E11000) error on normalizedEmail / deviceId
      if (ledgerErr?.code === 11000 || ledgerErr?.message?.includes('E11000') || ledgerErr?.name === 'MongoServerError') {
        return res.status(400).json({
          success: false,
          message: 'Free trial has already been used on this device or account.',
        });
      }
      throw ledgerErr;
    }

    // Find trial plan from Plan collection (DB plans table)
    const dbTrialPlan = await Plan.findOne({ type: 'trial', isActive: true });
    const trialOptions: any = dbTrialPlan || {
      planId: 'plan_1_day_trial',
      name: '1 Day Free Trial',
      planDurationValueInMinute: 1440,
      planDurationUnit: 'minutes',
      graceTimeInMinute: 4320,
      storageBytes: 104857600,
      liveLimitTotalInMinute: 10,
      liveLimitPerDayInMinutes: 10,
      deviceLimit: 1,
      features: [
        'No ads',
        '1 device connect',
        'Live screen mirro',
        'Live video camera',
        'Live Audio',
        'Screenshot schedule and capture silent screenshot',
        'Youtube history and Control',
        'Browser history and control',
        'Live location trakcer',
        'Location history',
        'Driving detection',
        'Call history',
        'contact management',
        'auto call recording',
        'sms message history',
        'App uses and screen time',
        'App mangement block schedule and uses time limit',
        'wifi logger',
        'internet logger',
        'keyword trackker and key logger',
        'all apps Notifications',
        'Remotly rec video audio and screen recording',
        '100 mb storage',
      ],
    };

    const durationMinutes = trialOptions.planDurationValueInMinute || (trialOptions.durationValue ? toMs(trialOptions.durationValue, trialOptions.durationUnit || 'days') / 60000 : 1440);
    const durationMs = durationMinutes * 60 * 1000;
    const graceTimeInMinute = trialOptions.graceTimeInMinute || 4320;
    const graceMs = graceTimeInMinute * 60 * 1000;

    const startAt = new Date();
    const expireAt = new Date(startAt.getTime() + durationMs);
    const options = await ConfigService.getMergedOptions();
    const trialRegion = resolveBillingRegion(req, (options as any)?.regionTierMap).resolvedRegion;
    const trialCurrency = trialRegion === 'IN_INR' ? '₹' : '$';
    const graceEndsAt = new Date(expireAt.getTime() + graceMs);

    const storageBytesVal = trialOptions.storageBytes || 104857600;
    const deviceLimit = trialOptions.deviceLimit ?? 1;
    const liveMinutes = trialOptions.liveLimitTotalInMinute ?? trialOptions.liveMinutesTotal ?? 10;
    const liveLimitPerDay = trialOptions.liveLimitPerDayInMinutes ?? trialOptions.liveLimitPerDay ?? 10;
    const durationDays = Math.round(durationMinutes / 1440) || 1;

    const resolvedTrialFeatures = resolvePlanLocalizedFields(trialOptions, 'en');
    const planSnapshot = {
      planId: trialOptions.planId || 'plan_1_day_trial',
      name: trialOptions.name || '1 Day Free Trial',
      type: 'trial',
      price: 0,
      currency: trialCurrency,
      nameI18n: (trialOptions as any).nameI18n,
      storageBytes: storageBytesVal,
      liveMinutesTotal: liveMinutes,
      liveLimitTotalInMinute: liveMinutes,
      liveLimitPerDay,
      liveLimitPerDayInMinutes: liveLimitPerDay,
      liveSessionMaxMin: options.liveSessionMaxMin || 5,
      deviceLimit,
      dayLimit: durationDays,
      planDurationValueInMinute: durationMinutes,
      planDurationUnit: trialOptions.planDurationUnit || 'minutes',
      graceTimeInMinute,
      planPriceDiscountPercen: 0,
      durationMs,
      graceDays: Math.ceil(graceTimeInMinute / 1440),
      storageWarnPercent: options.storageWarnDialogPercent || options.storageWarnNotificationPercent || 80,
      isAllowSocialAppChatHistory: false,
      isAllowLiveFeatures: (trialOptions as any).isAllowLiveFeatures ?? true,
      features: resolvedTrialFeatures.features,
      featuresI18n: (trialOptions as any).featuresI18n,
      featureItems: resolvedTrialFeatures.featureItems,
      allFeatureItems: resolvedTrialFeatures.allFeatureItems,
    };

    const txnId = `trial_${Date.now()}`;

    const subscription = await Subscription.findOneAndUpdate(
      { parentUserId },
      {
        parentUserId,
        status: 'trial',
        planSnapshot,
        planLiveMinutesUsed: 0,
        planLiveSecondsUsed: 0,
        liveTotalLimitNotified: false,
        addonStorageBytes: 0,
        addonLiveMinutesPool: 0,
        addonLiveSecondsPool: 0,
        queuedPlan: undefined,
        startAt,
        expireAt,
        graceEndsAt,
        txnId,
        paymentProvider: 'trial',
        providerRef: trialPlatform,
        region: trialRegion,
        isTrial: true,
      },
      { upsert: true, new: true }
    );

    await recordTrialOrPlanUsage(parentUserId, phoneNumber, deviceId, email);

    // Record Free Trial in Orders Collection
    await Order.create({
      parentUserId,
      type: 'plan',
      planId: planSnapshot.planId,
      planLabel: planSnapshot.name,
      amount: 0,
      currency: trialCurrency,
      validityStart: startAt,
      validityEnd: expireAt,
      txnId,
      paymentProvider: 'trial',
      status: 'completed',
      metadata: { isTrial: true, region: trialRegion, platform: trialPlatform },
    });

    sendPlanPurchaseNotification({
      parentUserId,
      kind: 'trial',
      planName: dbTrialPlan?.name || 'Free Trial',
      priceFormatted: 'Free',
      activeDate: startAt,
      expiryDate: expireAt,
    }).catch(() => {});

    return res.json({ success: true, subscription });
  } catch (err: any) {
    if (err?.code === 11000 || err?.message?.includes('E11000') || err?.name === 'MongoServerError') {
      return res.status(400).json({
        success: false,
        message: 'Free trial has already been used on this device or account.',
      });
    }
    return res.status(500).json({ success: false, message: err?.message });
  }
};

export const purchaseAddon = async (_req: Request, res: Response) => {
  return res.status(410).json({
    success: false,
    code: 'ENDPOINT_DEPRECATED',
    message: 'Direct unverified add-on purchase is no longer permitted. Please use /payment/razorpay/* (web) or /payment/google/* (app).',
  });
};

/**
 * Allows a user currently on an active Free Trial who has an Advance Queued Paid Plan
 * to activate that queued paid plan immediately (ending the trial early).
 * Strictly blocked if the user's current plan is already a paid plan.
 */
export const activateQueuedPlanNow = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const lockResult = await cacheService.withDistributedLock(
      `activate_queued_now:${parentUserId}`,
      25_000,
      async () => {
    const subscription = await Subscription.findOne({ parentUserId });
    const now = new Date();
    const isCurrentlyTrial = Boolean(
      subscription?.isTrial ||
      String(subscription?.planSnapshot?.type || '').toLowerCase() === 'trial'
    );
    const isSubCurrentlyActive = Boolean(
      subscription && (subscription.status === 'active' || subscription.status === 'trial')
    );
    if (!subscription || !isSubCurrentlyActive || !isCurrentlyTrial || subscription.expireAt <= now) {
      return {
        statusCode: 400,
        body: {
          success: false,
          message: 'Immediate activation is only available while on an active Trial plan.',
        },
      };
    }

    const q = (subscription as any).queuedPlan;
    if (!q || !q.planSnapshot) {
      return {
        statusCode: 400,
        body: {
          success: false,
          message: 'No queued paid plan found to activate.',
        },
      };
    }

    const options = await ConfigService.getMergedOptions();
    const backupHours = options.storageBackupAfterExpirPlan || (options.graceDays ? options.graceDays * 24 : 72);
    const durationMs = Number(q.durationMs || (Number(q.durationDays || 30) * 24 * 60 * 60 * 1000));
    const graceMs = Number(q.planSnapshot.graceDays || Math.ceil(backupHours / 24)) * 24 * 60 * 60 * 1000;
    const newExpireAt = new Date(now.getTime() + durationMs);
    const newGraceEndsAt = new Date(newExpireAt.getTime() + graceMs);

    const oldTrialTxnId = subscription.txnId;
    const newTxnId = q.txnId;

    // Storage downgrade check against new plan + queued storage addon
    const newAllowedBytes = Number(q.planSnapshot.storageBytes || 10737418240) + Number(q.storageAddon?.storageBytes || 0);
    const currentUsage = await StorageAccountingService.getStorageUsage(parentUserId);
    const currentUsedBytes = currentUsage?.totalBytes || 0;
    if (newAllowedBytes < currentUsedBytes && q.allowStorageTrim === true) {
      await StorageDeleteService.trimOldestExcessStorage(parentUserId, newAllowedBytes).catch((err: any) => {
        console.error('[ActivateQueuedNow] Trim error:', err);
      });
    }

    // Find ALL queued orders for this advance plan (handles both Google Play and Razorpay where Order.txnId may be txn_rzp_order_... while q.txnId is pay_...)
    const escapedTxn = newTxnId ? String(newTxnId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
    const queuedOrders = await Order.find({
      parentUserId,
      $or: [
        ...(newTxnId
          ? [
              { txnId: newTxnId },
              { providerPaymentId: newTxnId },
              { providerOrderId: newTxnId },
              { 'metadata.parentTxnId': newTxnId },
            ]
          : []),
        ...(escapedTxn ? [{ txnId: new RegExp(`^${escapedTxn}_`) }] : []),
        { status: 'queued' },
      ],
    });
    const mainQueuedOrder =
      queuedOrders.find((o) => o.type === 'plan') ||
      queuedOrders.find((o) => o.txnId === newTxnId) ||
      queuedOrders[0];
    const resolvedProvider: 'razorpay' | 'google_play' | 'trial' | 'none' =
      (mainQueuedOrder as any)?.paymentProvider ||
      (String(mainQueuedOrder?.txnId || newTxnId || '').startsWith('txn_rzp_') ||
      String(newTxnId || '').startsWith('pay_') ||
      String(newTxnId || '').startsWith('order_')
        ? 'razorpay'
        : 'google_play');
    const resolvedProviderRef =
      mainQueuedOrder?.providerPaymentId ||
      mainQueuedOrder?.providerOrderId ||
      mainQueuedOrder?.providerPurchaseToken ||
      subscription.providerRef;
    const effectiveActiveTxnId = mainQueuedOrder?.txnId || newTxnId;

    subscription.status = 'active';
    subscription.isTrial = false;
    subscription.planSnapshot = q.planSnapshot;
    subscription.startAt = now;
    subscription.expireAt = newExpireAt;
    subscription.graceEndsAt = newGraceEndsAt;
    subscription.txnId = effectiveActiveTxnId;
    subscription.region = q.region || subscription.region;
    subscription.paymentProvider = resolvedProvider;
    if (resolvedProviderRef) {
      subscription.providerRef = resolvedProviderRef;
    }
    subscription.planLiveMinutesUsed = 0;
    subscription.planLiveSecondsUsed = 0;
    const hasStorageAddon = Boolean(
      q.storageAddon && (q.storageAddon.addonId || Number(q.storageAddon.storageBytes || 0) > 0)
    );
    const hasLiveAddon = Boolean(
      q.liveAddon && (q.liveAddon.addonId || Number(q.liveAddon.liveMinutes || 0) > 0)
    );

    subscription.addonStorageBytes = hasStorageAddon ? Number(q.storageAddon?.storageBytes || 0) : 0;
    if (hasStorageAddon && q.storageAddon?.addonId) {
      subscription.lastPurchasedStorageAddonId = q.storageAddon.addonId;
    } else {
      subscription.lastPurchasedStorageAddonId = undefined;
    }
    const addedLiveMins = hasLiveAddon ? Number(q.liveAddon?.liveMinutes || 0) : 0;
    subscription.addonLiveMinutesPool = addedLiveMins;
    subscription.addonLiveSecondsPool = addedLiveMins * 60;
    if (hasLiveAddon && q.liveAddon?.addonId) {
      subscription.lastPurchasedLiveAddonId = q.liveAddon.addonId;
    } else {
      subscription.lastPurchasedLiveAddonId = undefined;
    }
    subscription.autoRenew = false;
    subscription.liveTotalLimitNotified = false;
    subscription.addonLiveExhaustedNotified = false;
    subscription.lastExpireWarnNotificationAt = undefined;
    subscription.lastStorageWarnNotificationAt = undefined;
    subscription.set('queuedPlan', undefined);
    subscription.lastPaymentSyncAt = now;
    await subscription.save();
    await Subscription.updateOne({ _id: subscription._id }, { $unset: { queuedPlan: 1 } }).catch(() => {});
    await LiveUsage.deleteMany({ parentUserId }).catch(() => {});

    for (const qo of queuedOrders) {
      qo.status = 'completed';
      (qo as any).paymentStatus = 'paid';
      (qo as any).planStatus = 'active';
      (qo as any).activatedAt = now;
      (qo as any).activatesOn = undefined;
      qo.validityStart = now;
      qo.validityEnd = newExpireAt;
      if (qo.planLabel) {
        qo.planLabel = qo.planLabel.replace(/\s*\(Advance Queued\)\s*/gi, '').trim();
      }
      if (qo.metadata && typeof qo.metadata === 'object') {
        qo.metadata = {
          ...qo.metadata,
          queued: false,
          activatedEarlyFromTrial: true,
          noticeDismissedAt: (qo.metadata as any).noticeDismissedAt || now,
        };
      } else {
        qo.metadata = {
          queued: false,
          activatedEarlyFromTrial: true,
          noticeDismissedAt: now,
        };
      }
      await qo.save().catch(() => {});
    }

    // End the old trial order's validity at `now` and mark it expired
    if (oldTrialTxnId) {
      await Order.updateMany(
        {
          parentUserId,
          $or: [{ txnId: oldTrialTxnId }, { 'metadata.parentTxnId': oldTrialTxnId }],
        },
        { $set: { validityEnd: now, planStatus: 'expired' } }
      ).catch(() => {});
    }

    await sendResumeSignal(parentUserId, newExpireAt, newGraceEndsAt);

    const planCurr = q.planSnapshot.currency || '₹';
    const baseAmt = Number(q.planSnapshot.price || 0);
    const activatedAddonsList: Array<{ label: string; amount: number; kind?: string }> = [];
    if (hasStorageAddon && q.storageAddon) {
      const sOrd = queuedOrders.find((o) => o.type === 'storage_addon');
      activatedAddonsList.push({
        label: String(q.storageAddon.name || sOrd?.planLabel || 'Storage Add-on'),
        amount: Number(q.storageAddon.price ?? sOrd?.amount ?? 0),
        kind: 'storage_addon',
      });
    }
    if (hasLiveAddon && q.liveAddon) {
      const lOrd = queuedOrders.find((o) => o.type === 'live_addon');
      activatedAddonsList.push({
        label: String(q.liveAddon.name || lOrd?.planLabel || 'Live Min Add-on'),
        amount: Number(q.liveAddon.price ?? lOrd?.amount ?? 0),
        kind: 'live_addon',
      });
    }
    const totalPrice = Math.round((baseAmt + activatedAddonsList.reduce((s, a) => s + a.amount, 0)) * 100) / 100;
    sendPlanPurchaseNotification({
      parentUserId,
      kind: 'advance_active',
      planName: q.planSnapshot.name || 'Protection Plan',
      priceFormatted: `${planCurr}${totalPrice}`,
      activeDate: now,
      expiryDate: newExpireAt,
      currency: planCurr,
      baseAmount: baseAmt,
      addons: activatedAddonsList,
      txnId: effectiveActiveTxnId,
      activatedEarly: true,
    }).catch(() => {});

    try {
      getSignalingIo()
        ?.to(`parent_${String(parentUserId)}`)
        .emit('subscription-updated', {
          event: 'advance_plan_activated',
          txnId: String(effectiveActiveTxnId || ''),
          status: 'completed',
          timestamp: now.toISOString(),
        });
    } catch {}

    const storageAddonObj = hasStorageAddon && q.storageAddon ? q.storageAddon : null;
    const liveAddonObj = hasLiveAddon && q.liveAddon ? q.liveAddon : null;
    const storageOrdDoc = queuedOrders.find((o) => o.type === 'storage_addon');
    const liveOrdDoc = queuedOrders.find((o) => o.type === 'live_addon');
    const baseStorageBytes = Number((q.planSnapshot as any)?.storageBytes || 0);
    const addonStorageBytesVal = Number(subscription.addonStorageBytes || 0);
    const activatedOrder = {
      planId: (q.planSnapshot as any)?.planId,
      planName: q.planSnapshot.name || 'Protection Plan',
      storageAddonName: storageAddonObj
        ? String(storageAddonObj.name || storageOrdDoc?.planLabel || 'Storage Add-on')
        : null,
      liveAddonName: liveAddonObj
        ? String(liveAddonObj.name || liveOrdDoc?.planLabel || 'Live Min Add-on')
        : null,
      basePlanAmount: baseAmt,
      storageAddonAmount: storageAddonObj ? Number(storageAddonObj.price ?? storageOrdDoc?.amount ?? 0) : 0,
      liveAddonAmount: liveAddonObj ? Number(liveAddonObj.price ?? liveOrdDoc?.amount ?? 0) : 0,
      amount: totalPrice,
      currency: planCurr,
      storageBytes: baseStorageBytes + addonStorageBytesVal,
      addonStorageDeltaBytes: addonStorageBytesVal,
      liveMinutes: Number(
        (q.planSnapshot as any)?.liveLimitPerDayInMinutes ?? (q.planSnapshot as any)?.liveLimitPerDay ?? 0
      ),
      liveTotalMinutes: Number((q.planSnapshot as any)?.liveLimitTotalInMinute ?? -1),
      addonLiveDeltaMinutes: addedLiveMins,
      deviceLimit: Number((q.planSnapshot as any)?.deviceLimit ?? 1),
      orderedAt: (mainQueuedOrder as any)?.createdAt
        ? new Date((mainQueuedOrder as any).createdAt).toISOString()
        : now.toISOString(),
      activatedAt: now.toISOString(),
      validityStart: now.toISOString(),
      validityEnd: newExpireAt.toISOString(),
      txnId: String(effectiveActiveTxnId || ''),
      paymentId: mainQueuedOrder?.providerPaymentId || null,
      paymentProvider: resolvedProvider,
      paymentMethod: (mainQueuedOrder as any)?.paymentMethod || null,
    };

    return { statusCode: 200, body: { success: true, subscription, activatedOrder } };
      }
    );

    if (!lockResult.executed) {
      return res.status(409).json({
        success: false,
        message: 'Plan activation is already in progress. Please wait a moment.',
      });
    }
    const payload = lockResult.result!;
    return res.status(payload.statusCode).json(payload.body);
  } catch (err: any) {
    console.error('[ActivateQueuedNow] Error:', err);
    return res.status(500).json({ success: false, message: err?.message || 'Failed to activate queued plan.' });
  }
};

async function resolveLifecycleNotices(params: {
  parentUserId: string;
  billingCurrency: string;
  subObj: any | null;
}) {
  const { parentUserId, billingCurrency, subObj } = params;

  const inferNoticeProvider = (ord: any): string => {
    const explicit = String(ord?.paymentProvider || '').trim().toLowerCase();
    if (explicit && explicit !== 'none') return explicit;
    const pOrderId = String(ord?.providerOrderId || '');
    const tId = String(ord?.txnId || '');
    if (pOrderId.startsWith('order_') || tId.startsWith('order_') || ord?.paymentMethod) {
      return 'razorpay';
    }
    if (tId.startsWith('GPA.') || ord?.providerPurchaseToken) {
      return 'google_play';
    }
    return 'razorpay';
  };

  let recentRevokedNotice: any = null;
  try {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const recentRefundedCandidates = await Order.find({
      parentUserId,
      status: 'refunded',
      'metadata.parentTxnId': { $exists: false },
      updatedAt: { $gte: thirtyDaysAgo },
    })
      .sort({ updatedAt: -1 })
      .limit(5)
      .lean() as any[];

    const latestRefunded = recentRefundedCandidates.find((ord) => {
      const rSt = String(ord?.refundInfo?.status || 'created').toLowerCase();
      const dismissedList = Array.isArray(ord?.metadata?.revokedDismissedStatuses)
        ? ord.metadata.revokedDismissedStatuses.map((s: any) => String(s).toLowerCase())
        : [];
      return !dismissedList.includes(rSt) && ord?.metadata?.revokedDismissedStatus !== rSt;
    });

    if (latestRefunded) {
      const revokedAt = latestRefunded.refundInfo?.at || latestRefunded.updatedAt;
      const newerPaidOrder = await Order.findOne({
        parentUserId,
        status: { $in: ['completed', 'queued'] },
        createdAt: { $gt: revokedAt },
      })
        .select('_id')
        .lean();

      if (!newerPaidOrder) {
        const bundledRefunded = latestRefunded.txnId
          ? await Order.find({
              parentUserId,
              'metadata.parentTxnId': latestRefunded.txnId,
            })
              .select('type planLabel amount')
              .lean()
          : [];
        const totalRefundAmt =
          Number(latestRefunded.amount || 0) +
          bundledRefunded.reduce((s: number, a: any) => s + Number(a.amount || 0), 0);
        const storageAddon = bundledRefunded.find((a: any) => a.type === 'storage_addon');
        const liveAddon = bundledRefunded.find((a: any) => a.type === 'live_addon');
        const resolvedProv = inferNoticeProvider(latestRefunded);

        recentRevokedNotice = {
          txnId: latestRefunded.txnId,
          orderId: latestRefunded.providerOrderId || latestRefunded.txnId,
          providerOrderId: latestRefunded.providerOrderId || null,
          providerPaymentId: latestRefunded.providerPaymentId || null,
          planLabel: latestRefunded.planLabel || 'Protection Plan',
          isAddonOnly: latestRefunded.type === 'storage_addon' || latestRefunded.type === 'live_addon',
          addonType: (latestRefunded.type === 'storage_addon' || latestRefunded.type === 'live_addon') ? latestRefunded.type : null,
          storageAddonTitle: storageAddon?.planLabel || null,
          liveAddonTitle: liveAddon?.planLabel || null,
          amount: totalRefundAmt,
          currency: latestRefunded.currency || billingCurrency,
          paymentProvider: resolvedProv,
          paymentMethod: latestRefunded.paymentMethod || null,
          refundId: latestRefunded.refundInfo?.refundId || null,
          refundStatus: latestRefunded.refundInfo?.status || 'created',
          refundStartedAt: latestRefunded.refundInfo?.startedAt
            ? new Date(latestRefunded.refundInfo.startedAt).toISOString()
            : new Date(revokedAt).toISOString(),
          refundCompletedAt: latestRefunded.refundInfo?.completedAt
            ? new Date(latestRefunded.refundInfo.completedAt).toISOString()
            : null,
          refundExpectedBy: latestRefunded.refundInfo?.expectedBy
            ? new Date(latestRefunded.refundInfo.expectedBy).toISOString()
            : new Date(new Date(revokedAt).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          reason:
            latestRefunded.refundInfo?.reason ||
            (resolvedProv === 'razorpay'
              ? 'Payment was refunded or reversed via Razorpay or your bank.'
              : 'Payment was reversed or charged back by Google Play or your bank.'),
          revokedAt: new Date(revokedAt).toISOString(),
        };
      }
    }
  } catch (_) {}

  let recentFailedProcessingNotice: any = null;
  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const latestFailedProc = await Order.findOne({
      parentUserId,
      status: { $in: ['failed', 'cancelled'] },
      type: { $in: ['plan', 'trial', 'storage_addon', 'live_addon'] },
      'metadata.parentTxnId': { $exists: false },
      'metadata.directCheckoutFailed': { $ne: true },
      'metadata.noticeDismissedAt': { $exists: false },
      $or: [
        { reconcileBy: { $exists: true, $ne: null } },
        { txnId: /^txn_gplay_pending_/ },
      ],
      updatedAt: { $gte: sevenDaysAgo },
    })
      .sort({ updatedAt: -1 })
      .lean() as any;

    if (latestFailedProc) {
      const failedTime = latestFailedProc.failedAt || latestFailedProc.updatedAt;
      const newerPaidOrder = await Order.findOne({
        parentUserId,
        status: { $in: ['completed', 'queued'] },
        createdAt: { $gt: failedTime },
      })
        .select('_id')
        .lean();

      if (!newerPaidOrder) {
        const bundledFailed = latestFailedProc.txnId
          ? await Order.find({
              parentUserId,
              'metadata.parentTxnId': latestFailedProc.txnId,
            })
              .select('type planLabel amount')
              .lean()
          : [];
        const totalFailedAmt =
          Number(latestFailedProc.amount || 0) +
          bundledFailed.reduce((s: number, a: any) => s + Number(a.amount || 0), 0);
        const storageAddon = bundledFailed.find((a: any) => a.type === 'storage_addon');
        const liveAddon = bundledFailed.find((a: any) => a.type === 'live_addon');
        const resolvedProv = inferNoticeProvider(latestFailedProc);

        recentFailedProcessingNotice = {
          txnId: latestFailedProc.txnId,
          orderId: latestFailedProc.providerOrderId || latestFailedProc.txnId,
          providerOrderId: latestFailedProc.providerOrderId || null,
          providerPaymentId: latestFailedProc.providerPaymentId || null,
          planLabel: latestFailedProc.planLabel || 'Protection Plan',
          isAddonOnly: latestFailedProc.type === 'storage_addon' || latestFailedProc.type === 'live_addon',
          addonType: (latestFailedProc.type === 'storage_addon' || latestFailedProc.type === 'live_addon') ? latestFailedProc.type : null,
          storageAddonTitle: storageAddon?.planLabel || null,
          liveAddonTitle: liveAddon?.planLabel || null,
          amount: totalFailedAmt,
          currency: latestFailedProc.currency || billingCurrency,
          paymentProvider: resolvedProv,
          paymentMethod: latestFailedProc.paymentMethod || null,
          status: latestFailedProc.status,
          reason:
            latestFailedProc.failureReason ||
            (latestFailedProc.status === 'cancelled'
              ? 'Pending payment was cancelled before completion.'
              : resolvedProv === 'razorpay'
              ? 'Payment confirmation was declined by your bank/UPI or Razorpay.'
              : 'Payment confirmation was declined by your bank or Google Play.'),
          failedAt: new Date(failedTime).toISOString(),
        };
      }
    }
  } catch (_) {}

  let recentApprovedProcessingNotice: any = null;
  try {
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const latestApprovedProc = await Order.findOne({
      parentUserId,
      status: { $in: ['completed', 'queued'] },
      type: { $in: ['plan', 'trial', 'storage_addon', 'live_addon'] },
      'metadata.parentTxnId': { $exists: false },
      'metadata.directCheckoutVerified': { $ne: true },
      'metadata.noticeDismissedAt': { $exists: false },
      $or: [
        { reconcileBy: { $exists: true, $ne: null } },
        { txnId: /^txn_gplay_pending_/ },
      ],
      updatedAt: { $gte: oneDayAgo },
    })
      .sort({ updatedAt: -1 })
      .lean() as any;

    if (latestApprovedProc) {
      const resolvedProv = inferNoticeProvider(latestApprovedProc);
      const isStandaloneAddon =
        latestApprovedProc.type === 'storage_addon' || latestApprovedProc.type === 'live_addon';
      if (isStandaloneAddon) {
        const standaloneAddonDoc: any = latestApprovedProc.addonId
          ? await AddonPlan.findOne({ addonId: latestApprovedProc.addonId }).lean()
          : null;
        const addonBytes = Number(standaloneAddonDoc?.storageBytes || 0);
        const addonMins = Number(standaloneAddonDoc?.liveMinutes || 0);
        recentApprovedProcessingNotice = {
          txnId: latestApprovedProc.txnId,
          orderId: latestApprovedProc.providerOrderId || latestApprovedProc.txnId,
          providerOrderId: latestApprovedProc.providerOrderId || null,
          providerPaymentId: latestApprovedProc.providerPaymentId || null,
          planLabel: latestApprovedProc.planLabel || standaloneAddonDoc?.name || 'Booster Pack',
          isAddonOnly: true,
          addonType: latestApprovedProc.type,
          storageAddonTitle: latestApprovedProc.type === 'storage_addon' ? (latestApprovedProc.planLabel || standaloneAddonDoc?.name || null) : null,
          liveAddonTitle: latestApprovedProc.type === 'live_addon' ? (latestApprovedProc.planLabel || standaloneAddonDoc?.name || null) : null,
          amount: Number(latestApprovedProc.amount || 0),
          currency: latestApprovedProc.currency || billingCurrency,
          paymentProvider: resolvedProv,
          paymentMethod: latestApprovedProc.paymentMethod || null,
          status: latestApprovedProc.status,
          isQueued: false,
          orderedAt: latestApprovedProc.createdAt ? new Date(latestApprovedProc.createdAt).toISOString() : null,
          activatedAt: (latestApprovedProc as any).activatedAt
            ? new Date((latestApprovedProc as any).activatedAt).toISOString()
            : (latestApprovedProc.updatedAt ? new Date(latestApprovedProc.updatedAt).toISOString() : null),
          validityStart: latestApprovedProc.validityStart ? new Date(latestApprovedProc.validityStart).toISOString() : null,
          validityEnd: latestApprovedProc.validityEnd ? new Date(latestApprovedProc.validityEnd).toISOString() : null,
          totalStorageBytes: addonBytes,
          addonStorageBytes: addonBytes,
          dailyLiveLimitMinutes: Number(subObj?.planSnapshot?.liveLimitPerDayInMinutes ?? 60),
          liveAddonMinutes: addonMins,
          deviceLimit: Number(subObj?.planSnapshot?.deviceLimit ?? -1),
        };
      } else {
        const bundledApproved = latestApprovedProc.txnId
          ? await Order.find({
              parentUserId,
              'metadata.parentTxnId': latestApprovedProc.txnId,
              status: { $in: ['completed', 'queued'] },
            })
              .select('type planLabel amount addonId')
              .lean()
          : [];
        const totalApprovedAmt =
          Number(latestApprovedProc.amount || 0) +
          bundledApproved.reduce((s: number, a: any) => s + Number(a.amount || 0), 0);
        const storageAddon: any = bundledApproved.find((a: any) => a.type === 'storage_addon');
        const liveAddon: any = bundledApproved.find((a: any) => a.type === 'live_addon');
        const planDoc: any = latestApprovedProc.planId
          ? await Plan.findOne({ planId: latestApprovedProc.planId }).lean()
          : null;
        const addonIds = bundledApproved.map((a: any) => a.addonId).filter(Boolean);
        const addonDocs = addonIds.length > 0
          ? await AddonPlan.find({ addonId: { $in: addonIds } }).lean()
          : [];
        const addonStorageBytes = addonDocs
          .filter((a: any) => a.type !== 'live_minutes')
          .reduce((s: number, a: any) => s + Number(a.storageBytes || 0), 0);
        const addonLiveMins = addonDocs
          .filter((a: any) => a.type === 'live_minutes')
          .reduce((s: number, a: any) => s + Number(a.liveMinutes || 0), 0);

        const baseStorageBytes = Number(planDoc?.storageBytes ?? planDoc?.storageQuotaBytes ?? subObj?.allowedStorageBytes ?? 0);
        recentApprovedProcessingNotice = {
          txnId: latestApprovedProc.txnId,
          orderId: latestApprovedProc.providerOrderId || latestApprovedProc.txnId,
          providerOrderId: latestApprovedProc.providerOrderId || null,
          providerPaymentId: latestApprovedProc.providerPaymentId || null,
          planLabel: latestApprovedProc.planLabel || planDoc?.name || 'Protection Plan',
          isAddonOnly: false,
          addonType: null,
          storageAddonTitle: storageAddon?.planLabel ? String(storageAddon.planLabel).replace(/\s*\(Advance Queued\)\s*$/i, '') : null,
          liveAddonTitle: liveAddon?.planLabel ? String(liveAddon.planLabel).replace(/\s*\(Advance Queued\)\s*$/i, '') : null,
          amount: totalApprovedAmt,
          basePlanAmount: Number(latestApprovedProc.amount || 0),
          storageAddonAmount: Number(storageAddon?.amount || 0),
          liveAddonAmount: Number(liveAddon?.amount || 0),
          storageAddonBytes: addonStorageBytes,
          currency: latestApprovedProc.currency || billingCurrency,
          paymentProvider: resolvedProv,
          paymentMethod: latestApprovedProc.paymentMethod || null,
          status: latestApprovedProc.status,
          isQueued: latestApprovedProc.status === 'queued',
          orderedAt: latestApprovedProc.createdAt ? new Date(latestApprovedProc.createdAt).toISOString() : null,
          activatedAt: latestApprovedProc.status === 'completed'
            ? ((latestApprovedProc as any).activatedAt
                ? new Date((latestApprovedProc as any).activatedAt).toISOString()
                : (latestApprovedProc.updatedAt ? new Date(latestApprovedProc.updatedAt).toISOString() : null))
            : null,
          validityStart: latestApprovedProc.validityStart ? new Date(latestApprovedProc.validityStart).toISOString() : null,
          validityEnd: latestApprovedProc.validityEnd ? new Date(latestApprovedProc.validityEnd).toISOString() : null,
          totalStorageBytes: latestApprovedProc.status === 'queued'
            ? baseStorageBytes + addonStorageBytes
            : Math.max(Number(subObj?.allowedStorageBytes || 0), baseStorageBytes + addonStorageBytes),
          dailyLiveLimitMinutes: Number(planDoc?.liveLimitPerDayInMinutes ?? planDoc?.liveLimitPerDay ?? subObj?.planSnapshot?.liveLimitPerDayInMinutes ?? 60),
          liveAddonMinutes: addonLiveMins,
          deviceLimit: Number(planDoc?.deviceLimit ?? subObj?.planSnapshot?.deviceLimit ?? -1),
        };
      }
    }
  } catch (_) {}

  return {
    recentRevokedNotice,
    recentFailedProcessingNotice,
    recentApprovedProcessingNotice,
  };
}

export const dismissLifecycleNotice = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const { txnId, providerOrderId, kind, refundStatus } = req.body || {};
    const tId = String(txnId || '').trim();
    const pOrdId = String(providerOrderId || '').trim();
    if (!tId && !pOrdId) {
      return res.status(400).json({ success: false, message: 'txnId or providerOrderId is required' });
    }

    const matchOr: any[] = [];
    if (tId) {
      matchOr.push({ txnId: tId }, { providerOrderId: tId });
    }
    if (pOrdId) {
      matchOr.push({ providerOrderId: pOrdId }, { txnId: pOrdId });
    }

    const now = new Date();
    const updateOp: any = {};
    if (kind === 'revoked') {
      const rSt = String(refundStatus || 'created').trim().toLowerCase();
      updateOp.$set = {
        'metadata.revokedDismissedAt': now,
        'metadata.revokedDismissedStatus': rSt,
      };
      updateOp.$addToSet = { 'metadata.revokedDismissedStatuses': rSt };
    } else {
      updateOp.$set = {
        'metadata.noticeDismissedAt': now,
      };
    }

    await Order.updateMany(
      { parentUserId, $or: matchOr },
      updateOp
    );

    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || 'Failed to dismiss notice' });
  }
};

export const getSubscriptionStatus = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const options = await ConfigService.getMergedOptions();
    let subscription = await Subscription.findOne({ parentUserId });

    // Has the user EVER purchased a paid plan (past or present)? Drives first-vs-returning add-on rules.
    const hasEverPurchasedPlan = await Order.exists({ parentUserId, type: 'plan', status: 'completed' }).then(d => !!d).catch(() => false);

    const backupHours = options.storageBackupAfterExpirPlan || (options.graceDays ? options.graceDays * 24 : 72);

    // If no subscription exists, return subscription: null (still include payment lifecycle notices so pending-to-failed/refunded dialogs surface everywhere)
    if (!subscription) {
      const fallbackRegion = resolveBillingRegion(req, (options as any)?.regionTierMap).resolvedRegion;
      const fallbackCurrency = fallbackRegion === 'IN_INR' ? '₹' : '$';
      const [storageUsage, lifecycleNotices] = await Promise.all([
        StorageAccountingService.getStorageUsage(parentUserId),
        resolveLifecycleNotices({ parentUserId, billingCurrency: fallbackCurrency, subObj: null }),
      ]);
      return res.json({
        success: true,
        subscription: null,
        hasSubscription: false,
        hasEverPurchasedPlan,
        hasQueuedPlan: false,
        queuedPlan: null,
        ...lifecycleNotices,
        lastPurchasedStorageAddonId: null,
        lastPurchasedLiveAddonId: null,
        storageUsage,
        liveUsage: {
          dayKey: LiveUsageService.getDayKey(new Date()),
          monthKey: `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`,
          dailyMinutesUsed: 0,
          dailySecondsUsed: 0,
          dailyLimit: 0,
          dailyLimitSeconds: 0,
          remainingDailyMinutes: 0,
          remainingDailySeconds: 0,
          addonPool: 0,
          addonPoolSeconds: 0,
          addonMinutesUsed: 0,
          addonSecondsUsed: 0,
          remainingAddonPool: 0,
          remainingAddonPoolSeconds: 0,
          totalRemainingLiveMinutes: 0,
          totalRemainingLiveSeconds: 0,
        },
        alerts: {
          isStorageWarn: false,
          usagePercent: 0,
          storageWarnPercent: options.storageWarnPercent || 80,
          storageWarnNotificationIntervalMin: options.storageWarnNotificationIntervalMin || 120,
          shouldSendStorageWarnNotify: false,
          isPlanExpired: true,
          isGracePeriodActive: false,
          isGraceExpired: true,
          backupHours,
          graceEndsAt: null,
          hasQueuedPlan: false,
          shouldSendExpireWarnNotify: false,
        },
      });
    }

    const storageUsage = await StorageAccountingService.getStorageUsage(parentUserId);

    const now = new Date();
    const dayKey = LiveUsageService.getDayKey(now); // IST dayKey matching LiveUsageService
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    let liveUsageDoc = await LiveUsage.findOne({ parentUserId, dayKey });
    const dailyMinutesUsed = liveUsageDoc ? liveUsageDoc.dailyMinutesUsed : 0;
    const addonMinutesUsed = liveUsageDoc ? liveUsageDoc.addonMinutesUsed : 0;

    // Daily plan limit from snapshot
    const dailyPlanLimit = subscription.planSnapshot?.liveLimitPerDay || 15;
    const addonPool = subscription.addonLiveMinutesPool || 0;

    const remainingDailyMinutes = Math.max(0, dailyPlanLimit - dailyMinutesUsed);
    const remainingAddonPool = Math.max(0, addonPool);
    const totalRemainingLiveMinutes = remainingDailyMinutes + remainingAddonPool;

    // --- Storage Warning Logic ---
    const totalCapacityBytes = (subscription.planSnapshot?.storageBytes || 0) + (subscription.addonStorageBytes || 0);
    const usedBytes = storageUsage?.totalBytes || 0;
    const usagePercent = totalCapacityBytes > 0 ? Math.round((usedBytes / totalCapacityBytes) * 100) : 0;

    const storageWarnPercent = options.storageWarnPercent || 80;
    const storageWarnIntervalMin = options.storageWarnNotificationIntervalMin || 120;
    const isStorageWarn = usagePercent >= storageWarnPercent;

    let shouldSendStorageWarnNotify = false;
    if (isStorageWarn) {
      const lastWarnTime = subscription.lastStorageWarnNotificationAt ? new Date(subscription.lastStorageWarnNotificationAt).getTime() : 0;
      if (now.getTime() - lastWarnTime >= storageWarnIntervalMin * 60 * 1000) {
        shouldSendStorageWarnNotify = true;
        subscription.lastStorageWarnNotificationAt = now;
      }
    }

    // --- Expiration & Grace Period Logic ---
    const expireAtTime = new Date(subscription.expireAt).getTime();
    const graceEndsAtTime = new Date(subscription.graceEndsAt).getTime();

    let isPlanExpired = now.getTime() > expireAtTime;
    let isGracePeriodActive = isPlanExpired && now.getTime() <= graceEndsAtTime;
    let isGraceExpired = isPlanExpired && now.getTime() > graceEndsAtTime;

    // If an advance plan is queued (§5), suppress expiring-soon / expired warnings
    let hasQueuedPlan = Boolean(subscription.queuedPlan && subscription.queuedPlan.planSnapshot);

    // Update status in Mongo if expired/grace
    if (isPlanExpired) {
      if (hasQueuedPlan) {
        // Atomically promote queued plan on status fetch if expired (notifies parent once)
        const transitioned = await activateQueuedPlanTransition({ subscription, now });
        const freshDoc = transitioned || (await Subscription.findOne({ parentUserId }));
        if (freshDoc) {
          subscription.set(freshDoc.toObject());
          if (!freshDoc.queuedPlan) {
            subscription.set('queuedPlan', undefined);
          }
        }

        // Since queued plan is now activated, reset expired / grace flags
        isPlanExpired = false;
        isGracePeriodActive = false;
        isGraceExpired = false;
        hasQueuedPlan = false;
      } else {
        const targetStatus = isGraceExpired ? 'expired' : 'grace';
        if (subscription.status !== targetStatus) {
          subscription.status = targetStatus;
        }
      }
    } else if (hasQueuedPlan) {
      // Current plan is active with an advance plan queued: never report grace/expired
      isPlanExpired = false;
      isGracePeriodActive = false;
      isGraceExpired = false;
    }

    const isTrial = subscription.isTrial || subscription.planSnapshot?.type === 'trial';
    const expireNotifyIntervalMin = isTrial
      ? (options.trialExpiredWarNotificationIntervalInMinute || 120)
      : (options.expiredWarNotificationIntervalInMinute || 1440);
    const expireNotifyAfterMin = isTrial
      ? (options.trialExpiredWarNotificationAfterTimeInMinute || 60)
      : (options.expiredWarNotificationAfterTimeInMinute || 4320);
    let shouldSendExpireWarnNotify = false;

    if (isPlanExpired && !hasQueuedPlan) {
      const minutesSinceExpiry = Math.floor((now.getTime() - (subscription.expireAt ? subscription.expireAt.getTime() : now.getTime())) / (60 * 1000));
      if (minutesSinceExpiry >= 0 && minutesSinceExpiry <= expireNotifyAfterMin) {
        const lastExpireNotifyTime = subscription.lastExpireWarnNotificationAt ? new Date(subscription.lastExpireWarnNotificationAt).getTime() : 0;
        if (now.getTime() - lastExpireNotifyTime >= expireNotifyIntervalMin * 60 * 1000) {
          shouldSendExpireWarnNotify = true;
          subscription.lastExpireWarnNotificationAt = now;
        }
      }
    }

    if (shouldSendStorageWarnNotify || shouldSendExpireWarnNotify || subscription.isModified()) {
      await subscription.save();
    }

    const liveRemaining = await LiveUsageService.getRemainingLiveMinutes(parentUserId);

    const langQuery = Array.isArray(req.query.lang) ? req.query.lang[0] : req.query.lang;
    const rawLang = langQuery || req.headers['accept-language'] || (req as any).user?.languageCode || 'en';
    const cleanLang = normalizeLangCode(rawLang);

    const periodStartWindow = subscription.startAt
      ? new Date(subscription.startAt.getTime() - 10000)
      : new Date(0);
    const subTxn = subscription.txnId ? String(subscription.txnId) : '';
    const subRef = subscription.providerRef ? String(subscription.providerRef) : '';

    const [basePlanDoc, baseOrder] = await Promise.all([
      subscription.planSnapshot?.planId
        ? Plan.findOne({ planId: subscription.planSnapshot.planId }).lean().catch(() => null)
        : Promise.resolve(null),
      subTxn || subRef
        ? Order.findOne({
            parentUserId,
            type: 'plan',
            $or: [
              ...(subTxn
                ? [{ txnId: subTxn }, { providerPaymentId: subTxn }, { providerOrderId: subTxn }]
                : []),
              ...(subRef
                ? [
                    { providerPaymentId: subRef },
                    { providerOrderId: subRef },
                    { providerPurchaseToken: subRef },
                  ]
                : []),
            ],
          })
            .sort({ createdAt: -1 })
            .lean()
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    const parentTxnCandidates = Array.from(
      new Set([subTxn, (baseOrder as any)?.txnId].filter(Boolean).map(String))
    );
    const parentPaymentId = (baseOrder as any)?.providerPaymentId || (subRef.startsWith('pay_') ? subRef : '');

    const activePeriodAddonOrders = await Order.find({
      parentUserId,
      type: { $in: ['storage_addon', 'live_addon'] },
      status: 'completed',
      $or: [
        ...(parentTxnCandidates.length > 0
          ? [
              { 'metadata.parentTxnId': { $in: parentTxnCandidates } },
              ...parentTxnCandidates.map((t) => ({
                txnId: new RegExp(`^${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_`),
              })),
            ]
          : []),
        ...(parentPaymentId ? [{ providerPaymentId: parentPaymentId }] : []),
        ...(subscription.expireAt ? [{ validityEnd: subscription.expireAt }] : []),
        { createdAt: { $gte: periodStartWindow } },
      ],
    })
      .sort({ createdAt: 1 })
      .lean()
      .catch(() => [] as any[]);

    const resolvedAddonIds = Array.from(
      new Set(activePeriodAddonOrders.map((o: any) => o.addonId).filter(Boolean))
    );
    const addonDocs = resolvedAddonIds.length > 0
      ? await AddonPlan.find(
          { addonId: { $in: resolvedAddonIds } },
          { addonId: 1, name: 1, nameI18n: 1, storageBytes: 1, liveMinutes: 1 }
        ).lean().catch(() => [] as any[])
      : [];
    const addonMap = new Map<string, any>(addonDocs.map((a: any) => [String(a.addonId), a]));

    let totalLiveAddonMinutesPurchased = 0;
    try {
      const liveAddonOrders = activePeriodAddonOrders.filter((o: any) => o.type === 'live_addon');
      totalLiveAddonMinutesPurchased = liveAddonOrders.reduce((sum: number, o: any) => {
        const mins = ((o.metadata as any)?.liveMinutes as number) || (o.planLabel ? parseInt(o.planLabel.match(/\d+/)?.[0] || '0') : 0);
        return sum + mins;
      }, 0);
      if ((subscription as any).liveAddon?.liveMinutes) {
        totalLiveAddonMinutesPurchased = Math.max(totalLiveAddonMinutesPurchased, (subscription as any).liveAddon.liveMinutes);
      }
    } catch (_) {}
    totalLiveAddonMinutesPurchased = Math.max(totalLiveAddonMinutesPurchased, liveRemaining.addonPoolRemaining);

    const subRegion = String(subscription.region || '').toUpperCase();
    const inferredCurrency = subRegion === 'IN_INR' || subRegion === 'IN' ? '₹' : (subRegion ? '$' : '₹');
    const billingCurrency =
      (baseOrder as any)?.currency ||
      (subscription.planSnapshot as any)?.currency ||
      inferredCurrency;
    const basePlanPrice =
      (baseOrder as any)?.amount !== undefined && (baseOrder as any)?.amount !== null
        ? Number((baseOrder as any).amount)
        : Number((subscription.planSnapshot as any)?.price ?? 0);

    const resolveAddonName = (o: any, fallback: string) => {
      const aDoc = o.addonId ? addonMap.get(String(o.addonId)) : null;
      const locName = aDoc?.nameI18n?.[cleanLang] || aDoc?.nameI18n?.en || aDoc?.name;
      return String(locName || o.planLabel || fallback).replace(/\s*\(Advance Queued\)\s*$/i, '');
    };

    const storageAddonsSummary = activePeriodAddonOrders
      .filter((o: any) => o.type === 'storage_addon')
      .map((o: any) => {
        const aDoc = o.addonId ? addonMap.get(String(o.addonId)) : null;
        return {
          addonId: o.addonId || '',
          name: resolveAddonName(o, 'Storage Booster'),
          storageBytes: Number(aDoc?.storageBytes || o.metadata?.storageBytes || 0),
          price: Number(o.amount || 0),
          currency: o.currency || billingCurrency,
          purchasedAt: o.createdAt,
        };
      });
    const liveAddonsSummary = activePeriodAddonOrders
      .filter((o: any) => o.type === 'live_addon')
      .map((o: any) => {
        const aDoc = o.addonId ? addonMap.get(String(o.addonId)) : null;
        return {
          addonId: o.addonId || '',
          name: resolveAddonName(o, 'Live Minutes Booster'),
          liveMinutes: Number(aDoc?.liveMinutes || o.metadata?.liveMinutes || 0),
          price: Number(o.amount || 0),
          currency: o.currency || billingCurrency,
          purchasedAt: o.createdAt,
        };
      });
    const storageAddonTotal = Number(storageAddonsSummary.reduce((sum: number, a: any) => sum + a.price, 0).toFixed(2));
    const liveAddonTotal = Number(liveAddonsSummary.reduce((sum: number, a: any) => sum + a.price, 0).toFixed(2));
    const billingBreakdown = {
      currency: billingCurrency,
      basePlanPrice,
      storageAddonTotal,
      liveAddonTotal,
      totalAmount: Number((basePlanPrice + storageAddonTotal + liveAddonTotal).toFixed(2)),
      storageAddons: storageAddonsSummary,
      liveAddons: liveAddonsSummary,
    };

    const subObj: any = typeof subscription.toObject === 'function' ? subscription.toObject() : { ...subscription };
    const snapSource = basePlanDoc
      ? {
          ...(subObj.planSnapshot || {}),
          name: basePlanDoc.name || subObj.planSnapshot?.name,
          nameI18n: (basePlanDoc as any).nameI18n || subObj.planSnapshot?.nameI18n,
          features: Array.isArray(basePlanDoc.features) && basePlanDoc.features.length > 0
            ? basePlanDoc.features
            : subObj.planSnapshot?.features,
          featuresI18n: (basePlanDoc as any).featuresI18n || subObj.planSnapshot?.featuresI18n,
          allFeatures: (basePlanDoc as any).allFeatures || subObj.planSnapshot?.allFeatureItems,
          allFeaturesI18n: (basePlanDoc as any).allFeaturesI18n,
        }
      : subObj.planSnapshot;
    const resolvedSnap = resolvePlanLocalizedFields(snapSource, cleanLang);

    subObj.planSnapshot = {
      ...(subObj.planSnapshot || {}),
      name: resolvedSnap.localizedName || subObj.planSnapshot?.name || 'Protection Plan',
      price: basePlanPrice,
      currency: billingCurrency,
      nameI18n: (snapSource as any)?.nameI18n,
      features: resolvedSnap.features.length > 0 ? resolvedSnap.features : (subObj.planSnapshot?.features || []),
      featuresI18n: resolvedSnap.featuresI18n,
      featureItems: resolvedSnap.featureItems,
      allFeatureItems: resolvedSnap.allFeatureItems,
      liveLimitPerDayInMinutes:
        subObj.planSnapshot?.liveLimitPerDayInMinutes ??
        subObj.planSnapshot?.liveLimitPerDay ??
        (basePlanDoc as any)?.liveLimitPerDayInMinutes ??
        liveRemaining.dailyLimit,
      liveLimitPerDay:
        subObj.planSnapshot?.liveLimitPerDay ??
        subObj.planSnapshot?.liveLimitPerDayInMinutes ??
        (basePlanDoc as any)?.liveLimitPerDayInMinutes ??
        liveRemaining.dailyLimit,
      liveLimitTotalInMinute:
        subObj.planSnapshot?.liveLimitTotalInMinute ??
        subObj.planSnapshot?.liveMinutesTotal ??
        (basePlanDoc as any)?.liveLimitTotalInMinute ??
        liveRemaining.planTotalLimit,
      liveMinutesTotal:
        subObj.planSnapshot?.liveMinutesTotal ??
        subObj.planSnapshot?.liveLimitTotalInMinute ??
        (basePlanDoc as any)?.liveLimitTotalInMinute ??
        liveRemaining.planTotalLimit,
      deviceLimit: subObj.planSnapshot?.deviceLimit ?? (basePlanDoc as any)?.deviceLimit ?? 1,
    };

    const addonSecondsUsed = liveUsageDoc
      ? liveUsageDoc.addonSecondsUsed !== undefined
        ? liveUsageDoc.addonSecondsUsed
        : Math.round((liveUsageDoc.addonMinutesUsed || 0) * 60)
      : 0;
    const totalLiveAddonSecondsPurchased = Math.max(totalLiveAddonMinutesPurchased * 60, liveRemaining.addonPoolRemainingSeconds);
    const totalLiveAddonSecondsUsed = Math.max(0, totalLiveAddonSecondsPurchased - liveRemaining.addonPoolRemainingSeconds);
    const totalLiveAddonMinutesUsed = Number((totalLiveAddonSecondsUsed / 60).toFixed(2));

    const {
      recentRevokedNotice,
      recentFailedProcessingNotice,
      recentApprovedProcessingNotice,
    } = await resolveLifecycleNotices({
      parentUserId,
      billingCurrency,
      subObj,
    });

    const isPlanRefunded = Boolean(
      subscription.status === 'expired' &&
        ((baseOrder as any)?.status === 'refunded' ||
          (recentRevokedNotice && !recentRevokedNotice.isAddonOnly))
    );

    return res.json({
      success: true,
      subscription: subObj,
      hasEverPurchasedPlan,
      hasQueuedPlan,
      isPlanRefunded,
      queuedPlan: subscription.queuedPlan,
      recentRevokedNotice,
      recentFailedProcessingNotice,
      recentApprovedProcessingNotice,
      billingBreakdown,
      lastPurchasedStorageAddonId: subscription.lastPurchasedStorageAddonId,
      lastPurchasedLiveAddonId: subscription.lastPurchasedLiveAddonId,
      storageUsage,
      liveUsage: {
        dayKey,
        monthKey,
        dailyMinutesUsed: liveRemaining.dailyUsed,
        dailySecondsUsed: liveRemaining.dailyUsedSeconds,
        dailyLimit: liveRemaining.dailyLimit,
        dailyLimitSeconds: liveRemaining.dailyLimitSeconds,
        remainingDailyMinutes: liveRemaining.dailyRemaining,
        remainingDailySeconds: liveRemaining.dailyRemainingSeconds,
        planTotalLimit: liveRemaining.planTotalLimit,
        planTotalLimitSeconds: liveRemaining.planTotalLimitSeconds,
        planTotalUsed: liveRemaining.planTotalUsed,
        planTotalUsedSeconds: liveRemaining.planTotalUsedSeconds,
        planTotalRemaining: liveRemaining.planTotalRemaining,
        planTotalRemainingSeconds: liveRemaining.planTotalRemainingSeconds,
        basePlanRemainingToday: liveRemaining.basePlanRemainingToday,
        basePlanRemainingTodaySeconds: liveRemaining.basePlanRemainingTodaySeconds,
        addonPool: liveRemaining.addonPoolRemaining,
        addonPoolSeconds: liveRemaining.addonPoolRemainingSeconds,
        addonMinutesUsed,
        addonSecondsUsed,
        remainingAddonPool: liveRemaining.addonPoolRemaining,
        remainingAddonPoolSeconds: liveRemaining.addonPoolRemainingSeconds,
        totalRemainingLiveMinutes: liveRemaining.totalRemaining,
        totalRemainingLiveSeconds: liveRemaining.totalRemainingSeconds,
        totalAddonMinutesPurchased: totalLiveAddonMinutesPurchased,
        totalAddonSecondsPurchased: totalLiveAddonSecondsPurchased,
        totalAddonMinutesUsed: totalLiveAddonMinutesUsed,
        totalAddonSecondsUsed: totalLiveAddonSecondsUsed,
        liveSessionMaxMin: options.liveSessionMaxMin || 5,
      },
      alerts: {
        isStorageWarn,
        usagePercent,
        storageWarnPercent,
        storageWarnNotificationIntervalMin: storageWarnIntervalMin,
        shouldSendStorageWarnNotify,
        isPlanExpired,
        isGracePeriodActive,
        isGraceExpired,
        backupHours,
        graceEndsAt: subscription.graceEndsAt.toISOString(),
        hasQueuedPlan,
        shouldSendExpireWarnNotify: hasQueuedPlan ? false : shouldSendExpireWarnNotify,
        liveSessionMaxMin: options.liveSessionMaxMin || 5,
        statusGoodUntilStorage: options.statusGoodUntilStorage || 50,
        statusAverageUntilStorage: options.statusAverageUntilStorage || 80,
        statusBadAboveStorage: options.statusBadAboveStorage || 80,
        configOptions: {
          liveSessionMaxMin: options.liveSessionMaxMin || 5,
          statusGoodUntilStorage: options.statusGoodUntilStorage || 50,
          statusAverageUntilStorage: options.statusAverageUntilStorage || 80,
          statusBadAboveStorage: options.statusBadAboveStorage || 80,
          trialExpringSoonWarDialogIntervalInMinute: options.trialExpringSoonWarDialogIntervalInMinute || 120,
          trialExpringSoonWarDialogBeforeTimeInMinute: options.trialExpringSoonWarDialogBeforeTimeInMinute || 240,
          trialExpringSoonWarNotificationIntervalInMinute: options.trialExpringSoonWarNotificationIntervalInMinute || 120,
          trialExpringSoonWarNotificationBeforeTimeInMinute: options.trialExpringSoonWarNotificationBeforeTimeInMinute || 240,
          trialExpiredWarNotificationAfterTimeInMinute: options.trialExpiredWarNotificationAfterTimeInMinute || 60,
          trialExpiredWarNotificationIntervalInMinute: options.trialExpiredWarNotificationIntervalInMinute || 120,
          trialExpiredWarDialogAfterTimeInMinute: options.trialExpiredWarDialogAfterTimeInMinute || 60,
          trialExpiredWarDialogIntervalInMinute: options.trialExpiredWarDialogIntervalInMinute || 120,
          expringSoonWarDialogIntervalInMinute: options.expringSoonWarDialogIntervalInMinute || 1440,
          expringSoonWarDialogBeforeTimeInMinute: options.expringSoonWarDialogBeforeTimeInMinute || 4320,
          expringSoonWarNotificationIntervalInMinute: options.expringSoonWarNotificationIntervalInMinute || 1440,
          expringSoonWarNotificationBeforeTimeInMinute: options.expringSoonWarNotificationBeforeTimeInMinute || 4320,
          expiredWarNotificationAfterTimeInMinute: options.expiredWarNotificationAfterTimeInMinute || 60,
          expiredWarNotificationIntervalInMinute: options.expiredWarNotificationIntervalInMinute || 1440,
          expiredWarDialogAfterTimeInMinute: options.expiredWarDialogAfterTimeInMinute || 60,
          expiredWarDialogIntervalInMinute: options.expiredWarDialogIntervalInMinute || 1440,
          storageWarnNotificationPercent: options.storageWarnNotificationPercent || 80,
          storageWarnNotificationIntervalInMinute: options.storageWarnNotificationIntervalInMinute || 120,
          storageWarnDialogPercent: options.storageWarnDialogPercent || 80,
          storageWarnDialogIntervalInMinute: options.storageWarnDialogIntervalInMinute || 120,
          permissionOffWarNotificationIntervalInMinute: options.permissionOffWarNotificationIntervalInMinute || 1440,
          permissionOffWarNotificationAfterTimeInMinute: options.permissionOffWarNotificationAfterTimeInMinute || 4320,
          permissionOffWarDialogIntervalInMinute: options.permissionOffWarDialogIntervalInMinute || 1440,
          permissionOffWarDialogAfterTimeInMinute: options.permissionOffWarDialogAfterTimeInMinute || 4320,
          appRemovedWarNotificationIntervalInMinute: options.appRemovedWarNotificationIntervalInMinute || 1440,
          appRemovedWarNotificationAfterTimeInMinute: options.appRemovedWarNotificationAfterTimeInMinute || 4320,
          appRemovedWarDialogIntervalInMinute: options.appRemovedWarDialogIntervalInMinute || 1440,
          appRemovedWarDialogAfterTimeInMinute: options.appRemovedWarDialogAfterTimeInMinute || 4320,
        },
      },
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message });
  }
};

/**
 * Get Orders / Purchase History for Parent User (§11)
 */
export const getPurchaseHistory = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const rawOrders = await Order.find({ parentUserId }).sort({ createdAt: -1 }).limit(500).lean();
    const now = new Date();

    const planIds = Array.from(
      new Set(rawOrders.map((o: any) => o.planId).filter((id: any) => typeof id === 'string' && id.trim().length > 0))
    );
    const addonIds = Array.from(
      new Set(
        rawOrders
          .flatMap((o: any) => [o.addonId, o.metadata?.bundledStorageAddonId, o.metadata?.bundledLiveAddonId])
          .filter((id: any) => typeof id === 'string' && id.trim().length > 0)
      )
    );

    const [planDocs, addonDocs, parentUserDoc] = await Promise.all([
      planIds.length > 0 ? Plan.find({ planId: { $in: planIds } }).lean() : Promise.resolve([]),
      addonIds.length > 0 ? AddonPlan.find({ addonId: { $in: addonIds } }).lean() : Promise.resolve([]),
      User.findById(parentUserId).select('name email phoneNumber firebaseUid createdAt').lean(),
    ]);
    const planById = new Map<string, any>(planDocs.map((p: any) => [p.planId, p]));
    const addonById = new Map<string, any>(addonDocs.map((a: any) => [a.addonId, a]));

    // Auto-reconcile queued orders in one bulk update: if validityStart has arrived or passed, update status to completed
    const dueQueuedIds: any[] = [];
    for (const o of rawOrders) {
      if (o.status === 'queued' && o.validityStart && new Date(o.validityStart) <= now) {
        o.status = 'completed';
        (o as any).planStatus = 'active';
        if (!(o as any).activatedAt) (o as any).activatedAt = now;
        dueQueuedIds.push(o._id);
      }
    }
    if (dueQueuedIds.length > 0) {
      await Order.updateMany(
        { _id: { $in: dueQueuedIds } },
        { $set: { status: 'completed', planStatus: 'active', activatedAt: now } }
      ).catch(() => {});
    }

    // Backfill the two-part display statuses for legacy orders that pre-date these fields
    const deriveStatuses = (st: string): { paymentStatus: string; planStatus: string } => {
      switch (st) {
        case 'completed':
        case 'success': return { paymentStatus: 'paid', planStatus: 'active' };
        case 'queued': return { paymentStatus: 'paid', planStatus: 'pending_to_active' };
        case 'cancelled': return { paymentStatus: 'cancelled', planStatus: 'in_active' };
        case 'failed': return { paymentStatus: 'failed', planStatus: 'in_active' };
        case 'refunded': return { paymentStatus: 'refunded', planStatus: 'in_active' };
        default: return { paymentStatus: 'processing', planStatus: 'processing' };
      }
    };
    for (const o of rawOrders) {
      if (
        (!(o as any).paymentProvider || (o as any).paymentProvider === 'none') &&
        (String((o as any).txnId || '').startsWith('trial_') || (o as any).metadata?.isTrial === true)
      ) {
        (o as any).paymentProvider = 'trial';
      }
      const d = deriveStatuses(o.status as any);
      if (!(o as any).paymentStatus) (o as any).paymentStatus = d.paymentStatus;
      if (!(o as any).planStatus) (o as any).planStatus = d.planStatus;

      // Sanitization: If payment is cancelled or failed, plan NEVER activated and has NO validity period
      if ((o as any).paymentStatus === 'cancelled' || (o as any).paymentStatus === 'failed') {
        (o as any).activatedAt = null;
        (o as any).validityStart = null;
        (o as any).validityEnd = null;
      }

      // Display-only timestamp backfill for legacy orders that pre-date timeline fields
      if ((o as any).planStatus === 'active' && !(o as any).activatedAt) {
        const isAddonOrder = o.type === 'storage_addon' || o.type === 'live_addon';
        (o as any).activatedAt = isAddonOrder
          ? ((o as any).updatedAt || (o as any).createdAt)
          : ((o as any).validityStart || (o as any).updatedAt || (o as any).createdAt);
      }
      if (((o as any).paymentStatus === 'failed' || (o as any).paymentStatus === 'cancelled') && !(o as any).failedAt) {
        (o as any).failedAt = (o as any).updatedAt || (o as any).createdAt;
      }

      // Attach Plan / Add-on quota & capability specs for rich invoices & support tickets
      if (o.type === 'plan' && (o as any).planId) {
        const pDoc = planById.get((o as any).planId);
        if (pDoc) {
          (o as any).planDetails = {
            planId: pDoc.planId,
            name: pDoc.name,
            storageBytes: Number(pDoc.storageBytes || 0),
            liveLimitPerDayInMinutes: Number(pDoc.liveLimitPerDayInMinutes || 0),
            liveLimitTotalInMinute: Number(pDoc.liveLimitTotalInMinute || 0),
            deviceLimit: Number(pDoc.deviceLimit || 0),
            planDurationValueInMinute: Number(pDoc.planDurationValueInMinute || 0),
            planDurationUnit: pDoc.planDurationUnit || 'minutes',
            graceTimeInMinute: Number(pDoc.graceTimeInMinute || 0),
          };
        }
      } else if ((o.type === 'storage_addon' || o.type === 'live_addon') && (o as any).addonId) {
        const aDoc = addonById.get((o as any).addonId);
        if (aDoc) {
          (o as any).addonDetails = {
            addonId: aDoc.addonId,
            name: aDoc.name,
            type: aDoc.type,
            storageBytes: Number(aDoc.storageBytes || 0),
            liveMinutes: Number(aDoc.liveMinutes || 0),
          };
        }
      }
    }

    // Group addons under their respective parent plan
    const planOrders: any[] = [];
    const standaloneAddons: any[] = [];

    for (const order of rawOrders) {
      if (order.type === 'plan') {
        (order as any).addons = [];
        planOrders.push(order);
      }
    }

    for (const order of rawOrders) {
      if (order.type === 'storage_addon' || order.type === 'live_addon') {
        const parentTxnId = order.metadata?.parentTxnId;
        const parentOrderId = order.metadata?.parentOrderId;
        const isOrderPaidOrQueued =
          order.status === 'completed' ||
          order.status === 'queued' ||
          (order as any).paymentStatus === 'paid';
        const matchingPlan = planOrders.find((p) => {
          if (parentOrderId && String(p._id) === String(parentOrderId)) return true;
          if (parentTxnId && p.txnId === parentTxnId) return true;
          if (p.providerOrderId && order.providerOrderId && p.providerOrderId === order.providerOrderId) return true;
          if (p.txnId && order.txnId && order.txnId.startsWith(`${p.txnId}_`)) return true;
          const isPlanPaidOrQueued =
            p.status === 'completed' ||
            p.status === 'queued' ||
            (p as any).paymentStatus === 'paid';
          if (
            isOrderPaidOrQueued &&
            isPlanPaidOrQueued &&
            p.validityEnd &&
            order.validityEnd &&
            new Date(p.validityEnd).getTime() === new Date(order.validityEnd).getTime()
          ) {
            return true;
          }
          return false;
        });

        const isBundled = Boolean(
          matchingPlan &&
            (order.metadata?.isBundledWithPlan === true ||
              order.metadata?.bundledWithPlan === true ||
              order.metadata?.queued === true ||
              (parentOrderId && String(matchingPlan._id) === String(parentOrderId)) ||
              (parentTxnId && matchingPlan.txnId === parentTxnId) ||
              (matchingPlan.providerOrderId && order.providerOrderId && matchingPlan.providerOrderId === order.providerOrderId) ||
              (matchingPlan.txnId && order.txnId && order.txnId.startsWith(`${matchingPlan.txnId}_`)))
        );
        (order as any).isBundledWithPlan = isBundled;

        if (matchingPlan) {
          matchingPlan.addons.push(order);
        } else {
          standaloneAddons.push(order);
        }
      }
    }

    for (const pOrder of planOrders) {
      const basePlanAmount = Math.round(Number(pOrder.amount ?? 0) * 100) / 100;
      const addonsList = (pOrder.addons || []) as any[];
      const paidAddons = addonsList.filter((a) => (a.paymentStatus || 'paid') === 'paid');
      const bundledAddonsAmount = Math.round(
        paidAddons
          .filter((a) => a.isBundledWithPlan)
          .reduce((s, a) => s + Number(a.amount ?? 0), 0) * 100
      ) / 100;
      const separateAddonsAmount = Math.round(
        paidAddons
          .filter((a) => !a.isBundledWithPlan)
          .reduce((s, a) => s + Number(a.amount ?? 0), 0) * 100
      ) / 100;
      pOrder.billingSummary = {
        basePlanAmount,
        bundledAddonsAmount,
        separateAddonsAmount,
        totalAddonsAmount: Math.round((bundledAddonsAmount + separateAddonsAmount) * 100) / 100,
        initialCheckoutTotal: Math.round((basePlanAmount + bundledAddonsAmount) * 100) / 100,
        totalPaidCombined: Math.round((basePlanAmount + bundledAddonsAmount + separateAddonsAmount) * 100) / 100,
      };
    }

    const allGrouped = [...planOrders, ...standaloneAddons].sort((a: any, b: any) => {
      const ta = a?.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tb = b?.createdAt ? new Date(b.createdAt).getTime() : 0;
      return tb - ta;
    });

    // Summary counts across all grouped orders (used by Web filter pills)
    const counts = {
      all: allGrouped.length,
      paid: 0,
      processing: 0,
      refunded: 0,
      failed: 0,
      razorpay: 0,
      google_play: 0,
    };
    for (const g of allGrouped) {
      const pSt = String(g.paymentStatus || '').toLowerCase();
      const prov = String(g.paymentProvider || '').toLowerCase();
      if (pSt === 'paid') counts.paid++;
      else if (pSt === 'processing') counts.processing++;
      else if (pSt === 'refunded') counts.refunded++;
      else if (pSt === 'failed' || pSt === 'cancelled') counts.failed++;
      if (prov === 'razorpay') counts.razorpay++;
      else if (prov === 'google_play' || String(g.txnId || '').startsWith('GPA.')) counts.google_play++;
    }

    // Optional filtering & pagination (backwards-compatible when omitted)
    const statusFilter = String(req.query?.status || '').trim().toLowerCase();
    const providerFilter = String(req.query?.provider || '').trim().toLowerCase();
    const searchQ = String(req.query?.q || '').trim().toLowerCase();
    const hasPaginationParam = req.query?.page !== undefined || req.query?.limit !== undefined;

    let filteredGrouped = allGrouped;
    if (statusFilter && statusFilter !== 'all') {
      filteredGrouped = filteredGrouped.filter((g) => {
        const pSt = String(g.paymentStatus || '').toLowerCase();
        if (statusFilter === 'failed' || statusFilter === 'failed_cancelled') {
          return pSt === 'failed' || pSt === 'cancelled';
        }
        return pSt === statusFilter;
      });
    }
    if (providerFilter && providerFilter !== 'all') {
      filteredGrouped = filteredGrouped.filter((g) => {
        const prov = String(g.paymentProvider || '').toLowerCase();
        if (providerFilter === 'google_play') {
          return prov === 'google_play' || String(g.txnId || '').startsWith('GPA.');
        }
        return prov === providerFilter;
      });
    }
    if (searchQ) {
      filteredGrouped = filteredGrouped.filter((g) => {
        const hay = [
          g.planLabel,
          g.txnId,
          g.providerOrderId,
          g.providerPaymentId,
          g._id,
          g.refundInfo?.refundId,
          ...(Array.isArray(g.addons) ? g.addons.map((a: any) => `${a.planLabel} ${a.txnId} ${a.providerPaymentId}`) : []),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return hay.includes(searchQ);
      });
    }

    const totalFiltered = filteredGrouped.length;
    let pagedGrouped = filteredGrouped;
    let pagination: any = null;
    if (hasPaginationParam) {
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '15'), 10) || 15));
      const startIdx = (page - 1) * limit;
      pagedGrouped = filteredGrouped.slice(startIdx, startIdx + limit);
      const totalPages = Math.max(1, Math.ceil(totalFiltered / limit));
      pagination = {
        page,
        limit,
        total: totalFiltered,
        totalPages,
        hasMore: page < totalPages,
      };
    }

    // When paginated, return only the orders belonging to the requested page (never dump 500 raw orders)
    const pagedOrdersFlat = hasPaginationParam
      ? pagedGrouped.flatMap((g: any) => (Array.isArray(g?.addons) && g.addons.length > 0 ? [g, ...g.addons] : [g]))
      : rawOrders;

    return res.json({
      success: true,
      orders: pagedOrdersFlat,
      groupedOrders: pagedGrouped,
      counts,
      ...(pagination ? { pagination } : {}),
      accountSummary: parentUserDoc
        ? {
            id: String(parentUserDoc._id),
            name: parentUserDoc.name || '',
            email: parentUserDoc.email || '',
            phoneNumber: parentUserDoc.phoneNumber || '',
            firebaseUid: parentUserDoc.firebaseUid || '',
            createdAt: parentUserDoc.createdAt || null,
          }
        : null,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message });
  }
};

/**
 * Delete Account (Permanent Account, Data, Devices, Purchases & Storage Wipe)
 */
export const deleteAccount = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    console.warn(`[DELETE-ACCOUNT] Starting permanent data & account wipe for parent hash=${hashId(parentUserId)}`);

    // Resolve user record to get phone number, email, firebaseUid, and Mongo ObjectId
    const user = await User.findById(parentUserId) || ((req as any).user?.phoneNumber ? await User.findOne({ phoneNumber: (req as any).user.phoneNumber }) : null);

    // Require fresh Firebase re-authentication (<= 5 min) when Firebase identity exists
    const firebaseIdToken = String(req.body?.firebaseIdToken || req.headers['x-firebase-id-token'] || '').trim();
    let verifiedFirebaseUid: string | null = null;
    let verifiedFirebaseEmail: string | null = null;
    if (ensureFirebaseAdminInitialized() && (user?.firebaseUid || user?.email)) {
      if (!firebaseIdToken) {
        return res.status(401).json({
          success: false,
          code: 'REAUTH_REQUIRED',
          message: 'Please re-authenticate to confirm account deletion.',
        });
      }
      try {
        const decoded = await verifyFirebaseToken(firebaseIdToken);
        verifiedFirebaseUid = decoded.uid || null;
        verifiedFirebaseEmail = decoded.email || null;
        const uidMatches = user?.firebaseUid ? decoded.uid === user.firebaseUid : false;
        const emailMatches = user?.email && decoded.email
          ? decoded.email.toLowerCase().trim() === user.email.toLowerCase().trim()
          : false;
        if (!uidMatches && !emailMatches) {
          return res.status(401).json({
            success: false,
            code: 'REAUTH_REQUIRED',
            message: 'Verification account does not match signed-in account.',
          });
        }
        const authTimeSec = Number(decoded.auth_time || 0);
        const ageSec = Math.floor(Date.now() / 1000) - authTimeSec;
        if (!authTimeSec || ageSec > 300) {
          return res.status(401).json({
            success: false,
            code: 'REAUTH_REQUIRED',
            message: 'Verification expired. Please re-authenticate and try again.',
          });
        }
      } catch (reauthErr: any) {
        return res.status(401).json({
          success: false,
          code: 'REAUTH_REQUIRED',
          message: reauthErr?.message || 'Re-authentication failed. Please try again.',
        });
      }
    }
    const userObjId = user?._id || (mongoose.isValidObjectId(parentUserId) ? new mongoose.Types.ObjectId(parentUserId) : null);
    const parentUserIds: any[] = [parentUserId];
    if (userObjId) parentUserIds.push(userObjId.toString());
    if (user?._id) parentUserIds.push(user._id.toString());
    const uniqueParentUserIds = Array.from(new Set(parentUserIds));

    // 1. Find ALL devices connected to this parent (handling both ObjectId and String formats)
    const devices = await Device.find({
      $or: [
        { parentUserId: { $in: [userObjId, parentUserId].filter(Boolean) } },
        { parentUserId: { $in: uniqueParentUserIds } },
      ],
    });

    const deviceIds = Array.from(new Set(devices.map((d) => d.deviceId).filter(Boolean)));
    console.log(`[DELETE-ACCOUNT] Found ${devices.length} devices for parent hash=${hashId(parentUserId)}`);

    // 2. Erase each device data and signal child
    for (const dev of devices) {
      try {
        // Erase media in R2 + all Mongo text/log collections
        await StorageDeleteService.eraseAllDeviceData(dev.deviceId, parentUserId);

        // Signal child via Socket to unpair immediately
        try {
          getSignalingIo()?.to(dev.deviceId).emit('remote-command', { command: 'UNPAIR', deviceId: dev.deviceId });
        } catch (_) {}

        // Send high-priority wipe & unpair signal via FCM to child
        if (dev.fcmToken) {
          await sendFcmDataCommand(dev.fcmToken, 'DELETE_ACCOUNT_WIPE', {
            command: 'UNPAIR_AND_WIPE_LOCAL',
            action: 'UNPAIR',
          }, dev.deviceId).catch(() => {});
        }

        // Invalidate Redis/Cache keys and revoke deviceToken for this device
        try {
          await cacheService.set(`dev_auth:${dev.deviceId}`, 'revoked', 86400);
          await cacheService.del([
            cacheService.keys.appLimits(dev.deviceId),
            cacheService.keys.appBlocks(dev.deviceId),
            cacheService.keys.deviceRules(dev.deviceId),
            cacheService.keys.deviceInfo(dev.deviceId),
          ]);
        } catch (_) {}
      } catch (err: any) {
        console.error(`[DELETE-ACCOUNT-DEVICE-ERROR] hash=${hashId(dev.deviceId)}: ${err?.message}`);
      }
    }

    // 3. Remove all device-level records (rules, limits, contacts, schedules, tombstones)
    if (deviceIds.length > 0) {
      await Promise.all([
        AppLimit.deleteMany({ deviceId: { $in: deviceIds } }),
        AppBlockRule.deleteMany({ deviceId: { $in: deviceIds } }),
        Contact.deleteMany({ deviceId: { $in: deviceIds } }),
        ScheduleConfig.deleteMany({ deviceId: { $in: deviceIds } }),
        DeletedRecording.deleteMany({ deviceId: { $in: deviceIds } }),
      ]);
    }

    // 4. Remove all Device documents belonging to this parent
    await Device.deleteMany({
      $or: [
        { parentUserId: { $in: [userObjId, parentUserId].filter(Boolean) } },
        { parentUserId: { $in: uniqueParentUserIds } },
        ...(deviceIds.length > 0 ? [{ deviceId: { $in: deviceIds } }] : []),
      ],
    });

    // 5. Remove all Parent-level data: Subscriptions, Orders, LiveUsage, StorageUsage, User
    // CRITICAL: TrialLedger is PRESERVED so that if the parent re-registers with the same email, phone, or device ID,
    // the Free Trial will NEVER be offered again!
    const phoneFilter = user?.phoneNumber || (req as any).user?.phoneNumber;
    const emailFilter = (user?.email || (req as any).user?.email || '').toLowerCase().trim();
    const normEmailFilter = emailFilter ? normalizeEmail(emailFilter) : (user?.normalizedEmail || '');

    // Only preserve in TrialLedger if this parent actually consumed a Trial or Paid Plan
    try {
      const [hadSub, hadOrder, hadLedger] = await Promise.all([
        Subscription.exists({ parentUserId: { $in: uniqueParentUserIds } }),
        Order.exists({
          parentUserId: { $in: uniqueParentUserIds },
          status: { $in: ['completed', 'paid', 'success', 'queued'] },
        }),
        TrialLedger.exists({
          $or: [
            ...(normEmailFilter ? [{ normalizedEmail: normEmailFilter }] : []),
            ...(emailFilter ? [{ email: emailFilter }] : []),
            ...(phoneFilter ? [{ phoneNumber: phoneFilter }] : []),
            ...(deviceIds.length > 0 ? [{ deviceId: { $in: deviceIds } }] : []),
            ...(uniqueParentUserIds.length > 0 ? [{ parentUserId: { $in: uniqueParentUserIds } }] : []),
          ],
        }),
      ]);

      if (hadSub || hadOrder || hadLedger) {
        const ledgerPromises: any[] = [];
        if (normEmailFilter) {
          ledgerPromises.push(
            TrialLedger.findOneAndUpdate(
              { normalizedEmail: normEmailFilter },
              { normalizedEmail: normEmailFilter, email: emailFilter, usedAt: new Date() },
              { upsert: true }
            )
          );
        }
        if (emailFilter && emailFilter !== normEmailFilter) {
          ledgerPromises.push(
            TrialLedger.findOneAndUpdate(
              { email: emailFilter },
              { email: emailFilter, normalizedEmail: normEmailFilter, usedAt: new Date() },
              { upsert: true }
            )
          );
        }
        if (phoneFilter) {
          ledgerPromises.push(
            TrialLedger.findOneAndUpdate(
              { phoneNumber: phoneFilter },
              { phoneNumber: phoneFilter, email: emailFilter, usedAt: new Date() },
              { upsert: true }
            )
          );
        }
        for (const devId of deviceIds) {
          if (devId) {
            ledgerPromises.push(
              TrialLedger.findOneAndUpdate(
                { deviceId: devId },
                { deviceId: devId, email: emailFilter, usedAt: new Date() },
                { upsert: true }
              )
            );
          }
        }
        await Promise.allSettled(ledgerPromises);
        console.log(`[DELETE-ACCOUNT] Permanently preserved trial prevention in TrialLedger for parent hash=${hashId(parentUserId)}, devices=${deviceIds.length}`);
      } else {
        console.log(`[DELETE-ACCOUNT] No trial or plan used for parent hash=${hashId(parentUserId)} — skipping TrialLedger.`);
      }
    } catch (e: any) {
      console.warn('[DELETE-ACCOUNT] TrialLedger preserve warning:', e?.message);
    }
    // Delete Firebase Auth identities so old credentials cannot log back in (no resurrection)
    let matchedUserIds: string[] = [];
    let fbUids: string[] = [];
    try {
      const usersToDelete = await User.find({
        $or: [
          { _id: { $in: [parentUserId, userObjId].filter(Boolean) } },
          ...(phoneFilter ? [{ phoneNumber: phoneFilter }] : []),
        ],
      }).select('_id firebaseUid email').lean();
      matchedUserIds = usersToDelete.map((u: any) => u._id?.toString()).filter(Boolean) as string[];
      fbUids = Array.from(new Set([user?.firebaseUid, verifiedFirebaseUid, ...usersToDelete.map((u: any) => u.firebaseUid)].filter(Boolean))) as string[];
      const fbEmails = Array.from(new Set([user?.email, verifiedFirebaseEmail, ...usersToDelete.map((u: any) => u.email)].filter(Boolean))) as string[];
      console.log('[DELETE-ACCOUNT] users found:', usersToDelete.length, '| uids count:', fbUids.length, '| emails count:', fbEmails.length);
      await Promise.all([
        ...fbUids.map((uid) => deleteFirebaseUser(uid)),
        ...fbEmails.map((em) => deleteFirebaseUserByEmail(em)),
      ]);
    } catch (e: any) {
      console.warn('[DELETE-ACCOUNT] Firebase user delete warning:', e?.message);
    }

    const allParentUserIdsToWipe = Array.from(new Set([...uniqueParentUserIds, ...matchedUserIds, ...fbUids]));

    await Promise.all([
      Subscription.deleteMany({ parentUserId: { $in: allParentUserIdsToWipe } }),
      LiveUsage.deleteMany({ parentUserId: { $in: allParentUserIdsToWipe } }),
      Order.deleteMany({ parentUserId: { $in: allParentUserIdsToWipe } }),
      User.deleteMany({
        $or: [
          { _id: { $in: [parentUserId, userObjId].filter(Boolean) } },
          ...(phoneFilter ? [{ phoneNumber: phoneFilter }] : []),
        ],
      }),
      ...allParentUserIdsToWipe.flatMap((uid) => [
        cacheService
          .set(`user_session_${uid}`, 'revoked', 365 * 86400)
          .then((ok) => {
            if (!ok) return cacheService.del(`user_session_${uid}`);
          })
          .catch(() => cacheService.del(`user_session_${uid}`).catch(() => {})),
        cacheService.del(`user_exists_${uid}`).catch(() => {}),
        StorageAccountingService.invalidateCache(uid).catch(() => {}),
      ]),
    ]);

    // Delete StorageUsage AFTER User is deleted so in-flight recalculateStorage cannot recreate it
    await StorageUsage.deleteMany({
      $or: [
        { parentUserId: { $in: allParentUserIdsToWipe } },
        ...(deviceIds.length > 0 ? [{ 'perDevice.deviceId': { $in: deviceIds } }] : []),
      ],
    });

    console.warn(`[DELETE-ACCOUNT] Permanently wiped all account, device, storage, purchase and user data for parent hash=${hashId(parentUserId)}`);

    return res.json({
      success: true,
      message: 'Your account and all associated data, media, device connections, and purchase history have been permanently deleted.',
    });
  } catch (err: any) {
    console.error(`[DELETE-ACCOUNT-ERROR] ${err?.message}`);
    return res.status(500).json({ success: false, message: err?.message });
  }
};

export const getAutoDeleteConfig = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    let user = await User.findById(parentUserId);
    if (!user) {
      user = await User.findOne({ _id: parentUserId });
    }

    const configOpts = await ConfigService.getMergedOptions();
    const defaultMins = configOpts?.defaultAutoDeleteMinutes || 10080;

    const devices = await Device.find({ parentUserId: user?._id || parentUserId });
    const perDevice: Record<string, any> = {};
    for (const dev of devices) {
      perDevice[dev.deviceId] = {
        deviceId: dev.deviceId,
        deviceName: dev.deviceName || dev.deviceModel || 'Child Device',
        isEnabled: dev.autoDeleteIsEnabled ?? user?.autoDeleteIsEnabled ?? false,
        minutesOption: dev.autoDeleteMinutes ?? user?.autoDeleteMinutes ?? defaultMins,
        daysOption: dev.autoDeleteDays ?? Math.ceil((dev.autoDeleteMinutes ?? user?.autoDeleteMinutes ?? defaultMins) / 1440),
        categoriesSelected: (dev.autoDeleteCategories && dev.autoDeleteCategories.length > 0)
          ? dev.autoDeleteCategories
          : (user?.autoDeleteCategories ?? ['all']),
      };
    }

    const autoDelete = {
      parentUserId,
      isEnabled: user?.autoDeleteIsEnabled ?? false,
      minutesOption: user?.autoDeleteMinutes ?? defaultMins,
      daysOption: Math.ceil((user?.autoDeleteMinutes ?? defaultMins) / 1440),
      categoriesSelected: user?.autoDeleteCategories ?? ['all'],
      deviceIdsSelected: user?.autoDeleteDeviceIds ?? [],
      perDevice,
    };
    return res.json({ success: true, autoDelete, perDevice });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message });
  }
};

export const updateAutoDeleteConfig = async (req: Request, res: Response) => {
  try {
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    if (!parentUserId) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const { deviceId, isEnabled, minutesOption, daysOption, categoriesSelected, deviceIdsSelected, selectedDeviceIds } = req.body;
    const configOpts = await ConfigService.getMergedOptions();
    const defaultMins = configOpts?.defaultAutoDeleteMinutes || 10080;
    const rawMins = minutesOption !== undefined && minutesOption !== null && minutesOption !== ''
      ? Number(minutesOption)
      : (daysOption !== undefined && daysOption !== null && daysOption !== '' ? Number(daysOption) * 1440 : Number(defaultMins));
    if (!Number.isFinite(rawMins) || rawMins <= 0 || rawMins > 5256000) {
      return res.status(400).json({ success: false, message: 'Invalid auto-delete duration. Must be a positive number of minutes (max 10 years).' });
    }
    const mins = Math.round(rawMins);
    const targetDeviceIds = deviceIdsSelected || selectedDeviceIds;

    let user = await User.findById(parentUserId);
    if (!user) {
      user = await User.findOne({ _id: parentUserId });
    }

    // 1. If deviceId specified, save settings strictly for this device
    if (deviceId) {
      await Device.findOneAndUpdate(
        { deviceId, parentUserId: user?._id || parentUserId },
        {
          $set: {
            autoDeleteIsEnabled: isEnabled !== undefined ? isEnabled : false,
            autoDeleteMinutes: mins,
            autoDeleteDays: Math.ceil(mins / 1440),
            autoDeleteCategories: categoriesSelected || ['all'],
          },
        },
        { new: true }
      );
    } else if (targetDeviceIds && Array.isArray(targetDeviceIds) && targetDeviceIds.length > 0) {
      // 2. If targetDeviceIds array specified, update those devices
      await Device.updateMany(
        { deviceId: { $in: targetDeviceIds }, parentUserId: user?._id || parentUserId },
        {
          $set: {
            autoDeleteIsEnabled: isEnabled !== undefined ? isEnabled : false,
            autoDeleteMinutes: mins,
            autoDeleteDays: Math.ceil(mins / 1440),
            autoDeleteCategories: categoriesSelected || ['all'],
          },
        }
      );
    }

    // 3. Also update User level default settings
    const updateData: any = {
      autoDeleteIsEnabled: isEnabled !== undefined ? isEnabled : false,
      autoDeleteMinutes: mins,
      autoDeleteDays: Math.ceil(mins / 1440),
      autoDeleteCategories: categoriesSelected || ['all'],
    };
    if (targetDeviceIds !== undefined) {
      updateData.autoDeleteDeviceIds = targetDeviceIds;
    }

    user = await User.findByIdAndUpdate(
      parentUserId,
      updateData,
      { new: true }
    );

    if (isEnabled) {
      await StorageDeleteService.executeParentAutoDeletePurge(parentUserId, deviceId);
    }



    const devices = await Device.find({ parentUserId: user?._id || parentUserId });
    const perDevice: Record<string, any> = {};
    for (const dev of devices) {
      perDevice[dev.deviceId] = {
        deviceId: dev.deviceId,
        deviceName: dev.deviceName || dev.deviceModel || 'Child Device',
        isEnabled: dev.autoDeleteIsEnabled ?? user?.autoDeleteIsEnabled ?? false,
        minutesOption: dev.autoDeleteMinutes ?? user?.autoDeleteMinutes ?? defaultMins,
        daysOption: dev.autoDeleteDays ?? Math.ceil((dev.autoDeleteMinutes ?? user?.autoDeleteMinutes ?? defaultMins) / 1440),
        categoriesSelected: (dev.autoDeleteCategories && dev.autoDeleteCategories.length > 0)
          ? dev.autoDeleteCategories
          : (user?.autoDeleteCategories ?? ['all']),
      };
    }

    const autoDelete = {
      parentUserId,
      isEnabled: user?.autoDeleteIsEnabled ?? false,
      minutesOption: user?.autoDeleteMinutes ?? defaultMins,
      daysOption: Math.ceil((user?.autoDeleteMinutes ?? defaultMins) / 1440),
      categoriesSelected: user?.autoDeleteCategories ?? ['all'],
      deviceIdsSelected: user?.autoDeleteDeviceIds ?? [],
      perDevice,
    };

    return res.json({ success: true, autoDelete, perDevice });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message });
  }
};
