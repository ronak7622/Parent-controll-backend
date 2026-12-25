import mongoose from 'mongoose';
import dns from 'dns';
import { config } from './env';

// Fallback to Google / Cloudflare public DNS for Mongo Atlas SRV record resolution
try {
  if (config.mongoUri.includes('mongodb+srv:')) {
    dns.setServers(['8.8.8.8', '1.1.1.1']);
  }
} catch (_) {}

let isShuttingDown = false;
let reconnectTimer: NodeJS.Timeout | null = null;

export const markDatabaseShuttingDown = (): void => {
  isShuttingDown = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
};

export const connectDatabase = async (throwOnError = false): Promise<void> => {
  if (isShuttingDown || mongoose.connection.readyState === 1) return;

  try {
    const targetUri = config.mongoUri.replace('localhost', '127.0.0.1');
    const maskedUri = targetUri.replace(/:([^@]+)@/, ':****@');
    console.log(`[DATABASE] Connecting to MongoDB (${maskedUri})...`);
    const parsedMaxPool = Number(process.env.DB_MAX_POOL_SIZE);
    const maxPoolSize = Number.isFinite(parsedMaxPool) && parsedMaxPool >= 5 ? Math.floor(parsedMaxPool) : 25;
    const parsedMinPool = Number(process.env.DB_MIN_POOL_SIZE);
    const minPoolSize = Number.isFinite(parsedMinPool) && parsedMinPool >= 1 ? Math.floor(parsedMinPool) : 10;
    await mongoose.connect(targetUri, {
      autoIndex: config.env !== 'production',
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
      socketTimeoutMS: 45000,
      maxPoolSize,
      minPoolSize,
    });
    console.log('[DATABASE] Connected to MongoDB successfully.');
  } catch (error) {
    console.error('[DATABASE] CRITICAL: MongoDB Connection Failed:', error);
    if (throwOnError) throw error;
  }
};

mongoose.connection.on('disconnected', () => {
  if (isShuttingDown) return;
  console.warn('[DATABASE] MongoDB disconnected! Attempting reconnect...');
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!isShuttingDown) connectDatabase();
  }, 3000);
  reconnectTimer.unref?.();
});

mongoose.connection.on('error', (err) => {
  console.error('[DATABASE] MongoDB connection error event:', err);
});

