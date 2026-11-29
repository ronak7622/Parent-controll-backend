import mongoose, { Schema, Document } from 'mongoose';

export interface IFaq extends Document {
  key: string;
  order: number;
  isActive: boolean;
  question_i18n: Record<string, string>;
  answer_i18n: Record<string, string>;
  createdAt: Date;
  updatedAt: Date;
}

const FaqSchema = new Schema<IFaq>(
  {
    key: { type: String, required: true, unique: true, index: true },
    order: { type: Number, default: 0, index: true },
    isActive: { type: Boolean, default: true, index: true },
    question_i18n: { type: Schema.Types.Mixed, required: true, default: {} },
    answer_i18n: { type: Schema.Types.Mixed, required: true, default: {} },
  },
  { timestamps: true }
);

export const Faq = mongoose.model<IFaq>('Faq', FaqSchema);
