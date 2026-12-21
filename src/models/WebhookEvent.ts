import mongoose, { Schema, Document } from 'mongoose';

export interface IWebhookEvent extends Document {
  provider: 'razorpay' | 'google_play';
  eventId: string;
  eventType: string;
  providerOrderId?: string;
  providerPaymentId?: string;
  status: 'queued' | 'processing' | 'processed' | 'failed';
  attempts: number;
  lastError?: string;
  processedAt?: Date;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const WebhookEventSchema: Schema = new Schema(
  {
    provider: { type: String, enum: ['razorpay', 'google_play'], required: true, index: true },
    eventId: { type: String, required: true },
    eventType: { type: String, required: true, index: true },
    providerOrderId: { type: String, index: true },
    providerPaymentId: { type: String, index: true },
    status: {
      type: String,
      enum: ['queued', 'processing', 'processed', 'failed'],
      default: 'queued',
      index: true,
    },
    attempts: { type: Number, default: 0 },
    lastError: { type: String },
    processedAt: { type: Date },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  },
  { timestamps: true }
);

// Unique idempotency key per gateway event; prevents replay storms at 10M+ scale
WebhookEventSchema.index({ provider: 1, eventId: 1 }, { unique: true });
// Automatic TTL cleanup after 30 days so collection stays bounded
WebhookEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const WebhookEvent = mongoose.model<IWebhookEvent>('WebhookEvent', WebhookEventSchema);
