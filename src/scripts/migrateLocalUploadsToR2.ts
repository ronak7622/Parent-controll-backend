import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { config } from '../config/env';
import { uploadDirectBuffer } from '../services/r2.service';
import { CallRecording } from '../models/CallRecording';
import { MediaCapture } from '../models/MediaCapture';
import { Recording } from '../models/Recording';

const UPLOADS_ROOT = path.resolve(__dirname, '../../public/uploads');

const MIME_BY_EXT: Record<string, string> = {
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
};

const walkFiles = (dir: string): string[] => {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
};

const removeEmptyDirs = (dir: string, isRoot = true): void => {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      removeEmptyDirs(path.join(dir, entry.name), false);
    }
  }
  if (!isRoot && fs.readdirSync(dir).length === 0) {
    fs.rmdirSync(dir);
  }
};

const buildCdnUrl = (objectKey: string): string => {
  const cdnBase = (config.cdnPublicDomain || config.r2.publicDomain || 'https://media.childprotect.info').replace(/\/+$/, '');
  if (cdnBase && !cdnBase.startsWith('http://your_')) {
    return `${cdnBase}/${objectKey}`;
  }
  return `https://${config.r2.bucketName}.${config.r2.accountId}.r2.cloudflarestorage.com/${objectKey}`;
};

async function run() {
  if (!config.r2.accessKeyId || !config.r2.secretAccessKey || config.r2.accessKeyId.startsWith('your_')) {
    console.error('[MIGRATE-R2] R2 credentials are not configured. Aborting.');
    process.exit(1);
  }

  await mongoose.connect(config.mongoUri);
  console.log('[MIGRATE-R2] Connected to MongoDB');

  const files = walkFiles(UPLOADS_ROOT);
  console.log(`[MIGRATE-R2] Found ${files.length} local file(s) in ${UPLOADS_ROOT}`);

  let migrated = 0;
  let failed = 0;

  for (const filePath of files) {
    const relKey = path.relative(UPLOADS_ROOT, filePath).replace(/\\/g, '/');
    const localUrl = `/uploads/${relKey}`;
    const ext = path.extname(filePath).toLowerCase();
    const mimeType = MIME_BY_EXT[ext] || 'application/octet-stream';

    try {
      const buffer = fs.readFileSync(filePath);
      await uploadDirectBuffer(buffer, relKey, mimeType);
      const r2Url = buildCdnUrl(relKey);

      await Promise.all([
        CallRecording.updateMany({ audioUrl: localUrl }, { $set: { audioUrl: r2Url } }),
        MediaCapture.updateMany({ mediaUrl: localUrl }, { $set: { mediaUrl: r2Url } }),
        MediaCapture.updateMany({ thumbnailUrl: localUrl }, { $set: { thumbnailUrl: r2Url } }),
        Recording.updateMany({ mediaUrl: localUrl }, { $set: { mediaUrl: r2Url } }),
        Recording.updateMany({ thumbnailUrl: localUrl }, { $set: { thumbnailUrl: r2Url } }),
      ]);

      fs.unlinkSync(filePath);
      migrated++;
      console.log(`[MIGRATE-R2] Migrated & deleted local copy: ${relKey}`);
    } catch (err: any) {
      failed++;
      console.error(`[MIGRATE-R2] Failed ${relKey}:`, err?.message || err);
    }
  }

  removeEmptyDirs(UPLOADS_ROOT, true);
  console.log(`[MIGRATE-R2] Done. Migrated: ${migrated}, Failed: ${failed}`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error('[MIGRATE-R2] Fatal error:', err);
  process.exit(1);
});
