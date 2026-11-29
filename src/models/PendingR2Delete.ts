import mongoose, { Schema, Document } from 'mongoose';

export interface IPendingR2Delete extends Document {
  kind: 'keys' | 'prefix';
  keys?: string[];
  prefix?: string;
  attempts: number;
  maxAttempts: number;
  nextRetryAt: Date;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PendingR2DeleteSchema = new Schema<IPendingR2Delete>(
  {
    kind: { type: String, enum: ['keys', 'prefix'], required: true },
    keys: { type: [String], default: undefined },
    prefix: { type: String, default: undefined },
    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 15 },
    nextRetryAt: { type: Date, default: Date.now },
    lastError: { type: String, default: '' },
  },
  { timestamps: true }
);

// Compound index for fast due-item polling
PendingR2DeleteSchema.index({ attempts: 1, nextRetryAt: 1 });
// Safety TTL: auto-expire dead retry entries after 30 days
PendingR2DeleteSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

export const PendingR2Delete = mongoose.model<IPendingR2Delete>('PendingR2Delete', PendingR2DeleteSchema);
