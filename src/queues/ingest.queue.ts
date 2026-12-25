import { Queue, Worker, Job } from 'bullmq';
import { config } from '../config/env';
import { BrowserHistory } from '../models/BrowserHistory';
import { YouTubeHistory } from '../models/YouTubeHistory';
import { YouTubeSession } from '../models/YouTubeSession';
import { CallLog } from '../models/CallLog';
import { Contact } from '../models/Contact';
import { ChildNotification } from '../models/ChildNotification';
import { LocationLog } from '../models/LocationLog';
import { DrivingTrip } from '../models/DrivingTrip';
import { AppUsage } from '../models/AppUsage';
import { AppSession } from '../models/AppSession';
import { KeyboardLog } from '../models/KeyboardLog';
import { WifiLog } from '../models/wifi-log.model';
import { InternetLog } from '../models/internet-log.model';
import { encryptText, encryptDeterministic } from '../utils/crypto.utils';
import { buildBullMqConnectionOptions } from './bullmqConnection';

let ingestQueue: Queue | null = null;
let ingestWorker: Worker | null = null;

const connection = buildBullMqConnectionOptions();

const isAlreadyEncrypted = (val: unknown): boolean =>
  typeof val === 'string' && (val.startsWith('enc:v1:') || val.startsWith('enc:det:'));

const processJobPayload = async (jobType: string, payload: any) => {
  if (!payload || !Array.isArray(payload.docs) || payload.docs.length === 0) {
    return;
  }
  const docs = payload.docs;

  try {
    switch (jobType) {
      case 'browser_history': {
        const ops = docs.map((d: any) => ({
          updateOne: {
            // Never filter on randomized AES-256-GCM `url`; use sessionId or deterministic `domain`.
            filter: d.sessionId
              ? { deviceId: d.deviceId, sessionId: d.sessionId }
              : { deviceId: d.deviceId, timestamp: d.timestamp, domain: d.domain },
            update: { $set: d },
            upsert: true,
          },
        }));
        await BrowserHistory.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'youtube_history': {
        const ops = docs.map((d: any) => {
          const hasRandomizedTitle = typeof d.title === 'string' && d.title.startsWith('enc:v1:');
          const filter = hasRandomizedTitle
            ? (d.videoId
                ? { deviceId: d.deviceId, timestamp: d.timestamp, videoId: d.videoId }
                : { deviceId: d.deviceId, timestamp: d.timestamp })
            : { deviceId: d.deviceId, timestamp: d.timestamp, title: d.title };
          return {
            updateOne: {
              filter,
              update: { $set: d },
              upsert: true,
            },
          };
        });
        await YouTubeHistory.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'youtube_session': {
        const ops = docs.map((d: any) => ({
          updateOne: {
            filter: { deviceId: d.deviceId, startTime: d.startTime },
            update: { $set: d },
            upsert: true,
          },
        }));
        await YouTubeSession.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'call_logs': {
        const ops = docs.map((d: any) => ({
          updateOne: {
            filter: d.callId
              ? { deviceId: d.deviceId, callId: d.callId }
              : { deviceId: d.deviceId, timestamp: d.timestamp, phoneNumber: d.phoneNumber },
            update: { $set: d },
            upsert: true,
          },
        }));
        await CallLog.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'contacts': {
        const ops = docs.map((d: any) => ({
          updateOne: {
            filter: { deviceId: d.deviceId, phoneNumber: d.phoneNumber },
            update: { $set: d },
            upsert: true,
          },
        }));
        await Contact.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'notifications': {
        const ops = docs.map((d: any) => ({
          updateOne: {
            // Aligned with ChildNotification index & inline ingest (never filter on randomized encrypted title/body).
            filter: {
              deviceId: d.deviceId,
              packageName: d.packageName,
              timestamp: d.timestamp,
            },
            update: { $setOnInsert: d },
            upsert: true,
          },
        }));
        await ChildNotification.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'location_history': {
        const ops = docs.map((d: any) => ({
          updateOne: {
            filter: { deviceId: d.deviceId, timestamp: d.timestamp },
            update: { $set: d },
            upsert: true,
          },
        }));
        await LocationLog.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'driving_trips': {
        const ops = docs.map((d: any) => ({
          updateOne: {
            filter: { deviceId: d.deviceId, startTime: d.startTime },
            update: { $set: d },
            upsert: true,
          },
        }));
        await DrivingTrip.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'keyboard_logs': {
        const ops = docs.map((d: any) => ({
          updateOne: {
            filter: {
              deviceId: d.deviceId,
              timestamp: d.timestamp,
              matchedKeyword: d.matchedKeyword,
              packageName: d.packageName,
            },
            update: { $set: d },
            upsert: true,
          },
        }));
        await KeyboardLog.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'wifi_logs': {
        const ops = docs.map((d: any) => {
          const enc = { ...d };
          if (enc.ssid && !isAlreadyEncrypted(enc.ssid)) enc.ssid = encryptDeterministic(enc.ssid, enc.deviceId);
          if (enc.bssid && !isAlreadyEncrypted(enc.bssid)) enc.bssid = encryptDeterministic(enc.bssid, enc.deviceId);
          if (enc.ipAddress && !isAlreadyEncrypted(enc.ipAddress)) enc.ipAddress = encryptText(enc.ipAddress, enc.deviceId);
          if (enc.locationName && !isAlreadyEncrypted(enc.locationName)) enc.locationName = encryptText(enc.locationName, enc.deviceId);
          if (enc.locationAddress && !isAlreadyEncrypted(enc.locationAddress)) enc.locationAddress = encryptText(enc.locationAddress, enc.deviceId);
          if (enc.latitude != null && !isAlreadyEncrypted(enc.latitude)) enc.latitude = encryptText(String(enc.latitude), enc.deviceId);
          if (enc.longitude != null && !isAlreadyEncrypted(enc.longitude)) enc.longitude = encryptText(String(enc.longitude), enc.deviceId);
          return {
            updateOne: {
              filter: { deviceId: enc.deviceId, timestamp: enc.timestamp, ssid: enc.ssid },
              update: { $set: enc },
              upsert: true,
            },
          };
        });
        await WifiLog.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'internet_logs': {
        const ops = docs.map((d: any) => {
          const enc = { ...d };
          if (enc.locationAddress && !isAlreadyEncrypted(enc.locationAddress)) enc.locationAddress = encryptText(enc.locationAddress, enc.deviceId);
          if (enc.latitude != null && !isAlreadyEncrypted(enc.latitude)) enc.latitude = encryptText(String(enc.latitude), enc.deviceId);
          if (enc.longitude != null && !isAlreadyEncrypted(enc.longitude)) enc.longitude = encryptText(String(enc.longitude), enc.deviceId);
          return {
            updateOne: {
              filter: { deviceId: enc.deviceId, timestamp: enc.timestamp, sessionId: enc.sessionId || enc.timestamp },
              update: { $set: enc },
              upsert: true,
            },
          };
        });
        await InternetLog.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'app_usage': {
        const ops = docs.map((d: any) => ({
          updateOne: {
            filter: { deviceId: d.deviceId, packageName: d.packageName, date: d.date },
            update: { $set: d },
            upsert: true,
          },
        }));
        await AppUsage.bulkWrite(ops, { ordered: false });
        break;
      }
      case 'app_sessions': {
        const ops = docs.map((d: any) => ({
          updateOne: {
            filter: { deviceId: d.deviceId, packageName: d.packageName, startTime: d.startTime },
            update: { $set: d },
            upsert: true,
          },
        }));
        await AppSession.bulkWrite(ops, { ordered: false });
        break;
      }
      default:
        console.warn(`[BULLMQ-WORKER] Unknown jobType: ${jobType}`);
    }
  } catch (err: any) {
    console.error(`[BULLMQ-WORKER-ERR] Error executing bulkWrite for ${jobType}:`, err.message);
    throw err;
  }
};

export const initIngestQueue = () => {
  if (!config.flags.enableBullmqIngest) {
    console.log('[BULLMQ-QUEUE] Async queue ingestion disabled (ENABLE_BULLMQ_INGEST=false). Processing inline.');
    return;
  }

  try {
    ingestQueue = new Queue('child-ingest-queue', { connection });
    ingestQueue.on('error', (err) => {
      console.warn('[BULLMQ-QUEUE-WARN] Redis error:', err.message);
    });
    const maskedRedisUri = config.redisUri ? config.redisUri.replace(/\/\/([^:@/]+:)?[^@/]+@/, '//***:***@') : 'unconfigured';
    console.log('[BULLMQ-QUEUE] Ingest Queue initialized successfully on Redis:', maskedRedisUri);

    ingestWorker = new Worker(
      'child-ingest-queue',
      async (job: Job) => {
        const { jobType, payload } = job.data;
        console.log(`[BULLMQ-WORKER] Processing background job ${job.id} of type ${jobType}`);
        await processJobPayload(jobType, payload);
      },
      {
        connection,
        concurrency: Math.max(1, Number(process.env.BULLMQ_CONCURRENCY) || 15),
      }
    );

    ingestWorker.on('error', (err) => {
      console.warn('[BULLMQ-WORKER-WARN] Redis error:', err.message);
    });

    ingestWorker.on('failed', (job, err) => {
      console.error(`[BULLMQ-WORKER-FAIL] Job ${job?.id} failed:`, err.message);
    });
  } catch (error: any) {
    console.warn('[BULLMQ-INIT-WARN] Failed to start BullMQ Queue:', error.message);
    ingestQueue = null;
    ingestWorker = null;
  }
};

export const enqueueIngestJob = async (jobType: string, payload: any): Promise<boolean> => {
  if (!config.flags.enableBullmqIngest || !ingestQueue) {
    return false; // Fallback to inline processing
  }

  try {
    await ingestQueue.add(
      jobType,
      { jobType, payload },
      { removeOnComplete: true, removeOnFail: 1000, attempts: 3 }
    );
    return true;
  } catch (err: any) {
    console.warn('[BULLMQ-ENQUEUE-WARN] Enqueue failed, falling back to inline:', err.message);
    return false;
  }
};

export const closeIngestQueue = async (): Promise<void> => {
  if (ingestWorker) {
    await ingestWorker.close().catch(() => {});
    ingestWorker = null;
  }
  if (ingestQueue) {
    await ingestQueue.close().catch(() => {});
    ingestQueue = null;
  }
};
