import { Plan } from '../models/Plan';
import { AddonPlan } from '../models/AddonPlan';
import { PLAN_NAMES_I18N, ADDON_NAMES_I18N, localizeFeatureItem } from '../config/plansI18n';
import { SUPPORTED_LANG_CODES } from '../utils/lang';

const SUPPORTED_LANGS = SUPPORTED_LANG_CODES;

/**
 * One-time idempotent migration: for any Plan / AddonPlan that is missing
 * nameI18n / featuresI18n, derive and persist them from the static
 * plansI18n.ts dictionary.  Plans that already have the fields are skipped
 * so admin edits made directly in the DB are never overwritten.
 *
 * Safe to call on every boot.
 */
export async function runPlanI18nMigration(): Promise<{ plans: number; addons: number }> {
  let plansMigrated = 0;
  let addonsMigrated = 0;

  try {
    // ── Plans ──
    const plans = await Plan.find({}).lean();

    for (const plan of plans) {
      const p = plan as any;
      const existingNameI18n: Record<string, string> = { ...(p.nameI18n || {}) };
      const existingFeaturesI18n: Record<string, string[]> = { ...(p.featuresI18n || {}) };
      const missingNameLangs = SUPPORTED_LANGS.filter((l) => !existingNameI18n[l]);
      const missingFeatureLangs = SUPPORTED_LANGS.filter(
        (l) => !Array.isArray(existingFeaturesI18n[l]) || existingFeaturesI18n[l].length === 0
      );
      if (missingNameLangs.length === 0 && missingFeatureLangs.length === 0) continue;

      const planId = p.planId as string;
      const englishFeatures: string[] = p.features || [];

      for (const lang of missingNameLangs) {
        existingNameI18n[lang] = PLAN_NAMES_I18N[planId]?.[lang] || p.name || planId;
      }
      for (const lang of missingFeatureLangs) {
        existingFeaturesI18n[lang] = englishFeatures.map((f: string) =>
          lang === 'en' ? f : localizeFeatureItem(f, lang)
        );
      }

      await Plan.updateOne(
        { _id: p._id },
        { $set: { nameI18n: existingNameI18n, featuresI18n: existingFeaturesI18n } }
      );
      plansMigrated++;
    }

    // ── Addon Plans ──
    const addons = await AddonPlan.find({}).lean();

    for (const addon of addons) {
      const a = addon as any;
      const existingNameI18n: Record<string, string> = { ...(a.nameI18n || {}) };
      const missingNameLangs = SUPPORTED_LANGS.filter((l) => !existingNameI18n[l]);
      if (missingNameLangs.length === 0) continue;

      for (const lang of missingNameLangs) {
        existingNameI18n[lang] = ADDON_NAMES_I18N[a.addonId]?.[lang] || a.name || a.addonId;
      }

      await AddonPlan.updateOne(
        { _id: a._id },
        { $set: { nameI18n: existingNameI18n } }
      );
      addonsMigrated++;
    }

    console.log(
      `[PlanMigration] Done. Plans seeded: ${plansMigrated}, Addons seeded: ${addonsMigrated}`
    );
  } catch (err: any) {
    console.error('[PlanMigration] Error during i18n migration:', err?.message);
  }

  return { plans: plansMigrated, addons: addonsMigrated };
}
