import mongoose, { Schema, Document } from 'mongoose';

export type PlanFeatureItem = string | {
  title: string;
  imageUrl?: string | null;
};
export type I18nLangMap = {
  en?: string;
  hi?: string;
  gu?: string;
  es?: string;
  fr?: string;
};

export interface IPlan extends Document {
  planId: string;
  name: string;
  /** Per-language name stored in DB – single source of truth for translations */
  nameI18n?: I18nLangMap;
  type: string; // 'monthly' | 'yearly' | '6_months' | '3_months' | 'quarterly' | 'trial' etc.
  webPriceByRegion: {
    IN_INR: number;
    OTHER_USD: number;
  };
  appPriceByRegion: {
    IN_INR: number;
    OTHER_USD: number;
  };
  discountCompareToApp: number; // integer % shown on web only, e.g. 15 → "15% cheaper than app"
  priceByRegion?: {
    IN_INR: number;
    LOW_USD?: number;
    HIGH_USD?: number;
    OTHER_USD?: number;
  };
  storageBytes: number;
  planDurationValueInMinute: number;
  planDurationUnit: 'minutes' | 'hours' | 'days';
  graceTimeInMinute: number;
  planPriceDiscountPercen: number;
  isTestPlan?: boolean;
  liveLimitTotalInMinute: number;
  liveLimitPerDayInMinutes: number;
  deviceLimit: number;
  features: PlanFeatureItem[];
  /** Per-language feature lists stored in DB – same order as features[] */
  featuresI18n?: Record<string, PlanFeatureItem[]>;
  /** Full feature list shown on the "See all features" screen */
  allFeatures?: PlanFeatureItem[];
  allFeaturesI18n?: Record<string, PlanFeatureItem[]>;
  isActive: boolean;
  isRecommended: boolean;
  isDefaultSelection?: boolean;
  sortOrder: number;
  isAllowSocialAppChatHistory?: boolean;
  isAllowLiveFeatures?: boolean;
}

const PlanSchema: Schema = new Schema(
  {
    planId: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true },
    type: { type: String, default: 'monthly', index: true },
    webPriceByRegion: {
      IN_INR: { type: Number, required: true, default: 299 },
      OTHER_USD: { type: Number, required: true, default: 9.99 },
    },
    appPriceByRegion: {
      IN_INR: { type: Number, required: true, default: 299 },
      OTHER_USD: { type: Number, required: true, default: 9.99 },
    },
    discountCompareToApp: { type: Number, default: 0 },
    priceByRegion: {
      IN_INR: { type: Number },
      LOW_USD: { type: Number },
      HIGH_USD: { type: Number },
      OTHER_USD: { type: Number },
    },
    storageBytes: { type: Number, required: true, default: 10737418240 }, // 10 GB
    planDurationValueInMinute: { type: Number, required: true, default: 43200 }, // 30 days in minutes
    planDurationUnit: { type: String, enum: ['minutes', 'hours', 'days'], default: 'minutes' },
    graceTimeInMinute: { type: Number, default: 4320 }, // 3 days in minutes
    planPriceDiscountPercen: { type: Number, default: 0 },
    isTestPlan: { type: Boolean, default: false, index: true },
    liveLimitTotalInMinute: { type: Number, default: 60 },
    liveLimitPerDayInMinutes: { type: Number, default: 15 },
    deviceLimit: { type: Number, default: 3 },
    features: [{ type: Schema.Types.Mixed }],
    featuresI18n: { type: Schema.Types.Mixed },
    allFeatures: [{ type: Schema.Types.Mixed }],
    allFeaturesI18n: { type: Schema.Types.Mixed },
    nameI18n: {
      en: { type: String },
      hi: { type: String },
      gu: { type: String },
      es: { type: String },
      fr: { type: String },
    },
    isActive: { type: Boolean, default: true, index: true },
    isRecommended: { type: Boolean, default: false },
    isDefaultSelection: { type: Boolean, default: false },
    sortOrder: { type: Number, default: 0 },
    isAllowSocialAppChatHistory: { type: Boolean, default: false },
    isAllowLiveFeatures: { type: Boolean, default: true },
  },
  { timestamps: true }
);

export const Plan = mongoose.model<IPlan>('Plan', PlanSchema);
