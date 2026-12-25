import crypto from 'crypto';
import Redis from 'ioredis';
import { config } from '../config/env';

let redisClient: Redis | null = null;

export const getRedisClient = (): Redis | null => {
  if (!config.flags.enableRedisCache && !config.redisUri) {
    return null;
  }

  if (!redisClient && config.redisUri) {
    try {
      redisClient = new Redis(config.redisUri, {
        lazyConnect: true,
        maxRetriesPerRequest: null,
        enableOfflineQueue: false,
      });

      redisClient.on('connect', () => {
        console.log('[REDIS-CACHE] Redis client connected successfully.');
      });

      redisClient.on('error', (err) => {
        console.warn('[REDIS-CACHE-WARN] Redis connection error:', err.message);
      });

      redisClient.connect().catch((err) => {
        console.warn('[REDIS-CONNECT-WARN] Unable to connect to Redis:', err.message);
      });
    } catch (err: any) {
      console.warn('[REDIS-INIT-WARN] Redis init failed:', err.message);
      redisClient = null;
    }
  }

  return redisClient;
};

export const closeRedisClient = async (): Promise<void> => {
  if (redisClient) {
    try {
      await redisClient.quit();
    } catch {
      try {
        redisClient.disconnect();
      } catch {}
    }
    redisClient = null;
  }
};

const localCronLocks = new Set<string>();

export const cacheService = {
  /**
   * Multi-instance distributed lock for background crons & singleton workers.
   * - When Redis is ready: acquires atomic `SET PX NX`; if another box holds it, skips (`executed: false`).
   * - When Redis is not configured/ready (single-box dev): uses process-local mutex Set.
   */
  async withDistributedLock<T>(
    lockKey: string,
    ttlMs: number,
    fn: () => Promise<T>
  ): Promise<{ executed: boolean; result?: T }> {
    const redis = getRedisClient();
    const fullKey = `cron:lock:${lockKey}`;
    const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex').slice(0, 6)}`;

    if (redis && redis.status === 'ready') {
      let acquired = false;
      try {
        const res = await redis.set(fullKey, token, 'PX', ttlMs, 'NX');
        if (res !== 'OK') {
          return { executed: false };
        }
        acquired = true;
      } catch {
        // If Redis throws mid-check, do not run concurrently across nodes
        return { executed: false };
      }

      try {
        const result = await fn();
        return { executed: true, result };
      } finally {
        if (acquired) {
          try {
            await redis.eval(
              "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
              1,
              fullKey,
              token
            );
          } catch {}
        }
      }
    }

    if (config.env === 'production' && config.redisUri) {
      // Multi-box safety: do not fall back to process-local mutex when Redis is configured
      // in production, otherwise every box would run the same cron concurrently on a blip.
      console.warn(`[CRON-LOCK-SKIP] Redis not ready for lock '${lockKey}' in production; skipping run.`);
      return { executed: false };
    }

    if (localCronLocks.has(fullKey)) {
      return { executed: false };
    }
    localCronLocks.add(fullKey);
    try {
      const result = await fn();
      return { executed: true, result };
    } finally {
      localCronLocks.delete(fullKey);
    }
  },

  async get<T>(key: string): Promise<T | null> {
    const redis = getRedisClient();
    if (!redis) return null;
    try {
      const data = await redis.get(key);
      return data ? JSON.parse(data) : null;
    } catch (err) {
      return null;
    }
  },

  async set(key: string, value: any, ttlSeconds: number = 300): Promise<boolean> {
    const redis = getRedisClient();
    if (!redis || redis.status !== 'ready') return false;
    try {
      await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
      return true;
    } catch (err) {
      // Non-blocking catch
      return false;
    }
  },

  async del(key: string | string[]): Promise<void> {
    const redis = getRedisClient();
    if (!redis) return;
    try {
      if (Array.isArray(key) && key.length > 0) {
        await redis.del(...key);
      } else if (typeof key === 'string') {
        await redis.del(key);
      }
    } catch (err) {
      // Non-blocking catch
    }
  },

  async getOrFetch<T>(key: string, ttlSeconds: number, fetcher: () => Promise<T>): Promise<T> {
    const cached = await this.get<T>(key);
    if (cached) {
      return cached;
    }
    const fresh = await fetcher();
    if (fresh) {
      await this.set(key, fresh, ttlSeconds);
    }
    return fresh;
  },

  /**
   * Helper key generators
   */
  keys: {
    deviceRules: (deviceId: string) => `device:${deviceId}:rules`,
    deviceInfo: (deviceId: string) => `device:${deviceId}:info`,
    appLimits: (deviceId: string) => `device:${deviceId}:limits`,
    appBlocks: (deviceId: string) => `device:${deviceId}:blocks`,
  },
};
