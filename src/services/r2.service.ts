import fs from 'fs';
import path from 'path';
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config/env';
import { v4 as uuidv4 } from 'uuid';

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
    !config.r2.accessKeyId ||
    !config.r2.secretAccessKey ||
    config.r2.accessKeyId.startsWith('your_') ||
    config.r2.secretAccessKey.startsWith('your_')
  );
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
    console.log(`[MEDIA-STORAGE] Storing media file locally on server disk (${buffer.length} bytes): ${folder}`);
    return saveToLocalDisk(buffer, folder, extension);
  }

  try {
    const filename = `${folder}/${uuidv4()}.${extension}`;

    const command = new PutObjectCommand({
      Bucket: config.r2.bucketName,
      Key: filename,
      Body: buffer,
      ContentType: mimeType,
    });

    await s3Client.send(command);

    const cdnBase = (config.cdnPublicDomain || config.r2.publicDomain || 'https://media.childprotect.info').replace(/\/+$/, '');
    if (cdnBase && !cdnBase.startsWith('http://your_')) {
      return `${cdnBase}/${filename}`;
    }
    return `https://${config.r2.bucketName}.${config.r2.accountId}.r2.cloudflarestorage.com/${filename}`;
  } catch (error: any) {
    console.warn('[R2-ERROR] R2 Upload failed, falling back to local server disk:', error.message);
    return saveToLocalDisk(buffer, folder, extension);
  }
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
    const targetPath = path.join(__dirname, '../../public/uploads', cleanKey);
    const targetDir = path.dirname(targetPath);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    fs.writeFileSync(targetPath, buffer);
    return cleanKey;
  }

  try {
    const command = new PutObjectCommand({
      Bucket: config.r2.bucketName,
      Key: cleanKey,
      Body: buffer,
      ContentType: mimeType,
    });
    await s3Client.send(command);
    return cleanKey;
  } catch (err: any) {
    console.warn('[R2-UPLOAD-WARN] Failed upload to R2, fallback to local disk:', err.message);
    const targetPath = path.join(__dirname, '../../public/uploads', cleanKey);
    const targetDir = path.dirname(targetPath);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    fs.writeFileSync(targetPath, buffer);
    return cleanKey;
  }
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
    const cdnBase = (config.cdnPublicDomain || config.r2.publicDomain || 'https://media.childprotect.info').replace(/\/+$/, '');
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
    console.warn('[PRESIGNED-PUT-ERROR] Failed to generate signed PUT URL, falling back to local endpoint:', error.message);
    return {
      uploadUrl: `/ingest/media-captures/direct-upload?key=${encodeURIComponent(objectKey)}`,
      objectKey,
      cdnUrl: `/uploads/${objectKey}`,
      isDirectS3: false,
    };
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
    return trimmed;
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
    console.warn('[PRESIGNED-GET-ERROR] Failed to sign GET URL, fallback to raw key:', error.message);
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

  // Handle local disk file
  const localDiskPath = path.join(__dirname, '../../public/uploads', key);
  if (fs.existsSync(localDiskPath)) {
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
    return false;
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

  // 1. Clear local disk files
  for (const key of keys) {
    const localDiskPath = path.join(__dirname, '../../public/uploads', key);
    if (fs.existsSync(localDiskPath)) {
      try {
        fs.unlinkSync(localDiskPath);
        deletedCount++;
      } catch (_e) {}
    }
  }

  if (isDummyKey()) return deletedCount || keys.length;

  // 2. Batch R2 bulk delete (up to 1000 keys per chunk)
  try {
    const chunkSize = 1000;
    for (let i = 0; i < keys.length; i += chunkSize) {
      const chunk = keys.slice(i, i + chunkSize);
      const command = new DeleteObjectsCommand({
        Bucket: config.r2.bucketName,
        Delete: {
          Objects: chunk.map((k: string) => ({ Key: k })),
          Quiet: true,
        },
      });
      await s3Client.send(command);
      deletedCount += chunk.length;
    }
  } catch (err: any) {
    console.warn(`[R2-BULK-DELETE-WARN] Error during R2 bulk delete: ${err.message}`);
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

    // 1. Clean local disk fallback directory if present
    const localDir = path.join(__dirname, '../../public/uploads', prefix);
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
    }
  }

  return deletedCount;
};

