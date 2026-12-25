import rateLimit from 'express-rate-limit';
import RedisStore from 'rate-limit-redis';
import jwt from 'jsonwebtoken';
import { config } from '../config/env';
import { getRedisClient } from '../services/cache.service';

const isDevPrivateBypass = (req: any): boolean => {
  if (process.env.NODE_ENV === 'production') return false;
  return process.env.NODE_ENV === 'development';
};

if (process.env.NODE_ENV === 'production' && !getRedisClient()) {
  console.warn(
    '[RATE-LIMITER] WARNING: Redis client unavailable at startup; rate limiters are falling back to per-process MemoryStore. Configure REDIS_URI for multi-box deployments.'
  );
}

export const createRedisStore = (prefix: string) => {
  const initialClient = getRedisClient();
  if (!initialClient) return undefined;
  return new RedisStore({
    // @ts-ignore
    sendCommand: async (command: string, ...args: string[]) => {
      const client = getRedisClient();
      if (!client) {
        return Promise.reject(new Error('Redis client unavailable'));
      }
      if (client.status !== 'ready') {
        // Wait briefly during boot while ioredis finishes connecting so init() SCRIPT LOAD succeeds cleanly
        await new Promise<void>((resolve) => {
          if (client.status === 'ready') return resolve();
          const timer = setTimeout(() => {
            client.removeListener('ready', onReady);
            resolve();
          }, 5000);
          const onReady = () => {
            clearTimeout(timer);
            resolve();
          };
          client.once('ready', onReady);
        });
      }
      if (client.status !== 'ready') {
        return Promise.reject(new Error('Redis client not ready'));
      }
      return client.call(command, ...args);
    },
    prefix,
  });
};

const extractVerifiedBearerKey = (req: any): string | null => {
  if (req.user?.userId || req.user?.id || req.user?._id) {
    return `user_${req.user.userId || req.user.id || req.user._id}`;
  }
  const auth = req.headers?.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    try {
      const dec = jwt.verify(auth.slice(7), config.jwtSecret, { algorithms: ['HS256'] }) as any;
      if (dec?.userId || dec?.id || dec?._id) return `user_${dec.userId || dec.id || dec._id}`;
      if (dec?.kind === 'device' && dec?.deviceId) return `device_${dec.deviceId}`;
    } catch {}
  }
  return null;
};

/**
 * 10M-Scale Enterprise Rate Limiter
 * Keyed by user_id / deviceId to prevent CGNAT (Jio/Airtel shared public IP) blocking.
 * Backed by RedisStore when Redis is active for multi-node server fleet synchronization.
 */
export const apiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes window
  max: (req: any) => {
    if (process.env.NODE_ENV === 'development') return 500000;
    return extractVerifiedBearerKey(req) ? 20000 : 600;
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // Webhooks use cryptographic HMAC / PubSub token auth; never block payment gateway IP pools
    const pathUrl = `${req.baseUrl || ''}${req.path || ''}` || req.originalUrl || '';
    if (pathUrl.includes('/payment/razorpay/webhook') || pathUrl.includes('/payment/google/webhook')) {
      return true;
    }
    return isDevPrivateBypass(req);
  },
  validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false },
  passOnStoreError: true, // Fail-open on Redis hiccups to prevent blocking legitimate traffic
  store: createRedisStore('rl:'),
  keyGenerator: (req: any) => {
    const authKey = extractVerifiedBearerKey(req);
    if (authKey) return authKey;
    return req.ip || 'unknown_ip';
  },
  message: {
    success: false,
    message: 'Too many requests from this device or account, please try again after 15 minutes.',
  },
});


/**
 * Stricter limiter for media-serving endpoints that mint short-lived presigned
 * download URLs (recordings, call-audio, keyboard screenshots, captured media).
 * Caps how many presigned URLs one parent/device can harvest, so a single
 * compromised token cannot mass-download a child's media. Redis-backed for the fleet.
 */
export const mediaRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: process.env.NODE_ENV === 'development' ? 500000 : 300,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isDevPrivateBypass(req),
  validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false },
  passOnStoreError: true,
  store: createRedisStore('rlm:'),
  keyGenerator: (req: any) => {
    const authKey = extractVerifiedBearerKey(req);
    if (authKey) return authKey;
    return req.ip || 'unknown_ip';
  },
  message: {
    success: false,
    message: 'Too many media requests, please slow down and try again shortly.',
  },
});

/**
 * Stricter per-device write limiter for child ingestion endpoints (/api/ingest/*).
 * Prevents a misbehaving or compromised child device from hammering write routes at 10M+ scale.
 */
export const ingestRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: process.env.NODE_ENV === 'development' ? 500000 : 2000,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isDevPrivateBypass(req),
  validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false },
  passOnStoreError: true,
  store: createRedisStore('rli:'),
  keyGenerator: (req: any) => {
    const authKey = extractVerifiedBearerKey(req);
    if (authKey) return `ingest_${authKey}`;
    return req.ip || 'unknown_ip';
  },
  message: {
    success: false,
    message: 'Too many ingest requests from this device, please slow down.',
  },
});

/**
 * Strict limiter for pairing code guessing / brute-force protection.
 * Blocks repeated invalid 6-digit code attempts from an IP or user.
 */
export const pairingAttemptRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: process.env.NODE_ENV === 'development' ? 5000 : 25,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isDevPrivateBypass(req),
  validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false },
  passOnStoreError: true,
  store: createRedisStore('rlp:'),
  keyGenerator: (req: any) => {
    const authKey = extractVerifiedBearerKey(req);
    if (authKey) return `pair_${authKey}`;
    return `pair_ip_${req.ip || 'unknown_ip'}`;
  },
  message: {
    success: false,
    message: 'Too many pairing attempts. Please wait 15 minutes and try again.',
  },
});

/**
 * Bounded per-process fallback limiter used when Redis is unavailable or errors.
 * Keeps pairing/auth routes brute-force protected without unbounded heap growth.
 */
export function createBoundedMemoryFallbackLimiter(opts: {
  windowMs: number;
  max: number;
  maxEntries?: number;
  keyPrefix: string;
  message: string;
}) {
  const maxEntries = opts.maxEntries ?? 10_000;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return (req: any, res: any, next: any) => {
    const redis = getRedisClient();
    // Only engage fallback when Redis is absent or not ready
    if (redis && redis.status === 'ready') return next();
    if (isDevPrivateBypass(req)) return next();

    const now = Date.now();
    const rawKey = extractVerifiedBearerKey(req) || req.ip || 'unknown_ip';
    const key = `${opts.keyPrefix}:${rawKey}`;
    const existing = buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      if (buckets.size >= maxEntries) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      buckets.set(key, { count: 1, resetAt: now + opts.windowMs });
      return next();
    }
    if (existing.count >= opts.max) {
      return res.status(429).json({ success: false, message: opts.message });
    }
    existing.count += 1;
    return next();
  };
}

export const pairingFallbackRateLimiter = createBoundedMemoryFallbackLimiter({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'development' ? 5000 : 25,
  keyPrefix: 'fb_pair',
  message: 'Too many pairing attempts. Please wait 15 minutes and try again.',
});

/**
 * Strict limiter for client-reported failed Google Play orders to prevent spam/notification floods.
 */
export const failedOrderRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: process.env.NODE_ENV === 'development' ? 5000 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isDevPrivateBypass(req),
  validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false },
  passOnStoreError: true,
  store: createRedisStore('rlfo:'),
  keyGenerator: (req: any) => {
    const authKey = extractVerifiedBearerKey(req);
    if (authKey) return `failed_order_${authKey}`;
    return `failed_order_ip_${req.ip || 'unknown_ip'}`;
  },
  message: {
    success: false,
    message: 'Too many failed payment reports. Please try again later.',
  },
});

/**
 * Per-user limiter for reverse geocoding proxy to protect upstream Nominatim quota.
 */
export const geocodeRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: process.env.NODE_ENV === 'development' ? 500 : 60,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => isDevPrivateBypass(req),
  validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false },
  passOnStoreError: true,
  store: createRedisStore('rlgeo:'),
  keyGenerator: (req: any) => {
    const authKey = extractVerifiedBearerKey(req);
    if (authKey) return `geo_${authKey}`;
    return `geo_ip_${req.ip || 'unknown_ip'}`;
  },
  message: {
    success: false,
    message: 'Too many geocoding requests. Please wait a moment and try again.',
  },
});
