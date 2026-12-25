import Redis from 'ioredis';
import { config } from '../config/env';

/**
 * Builds a properly parsed ioredis connection options object for BullMQ from `REDIS_URI`.
 * Note: Passing `{ url: config.redisUri }` to BullMQ is silently ignored by ioredis@6,
 * causing it to fall back to `127.0.0.1:6379` with no auth/TLS on multi-box deployments.
 */
export function buildBullMqConnectionOptions(): {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  tls?: Record<string, never>;
  maxRetriesPerRequest: null;
} {
  try {
    const parsed = new URL(config.redisUri || 'redis://127.0.0.1:6379');
    const dbNum = parsed.pathname && parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : 0;
    return {
      host: parsed.hostname || '127.0.0.1',
      port: parsed.port ? Number(parsed.port) : parsed.protocol === 'rediss:' ? 6380 : 6379,
      ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
      ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
      ...(Number.isFinite(dbNum) && dbNum > 0 ? { db: dbNum } : {}),
      ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
      maxRetriesPerRequest: null,
    };
  } catch {
    return {
      host: '127.0.0.1',
      port: 6379,
      maxRetriesPerRequest: null,
    };
  }
}

export function createBullMqRedisClient(): Redis {
  return new Redis(config.redisUri || 'redis://127.0.0.1:6379', {
    maxRetriesPerRequest: null,
  });
}
