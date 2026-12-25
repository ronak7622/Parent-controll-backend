import fs from 'fs';
import path from 'path';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config/env';
import { v4 as uuidv4 } from 'uuid';
import { PendingR2Delete } from '../models/PendingR2Delete';
import { recordR2Failure, recordR2Success } from './r2Alert.service';
import { cacheService } from './cache.service';

const s3Client = new S3Client({
  region: 'auto',
  endpoint: config.r2.accountId ? `https://${config.r2.accountId}.r2.cloudflarestorage.com` : undefined,
  credentials: {
    accessKeyId: config.r2.accessKeyId || 'dummy_key',
    secretAccessKey: config.r2.secretAccessKey || 'dummy_secret',
  },
});

const isDummyKey = (): boolean => {
  return (
    !config.r2.accountId ||
    !config.r2.accessKeyId ||
    !config.r2.secretAccessKey ||
    config.r2.accessKeyId.startsWith('your_') ||
    config.r2.secretAccessKey.startsWith('your_')
  );
};

export const isR2Configured = (): boolean => !isDummyKey();

export class R2UploadError extends Error {
  public readonly statusCode = 503;
  public readonly isRetryable = true;

  constructor(message: string) {
    super(message);
    this.name = 'R2UploadError';
  }
}

const sendPutWithRetry = async (command: PutObjectCommand, delaysMs: number[] = [300, 1000]): Promise<void> => {
  let lastError: any;
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    try {
      await s3Client.send(command);
      recordR2Success();
      return;
    } catch (err: any) {
      lastError = err;
      if (attempt < delaysMs.length) {
        await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
      }
    }
  }
  const msg = `R2 upload failed after retries: ${lastError?.message || 'Unknown error'}`;
  recordR2Failure('PutObject', msg);
  throw new R2UploadError(msg);
};

const saveToLocalDisk = (buffer: Buffer, folder: string, extension: string): string => {
  const targetDir = path.join(__dirname, '../../public/uploads', folder);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
  const filename = `${uuidv4()}.${extension}`;
  const filePath = path.join(targetDir, filename);
  fs.writeFileSync(filePath, buffer);
  return `/uploads/${folder}/${filename}`;
};

export const uploadMediaToR2 = async (
  buffer: Buffer,
  folder: string,
  extension: string = 'webp',
  mimeType: string = 'image/webp'
): Promise<string> => {
  if (isDummyKey()) {
    if (config.env === 'production') {
      throw new Error('[R2-CONFIG-ERROR] Cloudflare R2 credentials are missing in production. Local disk fallback is disabled.');
    }
    console.log(`[MEDIA-STORAGE] Dev mode (no R2 keys): storing locally (${buffer.length} bytes): ${folder}`);
    return saveToLocalDisk(buffer, folder, extension);
  }

  const filename = `${folder}/${uuidv4()}.${extension}`;
  const command = new PutObjectCommand({
    Bucket: config.r2.bucketName,
    Key: filename,
    Body: buffer,
    ContentType: mimeType,
  });

  await sendPutWithRetry(command);

  const cdnBase = (config.cdnPublicDomain || config.r2.publicDomain || '').replace(/\/+$/, '');
  if (cdnBase && !cdnBase.startsWith('http://your_')) {
    return `${cdnBase}/${filename}`;
  }
  return `https://${config.r2.bucketName}.${config.r2.accountId}.r2.cloudflarestorage.com/${filename}`;
};

/**
 * Upload direct buffer to a specified R2 key (returns the object key)
 */
export const uploadDirectBuffer = async (
  buffer: Buffer,
  key: string,
  mimeType: string = 'image/jpeg'
): Promise<string> => {
  const cleanKey = key.replace(/^\/+/, '');
  if (isDummyKey()) {
    if (config.env === 'production') {
      throw new Error('[R2-CONFIG-ERROR] Cloudflare R2 credentials are missing in production. Local disk fallback is disabled.');
    }
    const uploadsRoot = path.resolve(__dirname, '../../public/uploads');
    const targetPath = path.resolve(uploadsRoot, cleanKey);
    if (!targetPath.startsWith(uploadsRoot + path.sep)) {
      throw new Error('Invalid upload key path');
    }
    const targetDir = path.dirname(targetPath);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    fs.writeFileSync(targetPath, buffer);
    return cleanKey;
  }

  const command = new PutObjectCommand({
    Bucket: config.r2.bucketName,
    Key: cleanKey,
    Body: buffer,
    ContentType: mimeType,
  });
  await sendPutWithRetry(command);
  return cleanKey;
};

/**
 * Stream a readable file stream directly to R2 without buffering the full payload in Node.js heap.
 */
export const uploadDirectStream = async (
  stream: fs.ReadStream,
  contentLength: number,
  key: string,
  mimeType: string = 'application/octet-stream',
  tmpFilePath?: string
): Promise<string> => {
  const cleanKey = key.replace(/^\/+/, '');
  if (isDummyKey()) {
    if (config.env === 'production') {
      throw new Error('[R2-CONFIG-ERROR] Cloudflare R2 credentials are missing in production. Local disk fallback is disabled.');
    }
    const uploadsRoot = path.resolve(__dirname, '../../public/uploads');
    const targetPath = path.resolve(uploadsRoot, cleanKey);
    if (!targetPath.startsWith(uploadsRoot + path.sep)) {
      throw new Error('Invalid upload key path');
    }
    const targetDir = path.dirname(targetPath);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    await new Promise<void>((resolve, reject) => {
      const ws = fs.createWriteStream(targetPath);
      stream.pipe(ws);
      ws.on('finish', resolve);
      ws.on('error', reject);
      stream.on('error', reject);
    });
    return cleanKey;
  }

  const delaysMs = tmpFilePath ? [300, 1000] : [];
  let lastError: any;
  for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
    const bodyStream = attempt === 0 ? stream : fs.createReadStream(tmpFilePath!);
    try {
      const command = new PutObjectCommand({
        Bucket: config.r2.bucketName,
        Key: cleanKey,
        Body: bodyStream,
        ContentLength: contentLength,
        ContentType: mimeType,
      });
      await s3Client.send(command);
      recordR2Success();
      return cleanKey;
    } catch (err: any) {
      lastError = err;
      bodyStream.destroy();
      if (attempt < delaysMs.length) {
        await new Promise((resolve) => setTimeout(resolve, delaysMs[attempt]));
      }
    }
  }
  const msg = `R2 stream upload failed after retries: ${lastError?.message || 'Unknown error'}`;
  recordR2Failure('PutObjectStream', msg);
  throw new R2UploadError(msg);
};

/**
 * Generate Presigned PUT Upload URL for Direct Child Upload to R2 / S3
 */
export const generatePresignedPutUrl = async (
  objectKey: string,
  contentType: string = 'image/webp',
  expiresInSeconds: number = 900
): Promise<{ uploadUrl: string; objectKey: string; cdnUrl: string; isDirectS3: boolean }> => {
  if (isDummyKey()) {
    if (config.env === 'production') {
      throw new R2UploadError('R2 storage credentials are not configured in production');
    }
    return {
      uploadUrl: `/ingest/media-captures/direct-upload?key=${encodeURIComponent(objectKey)}`,
      objectKey,
      cdnUrl: `/uploads/${objectKey}`,
      isDirectS3: false,
    };
  }

  try {
    const command = new PutObjectCommand({
      Bucket: config.r2.bucketName,
      Key: objectKey,
      ContentType: contentType,
    });

    const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn: expiresInSeconds });
    const cdnBase = (config.cdnPublicDomain || config.r2.publicDomain || '').replace(/\/+$/, '');
    const cdnUrl = cdnBase && !cdnBase.startsWith('http://your_')
      ? `${cdnBase}/${objectKey}`
      : `https://${config.r2.bucketName}.${config.r2.accountId}.r2.cloudflarestorage.com/${objectKey}`;

    return {
      uploadUrl,
      objectKey,
      cdnUrl,
      isDirectS3: true,
    };
  } catch (error: any) {
    const msg = `Failed to generate signed PUT URL: ${error?.message || 'Unknown error'}`;
    recordR2Failure('PresignedPut', msg);
    throw new R2UploadError(msg);
  }
};

/**
 * Generate Presigned GET Download URL for Parent App
 * Extracts object key from legacy public URLs and generates authenticated, short-lived presigned URLs (15-min TTL)
 * guaranteeing privacy even when R2 bucket public access is disabled.
 */
export const generatePresignedGetUrl = async (
  objectKey: string,
  expiresInSeconds: number = 900
): Promise<string> => {
  if (!objectKey || typeof objectKey !== 'string') return '';
  const trimmed = objectKey.trim();
  if (trimmed.startsWith('/uploads/') || trimmed.startsWith('http://localhost') || trimmed.startsWith('http://127.0.0.1')) {
    return config.env === 'production' && trimmed.startsWith('/uploads/') ? '' : trimmed;
  }

  // Extract clean object key from any existing full domain URL
  let cleanKey = trimmed;
  if (cleanKey.includes('.r2.cloudflarestorage.com/')) {
    cleanKey = cleanKey.replace(/^https?:\/\/[^/]+\.r2\.cloudflarestorage\.com\//, '');
  } else if (cleanKey.includes('media.childprotect.info/')) {
    cleanKey = cleanKey.replace(/^https?:\/\/media\.childprotect\.info\//, '');
  } else if (cleanKey.includes('media.childprotect.app/')) {
    cleanKey = cleanKey.replace(/^https?:\/\/media\.childprotect\.app\//, '');
  }
  cleanKey = cleanKey.replace(/^\/+/, '');

  if (isDummyKey()) {
    return `/uploads/${cleanKey}`;
  }

  try {
    const command = new GetObjectCommand({
      Bucket: config.r2.bucketName,
      Key: cleanKey,
    });
    return await getSignedUrl(s3Client, command, { expiresIn: expiresInSeconds });
  } catch (error: any) {
    console.warn('[PRESIGNED-GET-ERROR] Failed to sign GET URL:', error.message);
    if (config.env === 'production') {
      return '';
    }
    if (config.cdnPublicDomain && !config.cdnPublicDomain.startsWith('http://your_')) {
      return `${config.cdnPublicDomain}/${cleanKey}`;
    }
    return `https://${config.r2.bucketName}.${config.r2.accountId}.r2.cloudflarestorage.com/${cleanKey}`;
  }
};

/**
 * Delete a single object from R2 or local disk
 */
/**
 * Authoritative R2 object size: HEAD the object and return its real ContentLength
 * (the exact number of bytes stored in R2). Returns 0 if the object/key is
 * missing or on any error, so callers can fall back to a known-real value.
 * This is what guarantees displayed/accounted size == actual R2 size.
 */
export const headObjectSizeR2 = async (mediaUrlOrKey: string): Promise<number> => {
  if (!mediaUrlOrKey) return 0;
  if (isDummyKey()) return 0;

  // Extract key (same scheme as deleteMediaFromR2)
  let key = mediaUrlOrKey;
  if (key.includes('/uploads/')) {
    key = key.substring(key.indexOf('/uploads/') + '/uploads/'.length);
  } else if (key.startsWith('http://') || key.startsWith('https://')) {
    try {
      const parsed = new URL(key);
      key = parsed.pathname.startsWith('/') ? parsed.pathname.substring(1) : parsed.pathname;
    } catch (_e) { return 0; }
  }

  try {
    const command = new HeadObjectCommand({ Bucket: config.r2.bucketName, Key: key });
    const resp = await s3Client.send(command);
    return Number(resp.ContentLength) || 0;
  } catch (err: any) {
    console.warn(`[R2-HEAD-WARN] Failed to HEAD object ${key}: ${err?.message}`);
    return 0;
  }
};

export const deleteMediaFromR2 = async (mediaUrlOrKey: string): Promise<boolean> => {
  if (!mediaUrlOrKey) return false;

  // Extract key
  let key = mediaUrlOrKey;
  if (key.includes('/uploads/')) {
    key = key.substring(key.indexOf('/uploads/') + '/uploads/'.length);
  } else if (key.startsWith('http://') || key.startsWith('https://')) {
    try {
      const parsed = new URL(key);
      key = parsed.pathname.startsWith('/') ? parsed.pathname.substring(1) : parsed.pathname;
    } catch (_e) {}
  }

  // Handle local disk file (with strict path-traversal containment guard)
  const uploadsRoot = path.resolve(__dirname, '../../public/uploads');
  const localDiskPath = path.resolve(uploadsRoot, key);
  const isInsideUploads =
    localDiskPath.startsWith(uploadsRoot + path.sep) && !key.includes('\0') && !key.includes('..');
  if (isInsideUploads && fs.existsSync(localDiskPath)) {
    try {
      fs.unlinkSync(localDiskPath);
      console.log(`[STORAGE-DELETE] Deleted local file: ${localDiskPath}`);
      return true;
    } catch (err: any) {
      console.warn(`[STORAGE-DELETE-WARN] Local file delete error: ${err.message}`);
    }
  }

  if (isDummyKey()) return true;

  try {
    const command = new DeleteObjectCommand({
      Bucket: config.r2.bucketName,
      Key: key,
    });
    await s3Client.send(command);
    console.log(`[R2-DELETE] Deleted R2 object: ${key}`);
    return true;
  } catch (err: any) {
    console.warn(`[R2-DELETE-WARN] Failed to delete object ${key} from R2: ${err.message}`);
    await enqueueFailedR2Keys([key], err?.message || 'DeleteObject failed');
    return false;
  }
};

const enqueueFailedR2Keys = async (keys: string[], lastError: string): Promise<void> => {
  if (!keys || keys.length === 0) return;
  try {
    await PendingR2Delete.create({
      kind: 'keys',
      keys,
      attempts: 0,
      maxAttempts: 15,
      nextRetryAt: new Date(Date.now() + 2 * 60 * 1000),
      lastError: String(lastError || '').slice(0, 500),
    });
  } catch (qErr: any) {
    console.warn('[R2-QUEUE-WARN] Failed to enqueue pending R2 keys:', qErr?.message);
  }
};

const enqueueFailedR2Prefix = async (prefix: string, lastError: string): Promise<void> => {
  if (!prefix) return;
  try {
    await PendingR2Delete.findOneAndUpdate(
      { kind: 'prefix', prefix },
      {
        $setOnInsert: {
          kind: 'prefix',
          prefix,
          attempts: 0,
          maxAttempts: 15,
        },
        $set: {
          nextRetryAt: new Date(Date.now() + 2 * 60 * 1000),
          lastError: String(lastError || '').slice(0, 500),
        },
      },
      { upsert: true }
    );
  } catch (qErr: any) {
    console.warn('[R2-QUEUE-WARN] Failed to enqueue pending R2 prefix:', qErr?.message);
  }
};

/**
 * Bulk delete objects from R2 or local disk (10M scale bulk delete)
 */
export const bulkDeleteMediaFromR2 = async (mediaUrlsOrKeys: string[]): Promise<number> => {
  if (!mediaUrlsOrKeys || mediaUrlsOrKeys.length === 0) return 0;
  let deletedCount = 0;

  const keys: string[] = mediaUrlsOrKeys.map((item) => {
    let key = item;
    if (key.includes('/uploads/')) {
      key = key.substring(key.indexOf('/uploads/') + '/uploads/'.length);
    } else if (key.startsWith('http://') || key.startsWith('https://')) {
      try {
        const parsed = new URL(key);
        key = parsed.pathname.startsWith('/') ? parsed.pathname.substring(1) : parsed.pathname;
      } catch (_e) {}
    }
    return key;
  });

  // 1. Clear local disk files (with path traversal guard)
  const uploadsRoot = path.resolve(__dirname, '../../public/uploads');
  for (const key of keys) {
    const localDiskPath = path.resolve(uploadsRoot, key);
    if (!localDiskPath.startsWith(uploadsRoot + path.sep)) continue;
    if (fs.existsSync(localDiskPath)) {
      try {
        fs.unlinkSync(localDiskPath);
        deletedCount++;
      } catch (_e) {}
    }
  }

  if (isDummyKey()) return deletedCount || keys.length;

  // 2. Batch R2 bulk delete (up to 1000 keys per chunk)
  const chunkSize = 1000;
  for (let i = 0; i < keys.length; i += chunkSize) {
    const chunk = keys.slice(i, i + chunkSize);
    try {
      const command = new DeleteObjectsCommand({
        Bucket: config.r2.bucketName,
        Delete: {
          Objects: chunk.map((k: string) => ({ Key: k })),
          Quiet: true,
        },
      });
      await s3Client.send(command);
      deletedCount += chunk.length;
    } catch (err: any) {
      console.warn(`[R2-BULK-DELETE-WARN] Error during R2 bulk delete: ${err.message}`);
      await enqueueFailedR2Keys(chunk, err?.message || 'DeleteObjects failed');
    }
  }

  return deletedCount;
};

/**
 * Prefix-based R2 + local disk orphan cleanup for a specific device.
 * Each prefix must end with '/' and be scoped to a single deviceId to avoid cross-tenant scans.
 */
export const deleteR2ByPrefixes = async (prefixes: string[]): Promise<number> => {
  if (!prefixes || prefixes.length === 0) return 0;
  let deletedCount = 0;

  for (const rawPrefix of prefixes) {
    const prefix = rawPrefix.replace(/^\/+/, '');
    // Safety guard: require a non-empty, folder-scoped prefix ending with '/'
    if (!prefix || !prefix.endsWith('/') || prefix.split('/').filter(Boolean).length < 2) {
      continue;
    }

    // 1. Clean local disk fallback directory if present (with path traversal guard)
    const uploadsRoot = path.resolve(__dirname, '../../public/uploads');
    const localDir = path.resolve(uploadsRoot, prefix);
    if (!localDir.startsWith(uploadsRoot + path.sep)) continue;
    if (fs.existsSync(localDir)) {
      try {
        fs.rmSync(localDir, { recursive: true, force: true });
      } catch (_e) {}
    }

    if (isDummyKey()) continue;

    // 2. Paginate ListObjectsV2 under this device-scoped prefix and bulk-delete any remaining orphan objects
    try {
      let continuationToken: string | undefined = undefined;
      do {
        const listRes: any = await s3Client.send(
          new ListObjectsV2Command({
            Bucket: config.r2.bucketName,
            Prefix: prefix,
            MaxKeys: 1000,
            ContinuationToken: continuationToken,
          })
        );

        const keys: string[] = (listRes.Contents || [])
          .map((obj: any) => obj.Key)
          .filter((k: any): k is string => typeof k === 'string' && k.length > 0);

        if (keys.length > 0) {
          await s3Client.send(
            new DeleteObjectsCommand({
              Bucket: config.r2.bucketName,
              Delete: {
                Objects: keys.map((k) => ({ Key: k })),
                Quiet: true,
              },
            })
          );
          deletedCount += keys.length;
        }

        continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : undefined;
      } while (continuationToken);
    } catch (err: any) {
      console.warn(`[R2-PREFIX-DELETE-WARN] Failed prefix cleanup for ${prefix}: ${err.message}`);
      await enqueueFailedR2Prefix(prefix, err?.message || 'Prefix cleanup failed');
    }
  }

  return deletedCount;
};

let isProcessingPendingR2Deletes = false;

/**
 * Background retry processor for failed R2 deletions (exponential backoff).
 * Normal requests never write to PendingR2Delete unless an R2 delete actually fails.
 */
export const processPendingR2Deletes = async (batchSize: number = 50): Promise<{ processed: number; succeeded: number; failed: number }> => {
  if (isProcessingPendingR2Deletes || isDummyKey()) {
    return { processed: 0, succeeded: 0, failed: 0 };
  }
  isProcessingPendingR2Deletes = true;

  let processed = 0;
  let succeeded = 0;
  let failed = 0;

  try {
    await cacheService.withDistributedLock('r2_pending_deletes', 240_000, async () => {
    const now = new Date();
    const dueJobs = await PendingR2Delete.find({
      attempts: { $lt: 15 },
      nextRetryAt: { $lte: now },
    })
      .sort({ nextRetryAt: 1 })
      .limit(batchSize);

    for (const job of dueJobs) {
      processed++;
      try {
        if (job.kind === 'keys' && Array.isArray(job.keys) && job.keys.length > 0) {
          for (let i = 0; i < job.keys.length; i += 1000) {
            const chunk = job.keys.slice(i, i + 1000);
            await s3Client.send(
              new DeleteObjectsCommand({
                Bucket: config.r2.bucketName,
                Delete: {
                  Objects: chunk.map((k) => ({ Key: k })),
                  Quiet: true,
                },
              })
            );
          }
        } else if (job.kind === 'prefix' && job.prefix) {
          let continuationToken: string | undefined = undefined;
          do {
            const listRes: any = await s3Client.send(
              new ListObjectsV2Command({
                Bucket: config.r2.bucketName,
                Prefix: job.prefix,
                MaxKeys: 1000,
                ContinuationToken: continuationToken,
              })
            );
            const keys: string[] = (listRes.Contents || [])
              .map((obj: any) => obj.Key)
              .filter((k: any): k is string => typeof k === 'string' && k.length > 0);
            if (keys.length > 0) {
              await s3Client.send(
                new DeleteObjectsCommand({
                  Bucket: config.r2.bucketName,
                  Delete: {
                    Objects: keys.map((k) => ({ Key: k })),
                    Quiet: true,
                  },
                })
              );
            }
            continuationToken = listRes.IsTruncated ? listRes.NextContinuationToken : undefined;
          } while (continuationToken);
        }

        await PendingR2Delete.deleteOne({ _id: job._id });
        succeeded++;
      } catch (err: any) {
        failed++;
        const nextAttempts = (job.attempts || 0) + 1;
        // Exponential backoff: 5m, 10m, 20m, 40m ... capped at 6 hours
        const backoffMinutes = Math.min(6 * 60, Math.pow(2, nextAttempts - 1) * 5);
        await PendingR2Delete.updateOne(
          { _id: job._id },
          {
            $set: {
              attempts: nextAttempts,
              nextRetryAt: new Date(Date.now() + backoffMinutes * 60 * 1000),
              lastError: String(err?.message || 'Retry failed').slice(0, 500),
            },
          }
        );
      }
    }

    if (processed > 0) {
      console.log(`[R2-RETRY-QUEUE] Processed=${processed}, Succeeded=${succeeded}, Failed=${failed}`);
    }
    });
  } catch (err: any) {
    console.warn('[R2-RETRY-QUEUE-WARN] Error processing pending R2 deletes:', err?.message);
  } finally {
    isProcessingPendingR2Deletes = false;
  }

  return { processed, succeeded, failed };
};

