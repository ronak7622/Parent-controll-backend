import { Schema } from 'mongoose';

/**
 * Attaches dynamic Mongoose TTL Auto-Delete Index ONLY when explicitly opted in
 * via ENABLE_TTL_INDEXES=true (disabled by default to protect paid parent storage).
 * Retention window can be tuned via TTL_RETENTION_DAYS (default: 90 days, min: 7 days).
 * When ENABLE_TTL_INDEXES is false/unset, this is a safe no-op and retention is
 * governed by parent auto-delete settings, manual delete, or post-grace cleanup.
 */
export const applyTtlIndex = (
  schema: Schema,
  fieldName: string = 'timestamp',
  defaultTtlSeconds: number = 7776000
) => {
  if (process.env.ENABLE_TTL_INDEXES !== 'true') {
    return;
  }

  const envDays = Number(process.env.TTL_RETENTION_DAYS);
  const ttlSeconds =
    Number.isFinite(envDays) && envDays >= 7
      ? Math.floor(envDays * 86400)
      : defaultTtlSeconds;

  schema.index({ [fieldName]: 1 }, { expireAfterSeconds: ttlSeconds });
};
