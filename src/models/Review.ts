import mongoose, { Schema, Document } from 'mongoose';

export interface IReview extends Document {
  userId?: string;
  name: string;
  location: string;
  rating: number;
  text: string;
  isVerified: boolean;
  isApproved: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const ReviewSchema = new Schema<IReview>(
  {
    userId: { type: String, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    location: { type: String, default: 'India', trim: true, maxlength: 80 },
    rating: { type: Number, required: true, min: 1, max: 5 },
    text: { type: String, required: true, trim: true, maxlength: 1200 },
    isVerified: { type: Boolean, default: true },
    isApproved: { type: Boolean, default: true, index: true },
  },
  { timestamps: true }
);

ReviewSchema.index({ isApproved: 1, createdAt: -1 });

export const Review = mongoose.model<IReview>('Review', ReviewSchema);
