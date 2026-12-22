import express from 'express';
import compression from 'compression';
import http from 'http';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { config } from './config/env';
import { getR2HealthMetrics } from './services/r2Alert.service';
import { connectDatabase } from './config/database';
import { migrateYoutubeAppBlockToAppRule } from './migrations/youtubeAppBlockToAppRule';
import { runPlanI18nMigration } from './services/PlanMigrationService';
import { backfillTrialLedgerNormalizedEmail } from './migrations/backfillTrialLedger';
import { TrialLedger } from './models/TrialLedger';
import { Order } from './models/Order';
import { WebhookEvent } from './models/WebhookEvent';
import apiRoutes from './routes/api.routes';
import { setupWebRtcSignaling } from './signaling/webrtc.signaling';

import mongoose from 'mongoose';
import { apiRateLimiter } from './middleware/rateLimiter';
import { getPrometheusMetrics } from './controllers/metrics.controller';
import { initIngestQueue } from './queues/ingest.queue';
import { initSubscriptionQueue } from './queues/subscription.queue';
import { initRazorpayWebhookQueue } from './queues/razorpayWebhook.queue';
import { SubscriptionJob } from './jobs/SubscriptionJob';
import { processPendingR2Deletes } from './services/r2.service';

const app = express();
const server = http.createServer(app);

// Ensure uploads directory exists
const uploadsDir = path.join(__dirname, '../public/uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Trust reverse proxy (Cloudflare / AWS ALB / NGINX Load Balancers) for accurate req.ip
app.set('trust proxy', 1);

// Enable Gzip Compression, CORS and JSON Body Parser
app.use(compression());
app.use(cors({ origin: '*' }));
app.use(
  express.json({
    limit: '50mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Apply rate limiting to API routes
app.use('/api', apiRateLimiter);

// Serve static uploads with HTTP 206 Partial Content (Range) streaming support
app.use('/uploads', express.static(uploadsDir));
app.use('/api/uploads', express.static(uploadsDir));

// Metrics & Health Checks
app.get('/metrics', getPrometheusMetrics);

app.get(['/', '/api'], (req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;
  res.status(200).json({
    status: 'online',
    system: 'Child Protect Backend API Engine (10M+ Scalable)',
    dbConnected,
    localUrl: 'http://192.168.1.12:5000/api',
    health: '/health',
    timestamp: new Date().toISOString(),
  });
});

app.get(['/health', '/api/health'], (req, res) => {
  const dbConnected = mongoose.connection.readyState === 1;
  const r2 = getR2HealthMetrics();
  res.status(dbConnected ? 200 : 503).json({
    status: dbConnected && r2.status === 'healthy' ? 'online' : 'degraded',
    system: 'Child Protect Backend API Engine (10M+ Scalable)',
    dbConnected,
    r2,
    timestamp: new Date().toISOString(),
  });
});

app.get(['/ready', '/api/ready'], (req, res) => {
  const isReady = mongoose.connection.readyState === 1;
  res.status(isReady ? 200 : 503).json({
    ready: isReady,
    status: isReady ? 'READY' : 'NOT_READY',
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
  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Internal Server Error',
  });
});

// Process-level Crash Safeguards
process.on('unhandledRejection', (reason: any) => {
  console.error('[UNHANDLED-REJECTION] Suppressed promise rejection:', reason?.stack || reason?.message || reason);
});

process.on('uncaughtException', (error: Error) => {
  console.error('[UNCAUGHT-EXCEPTION] Suppressed uncaught exception:', error?.stack || error?.message || error);
});

// Start Server
const startServer = async () => {
  await connectDatabase();
  await migrateYoutubeAppBlockToAppRule();
  await backfillTrialLedgerNormalizedEmail();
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
  initIngestQueue();
  await initSubscriptionQueue();
  await initRazorpayWebhookQueue();

  // Run continuous storage auto-delete check every 60 seconds (1 min)
  setInterval(async () => {
    try {
      await SubscriptionJob.processAutoDeleteSettings();
    } catch (err: any) {
      console.error('[AUTO-DELETE-INTERVAL-ERROR]', err?.message);
    }
  }, 60000);

  // Run payment reconciliation for stuck 'processing' Razorpay orders every 2 minutes
  setInterval(async () => {
    try {
      await SubscriptionJob.processPaymentReconciliation();
    } catch (err: any) {
      console.error('[PAYMENT-RECONCILE-INTERVAL-ERROR]', err?.message);
    }
  }, 120000);

  // Fallback reconciliation for multi-day pending Razorpay refunds (if refund.processed/failed webhook was missed) every 15 minutes
  setInterval(async () => {
    try {
      await SubscriptionJob.processPendingRefundReconciliation();
    } catch (err: any) {
      console.error('[REFUND-RECONCILE-INTERVAL-ERROR]', err?.message);
    }
  }, 900000);

  // Run verification for devices with admin disabled (confirms true uninstallation vs permission toggle) every 60 seconds
  setInterval(async () => {
    try {
      const { processPendingAppRemovals } = require('./controllers/device.controller');
      await processPendingAppRemovals();
    } catch (err: any) {
      console.error('[PROCESS-PENDING-REMOVALS-INTERVAL-ERROR]', err?.message);
    }
  }, 60000);

  // Retry failed R2 deletions every 5 minutes (10M-scale safety net; 0 DB overhead when no failures)
  setInterval(async () => {
    try {
      await processPendingR2Deletes();
    } catch (err: any) {
      console.error('[R2-RETRY-INTERVAL-ERROR]', err?.message);
    }
  }, 300000);
  // Run i18n migration for plans and addons
  await runPlanI18nMigration();

  server.listen(config.port, '0.0.0.0', () => {
    console.log(`=======================================================`);
    console.log(`🚀 CHILD PROTECT BACKEND SERVER IS RUNNING ON PORT ${config.port}`);
    console.log(`🌐 Health Check: http://localhost:${config.port}/health`);
    console.log(`📊 Prometheus Metrics: http://localhost:${config.port}/metrics`);
    console.log(`⚡ Real-time WebRTC Signaling: /webrtc-signaling`);
    console.log(`=======================================================`);
  });
};

startServer();
