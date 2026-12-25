import fs from 'fs';
import os from 'os';
import path from 'path';
import { Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import mongoose from 'mongoose';
import { Recording } from '../models/Recording';
import { Device } from '../models/Device';
import { sendFcmDataCommand, sendFcmTopicNotification, sendLocalizedFcmTopicNotification } from '../services/fcm.service';
import { getSignalingIo, isChildOnline } from '../signaling/webrtc.signaling';
import { getISTDateString } from './parent.controller';
import { getDayBounds, resolveTzOffsetMinutes } from '../utils/date.utils';
import { StorageAccountingService } from '../services/StorageAccountingService';
import { DeletedRecording } from '../models/DeletedRecording';
import { deleteMediaFromR2, bulkDeleteMediaFromR2, generatePresignedPutUrl, generatePresignedGetUrl, headObjectSizeR2, uploadDirectStream, isR2Configured } from '../services/r2.service';
import { config } from '../config/env';
import { findWithCursorOrPage, buildCursorPaginationMeta } from '../dal/db.dal';
import { checkQuotaBlocked, extractNormalizedR2Key } from './ingest.controller';

const isOwnedRecordingObject = (urlOrKey: string, deviceId: string): boolean => {
  const key = extractNormalizedR2Key(urlOrKey);
  if (!key || !deviceId) return false;
  const escapedId = deviceId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const typedRecordingRegex = new RegExp(`^recordings/[a-z0-9_-]+/${escapedId}/`);
  return (
    key.startsWith(`recordings/${deviceId}/`) ||
    key.startsWith(`recordings/thumbs/${deviceId}/`) ||
    typedRecordingRegex.test(key) ||
    key.startsWith(`media/${deviceId}/`) ||
    key.startsWith(`screenshots/${deviceId}/`)
  );
};

// Format duration helper
const formatDuration = (seconds: number): string => {
  const sec = Math.max(0, Math.round(seconds));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
};

// Helper to resolve Mongo _id or string deviceId to canonical string deviceId
export const resolveCanonicalDeviceId = async (inputDeviceId: string): Promise<string | null> => {
  if (!inputDeviceId) return null;
  const isObjId = mongoose.isValidObjectId(inputDeviceId);
  const device = await Device.findOne({
    $or: [
      { deviceId: inputDeviceId },
      ...(isObjId ? [{ _id: inputDeviceId }] : [])
    ]
  });
  return device ? device.deviceId : null;
};

/**
 * Default Global Dynamic Configs (Part 8)
 * Can be overridden remotely in future without calling-code changes
 */
export const RECORDING_CONFIGS = {
  AUDIO_RECORDING_CONFIG: {
    durationsSeconds: [10, 15, 30, 60, 120, 300, 600], // 10s, 15s, 30s, 1m, 2m, 5m, 10m
    defaultDurationSeconds: 30,
    audioBitrateKbps: 64,
    sampleRateHz: 44100,
    format: 'aac',
  },
  VIDEO_RECORDING_CONFIG: {
    durationsSeconds: [10, 15, 30, 60, 120, 300, 600],
    defaultDurationSeconds: 30,
    defaultCamera: 'back', // 'front' | 'back'
    resolution: '720p',
    videoBitrateKbps: 1500,
    audioBitrateKbps: 64,
    format: 'mp4',
    qualityOptions: ['low', 'medium', 'high', 'ultra'],
    defaultQuality: 'medium',
  },
  SCREEN_RECORDING_CONFIG: {
    durationsSeconds: [10, 15, 30, 60, 120, 300, 600],
    defaultDurationSeconds: 30,
    resolution: '720p',
    videoBitrateKbps: 1500,
    fps: 24,
    format: 'mp4',
    qualityOptions: ['low', 'medium', 'high', 'ultra'],
    defaultQuality: 'medium',
  },
};

import { ConfigService } from '../services/ConfigService';

/**
 * GET /api/parent/recording/config
 * Returns global recording dynamic configuration
 */
export const getRecordingConfig = async (req: Request, res: Response) => {
  try {
    const options = await ConfigService.getMergedOptions();
    const configs = {
      AUDIO_RECORDING_CONFIG: {
        durationOptionsSeconds: (options.recordAudioIntervalOptions || []).map((x: any) => (typeof x === 'object' ? x.seconds : x)),
        defaultDurationSeconds: options.recordAudioDefaultInterval || 60,
        intervalOptions: options.recordAudioIntervalOptions,
        format: 'aac',
      },
      VIDEO_RECORDING_CONFIG: {
        durationOptionsSeconds: (options.recordVideoIntervalOptions || []).map((x: any) => (typeof x === 'object' ? x.seconds : x)),
        defaultDurationSeconds: options.recordVideoDefaultInterval || 120,
        defaultCamera: 'back',
        qualityOptions: options.recordVideoQualityOptions || [],
        defaultQuality: options.recordVideoDefaultQuality || 'high',
        intervalOptions: options.recordVideoIntervalOptions,
      },
      SCREEN_RECORDING_CONFIG: {
        durationOptionsSeconds: (options.recordScreenIntervalOptions || []).map((x: any) => (typeof x === 'object' ? x.seconds : x)),
        defaultDurationSeconds: options.recordScreenDefaultInterval || 60,
        qualityOptions: options.recordScreenQualityOptions || [],
        defaultQuality: options.recordScreenDefaultQuality || 'high',
        intervalOptions: options.recordScreenIntervalOptions,
      },
    };
    return res.json({ success: true, configs });
  } catch (err: any) {
    return res.json({ success: true, configs: RECORDING_CONFIGS });
  }
};

/**
 * POST /api/parent/recording/start
 * Initiate a recording session (audio, video, or screen)
 */
export const startRecording = async (req: Request, res: Response) => {
  try {
    const { deviceId: inputDeviceId, recordingType, durationSeconds = 60, triggerSource = 'schedule', quality = 'medium' } = req.body;
    const rawCamPos = req.body.cameraPosition || req.body.camera || 'back';
    const cameraPosition = String(rawCamPos).toLowerCase() === 'front' ? 'front' : 'back';

    if (!inputDeviceId || !recordingType || !['audio', 'video', 'screen'].includes(recordingType)) {
      return res.status(400).json({ success: false, message: 'Invalid deviceId or recordingType' });
    }

    const deviceId = await resolveCanonicalDeviceId(inputDeviceId);
    if (!deviceId) {
      return res.status(404).json({ success: false, message: 'Device not found' });
    }

    // Storage full check: reject new recording if quota is 100% full
    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        code: 'STORAGE_FULL',
        storageFull: true,
        message: 'Cloud storage is 100% full. New recordings cannot be started until storage is cleaned or upgraded.',
      });
    }

    // 1. Mutual Exclusivity Lock Check (Part 3 & Part 10)
    // Only ONE recording session per device can be active at a time
    const activeSession = await Recording.findOne({
      deviceId,
      status: { $in: ['in_progress', 'saving'] },
    });

    if (activeSession) {
      const elapsedSeconds = Math.max(0, Math.floor((Date.now() - activeSession.startedAt.getTime()) / 1000));
      if (elapsedSeconds > activeSession.durationSeconds + 15) {
        console.log(`[RECORDING-STALE-AUTO-CLEAR] Auto-expiring stale session ${activeSession.sessionId} on new recording attempt`);
        activeSession.status = 'failed';
        await activeSession.save();
      } else {
        return res.status(409).json({
          success: false,
          code: 'RECORDING_IN_PROGRESS',
          message: 'A recording is already in progress on this device',
          activeSession: {
            sessionId: activeSession.sessionId,
            recordingType: activeSession.recordingType,
            startedAt: activeSession.startedAt,
            durationSeconds: activeSession.durationSeconds,
          },
        });
      }
    }

    // 2. Device Connectivity Check
    const device = await Device.findOne({ deviceId });
    if (!device) {
      return res.status(404).json({ success: false, message: 'Device not found' });
    }

    // Cross-instance presence (Redis adapter) — correct under horizontal scaling. adapter.rooms
    // is local-only and must not be used for presence checks.
    const hasChildInRoom = await isChildOnline(deviceId);

    const isReachable = hasChildInRoom;

    if (!isReachable) {
      return res.status(400).json({
        success: false,
        code: 'DEVICE_OFFLINE',
        message: 'Child device is offline or turned off.',
      });
    }

    // 3. Create Recording Session
    const sessionId = uuidv4();
    const mimeType = recordingType === 'audio' ? 'audio/aac' : 'video/mp4';

    const recording = new Recording({
      deviceId,
      recordingType,
      triggerSource: triggerSource === 'live_inline' ? 'live_inline' : 'schedule',
      status: 'in_progress',
      sessionId,
      durationSeconds: Number(durationSeconds) || 30,
      mimeType,
      cameraPosition: recordingType === 'video' ? cameraPosition : 'none',
      quality: quality || 'medium',
      childStarted: false,
      startedAt: new Date(),
      timestamp: new Date(),
    });

    await recording.save();

    // 4. Send FCM command & Socket signal to child device
    if (device.fcmToken) {
      await sendFcmDataCommand(device.fcmToken, 'START_RECORDING', {
        sessionId,
        recordingType,
        durationSeconds: String(durationSeconds),
        cameraPosition: String(cameraPosition),
        camera: String(cameraPosition),
        triggerSource,
        quality: String(quality),
      }, device.deviceId);
    }

    try {
      getSignalingIo()?.to(deviceId).emit('remote-command', {
        command: 'START_RECORDING',
        deviceId,
        sessionId,
        recordingType,
        durationSeconds: String(durationSeconds),
        cameraPosition: String(cameraPosition),
        camera: String(cameraPosition),
        triggerSource,
        quality: String(quality),
      });
    } catch (socketErr) {
      console.error('[START-RECORDING-SOCKET-EMIT-ERROR]', socketErr);
    }

    return res.json({
      success: true,
      message: 'Recording started successfully',
      recording: {
        sessionId: recording.sessionId,
        recordingType: recording.recordingType,
        status: recording.status,
        durationSeconds: recording.durationSeconds,
        startedAt: recording.startedAt,
      },
    });
  } catch (error: any) {
    console.error('[RECORDING-START-ERROR]', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/parent/recording/stop
 * Stop an active recording session early
 */
export const stopRecording = async (req: Request, res: Response) => {
  try {
    const { deviceId: inputDeviceId, sessionId } = req.body;
    if (!inputDeviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    const deviceId = (await resolveCanonicalDeviceId(inputDeviceId)) || inputDeviceId;

    const query: any = { deviceId, status: { $in: ['in_progress', 'saving'] } };
    if (sessionId) query.sessionId = sessionId;

    let recording = await Recording.findOne(query);
    if (!recording && sessionId) {
      // Fallback search for any active session on the device
      recording = await Recording.findOne({ deviceId, status: { $in: ['in_progress', 'saving'] } });
    }

    if (recording) {
      recording.status = 'saving';
      recording.endedAt = new Date();
      await recording.save();
    }

    const device = await Device.findOne({ deviceId });

    // 1. Send FCM STOP command
    if (device?.fcmToken) {
      await sendFcmDataCommand(device.fcmToken, 'STOP_RECORDING', {
        sessionId: recording?.sessionId || sessionId || '',
      }, device.deviceId);
    }

    // 2. ALWAYS emit Socket.IO remote-command to child device room!
    try {
      getSignalingIo()?.to(deviceId).emit('remote-command', {
        command: 'STOP_RECORDING',
        deviceId,
        sessionId: recording?.sessionId || sessionId || '',
      });
    } catch (socketErr) {
      console.error('[STOP-RECORDING-SOCKET-EMIT-ERROR]', socketErr);
    }

    return res.json({
      success: true,
      message: 'Stop recording command sent to device',
      sessionId: recording?.sessionId || sessionId || null,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/parent/recording/active-status
 * Query current active recording session for a device (State Persistence Part 7 & 9)
 */
export const getActiveRecordingStatus = async (req: Request, res: Response) => {
  try {
    const { deviceId: inputDeviceId } = req.query;
    if (!inputDeviceId || typeof inputDeviceId !== 'string') {
      return res.status(400).json({ success: false, message: 'deviceId parameter is required' });
    }

    const deviceId = (await resolveCanonicalDeviceId(inputDeviceId as string)) || (inputDeviceId as string);

    const activeSession = await Recording.findOne({
      deviceId,
      status: { $in: ['in_progress', 'saving'] },
    });

    // Cross-instance presence (Redis adapter) — correct under horizontal scaling. adapter.rooms
    // is local-only and must not be used for presence checks.
    const hasChildInRoom = await isChildOnline(deviceId);

    if (activeSession) {
      const elapsedSeconds = Math.max(0, Math.floor((Date.now() - activeSession.startedAt.getTime()) / 1000));
      const isSavingStale = activeSession.status === 'saving' && activeSession.endedAt && (Date.now() - activeSession.endedAt.getTime()) > 8000;
      // Auto-expire session if child device is not in room, or if it exceeded expected duration + 20 seconds buffer, or if saving > 8 seconds
      if (!hasChildInRoom || elapsedSeconds > activeSession.durationSeconds + 20 || isSavingStale) {
        console.log(`[RECORDING-STALE-EXPIRE] Auto-expiring stale session ${activeSession.sessionId} (hasChildInRoom=${hasChildInRoom}) for device ${deviceId}`);
        activeSession.status = 'failed';
        await activeSession.save();
      }
    }

    // Re-query active session after stale cleanup
    const currentActive = await Recording.findOne({
      deviceId,
      status: { $in: ['in_progress', 'saving'] },
    });

    if (!currentActive) {
      // Check for recently completed recording highlight (completed within last 30s)
      const recentCompleted = await Recording.findOne({
        deviceId,
        status: 'completed',
        fileSizeBytes: { $gt: 0 },
        endedAt: { $gte: new Date(Date.now() - 30 * 1000) },
      }).sort({ endedAt: -1 });

      const signedRecentMediaUrl =
        recentCompleted?.mediaUrl && recentCompleted.mediaUrl.trim().length > 0
          ? await generatePresignedGetUrl(recentCompleted.mediaUrl, 900)
          : recentCompleted?.mediaUrl;

      return res.json({
        success: true,
        hasActiveRecording: false,
        recentlyCompleted: recentCompleted
          ? {
              sessionId: recentCompleted.sessionId,
              recordingType: recentCompleted.recordingType,
              durationSeconds: recentCompleted.durationSeconds,
              mediaUrl: signedRecentMediaUrl,
              completedAt: recentCompleted.endedAt,
            }
          : null,
      });
    }

    const isChildStarted = (currentActive as any).childStarted === true;
    const elapsedSeconds = isChildStarted
      ? Math.max(0, Math.floor((Date.now() - currentActive.startedAt.getTime()) / 1000))
      : 0;
    const remainingSeconds = isChildStarted
      ? Math.max(0, currentActive.durationSeconds - elapsedSeconds)
      : currentActive.durationSeconds;

    return res.json({
      success: true,
      hasActiveRecording: true,
      session: {
        sessionId: currentActive.sessionId,
        recordingType: currentActive.recordingType,
        cameraPosition: currentActive.cameraPosition,
        quality: currentActive.quality,
        triggerSource: currentActive.triggerSource,
        status: currentActive.status,
        durationSeconds: currentActive.durationSeconds,
        elapsedSeconds,
        remainingSeconds,
        childStarted: (currentActive as any).childStarted === true,
        startedAt: currentActive.startedAt,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/parent/recording/list
 * Fetch list of recordings filtered by type and date
 */
export const getRecordings = async (req: Request, res: Response) => {
  try {
    const { deviceId: inputDeviceId, type, date, page = 1, limit = 50, cursor, before } = req.query;

    if (!inputDeviceId || typeof inputDeviceId !== 'string') {
      return res.status(400).json({ success: false, message: 'deviceId parameter is required' });
    }
    if (!type || !['audio', 'video', 'screen'].includes(type as string)) {
      return res.status(400).json({ success: false, message: 'valid type parameter (audio, video, screen) is required' });
    }

    const deviceId = (await resolveCanonicalDeviceId(inputDeviceId as string)) || (inputDeviceId as string);

    const query: any = {
      deviceId,
      recordingType: type,
      status: 'completed',
      fileSizeBytes: { $gt: 0 },
      mediaUrl: { $ne: '', $exists: true },
    };

    if (date && typeof date === 'string' && date.trim().length > 0 && date.trim().toLowerCase() !== 'all') {
      const bounds = getDayBounds(date.trim(), resolveTzOffsetMinutes(req));
      if (bounds) {
        query.timestamp = { $gte: bounds.start, $lte: bounds.end };
      }
    }

    const pageRes = await findWithCursorOrPage({
      model: Recording,
      query,
      sortField: 'timestamp',
      cursorRaw: cursor || before,
      pageRaw: page,
      limitRaw: limit,
      maxLimit: 200,
      defaultLimit: 50,
      useReadReplica: false,
    });
    const list = pageRes.docs;

    const recordings = await Promise.all(
      list.map(async (item) => ({
        id: item._id,
        sessionId: item.sessionId,
        recordingType: item.recordingType,
        triggerSource: item.triggerSource,
        mediaUrl: item.mediaUrl ? await generatePresignedGetUrl(item.mediaUrl, 900) : item.mediaUrl,
        thumbnailUrl: item.thumbnailUrl ? await generatePresignedGetUrl(item.thumbnailUrl, 900) : item.thumbnailUrl,
        durationSeconds: item.durationSeconds,
        fileSizeBytes: item.fileSizeBytes,
        formattedDuration: formatDuration(item.durationSeconds),
        mimeType: item.mimeType,
        cameraPosition: item.cameraPosition,
        quality: item.quality || 'medium',
        timestamp: item.timestamp,
        formattedDate: getISTDateString(item.timestamp),
      }))
    );

    return res.json({
      success: true,
      count: list.length,
      recordings,
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/parent/recording/delete
 * Delete single recording, selected date history, or all history
 */
export const deleteRecordings = async (req: Request, res: Response) => {
  try {
    const { deviceId: inputDeviceId, recordingId, recordingIds, date, deleteAll = false, type } = req.body;

    if (!inputDeviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    const deviceId = (await resolveCanonicalDeviceId(inputDeviceId)) || inputDeviceId;

    // Shared helper: fully remove a set of recordings matching `query`.
    // Frees R2 media, decrements the parent storage counter, writes tombstones
    // (so a late child re-upload cannot resurrect them), then deletes the docs.
    const purge = async (query: Record<string, any>): Promise<{ count: number; freedBytes: number }> => {
      const docs = await Recording.find(query).select(
        '_id sessionId deviceId recordingType mediaUrl thumbnailUrl fileSizeBytes'
      );
      if (docs.length === 0) return { count: 0, freedBytes: 0 };

      // 1. Tombstones (idempotent; ignore duplicate-key races)
      try {
        await DeletedRecording.insertMany(
          docs.map((d) => ({ sessionId: d.sessionId, deviceId: d.deviceId })),
          { ordered: false }
        );
      } catch (_) {
        /* duplicate sessionId tombstones are fine */
      }

      // 2. Collect R2 media + thumbnails and per-category byte totals
      const mediaUrls: string[] = [];
      let videoBytes = 0;
      let audioBytes = 0;
      for (const d of docs) {
        if (d.mediaUrl) mediaUrls.push(d.mediaUrl);
        if (d.thumbnailUrl) mediaUrls.push(d.thumbnailUrl);
        const bytes = (d as any).fileSizeBytes || 0;
        if (d.recordingType === 'video' || d.recordingType === 'screen') videoBytes += bytes;
        else audioBytes += bytes;
      }

      // 3. Delete Mongo docs first (user-visible result), then free R2 async
      const result = await Recording.deleteMany({ _id: { $in: docs.map((d) => d._id) } });

      if (mediaUrls.length > 0) {
        bulkDeleteMediaFromR2(Array.from(new Set(mediaUrls))).catch((err) =>
          console.warn('[RECORDING-DELETE-R2-ERROR]', err?.message)
        );
      }

      // 4. Decrement parent storage counter so freed space is reclaimed for quota
      const parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);
      if (parentUserId) {
        if (videoBytes > 0)
          StorageAccountingService.updateStorage(parentUserId, deviceId, 'video', -Math.abs(videoBytes)).catch(() => {});
        if (audioBytes > 0)
          StorageAccountingService.updateStorage(parentUserId, deviceId, 'audio', -Math.abs(audioBytes)).catch(() => {});
      }

      return { count: result.deletedCount || docs.length, freedBytes: videoBytes + audioBytes };
    };

    if (Array.isArray(recordingIds) && recordingIds.length > 0) {
      const validIds = recordingIds
        .map((id: any) => String(id).trim())
        .filter((id: string) => mongoose.isValidObjectId(id));
      if (validIds.length === 0) {
        return res.status(400).json({ success: false, message: 'No valid recordingIds provided' });
      }
      const query: any = { _id: { $in: validIds }, deviceId };
      if (type) query.recordingType = type;
      const { count, freedBytes } = await purge(query);
      return res.json({ success: true, count, freedBytes, bytesFreed: freedBytes, message: `${count} recordings deleted successfully` });
    }

    if (recordingId) {
      if (!mongoose.isValidObjectId(String(recordingId))) {
        return res.status(400).json({ success: false, message: 'Invalid recordingId' });
      }
      const { count, freedBytes } = await purge({ _id: recordingId, deviceId });
      return res.json({ success: true, count, freedBytes, bytesFreed: freedBytes, message: 'Recording deleted successfully' });
    }

    if (deleteAll) {
      const deleteQuery: any = { deviceId };
      if (type) deleteQuery.recordingType = type;
      const { count, freedBytes } = await purge(deleteQuery);
      return res.json({ success: true, count, freedBytes, bytesFreed: freedBytes, message: 'All history deleted successfully' });
    }

    if (date) {
      const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
      if (!bounds) {
        return res.status(400).json({ success: false, message: 'Invalid date format' });
      }
      const deleteQuery: any = {
        deviceId,
        timestamp: { $gte: bounds.start, $lte: bounds.end },
      };
      if (type) deleteQuery.recordingType = type;

      const { count, freedBytes } = await purge(deleteQuery);
      return res.json({ success: true, count, freedBytes, bytesFreed: freedBytes, message: `History for ${date} deleted successfully` });
    }

    return res.status(400).json({ success: false, message: 'Invalid deletion parameters' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

const ALLOWED_RECORDING_EXTENSIONS = new Set(['aac', 'mp4', 'm4a', 'webm', 'ogg', 'mp3', 'wav', 'webp', 'jpg', 'jpeg', 'png']);

/**
 * POST /api/ingest/recording/presigned-url
 * Child app requests pre-signed direct upload storage endpoint
 */
export const getRecordingPresignedUrl = async (req: Request, res: Response) => {
  try {
    const { deviceId, recordingType = 'audio', extension = 'aac', sessionId, idempotencyKey } = req.body;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    if (await checkQuotaBlocked(deviceId)) {
      return res.status(403).json({
        success: false,
        uploadBlocked: true,
        message: 'Storage quota exceeded or subscription not active. Recording upload blocked.',
      });
    }

    const safeExt = String(extension || 'aac').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!ALLOWED_RECORDING_EXTENSIONS.has(safeExt)) {
      return res.status(400).json({ success: false, message: 'Unsupported recording file extension' });
    }
    const safeType = String(recordingType || 'audio').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'audio';

    const rawId = sessionId || idempotencyKey || '';
    const safeId = String(rawId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    const fileId = safeId || uuidv4();
    const key = `recordings/${safeType}/${deviceId}/${fileId}.${safeExt}`;
    const contentType =
      safeExt === 'mp4' ? 'video/mp4'
      : safeExt === 'aac' ? 'audio/aac'
      : safeExt === 'm4a' ? 'audio/mp4'
      : safeExt === 'webm' ? 'video/webm'
      : safeExt === 'ogg' ? 'audio/ogg'
      : safeExt === 'mp3' ? 'audio/mpeg'
      : safeExt === 'wav' ? 'audio/wav'
      : safeExt === 'webp' ? 'image/webp'
      : safeExt === 'jpg' || safeExt === 'jpeg' ? 'image/jpeg'
      : safeExt === 'png' ? 'image/png'
      : 'application/octet-stream';

    // Direct-to-R2 presigned PUT (zero-egress, 10M-scalable). generatePresignedPutUrl
    // gracefully falls back to a local direct-upload endpoint if R2 is not configured.
    const media = await generatePresignedPutUrl(key, contentType, 900);
    const thumbKey = `recordings/thumbs/${deviceId}/${fileId}.webp`;
    const thumb = await generatePresignedPutUrl(thumbKey, 'image/webp', 900);

    return res.json({
      success: true,
      uploadUrl: media.uploadUrl,
      key: media.objectKey,
      cdnUrl: media.cdnUrl,
      isDirectS3: media.isDirectS3,
      thumbUploadUrl: thumb.uploadUrl,
      thumbKey: thumb.objectKey,
      thumbCdnUrl: thumb.cdnUrl,
      thumbIsDirectS3: thumb.isDirectS3,
      expiresInSeconds: 900,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /api/ingest/recording/direct?key=...
 * Direct stream upload endpoint for child recording files & webp thumbnails
 */
export const uploadRecordingDirect = async (req: Request, res: Response) => {
  try {
    const authDeviceId = (req as any).deviceId as string | undefined;
    if (!authDeviceId) {
      return res.status(401).json({ success: false, message: 'Device authentication required' });
    }

    const key = req.query.key as string;
    if (!key) {
      return res.status(400).json({ success: false, message: 'key parameter is required' });
    }

    const cleanKey = key.replace(/^\/+/, '').replace(/\\/g, '/');
    const safeDevRegex = new RegExp(`^recordings/[a-z0-9_-]+/${authDeviceId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`);
    if (
      cleanKey.includes('..') ||
      cleanKey.includes('\0') ||
      !(
        cleanKey.startsWith(`recordings/${authDeviceId}/`) ||
        cleanKey.startsWith(`recordings/thumbs/${authDeviceId}/`) ||
        safeDevRegex.test(cleanKey) ||
        cleanKey.startsWith(`media/${authDeviceId}/`) ||
        cleanKey.startsWith(`screenshots/${authDeviceId}/`) ||
        cleanKey.startsWith(`${authDeviceId}/`)
      )
    ) {
      return res.status(403).json({ success: false, message: 'Invalid or unauthorized upload key' });
    }
    const uploadExt = path.extname(cleanKey).toLowerCase().replace(/^\./, '');
    if (!ALLOWED_RECORDING_EXTENSIONS.has(uploadExt)) {
      return res.status(400).json({ success: false, message: 'Unsupported recording file extension' });
    }
    if (await checkQuotaBlocked(authDeviceId)) {
      return res.status(403).json({
        success: false,
        uploadBlocked: true,
        message: 'Storage quota exceeded or subscription not active. Recording upload blocked.',
      });
    }
    if (isR2Configured()) {
      const maxUploadBytes = 50 * 1024 * 1024; // 50 MB safety cap
      const tmpFilePath = path.join(os.tmpdir(), `cp_rec_${uuidv4()}.tmp`);
      const writeStream = fs.createWriteStream(tmpFilePath);
      let totalBytes = 0;
      let abortedForSize = false;
      let cleanedUp = false;
      const cleanupTmp = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        fs.unlink(tmpFilePath, () => {});
      };
      const onIncompleteAbort = () => {
        if (res.writableEnded) return;
        abortedForSize = true;
        writeStream.destroy();
        cleanupTmp();
      };
      req.once('aborted', onIncompleteAbort);
      res.once('close', onIncompleteAbort);

      req.on('data', (chunk: Buffer) => {
        if (abortedForSize) return;
        totalBytes += chunk.length;
        if (totalBytes > maxUploadBytes) {
          abortedForSize = true;
          writeStream.destroy();
          cleanupTmp();
          if (!res.headersSent) {
            res.status(413).json({ success: false, message: 'Upload exceeds 50MB size limit' });
          }
          req.destroy();
          return;
        }
        if (!writeStream.write(chunk)) {
          req.pause();
          writeStream.once('drain', () => req.resume());
        }
      });
      req.on('end', () => {
        if (abortedForSize) return;
        writeStream.end(async () => {
          try {
            const ext = path.extname(cleanKey).toLowerCase();
            const mimeType =
              ext === '.mp4' ? 'video/mp4'
              : ext === '.aac' ? 'audio/aac'
              : ext === '.m4a' ? 'audio/mp4'
              : ext === '.webp' ? 'image/webp'
              : ext === '.webm' ? 'video/webm'
              : ext === '.ogg' ? 'audio/ogg'
              : ext === '.mp3' ? 'audio/mpeg'
              : ext === '.wav' ? 'audio/wav'
              : 'application/octet-stream';
            const readStream = fs.createReadStream(tmpFilePath);
            await uploadDirectStream(readStream, totalBytes, cleanKey, mimeType, tmpFilePath);
            const publicBase = config.cdnPublicDomain
              ? config.cdnPublicDomain.replace(/\/+$/, '')
              : `https://${config.r2.bucketName}.${config.r2.accountId}.r2.cloudflarestorage.com`;
            const cdnUrl = `${publicBase}/${cleanKey}`;
            console.log(`[RECORDING-DIRECT-UPLOAD-R2-SUCCESS] Streamed ${totalBytes} bytes to R2 key=${cleanKey}`);
            if (!res.headersSent) {
              return res.json({
                success: true,
                message: 'File uploaded successfully to R2',
                key: cleanKey,
                url: cdnUrl,
                cdnUrl,
              });
            }
          } catch (err: any) {
            console.error('[RECORDING-DIRECT-UPLOAD-R2-ERROR]', err);
            if (!res.headersSent) {
              return res.status(500).json({ success: false, message: err?.message || 'R2 upload failed' });
            }
          } finally {
            cleanupTmp();
          }
        });
      });
      req.on('error', (err) => {
        writeStream.destroy();
        cleanupTmp();
        console.error('[RECORDING-DIRECT-UPLOAD-STREAM-ERROR]', err);
        if (!res.headersSent) {
          return res.status(500).json({ success: false, message: err.message });
        }
      });
      return;
    }

    if (config.env === 'production' && !isR2Configured()) {
      console.error('[RECORDING-DIRECT-UPLOAD-CONFIG-ERROR] R2 is not configured in production; rejecting local disk fallback');
      return res.status(503).json({ success: false, message: 'Cloud storage is not configured' });
    }

    const maxLocalUploadBytes = 50 * 1024 * 1024; // 50 MB safety cap
    const uploadsDir = path.resolve(__dirname, '../../public/uploads');
    const targetPath = path.resolve(uploadsDir, cleanKey);
    if (!targetPath.startsWith(uploadsDir + path.sep)) {
      return res.status(403).json({ success: false, message: 'Invalid upload path' });
    }

    // Ensure target folder structure exists
    const parentDir = path.dirname(targetPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    const writeStream = fs.createWriteStream(targetPath);
    let localBytes = 0;
    let localAborted = false;
    const onLocalIncompleteAbort = () => {
      if (res.writableEnded) return;
      localAborted = true;
      writeStream.destroy();
      fs.unlink(targetPath, () => {});
    };
    req.once('aborted', onLocalIncompleteAbort);
    res.once('close', onLocalIncompleteAbort);
    req.on('data', (chunk: Buffer) => {
      if (localAborted) return;
      localBytes += chunk.length;
      if (localBytes > maxLocalUploadBytes) {
        localAborted = true;
        writeStream.destroy();
        fs.unlink(targetPath, () => {});
        if (!res.headersSent) {
          res.status(413).json({ success: false, message: 'Upload exceeds 50MB size limit' });
        }
        req.destroy();
      }
    });
    req.pipe(writeStream);

    writeStream.on('finish', () => {
      if (localAborted) return;
      console.log(`[RECORDING-DIRECT-UPLOAD-SUCCESS] File saved to ${targetPath}`);
      return res.json({
        success: true,
        message: 'File uploaded successfully',
        key: cleanKey,
        url: `/uploads/${cleanKey}`,
      });
    });

    writeStream.on('error', (err) => {
      if (localAborted) return;
      console.error('[RECORDING-DIRECT-UPLOAD-ERROR]', err);
      if (!res.headersSent) {
        return res.status(500).json({ success: false, message: err.message });
      }
    });
  } catch (error: any) {
    console.error('[RECORDING-DIRECT-UPLOAD-EXCEPTION]', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/ingest/recording/complete
 * Child app completes direct upload and notifies backend to finalize record and trigger FCM push notification
 */
export const completeRecording = async (req: Request, res: Response) => {
  try {
    const {
      deviceId,
      sessionId,
      recordingType,
      mediaUrl,
      thumbnailUrl,
      durationSeconds = 0,
      fileSizeBytes = 0,
      triggerSource = 'schedule',
    } = req.body;

    const effectiveDeviceId = (req as any).deviceId || deviceId;
    if (!effectiveDeviceId || !sessionId) {
      return res.status(400).json({ success: false, message: 'Missing required completion parameters' });
    }
    if ((req as any).deviceId && deviceId && String((req as any).deviceId) !== String(deviceId)) {
      return res.status(403).json({ success: false, message: 'Device mismatch for recording completion' });
    }

    if (mediaUrl && mediaUrl.trim().length > 0 && !isOwnedRecordingObject(mediaUrl, effectiveDeviceId)) {
      return res.status(403).json({ success: false, message: 'Invalid mediaUrl for this device' });
    }
    if (thumbnailUrl && thumbnailUrl.trim().length > 0 && !isOwnedRecordingObject(thumbnailUrl, effectiveDeviceId)) {
      return res.status(403).json({ success: false, message: 'Invalid thumbnailUrl for this device' });
    }

    if (await checkQuotaBlocked(effectiveDeviceId)) {
      return res.status(403).json({
        success: false,
        uploadBlocked: true,
        message: 'Storage quota exceeded or subscription not active. Recording upload blocked.',
      });
    }

    let numSize = Number(fileSizeBytes) || 0;
    // Authoritative size: HEAD the R2 object so the stored size equals the exact
    // bytes in R2 (the child-reported value can drift or arrive as 0). Adds the
    // thumbnail's real bytes too. Falls back to the reported size on HEAD failure.
    if (mediaUrl && mediaUrl.trim().length > 0) {
      const r2Size = await headObjectSizeR2(mediaUrl);
      if (isR2Configured() && r2Size <= 0) {
        console.warn(`[RECORDING-COMPLETE] Missing R2 object for session=${sessionId}, mediaUrl=${mediaUrl}`);
        return res.status(503).json({
          success: false,
          retryable: true,
          message: 'Uploaded recording not found in storage yet',
        });
      }
      if (r2Size > 0) {
        numSize = r2Size;
        if (thumbnailUrl && thumbnailUrl.trim().length > 0 && thumbnailUrl !== mediaUrl) {
          numSize += await headObjectSizeR2(thumbnailUrl);
        }
      }
    }
    const isCompleted = Boolean(mediaUrl && mediaUrl.trim().length > 0 && numSize > 0);
    const finalStatus = isCompleted ? 'completed' : 'failed';

    // Tombstone guard: if the parent already deleted this recording, a late /
    // retried child completion must NOT resurrect it (was reappearing with current time).
    const tombstoned = await DeletedRecording.exists({ sessionId, deviceId: effectiveDeviceId });
    if (tombstoned) {
      console.log(`[RECORDING-COMPLETE] Ignored resurrect attempt for deleted session ${sessionId}`);
      return res.json({ success: true, deleted: true, message: 'Recording was deleted by parent; ignored.' });
    }

    // Cross-tenant session guard: prevent overwriting another device's recording sessionId
    const existingOtherDevice = await Recording.findOne({ sessionId }).select('deviceId').lean();
    if (existingOtherDevice && String(existingOtherDevice.deviceId) !== String(effectiveDeviceId)) {
      return res.status(403).json({ success: false, message: 'Recording session belongs to another device' });
    }

    // Upsert recording document with idempotency on sessionId scoped to deviceId
    const recording = await Recording.findOneAndUpdate(
      { sessionId, deviceId: effectiveDeviceId },
      {
        $set: {
          deviceId: effectiveDeviceId,
          recordingType: recordingType || 'audio',
          triggerSource: triggerSource || 'schedule',
          status: finalStatus,
          mediaUrl: mediaUrl || '',
          thumbnailUrl: thumbnailUrl || mediaUrl || '',
          durationSeconds: Number(durationSeconds) || 0,
          fileSizeBytes: numSize,
          ...(req.body.quality ? { quality: req.body.quality } : {}),
          endedAt: new Date(),
          },
          $setOnInsert: {
            timestamp: req.body.timestamp ? new Date(Number(req.body.timestamp)) : new Date(),
          },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    console.log(`[RECORDING-COMPLETE] Recording (${recording.recordingType}) status=${finalStatus} for device ${effectiveDeviceId}: ${mediaUrl}`);

    if (isCompleted && numSize > 0) {
      const parentUserId = await StorageAccountingService.resolveParentUserId(effectiveDeviceId);
      if (parentUserId) {
        const cat = (recording.recordingType === 'video' || recording.recordingType === 'screen') ? 'video' : 'audio';
        StorageAccountingService.updateStorage(parentUserId, effectiveDeviceId, cat, numSize).catch(() => {});
      }
    }

    // Emit real-time socket signal to parent room so parent live views update immediately
    try {
      getSignalingIo()?.to(effectiveDeviceId).emit('recording-completed', {
        deviceId: effectiveDeviceId,
        sessionId: recording.sessionId,
        recordingType: recording.recordingType,
        status: finalStatus,
        mediaUrl: recording.mediaUrl,
      });
    } catch (sErr) {
      console.warn('[RECORDING-COMPLETE-SOCKET-EMIT-ERROR]', sErr);
    }

    // Trigger server-side Firebase push notification to Parent only when completed with > 0s duration
    if (finalStatus === 'completed' && (recording.durationSeconds || 0) > 0) {
      const device = await Device.findOne({ deviceId: effectiveDeviceId });
      if (device && device.parentUserId) {
        const typeLabel =
          recording.recordingType === 'audio'
            ? 'Audio Recording'
            : recording.recordingType === 'video'
            ? 'Video Recording'
            : 'Screen Recording';

        const childName = device.deviceName || 'Child Device';
        const durationStr = formatDuration(recording.durationSeconds);

        sendLocalizedFcmTopicNotification(
          `parent_${device.parentUserId}`,
          'RECORDING_COMPLETED',
          {
            typeLabel,
            childName,
            durationStr,
          },
          undefined,
          {
            type: 'RECORDING_COMPLETED',
            deviceId,
            recordingType: recording.recordingType,
            sessionId: recording.sessionId,
            durationSeconds: String(recording.durationSeconds),
          }
        ).catch((err) => console.warn('[FCM] Recording completion push error:', err?.message));
      }
    }

    return res.json({
      success: true,
      message: 'Recording completion registered',
      recordingId: recording._id,
    });
  } catch (error: any) {
    console.error('[RECORDING-COMPLETE-ERROR]', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};
