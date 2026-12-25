import express from 'express';
import compression from 'compression';
import http from 'http';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { config } from './config/env';
import { getR2HealthMetrics } from './services/r2Alert.service';
import { connectDatabase, markDatabaseShuttingDown } from './config/database';
import { migrateYoutubeAppBlockToAppRule } from './migrations/youtubeAppBlockToAppRule';
import { runPlanI18nMigration } from './services/PlanMigrationService';
import { backfillTrialLedgerNormalizedEmail } from './migrations/backfillTrialLedger';
import { TrialLedger } from './models/TrialLedger';
import { Order } from './models/Order';
import { WebhookEvent } from './models/WebhookEvent';
import { ChildNotification } from './models/ChildNotification';
import { MediaCapture } from './models/MediaCapture';
import { Recording } from './models/Recording';
import { Device } from './models/Device';
import { Contact } from './models/Contact';
import { YouTubeSession } from './models/YouTubeSession';
import { WifiLog } from './models/wifi-log.model';
import { InternetLog } from './models/internet-log.model';
import apiRoutes from './routes/api.routes';
import { setupWebRtcSignaling } from './signaling/webrtc.signaling';

import mongoose from 'mongoose';
import { apiRateLimiter } from './middleware/rateLimiter';
import { getPrometheusMetrics } from './controllers/metrics.controller';
import { cacheService, closeRedisClient, getRedisClient } from './services/cache.service';
import { initIngestQueue, closeIngestQueue } from './queues/ingest.queue';
import { initSubscriptionQueue, closeSubscriptionQueue } from './queues/subscription.queue';
import { initRazorpayWebhookQueue, closeRazorpayWebhookQueue } from './queues/razorpayWebhook.queue';
import { SubscriptionJob } from './jobs/SubscriptionJob';
import { processPendingR2Deletes } from './services/r2.service';

const app = express();
const server = http.createServer(app);

// Ensure uploads directory exists
const uploadsDir = path.join(__dirname, '../public/uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Trust reverse proxy hops (Cloudflare + OVH LB) for accurate req.ip without allowing arbitrary XFF spoofing
const trustProxyHops = Number.parseInt(process.env.TRUST_PROXY_HOPS || '2', 10);
app.set('trust proxy', Number.isFinite(trustProxyHops) && trustProxyHops >= 0 ? trustProxyHops : 2);
app.disable('x-powered-by');

// Lightweight NoSQL operator sanitizer: strips keys starting with '$' or containing '.' from req.body/req.query
const stripMongoOperators = (obj: any): any => {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) obj[i] = stripMongoOperators(obj[i]);
    return obj;
  }
  for (const key of Object.keys(obj)) {
    if (key.startsWith('$') || key.includes('.') || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      delete obj[key];
    } else {
      obj[key] = stripMongoOperators(obj[key]);
    }
  }
  return obj;
};
// Core HTTP security headers (equivalent to helmet defaults, zero extra dependency)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  if (config.env === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  }
  next();
});

// Production-only safety net: never leak internal error.message/stack on HTTP 500 JSON responses
if (config.env === 'production') {
  app.use((_req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (body: any) => {
      if (res.statusCode >= 500 && body && typeof body === 'object') {
        const sanitized = { ...body };
        if (typeof sanitized.message === 'string') {
          sanitized.message = 'Internal Server Error';
        }
        if (typeof sanitized.error === 'string') {
          sanitized.error = 'Internal Server Error';
        }
        return originalJson(sanitized);
      }
      return originalJson(body);
    };
    next();
  });
}

// Enable Gzip Compression, CORS and scoped JSON Body Parsers
app.use(compression());
const allowedOriginsEnv = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const defaultProdOrigins = [
  'https://childprotect.info',
  'https://www.childprotect.info',
  'https://api.childprotect.info',
];
app.use(
  cors({
    origin:
      allowedOriginsEnv.length > 0
        ? allowedOriginsEnv
        : config.env === 'production'
          ? defaultProdOrigins
          : true,
    credentials: true,
  })
);
const largeJsonParser = express.json({ limit: '15mb' });
const defaultJsonParser = express.json({
  limit: '2mb',
  verify: (req: any, _res, buf) => {
    // Preserve rawBody ONLY for Razorpay webhook HMAC verification
    if (req.originalUrl && req.originalUrl.includes('/payment/razorpay/webhook')) {
      req.rawBody = buf;
    }
  },
});
app.use('/api/ingest', largeJsonParser);
app.use('/api/child', largeJsonParser);
app.use(defaultJsonParser);
app.use(express.urlencoded({ limit: '2mb', extended: true }));

// Run NoSQL operator sanitization AFTER body parsers so req.body is actually sanitized
// (req.rawBody Buffer for Razorpay HMAC webhook verification is unaffected)
app.use((req, _res, next) => {
  if (req.query && typeof req.query === 'object') stripMongoOperators(req.query);
  if (req.body && typeof req.body === 'object') stripMongoOperators(req.body);
  next();
});

// Health & Readiness Checks BEFORE apiRateLimiter so LB/orchestrator probes never get 429'd
app.get(['/health', '/api/health'], (req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;
  const redisClient = config.redisUri ? getRedisClient() : null;
  const redisStatus = config.redisUri ? (redisClient?.status || 'disconnected') : 'not_configured';
  const redisHealthy = !config.redisUri || redisStatus === 'ready';
  const r2 = getR2HealthMetrics();
  const isHealthy = dbConnected && redisHealthy && r2.status === 'healthy';
  res.status(dbConnected ? 200 : 503).json({
    status: isHealthy ? 'online' : 'degraded',
    system: 'Child Protect Backend API Engine (10M+ Scalable)',
    dbConnected,
    redis: {
      configured: Boolean(config.redisUri),
      status: redisStatus,
      healthy: redisHealthy,
    },
    r2,
    timestamp: new Date().toISOString(),
  });
});

app.get(['/ready', '/api/ready'], (req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  const requireRedis = config.env === 'production' && Boolean(config.redisUri);
  const redisReady = !requireRedis || getRedisClient()?.status === 'ready';
  const isReady = dbReady && redisReady;
  res.status(isReady ? 200 : 503).json({
    ready: isReady,
    dbReady,
    redisReady,
    status: isReady ? 'READY' : 'NOT_READY',
  });
});

// Apply rate limiting to API routes
app.use('/api', apiRateLimiter);

// Serve static uploads ONLY outside production (production uses authenticated/signed R2 CDN URLs)
if (config.env !== 'production') {
  app.use('/uploads', express.static(uploadsDir));
  app.use('/api/uploads', express.static(uploadsDir));
}

// Metrics & Health Checks (restrict /metrics in production via METRICS_SECRET or loopback)
app.get('/metrics', (req, res, next) => {
  if (config.env === 'production') {
    const expectedSecret = process.env.METRICS_SECRET || '';
    const authHeader = String(req.headers.authorization || '');
    const ip = String(req.ip || '');
    const isLoopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    const expectedBuf = Buffer.from(`Bearer ${expectedSecret}`);
    const providedBuf = Buffer.from(authHeader);
    const hasSecret =
      expectedSecret.length > 0 &&
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf);
    if (!hasSecret && !isLoopback) {
      return res.status(403).json({ success: false, message: 'Forbidden' });
    }
  }
  return next();
}, getPrometheusMetrics);

app.get(['/', '/api'], (req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;
  res.status(200).json({
    status: 'online',
    system: 'Child Protect Backend API Engine (10M+ Scalable)',
    dbConnected,
    ...(config.env !== 'production' ? { localUrl: 'http://192.168.1.12:5000/api' } : {}),
    health: '/health',
    timestamp: new Date().toISOString(),
  });
});

// API Routes
app.use('/api', apiRoutes);

// Setup WebRTC P2P Signaling Server via WebSockets
const io = setupWebRtcSignaling(server);
app.set('io', io);
app.set('signalingIo', io.of('/webrtc-signaling'));

// Global Express Error Handling Middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('[EXPRESS-GLOBAL-ERROR]', err?.stack || err?.message || err);
  const status = typeof err?.status === 'number' ? err.status : 500;
  const isProd500 = config.env === 'production' && status >= 500;
  res.status(status).json({
    success: false,
    message: isProd500 ? 'Internal Server Error' : (err?.message || 'Internal Server Error'),
  });
});

// Process-level Crash Safeguards
process.on('unhandledRejection', (reason: any) => {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'error',
      event: 'unhandledRejection',
      message: reason?.message || String(reason),
      stack: reason?.stack || undefined,
    })
  );
});

process.on('uncaughtException', (error: Error) => {
  console.error('[UNCAUGHT-EXCEPTION] Fatal uncaught exception:', error?.stack || error?.message || error);
  if (config.env === 'production') {
    // Allow container orchestrator / PM2 to restart from a clean state
    setTimeout(() => process.exit(1), 500).unref();
  }
});

// Start Server
const startServer = async () => {
  if (
    config.env === 'production' &&
    (!config.jwtSecret ||
      config.jwtSecret === 'super_secret_jwt_key_child_protect_2026' ||
      config.jwtSecret.length < 32)
  ) {
    const msg = '[SECURITY-CRITICAL] JWT_SECRET is missing, default, or shorter than 32 chars in production! Set a strong JWT_SECRET in .env immediately.';
    console.error(msg);
    throw new Error(msg);
  }
  await connectDatabase(config.env === 'production');
  await cacheService.withDistributedLock('startup_migrations', 120_000, async () => {
    await migrateYoutubeAppBlockToAppRule();
    await backfillTrialLedgerNormalizedEmail();
    if (process.env.NODE_ENV !== 'production') {
      try {
        await TrialLedger.syncIndexes();
      } catch (indexErr: any) {
        console.warn('[TrialLedger-Index-Sync] Warning syncing indexes:', indexErr?.message);
      }
      try {
        const existingOrderIndexes = await Order.collection.indexes().catch(() => []);
        for (const idx of existingOrderIndexes) {
          const k = idx?.key || {};
          const keys = Object.keys(k);
          if (idx?.unique === true && keys.length === 1 && keys[0] === 'providerPurchaseToken' && idx.name) {
            await Order.collection.dropIndex(idx.name).catch(() => {});
            console.warn(`[Order-Index-Sync] Dropped legacy single-field unique index: ${idx.name}`);
          }
        }
        await Order.syncIndexes();
      } catch (orderIndexErr: any) {
        console.warn('[Order-Index-Sync] Warning syncing indexes:', orderIndexErr?.message);
      }
      try {
        await WebhookEvent.syncIndexes();
      } catch (webhookIndexErr: any) {
        console.warn('[WebhookEvent-Index-Sync] Warning syncing indexes:', webhookIndexErr?.message);
      }
      try {
        const notifIndexes = await ChildNotification.collection.indexes().catch(() => []);
        for (const idx of notifIndexes) {
          const k = idx?.key || {};
          if (idx?.unique === true && ('title' in k || 'body' in k) && idx.name) {
            await ChildNotification.collection.dropIndex(idx.name).catch(() => {});
            console.warn(`[ChildNotification-Index-Sync] Dropped legacy encrypted-field unique index: ${idx.name}`);
          }
        }
        await ChildNotification.syncIndexes();
      } catch (notifErr: any) {
        console.warn('[ChildNotification-Index-Sync] Warning syncing indexes:', notifErr?.message);
      }
      await MediaCapture.syncIndexes().catch((e: any) => console.warn('[MediaCapture-Index-Sync]', e?.message));
      await Recording.syncIndexes().catch((e: any) => console.warn('[Recording-Index-Sync]', e?.message));
      await Device.syncIndexes().catch((e: any) => console.warn('[Device-Index-Sync]', e?.message));
      await Contact.syncIndexes().catch((e: any) => console.warn('[Contact-Index-Sync]', e?.message));
      await YouTubeSession.syncIndexes().catch((e: any) => console.warn('[YouTubeSession-Index-Sync]', e?.message));
      await WifiLog.syncIndexes().catch((e: any) => console.warn('[WifiLog-Index-Sync]', e?.message));
      await InternetLog.syncIndexes().catch((e: any) => console.warn('[InternetLog-Index-Sync]', e?.message));
      const additionalIndexModels = [
        'AppUsage',
        'AppSession',
        'BrowserHistory',
        'CallLog',
        'CallRecording',
        'ChatMessage',
        'ChildMessage',
        'DrivingTrip',
        'KeyboardLog',
        'LocationLog',
        'User',
        'Subscription',
      ];
      for (const modelName of additionalIndexModels) {
        const m = mongoose.models[modelName];
        if (m) {
          await m.syncIndexes().catch((e: any) => console.warn(`[${modelName}-Index-Sync]`, e?.message));
        }
      }
    } else {
      console.log('[Index-Sync] Skipping automatic syncIndexes() in production.');
    }
    // Run i18n migration for plans and addons under the distributed startup lock
    await runPlanI18nMigration();
  });
  initIngestQueue();
  await initSubscriptionQueue();
  await initRazorpayWebhookQueue();

  const backgroundTimers: NodeJS.Timeout[] = [];
  const enableCronWorker = process.env.ENABLE_CRON_WORKER !== 'false';

  if (enableCronWorker) {
    // Run continuous storage auto-delete check every 60 seconds (1 min)
    // (processAutoDeleteSettings holds its own distributed lock 'auto_delete_settings')
    backgroundTimers.push(setInterval(async () => {
      try {
        await SubscriptionJob.processAutoDeleteSettings();
      } catch (err: any) {
        console.error('[AUTO-DELETE-INTERVAL-ERROR]', err?.message);
      }
    }, 60000));

    // Run payment reconciliation for stuck 'processing' Razorpay orders every 2 minutes
    // (processPaymentReconciliation holds its own distributed lock 'reconcile')
    backgroundTimers.push(setInterval(async () => {
      try {
        await SubscriptionJob.processPaymentReconciliation();
      } catch (err: any) {
        console.error('[PAYMENT-RECONCILE-INTERVAL-ERROR]', err?.message);
      }
    }, 120000));

    // Fallback reconciliation for multi-day pending Razorpay refunds (if refund.processed/failed webhook was missed) every 15 minutes
    backgroundTimers.push(setInterval(async () => {
      try {
        await cacheService.withDistributedLock('cron_refund_reconcile', 120_000, async () => {
          await SubscriptionJob.processPendingRefundReconciliation();
        });
      } catch (err: any) {
        console.error('[REFUND-RECONCILE-INTERVAL-ERROR]', err?.message);
      }
    }, 900000));

    // Run verification for devices with admin disabled (confirms true uninstallation vs permission toggle) every 60 seconds
    // (processPendingAppRemovals holds its own distributed lock 'pending_app_removals')
    backgroundTimers.push(setInterval(async () => {
      try {
        const { processPendingAppRemovals } = require('./controllers/device.controller');
        await processPendingAppRemovals();
      } catch (err: any) {
        console.error('[PROCESS-PENDING-REMOVALS-INTERVAL-ERROR]', err?.message);
      }
    }, 60000));

    // Retry failed R2 deletions every 5 minutes (10M-scale safety net; 0 DB overhead when no failures)
    // (processPendingR2Deletes holds its own distributed lock 'r2_pending_deletes')
    backgroundTimers.push(setInterval(async () => {
      try {
        await processPendingR2Deletes();
      } catch (err: any) {
        console.error('[R2-RETRY-INTERVAL-ERROR]', err?.message);
      }
    }, 300000));
  } else {
    console.log('[CRON-WORKER] Disabled on this instance (ENABLE_CRON_WORKER=false).');
  }

  server.listen(config.port, '0.0.0.0', () => {
    console.log(`=======================================================`);
    console.log(`🚀 CHILD PROTECT BACKEND SERVER IS RUNNING ON PORT ${config.port}`);
    console.log(`🌐 Health Check: http://localhost:${config.port}/health`);
    console.log(`📊 Prometheus Metrics: http://localhost:${config.port}/metrics`);
    console.log(`⚡ Real-time WebRTC Signaling: /webrtc-signaling`);
    console.log(`=======================================================`);
  });

  // Graceful Shutdown (drains HTTP, Socket.IO, Redis & MongoDB cleanly on OVH/PM2/K8s restart)
  let isShuttingDown = false;
  const shutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    markDatabaseShuttingDown();
    console.log(`[SHUTDOWN] Received ${signal}. Draining connections cleanly...`);
    for (const t of backgroundTimers) {
      clearInterval(t);
    }
    const forceTimer = setTimeout(() => process.exit(1), 15000);
    forceTimer.unref();
    try {
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([
        closeIngestQueue(),
        closeSubscriptionQueue(),
        closeRazorpayWebhookQueue(),
      ]);
      await closeRedisClient();
      await mongoose.disconnect();
      console.log('[SHUTDOWN] Clean shutdown completed.');
      process.exit(0);
    } catch (err: any) {
      console.error('[SHUTDOWN-ERROR]', err?.message);
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
};

startServer();
