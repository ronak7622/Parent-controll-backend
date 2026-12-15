import mongoose, { Schema, Document } from 'mongoose';

export interface IAddonPlan extends Document {
  addonId: string;
  name: string;
  /** Per-language addon name stored in DB */
  nameI18n?: Record<string, string>;
  type: 'storage' | 'live_minutes';
  webPriceByRegion: {
    IN_INR: number;
    OTHER_USD: number;
  };
  appPriceByRegion: {
    IN_INR: number;
    OTHER_USD: number;
  };
  discountCompareToApp: number; // integer % shown on web only
  storageBytes: number;
  liveMinutes: number;
  planPriceDiscountPercen?: number;
  isTestPlan?: boolean;
  isRecommended?: boolean;
  sortOrder?: number;
  isActive: boolean;
}

const AddonPlanSchema: Schema = new Schema(
  {
    addonId: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true },
    nameI18n: { type: Schema.Types.Mixed },
    type: { type: String, enum: ['storage', 'live_minutes'], default: 'storage' },
    webPriceByRegion: {
      IN_INR: { type: Number, required: true, default: 99 },
      OTHER_USD: { type: Number, required: true, default: 3.99 },
    },
    appPriceByRegion: {
      IN_INR: { type: Number, required: true, default: 99 },
      OTHER_USD: { type: Number, required: true, default: 3.99 },
    },
    discountCompareToApp: { type: Number, default: 0 },
    storageBytes: { type: Number, default: 0 },
    liveMinutes: { type: Number, default: 0 },
    planPriceDiscountPercen: { type: Number, default: 0 },
    isTestPlan: { type: Boolean, default: false, index: true },
    isRecommended: { type: Boolean, default: false },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true, index: true },
  },
  { timestamps: true }
);

export const AddonPlan = mongoose.model<IAddonPlan>('AddonPlan', AddonPlanSchema);
