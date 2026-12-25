import mongoose from 'mongoose';
import { Response } from 'express';
import fs from 'fs';
import path from 'path';
import { AuthRequest } from '../middleware/auth';
import { BrowserHistory } from '../models/BrowserHistory';
import { YouTubeHistory } from '../models/YouTubeHistory';
import { YouTubeSession } from '../models/YouTubeSession';
import { CallLog } from '../models/CallLog';
import { CallRecording } from '../models/CallRecording';
import { MediaCapture } from '../models/MediaCapture';
import { ScheduleConfig } from '../models/ScheduleConfig';
import { AppUsage } from '../models/AppUsage';
import { AppSession } from '../models/AppSession';
import { AppLimit } from '../models/AppLimit';
import { AppBlockRule } from '../models/AppBlockRule';
import AppIconCache from '../models/AppIconCache';
import { Contact } from '../models/Contact';
import { ChildNotification } from '../models/ChildNotification';
import { LocationLog } from '../models/LocationLog';
import { DrivingTrip } from '../models/DrivingTrip';
import { KeyboardLog } from '../models/KeyboardLog';
import { ChatMessage } from '../models/ChatMessage';
import { Device, isDeviceFresh } from '../models/Device';
import { getSignalingIo, isChildOnline } from '../signaling/webrtc.signaling';
import { sendFcmDataCommand } from '../services/fcm.service';
import {
  getReadQuery,
  buildShardFilter,
  clampPaginationLimit,
  parsePageParams,
  buildPaginationMeta,
  findWithCursorOrPage,
  buildCursorPaginationMeta,
  decodeTimeCursor,
  encodeTimeCursor,
  applyTimeCursorFilter,
} from '../dal/db.dal';
import { cacheService } from '../services/cache.service';
import { StorageAccountingService } from '../services/StorageAccountingService';
import { bulkDeleteMediaFromR2, deleteMediaFromR2, generatePresignedGetUrl } from '../services/r2.service';
import { decryptText, decryptDeterministic, encryptDeterministic } from '../utils/crypto.utils';
import { Subscription } from '../models/Subscription';
import { checkQuotaBlocked } from './ingest.controller';
const getSafeRequestBaseUrl = (req: AuthRequest | any): string => {
  const configuredBase = (process.env.PUBLIC_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configuredBase) return configuredBase;
  const rawProto = String((req.headers?.['x-forwarded-proto'] as string) || req.protocol || 'https').split(',')[0].trim().toLowerCase();
  const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
  const rawHost = String(req.get?.('host') || 'localhost:5000').trim();
  const safeHost = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost) ? rawHost : 'api.childprotect.info';
  return `${proto}://${safeHost}`;
};

const buildAppIconUrl = (req: AuthRequest | any, packageName: string): string => {
  if (!packageName) return '';
  return `${getSafeRequestBaseUrl(req)}/api/parent/apps/icon/${encodeURIComponent(packageName)}`;
};

import { config } from '../config/env';
import { getDayBounds, resolveTzOffsetMinutes } from '../utils/date.utils';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000; // IST = UTC+5:30

export function toIST(date: Date): Date {
  return new Date(date.getTime() + IST_OFFSET_MS);
}

export function getISTDateString(val?: any): string {
  if (typeof val === 'string' && val.length >= 10 && /^\d{4}-\d{2}-\d{2}/.test(val)) {
    return val.substring(0, 10);
  }
  const dateObj = val ? new Date(val) : new Date();
  if (!isNaN(dateObj.getTime())) {
    return toIST(dateObj).toISOString().split('T')[0];
  }
  return toIST(new Date()).toISOString().split('T')[0];
}

/**
 * Fetch Browser History with date filter (90+ days calendar support)
 */
export const getBrowserHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, page = 1, limit = 100, cursor, before } = req.query;

    const query: any = { deviceId };
    if (date) {
      const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.timestamp = { $gte: bounds.start, $lte: bounds.end };
      }
    }

    const pageRes = await findWithCursorOrPage({
      model: BrowserHistory,
      query,
      sortField: 'timestamp',
      cursorRaw: cursor || before,
      pageRaw: page,
      limitRaw: limit,
      maxLimit: 200,
      defaultLimit: 100,
      useReadReplica: true,
    });
    const items = pageRes.docs;

    let totalBrowsingDurationSeconds = 0;
    let morningSeconds = 0;
    let morningCount = 0;
    let afternoonSeconds = 0;
    let afternoonCount = 0;
    let nightSeconds = 0;
    let nightCount = 0;
    const hourlyDurations = new Array(24).fill(0);
    const hourlyCounts = new Array(24).fill(0);

    const formattedItems = items.map((doc) => {
      const obj = doc.toObject();
      obj.url = decryptText(obj.url, deviceId);
      obj.title = decryptText(obj.title, deviceId);
      obj.domain = decryptDeterministic(obj.domain, deviceId);
      if (!obj.startTime) {
        obj.startTime = obj.timestamp;
      }

      const dur = obj.durationSeconds || 0;
      totalBrowsingDurationSeconds += dur;

      const eventTime = new Date(obj.startTime);
      const hour = eventTime.getHours();
      if (hour >= 0 && hour < 24) {
        hourlyDurations[hour] += dur;
        hourlyCounts[hour] += 1;
      }

      if (hour >= 6 && hour < 12) {
        morningSeconds += dur;
        morningCount++;
      } else if (hour >= 12 && hour < 18) {
        afternoonSeconds += dur;
        afternoonCount++;
      } else {
        nightSeconds += dur;
        nightCount++;
      }

      return obj;
    });

    let peakHour = -1;
    let maxHourDur = -1;
    let maxHourCount = -1;
    for (let h = 0; h < 24; h++) {
      if (hourlyDurations[h] > maxHourDur || (hourlyDurations[h] === maxHourDur && hourlyCounts[h] > maxHourCount)) {
        if (hourlyDurations[h] > 0 || hourlyCounts[h] > 0) {
          maxHourDur = hourlyDurations[h];
          maxHourCount = hourlyCounts[h];
          peakHour = h;
        }
      }
    }

    let peakPeriod = '';
    if (morningSeconds > 0 || afternoonSeconds > 0 || nightSeconds > 0) {
      if (morningSeconds >= afternoonSeconds && morningSeconds >= nightSeconds) {
        peakPeriod = 'Morning';
      } else if (afternoonSeconds >= morningSeconds && afternoonSeconds >= nightSeconds) {
        peakPeriod = 'Afternoon';
      } else {
        peakPeriod = 'Night';
      }
    } else if (morningCount > 0 || afternoonCount > 0 || nightCount > 0) {
      if (morningCount >= afternoonCount && morningCount >= nightCount) {
        peakPeriod = 'Morning';
      } else if (afternoonCount >= morningCount && afternoonCount >= nightCount) {
        peakPeriod = 'Afternoon';
      } else {
        peakPeriod = 'Night';
      }
    }

    return res.json({
      success: true,
      items: formattedItems,
      events: formattedItems,
      totalBrowsingDurationSeconds,
      timeOfDayBreakup: {
        morningSeconds,
        morningCount,
        afternoonSeconds,
        afternoonCount,
        nightSeconds,
        nightCount,
      },
      peakUsage: {
        peakPeriod,
        peakHour,
      },
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete a single Browser History item by ID
 */
export const deleteBrowserHistory = async (req: AuthRequest, res: Response) => {
  try {
    const parentUserId = req.user?.userId;
    if (!parentUserId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const { id } = req.params;
    const ownedDevices = await Device.find({ parentUserId }).select('deviceId').lean();
    const ownedDeviceIds = ownedDevices.map((d: any) => d.deviceId).filter(Boolean);
    if (ownedDeviceIds.length === 0) {
      return res.status(403).json({ success: false, message: 'No owned devices found' });
    }
    const idOrFilters: any[] = [{ id }];
    if (mongoose.isValidObjectId(id)) idOrFilters.push({ _id: id });
    await BrowserHistory.deleteMany({
      deviceId: { $in: ownedDeviceIds },
      $or: idOrFilters,
    });
    return res.json({ success: true, message: 'Browser history record deleted' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete a batch of Browser History items by IDs
 */
export const deleteBrowserHistoryBatch = async (req: AuthRequest, res: Response) => {
  try {
    const parentUserId = req.user?.userId;
    if (!parentUserId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const { ids } = req.body;
    if (Array.isArray(ids) && ids.length > 0) {
      const cleanIds = ids
        .slice(0, 500)
        .filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x: string) => x.trim());
      if (cleanIds.length === 0) {
        return res.status(400).json({ success: false, message: 'No valid IDs provided' });
      }
      const objectIds = cleanIds.filter((x: string) => mongoose.isValidObjectId(x));
      const ownedDevices = await Device.find({ parentUserId }).select('deviceId').lean();
      const ownedDeviceIds = ownedDevices.map((d: any) => d.deviceId).filter(Boolean);
      if (ownedDeviceIds.length === 0) {
        return res.status(403).json({ success: false, message: 'No owned devices found' });
      }
      const idOrFilters: any[] = [{ id: { $in: cleanIds } }];
      if (objectIds.length > 0) idOrFilters.push({ _id: { $in: objectIds } });
      await BrowserHistory.deleteMany({
        deviceId: { $in: ownedDeviceIds },
        $or: idOrFilters,
      });
    }
    return res.json({ success: true, message: 'Batch browser history records deleted' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete Browser History records for a device (optionally filtered by date and tab: 'history' | 'search')
 */
export const deleteBrowserHistoryForDevice = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, tab } = req.query;
    const cleanDate = typeof date === 'string' && date.trim() && date !== 'all' ? date.trim() : '';
    const query: any = { deviceId };
    if (cleanDate) {
      const bounds = getDayBounds(cleanDate, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.timestamp = { $gte: bounds.start, $lte: bounds.end };
      }
    }

    let result: { deletedCount: number };
    if (tab === 'search' || tab === 'history') {
      const isSearchUrl = (rawUrl: string) => {
        const u = (rawUrl || '').toLowerCase();
        return (
          u.includes('google.com/search') ||
          u.includes('bing.com/search') ||
          u.includes('duckduckgo.com/?q=') ||
          u.includes('search.yahoo.com') ||
          u.includes('ecosia.org/search')
        );
      };
      let totalDeleted = 0;
      const batchIds: any[] = [];
      const cursor = BrowserHistory.find(query).select('_id url').lean().cursor();
      for await (const d of cursor) {
        const decUrl = decryptText((d as any).url, deviceId);
        const isSearch = isSearchUrl(decUrl);
        if (tab === 'search' ? isSearch : !isSearch) {
          batchIds.push((d as any)._id);
          if (batchIds.length >= 500) {
            const delRes = await BrowserHistory.deleteMany({ _id: { $in: batchIds.splice(0, 500) } });
            totalDeleted += delRes.deletedCount || 0;
          }
        }
      }
      if (batchIds.length > 0) {
        const delRes = await BrowserHistory.deleteMany({ _id: { $in: batchIds } });
        totalDeleted += delRes.deletedCount || 0;
      }
      result = { deletedCount: totalDeleted };
    } else {
      result = await BrowserHistory.deleteMany(query);
    }

    if (!tab) {
      if (cleanDate) {
        const clearCutoffMs = Date.now();
        await Device.updateMany(
          { deviceId },
          {
            $set: { [`clearedBrowserDateCutoffs.${cleanDate}`]: clearCutoffMs },
            $pull: { clearedBrowserDates: cleanDate },
          }
        );
      } else {
        await Device.updateMany(
          { deviceId },
          { $set: { lastBrowserClearedAt: new Date(), clearedBrowserDates: [], clearedBrowserDateCutoffs: {} } }
        );
      }
    }

    const freedBytes = (result.deletedCount || 0) * 350;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch YouTube History with date filter (90+ days calendar support)
 */
export const getYouTubeHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, page = 1, limit = 100, cursor, before } = req.query;

    const query: any = { deviceId };
    if (date) {
      const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.timestamp = { $gte: bounds.start, $lte: bounds.end };
      }
    }

    const [pageRes, dev] = await Promise.all([
      findWithCursorOrPage({
        model: YouTubeHistory,
        query,
        sortField: 'timestamp',
        cursorRaw: cursor || before,
        pageRaw: page,
        limitRaw: limit,
        maxLimit: 200,
        defaultLimit: 100,
        useReadReplica: false,
      }),
      Device.findOne({ deviceId }).select('lastYoutubeSyncTime'),
    ]);
    const items = pageRes.docs;

    const decryptedItems = items.map((doc) => {
      const obj: any = doc.toObject();
      obj.title = decryptDeterministic(obj.title, deviceId);
      obj.channelName = decryptText(obj.channelName, deviceId);
      obj.videoUrl = decryptText(obj.videoUrl, deviceId);
      obj.description = decryptText(obj.description, deviceId);
      if (obj.videoId && !obj.thumbnailUrl) {
        obj.thumbnailUrl = `https://img.youtube.com/vi/${obj.videoId}/hqdefault.jpg`;
      }
      return obj;
    });

    return res.json({
      success: true,
      items: decryptedItems,
      events: decryptedItems,
      lastSyncTime: dev?.lastYoutubeSyncTime,
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch YouTube App Open/Close Sessions with date filter
 */
export const getYouTubeSessions = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, page = 1, limit = 100, cursor, before } = req.query;

    const query: any = { deviceId };
    if (date) {
      query.date = date as string;
    }

    const [pageRes, dev] = await Promise.all([
      findWithCursorOrPage({
        model: YouTubeSession,
        query,
        sortField: 'startTime',
        cursorRaw: cursor || before,
        pageRaw: page,
        limitRaw: limit,
        maxLimit: 200,
        defaultLimit: 100,
        useReadReplica: false,
      }),
      Device.findOne({ deviceId }).select('lastYoutubeSyncTime'),
    ]);
    const sessions = pageRes.docs;

    return res.json({
      success: true,
      sessions,
      items: sessions,
      lastSyncTime: dev?.lastYoutubeSyncTime,
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete a single YouTube session by ID
 */
export const deleteYouTubeSession = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    await YouTubeSession.deleteMany({ $or: [{ _id: id }, { id }] });
    return res.json({ success: true, message: 'Session deleted' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete YouTube sessions for a device (optionally filtered by date)
 */
export const deleteYouTubeSessionsForDevice = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date } = req.query;
    const cleanDate = typeof date === 'string' && date.trim() && date !== 'all' ? date.trim() : '';
    const query: any = { deviceId };
    if (cleanDate) {
      const bounds = getDayBounds(cleanDate, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.$or = [
          { startTime: { $gte: bounds.start, $lte: bounds.end } },
          { date: cleanDate },
        ];
      } else {
        query.date = cleanDate;
      }
    }

    const result = await YouTubeSession.deleteMany(query);
    const freedBytes = (result.deletedCount || 0) * 300;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete a single YouTube history record by ID
 */
export const deleteYouTubeHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    await YouTubeHistory.deleteMany({ $or: [{ _id: id }, { id }] });
    return res.json({ success: true, message: 'History record deleted' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete YouTube history records for a device (optionally filtered by date)
 */
export const deleteYouTubeHistoryForDevice = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date } = req.query;
    const query: any = { deviceId };
    if (date) {
      const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.timestamp = { $gte: bounds.start, $lte: bounds.end };
      }
    }

    const result = await YouTubeHistory.deleteMany(query);

    if (date) {
      const clearCutoffMs = Date.now();
      await Device.updateMany(
        { deviceId },
        {
          $set: { [`clearedYoutubeDateCutoffs.${date as string}`]: clearCutoffMs },
          $pull: { clearedYoutubeDates: date as string },
        }
      );
    } else {
      await Device.updateMany(
        { deviceId },
        { $set: { lastYoutubeClearedAt: new Date(), clearedYoutubeDates: [], clearedYoutubeDateCutoffs: {} } }
      );
    }

    const freedBytes = (result.deletedCount || 0) * 300;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch Screenshots & Photos Captures with filter (type: screenshot / front_photo / back_photo)
 */
export const getCapturedMedia = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { type, captureType, date, packageName, page = 1, limit = 50, cursor, before } = req.query;

    const PHOTO_TYPES = ['screenshot', 'front_photo', 'back_photo', 'photo', 'manual_photo'];
    const includeAllPhotos = type === 'all_photos' || (!type && !captureType && !packageName);

    const query: any = { deviceId };
    if (includeAllPhotos) {
      query.type = { $in: PHOTO_TYPES };
    } else if (type) {
      query.type = type;
    }
    if (captureType) query.captureType = captureType;
    if (packageName) query.packageName = packageName;
    let dateBounds: { start: Date; end: Date } | null = null;
    if (date) {
      dateBounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
      if (dateBounds) {
        query.timestamp = { $gte: dateBounds.start, $lte: dateBounds.end };
      }
    }

    const pageRes = await findWithCursorOrPage({
      model: MediaCapture,
      query,
      sortField: 'timestamp',
      cursorRaw: cursor || before,
      pageRaw: page,
      limitRaw: limit,
      maxLimit: 200,
      defaultLimit: 50,
      useReadReplica: false,
    });
    const items = pageRes.docs;

    const baseUrl = getSafeRequestBaseUrl(req);
    const cdnBase = (config.cdnPublicDomain || config.r2.publicDomain || 'https://media.childprotect.info').replace(/\/+$/, '');

    const normalizeUrl = (raw: string): string => {
      if (!raw) return raw;
      let u = raw.trim();
      if (u.includes('media.childprotect.app')) {
        u = u.replace('media.childprotect.app', 'media.childprotect.info');
      }
      if (u.includes('.r2.cloudflarestorage.com/')) {
        u = u.replace(/https:\/\/[^/]+\.r2\.cloudflarestorage\.com\//, `${cdnBase}/`);
      }
      if (u.startsWith('/uploads')) {
        return `${baseUrl}${u}`;
      }
      if (u.startsWith('captures/') || u.startsWith('/captures/')) {
        const clean = u.replace(/^\/+/, '');
        return `${cdnBase}/${clean}`;
      }
      return u;
    };

    const formattedItems = await Promise.all(
      items.map(async (doc) => {
        const obj = doc.toObject ? doc.toObject() : doc;
        if (obj.mediaUrl) {
          obj.mediaUrl = await generatePresignedGetUrl(obj.mediaUrl, 900);
        }
        if (obj.thumbnailUrl) {
          obj.thumbnailUrl = await generatePresignedGetUrl(obj.thumbnailUrl, 900);
        }
        if (!obj.thumbnailUrl) {
          obj.thumbnailUrl = obj.mediaUrl;
        }
        return obj;
      })
    );

    return res.json({
      success: true,
      items: formattedItems,
      captures: formattedItems,
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch Screenshot Schedule Config for Device
 */
export const getScheduleConfig = async (req: AuthRequest, res: Response) => {
  try {
    const deviceId = req.params.deviceId || (req as any).deviceId;
    if (!deviceId) {
      return res.status(400).json({ success: false, message: 'deviceId is required' });
    }
    let config = await ScheduleConfig.findOne({ deviceId });
    if (!config) {
      config = new ScheduleConfig({ deviceId });
    }
    return res.json({ success: true, config });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Save / Update Screenshot Schedule Config for Device
 */
export const updateScheduleConfig = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const updateData = req.body;

    const config = await ScheduleConfig.findOneAndUpdate(
      { deviceId },
      { $set: updateData },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    await cacheService.del(cacheService.keys.deviceRules(deviceId));

    // Notify Child Device via Socket.io
    const io = getSignalingIo();
    if (io) {
      io.to(deviceId).emit('update-schedule-config', config);
    }

    return res.json({ success: true, message: 'Schedule configuration updated', config });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete Captured Media (Single ID, Selected Date, or All)
 */
export const deleteCapturedMedia = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { id, ids, date, all, deleteAll, packageName, type } = req.query;

    const rawIdsList: string[] = [];
    if (typeof ids === 'string' && ids.trim().length > 0) {
      rawIdsList.push(...ids.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (Array.isArray(ids)) {
      for (const x of ids) {
        if (typeof x === 'string' && x.trim().length > 0) rawIdsList.push(x.trim());
      }
    }

    if (typeof id === 'string' && id.startsWith('kb_')) {
      const kbId = id.slice(3);
      const kbDoc: any = await KeyboardLog.findOne({ _id: kbId, deviceId }).select('_id screenshotUrl screenshotKey fileSizeBytes');
      if (!kbDoc) {
        return res.json({ success: true, deletedCount: 0 });
      }
      const urls = [kbDoc.screenshotKey, kbDoc.screenshotUrl].filter(Boolean) as string[];
      if (urls.length > 0) {
        bulkDeleteMediaFromR2(Array.from(new Set(urls))).catch((err) =>
          console.warn('[KB-SCREENSHOT-DELETE-R2-ERROR]', err?.message)
        );
      }
      const freed = kbDoc.fileSizeBytes || 0;
      await KeyboardLog.updateOne(
        { _id: kbId, deviceId },
        { $unset: { screenshotUrl: 1, screenshotKey: 1 }, $set: { fileSizeBytes: 0 } }
      );
      const parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);
      if (parentUserId && freed > 0) {
        StorageAccountingService.updateStorage(parentUserId, deviceId, 'photo', -Math.abs(freed)).catch(() => {});
      }
      return res.json({ success: true, deletedCount: 1, freedBytes: freed, bytesFreed: freed });
    }

    const PHOTO_TYPES = ['screenshot', 'front_photo', 'back_photo', 'photo', 'manual_photo'];
    const isAllPhotosScope = type === 'all_photos' || (!type && !id && rawIdsList.length === 0 && !packageName && (all === 'true' || deleteAll === 'true' || !!date));

    const query: any = { deviceId };
    let dateBounds: { start: Date; end: Date } | null = null;
    let extraKbBytesFreed = 0;
    let extraKbDeletedCount = 0;

    if (rawIdsList.length > 0) {
      const kbIds = rawIdsList.filter((x) => x.startsWith('kb_')).map((x) => x.slice(3)).filter((x) => mongoose.isValidObjectId(x));
      const mediaIds = rawIdsList.filter((x) => !x.startsWith('kb_') && mongoose.isValidObjectId(x));
      if (kbIds.length > 0) {
        const kbDocs = await KeyboardLog.find({ _id: { $in: kbIds }, deviceId }).select('_id screenshotUrl screenshotKey fileSizeBytes');
        if (kbDocs.length > 0) {
          const kbUrls = kbDocs.flatMap((d: any) => [d.screenshotKey, d.screenshotUrl]).filter(Boolean) as string[];
          if (kbUrls.length > 0) {
            bulkDeleteMediaFromR2(Array.from(new Set(kbUrls))).catch(() => {});
          }
          extraKbBytesFreed = kbDocs.reduce((acc, d: any) => acc + (d.fileSizeBytes || 0), 0);
          extraKbDeletedCount = kbDocs.length;
          await KeyboardLog.updateMany({ _id: { $in: kbIds }, deviceId }, { $unset: { screenshotUrl: 1, screenshotKey: 1 }, $set: { fileSizeBytes: 0 } });
        }
      }
      if (mediaIds.length === 0) {
        const parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);
        if (parentUserId && extraKbBytesFreed > 0) {
          StorageAccountingService.updateStorage(parentUserId, deviceId, 'photo', -Math.abs(extraKbBytesFreed)).catch(() => {});
        }
        return res.json({ success: true, deletedCount: extraKbDeletedCount, freedBytes: extraKbBytesFreed, bytesFreed: extraKbBytesFreed });
      }
      query._id = { $in: mediaIds };
    } else if (id) {
      query._id = id;
    } else if (date) {
      dateBounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
      if (dateBounds) {
        query.timestamp = { $gte: dateBounds.start, $lte: dateBounds.end };
      }
    } else if (all !== 'true' && deleteAll !== 'true') {
      return res.status(400).json({ success: false, message: 'Specify id, ids, date, or all=true' });
    }

    if (packageName && typeof packageName === 'string' && packageName.trim().length > 0) {
      query.packageName = packageName.trim();
    }
    if (isAllPhotosScope) {
      query.type = { $in: PHOTO_TYPES };
    } else if (type && typeof type === 'string' && type.trim().length > 0) {
      query.type = type.trim();
    }

    // Clean up R2 media & storage accounting before/alongside Mongo doc deletion
    const docs = await MediaCapture.find(query).select('_id mediaUrl thumbnailUrl fileSizeBytes type deviceId');
    let totalBytes = extraKbBytesFreed + docs.reduce((acc, d) => acc + ((d as any).fileSizeBytes || 0), 0);
    if (docs.length > 0) {
      const mediaUrls = docs.flatMap((d) => [d.mediaUrl, d.thumbnailUrl]).filter(Boolean) as string[];
      if (mediaUrls.length > 0) {
        bulkDeleteMediaFromR2(Array.from(new Set(mediaUrls))).catch((err) =>
          console.warn('[MEDIA-CAPTURE-DELETE-R2-ERROR]', err?.message)
        );
      }
    }

    const result = await MediaCapture.deleteMany(query);
    let deletedCount = extraKbDeletedCount + (result.deletedCount || docs.length);

    if (isAllPhotosScope) {
      const kbQuery: any = {
        deviceId,
        $or: [
          { screenshotUrl: { $exists: true, $nin: [null, ''] } },
          { screenshotKey: { $exists: true, $nin: [null, ''] } },
        ],
      };
      if (dateBounds) {
        kbQuery.timestamp = { $gte: dateBounds.start, $lte: dateBounds.end };
      }
      const kbDocs = await KeyboardLog.find(kbQuery).select('_id screenshotUrl screenshotKey fileSizeBytes');
      if (kbDocs.length > 0) {
        const kbUrls = kbDocs.flatMap((d: any) => [d.screenshotKey, d.screenshotUrl]).filter(Boolean) as string[];
        if (kbUrls.length > 0) {
          bulkDeleteMediaFromR2(Array.from(new Set(kbUrls))).catch((err) =>
            console.warn('[KB-SCREENSHOT-BULK-DELETE-R2-ERROR]', err?.message)
          );
        }
        totalBytes += kbDocs.reduce((acc, d: any) => acc + (d.fileSizeBytes || 0), 0);
        await KeyboardLog.updateMany(kbQuery, { $unset: { screenshotUrl: 1, screenshotKey: 1 }, $set: { fileSizeBytes: 0 } });
        deletedCount += kbDocs.length;
      }
    }

    const parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);
    if (parentUserId && totalBytes > 0) {
      StorageAccountingService.updateStorage(parentUserId, deviceId, 'photo', -Math.abs(totalBytes)).catch(() => {});
    }

    return res.json({ success: true, deletedCount, freedBytes: totalBytes, bytesFreed: totalBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch Contacts with search and pagination
 */
export const getContacts = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { search, page, limit } = req.query;

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const query: any = {
      $or: [
        { deviceId },
        { deviceId: targetDeviceId },
      ],
    };

    const searchStr = search ? (search as string).trim() : '';

    // Note: Contact fields use randomized AES-256-GCM encryption in MongoDB.
    // Sort by deterministic `_id` for stable pagination (never sort on randomized ciphertext!).
    let contactsQuery = Contact.find(query).sort({ _id: 1 });
    let total = 0;
    let pageNum = 1;
    let limitNum = 0;

    if (page || limit) {
      pageNum = Math.max(1, parseInt(page as string, 10) || 1);
      limitNum = Math.min(2000, Math.max(1, parseInt(limit as string, 10) || 2000));
      if (!searchStr) {
        const skip = (pageNum - 1) * limitNum;
        contactsQuery = contactsQuery.skip(skip).limit(limitNum);
        total = await Contact.countDocuments(query);
      } else {
        contactsQuery = contactsQuery.limit(2000);
      }
    } else {
      // Defensive ceiling at 10M scale for legacy callers omitting pagination
      contactsQuery = contactsQuery.limit(2000);
    }

    const contacts = await contactsQuery.lean();
    if (!total && !searchStr) total = contacts.length;

    const targetDev = await Device.findOne({ deviceId: { $in: [deviceId, targetDeviceId] } });
    const blockedIncomingSet = new Set((targetDev?.blockedPhoneNumbers || []).map((n: string) => {
      const dec = decryptDeterministic(n, targetDeviceId);
      const c = (dec || n).replace(/[^0-9]/g, '');
      return c.length >= 7 ? c.slice(-10) : c;
    }));
    const blockedOutgoingSet = new Set((targetDev?.blockedOutgoingPhoneNumbers || []).map((n: string) => {
      const dec = decryptDeterministic(n, targetDeviceId);
      const c = (dec || n).replace(/[^0-9]/g, '');
      return c.length >= 7 ? c.slice(-10) : c;
    }));

    const sanitizedContacts = contacts.map((obj: any) => {
      const decPhone = decryptDeterministic(obj.phoneNumber, targetDeviceId);
      const decName = decryptText(obj.name, targetDeviceId);
      const decFirstName = decryptText(obj.firstName, targetDeviceId);
      const decMiddleName = decryptText(obj.middleName, targetDeviceId);
      const decLastName = decryptText(obj.lastName, targetDeviceId);
      const decNickname = decryptText(obj.nickname, targetDeviceId);
      const decAddPhone = (obj.additionalPhoneNumbers || []).map((p: string) => decryptDeterministic(p, targetDeviceId));
      const decEmails = (obj.emails || []).map((e: string) => decryptDeterministic(e, targetDeviceId));
      const decNotes = decryptText(obj.notes, targetDeviceId);

      const clean = (decPhone || '').replace(/[^0-9]/g, '');
      const last10 = clean.length >= 7 ? clean.slice(-10) : clean;
      const isIncomingBlocked = (clean.length >= 7 && blockedIncomingSet.has(last10)) || !!obj.isBlocked;
      const isOutgoingBlocked = (clean.length >= 7 && blockedOutgoingSet.has(last10)) || !!obj.isOutgoingBlocked;
      return {
        ...obj,
        name: decName,
        firstName: decFirstName,
        middleName: decMiddleName,
        lastName: decLastName,
        nickname: decNickname,
        phoneNumber: decPhone,
        additionalPhoneNumbers: decAddPhone,
        emails: decEmails,
        notes: decNotes,
        photoUri: obj.photoUri || '',
        isBlocked: isIncomingBlocked,
        isOutgoingBlocked,
      };
    });

    let finalContacts = sanitizedContacts;
    if (searchStr) {
      const qLower = searchStr.toLowerCase();
      const qDigits = searchStr.replace(/[^0-9]/g, '');
      finalContacts = sanitizedContacts.filter((c: any) => {
        const textMatch =
          (c.name || '').toLowerCase().includes(qLower) ||
          (c.firstName || '').toLowerCase().includes(qLower) ||
          (c.lastName || '').toLowerCase().includes(qLower) ||
          (c.phoneNumber || '').toLowerCase().includes(qLower) ||
          (c.emails || []).some((e: string) => (e || '').toLowerCase().includes(qLower)) ||
          (c.additionalPhoneNumbers || []).some((p: string) => (p || '').toLowerCase().includes(qLower));
        if (textMatch) return true;
        if (qDigits.length >= 4) {
          const pDigits = (c.phoneNumber || '').replace(/[^0-9]/g, '');
          if (pDigits.includes(qDigits)) return true;
          if ((c.additionalPhoneNumbers || []).some((p: string) => (p || '').replace(/[^0-9]/g, '').includes(qDigits))) {
            return true;
          }
        }
        return false;
      });
      total = finalContacts.length;
      if (limitNum > 0) {
        const skip = (pageNum - 1) * limitNum;
        finalContacts = finalContacts.slice(skip, skip + limitNum);
      }
    }

    // Lazy-sign photo URLs ONLY for the returned page
    await Promise.all(
      finalContacts.map(async (c: any) => {
        if (c.photoKey) {
          c.photoUri = await generatePresignedGetUrl(c.photoKey, 900);
        }
        delete c.photoKey;
      })
    );

    return res.json({
      success: true,
      contacts: finalContacts,
      total,
      page: pageNum,
      totalPages: limitNum > 0 ? Math.ceil(total / limitNum) : 1,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

const buildContactPhotoLookup = async (deviceIds: string[], targetDeviceId: string) => {
  const contactsWithPhotos = await Contact.find({
    deviceId: { $in: deviceIds },
    $or: [
      { photoKey: { $exists: true, $nin: [null, ''] } },
      { photoUri: { $exists: true, $nin: [null, ''] } },
    ],
  })
    .select('phoneNumber additionalPhoneNumbers photoKey photoUri')
    .lean();

  const rawByKey = new Map<string, string>();
  const addKey = (rawPhone: string | undefined, rawPhoto: string) => {
    if (!rawPhone || !rawPhoto) return;
    const dec = decryptDeterministic(rawPhone, targetDeviceId) || rawPhone;
    const digits = dec.replace(/[^0-9]/g, '');
    if (digits.length >= 7) {
      rawByKey.set(digits.slice(-10), rawPhoto);
    } else if (digits.length > 0) {
      rawByKey.set(digits, rawPhoto);
    }
  };

  for (const c of contactsWithPhotos as any[]) {
    const rawPhoto = c.photoKey || c.photoUri || '';
    if (!rawPhoto) continue;
    addKey(c.phoneNumber, rawPhoto);
    if (Array.isArray(c.additionalPhoneNumbers)) {
      for (const extra of c.additionalPhoneNumbers) {
        addKey(extra, rawPhoto);
      }
    }
  }

  const presignCache = new Map<string, string>();
  return async (decPhone: string): Promise<string> => {
    if (!decPhone || rawByKey.size === 0) return '';
    const digits = decPhone.replace(/[^0-9]/g, '');
    const lookupKey = digits.length >= 7 ? digits.slice(-10) : digits;
    if (!lookupKey) return '';
    const rawPhoto = rawByKey.get(lookupKey);
    if (!rawPhoto) return '';
    if (presignCache.has(rawPhoto)) return presignCache.get(rawPhoto)!;
    const resolved = rawPhoto.startsWith('data:') ? rawPhoto : await generatePresignedGetUrl(rawPhoto, 900);
    presignCache.set(rawPhoto, resolved);
    return resolved;
  };
};

/**
 * Fetch Call Logs with filtering, search, date range, and pagination
 */
export const getCallLogs = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, type, search, phoneNumber, page, limit, cursor, before } = req.query;

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const query: any = {
      deviceId: { $in: [deviceId, targetDeviceId] },
    };

    // Date filter (YYYY-MM-DD)
    if (date) {
      const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.timestamp = { $gte: bounds.start, $lte: bounds.end };
      }
    }

    // Call Type filter: 'incoming' | 'outgoing' | 'missed' | 'blocked'
    if (type && type !== 'all') {
      if (type === 'blocked') {
        const targetDev = await Device.findOne({ deviceId: { $in: [deviceId, targetDeviceId] } });
        const devBlocked: string[] = targetDev?.blockedPhoneNumbers || [];
        const devBlockedOutgoing: string[] = targetDev?.blockedOutgoingPhoneNumbers || [];
        const contactBlockedDocs = await Contact.find({
          deviceId: { $in: [deviceId, targetDeviceId] },
          $or: [{ isBlocked: true }, { isOutgoingBlocked: true }],
        }).select('phoneNumber');

        const rawBlockedEntries = [
          ...devBlocked,
          ...devBlockedOutgoing,
          ...contactBlockedDocs.map((c: any) => c.phoneNumber).filter(Boolean),
        ];
        const expandedBlockedSet = new Set<string>();
        const plainBlockedList: string[] = [];
        for (const entry of rawBlockedEntries) {
          if (!entry) continue;
          expandedBlockedSet.add(entry);
          const dec = decryptDeterministic(entry, targetDeviceId) || entry;
          plainBlockedList.push(dec);
          expandedBlockedSet.add(dec);
          expandedBlockedSet.add(encryptDeterministic(dec, targetDeviceId));
          const digits = dec.replace(/[^0-9]/g, '');
          if (digits.length >= 10) {
            const last10 = digits.slice(-10);
            expandedBlockedSet.add(last10);
            expandedBlockedSet.add(encryptDeterministic(last10, targetDeviceId));
            expandedBlockedSet.add(`+91${last10}`);
            expandedBlockedSet.add(encryptDeterministic(`+91${last10}`, targetDeviceId));
          }
        }
        const allBlockedNumbers = Array.from(expandedBlockedSet);
        const last10Patterns = [...new Set(
          plainBlockedList
            .map((n) => n.replace(/[^0-9]/g, '').slice(-10))
            .filter((n) => n.length >= 7)
        )];

        query.$or = [
          { isBlocked: true },
          { isOutgoingBlocked: true },
          { callType: 'blocked' },
          ...(allBlockedNumbers.length > 0 ? [{ phoneNumber: { $in: allBlockedNumbers } }] : []),
          // Legacy fallback for unencrypted historical CallLog rows only
          ...(last10Patterns.length > 0
            ? [{ phoneNumber: { $not: /^enc:/, $regex: last10Patterns.join('|') } }]
            : []),
        ];
      } else {
        query.callType = type;
      }
    }

    // Filter by specific phone number (for contact detail view)
    if (phoneNumber && String(phoneNumber).trim().length > 0) {
      const phoneClauses = buildPhoneMatchClauses(String(phoneNumber), targetDeviceId);
      if (query.$or) {
        const existingOr = query.$or;
        delete query.$or;
        query.$and = [...(query.$and || []), { $or: existingOr }, { $or: phoneClauses }];
      } else {
        query.$or = phoneClauses;
      }
    }

    // Encrypted contactName/phoneNumber cannot be matched via Mongo $regex; handle ?search= after decrypting.
    const searchStr = typeof search === 'string' ? search.trim() : '';
    const hasSearchFilter = searchStr.length > 0;
    const hasPageOrLimit = page !== undefined || limit !== undefined;

    let pageRes: {
      docs: any[];
      pageNum: number;
      limitNum: number;
      hasMore: boolean;
      nextCursor: string | null;
      total?: number;
      totalPages?: number;
    };

    const recordingsPromise = CallRecording.find({ deviceId: { $in: [deviceId, targetDeviceId] } })
      .sort({ timestamp: -1 })
      .limit(100);

    if (hasSearchFilter) {
      const { pageNum, limitNum, skip } = parsePageParams(page, limit, 200, hasPageOrLimit ? 50 : 200);
      const cursorDate = decodeTimeCursor(cursor || before);
      const effectiveQuery = cursorDate ? applyTimeCursorFilter(query, cursorDate, 'timestamp') : query;

      const [candidateLogs, recordingsList] = await Promise.all([
        CallLog.find(effectiveQuery).sort({ timestamp: -1 }).limit(3000).lean(),
        recordingsPromise,
      ]);

      const searchLower = searchStr.toLowerCase();
      const searchDigits = searchStr.replace(/[^0-9]/g, '');
      const matchedLogs: any[] = [];
      for (const l of candidateLogs as any[]) {
        const decPhone = decryptDeterministic(l.phoneNumber, targetDeviceId);
        const decName = decryptText(l.contactName, targetDeviceId);
        const phoneMatch =
          decPhone.toLowerCase().includes(searchLower) ||
          (searchDigits.length >= 2 && decPhone.replace(/[^0-9]/g, '').includes(searchDigits));
        const nameMatch = decName.toLowerCase().includes(searchLower);
        if (phoneMatch || nameMatch) {
          matchedLogs.push({ ...l, _decPhone: decPhone, _decName: decName });
        }
      }

      const startIdx = cursorDate ? 0 : skip;
      const sliced = matchedLogs.slice(startIdx, startIdx + limitNum);
      const hasMore = matchedLogs.length > startIdx + limitNum;
      const nextCursor = hasMore && sliced.length > 0 ? encodeTimeCursor(sliced[sliced.length - 1], 'timestamp') : null;
      pageRes = {
        docs: sliced,
        pageNum,
        limitNum,
        hasMore,
        nextCursor,
        ...(!cursorDate && pageNum === 1
          ? {
              total: matchedLogs.length,
              totalPages: limitNum > 0 ? Math.max(1, Math.ceil(matchedLogs.length / limitNum)) : 1,
            }
          : {}),
      };
      var recordings = recordingsList;
    } else {
      const [paginated, recordingsList] = await Promise.all([
        findWithCursorOrPage({
          model: CallLog,
          query,
          sortField: 'timestamp',
          cursorRaw: cursor || before,
          pageRaw: page,
          limitRaw: limit,
          maxLimit: 200,
          defaultLimit: hasPageOrLimit ? 50 : 200,
          useReadReplica: false,
        }),
        recordingsPromise,
      ]);
      pageRes = paginated;
      var recordings = recordingsList;
    }
    const logs = pageRes.docs;

    const targetDev = await Device.findOne({ deviceId: { $in: [deviceId, targetDeviceId] } });
    const blockedPhoneList: string[] = (targetDev?.blockedPhoneNumbers || []).map((n: string) => {
      const dec = decryptDeterministic(n, targetDeviceId);
      return dec || n;
    });
    const blockedLast10Set = new Set(blockedPhoneList.map((n: string) => n.replace(/[^0-9]/g, '').slice(-10)));

    // Also include contacts marked as blocked in Contact model
    const blockedContactDocs = await Contact.find({
      deviceId: { $in: [deviceId, targetDeviceId] },
      isBlocked: true,
    }).select('phoneNumber');
    for (const bc of blockedContactDocs) {
      if (bc.phoneNumber) {
        const decP = decryptDeterministic(bc.phoneNumber, targetDeviceId);
        blockedPhoneList.push(decP || bc.phoneNumber);
        const c10 = (decP || bc.phoneNumber).replace(/[^0-9]/g, '').slice(-10);
        if (c10.length >= 7) blockedLast10Set.add(c10);
      }
    }

    const blockedOutgoingList: string[] = (targetDev?.blockedOutgoingPhoneNumbers || []).map((n: string) => {
      const dec = decryptDeterministic(n, targetDeviceId);
      return dec || n;
    });
    const blockedOutgoingLast10Set = new Set(blockedOutgoingList.map((n: string) => n.replace(/[^0-9]/g, '').slice(-10)));

    const blockedOutgoingContactDocs = await Contact.find({
      deviceId: { $in: [deviceId, targetDeviceId] },
      isOutgoingBlocked: true,
    }).select('phoneNumber');
    for (const bc of blockedOutgoingContactDocs) {
      if (bc.phoneNumber) {
        const decP = decryptDeterministic(bc.phoneNumber, targetDeviceId);
        blockedOutgoingList.push(decP || bc.phoneNumber);
        const c10 = (decP || bc.phoneNumber).replace(/[^0-9]/g, '').slice(-10);
        if (c10.length >= 7) blockedOutgoingLast10Set.add(c10);
      }
    }

    const resolvePhotoUri = await buildContactPhotoLookup([deviceId, targetDeviceId], targetDeviceId);

    const sanitizedLogs = await Promise.all(
      logs.map(async (l: any) => {
        const obj = l.toObject ? l.toObject() : l;
        const decPhone = obj._decPhone !== undefined ? obj._decPhone : decryptDeterministic(obj.phoneNumber, targetDeviceId);
        const decName = obj._decName !== undefined ? obj._decName : decryptText(obj.contactName, targetDeviceId);
        delete obj._decPhone;
        delete obj._decName;
        const clean = (decPhone || '').replace(/[^0-9]/g, '');
        const last10 = clean.length >= 7 ? clean.slice(-10) : clean;
        const isTrulyBlocked = obj.isBlocked === true ||
          (clean.length >= 7 && blockedLast10Set.has(last10)) ||
          blockedPhoneList.includes(decPhone);
        const isOutgoingBlocked = obj.isOutgoingBlocked === true ||
          (clean.length >= 7 && blockedOutgoingLast10Set.has(last10)) ||
          blockedOutgoingList.includes(decPhone);

        // Preserve actual call direction (incoming, outgoing, missed) instead of overwriting with 'blocked'
        const resolvedType = (obj.callType === 'blocked') ? 'incoming' : (obj.callType || 'incoming');
        const photoUri = await resolvePhotoUri(decPhone);

        return {
          ...obj,
          phoneNumber: decPhone,
          contactName: decName,
          photoUri,
          isBlocked: isTrulyBlocked,
          isOutgoingBlocked: isOutgoingBlocked,
          callType: resolvedType,
        };
      })
    );

    const formattedRecordings = await Promise.all(
      recordings.map(async (r: any) => {
        const obj = r.toObject ? r.toObject() : r;
        if (obj.audioUrl) {
          obj.audioUrl = await generatePresignedGetUrl(obj.audioUrl, 900);
        }
        obj.phoneNumber = decryptDeterministic(obj.phoneNumber, targetDeviceId);
        obj.contactName = decryptText(obj.contactName, targetDeviceId);
        return obj;
      })
    );

    return res.json({
      success: true,
      logs: sanitizedLogs,
      recordings: formattedRecordings,
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Block a Phone Number for a Device
 */
/**
 * Build deterministic + legacy plaintext phone matching clauses for Contact / CallLog / CallRecording queries.
 */
function buildPhoneMatchClauses(phoneNumber: string, targetDeviceId: string): Record<string, any>[] {
  const raw = String(phoneNumber || '').trim();
  const decoded = cleanPhone(raw);
  const cleanNum = (decoded || raw).replace(/[^0-9]/g, '');
  const last10 = cleanNum.length >= 10 ? cleanNum.slice(-10) : cleanNum;
  const candidatePlain = new Set<string>();
  if (raw) candidatePlain.add(raw);
  if (decoded) candidatePlain.add(decoded);
  if (last10.length >= 7) {
    candidatePlain.add(last10);
    candidatePlain.add(`+91${last10}`);
    candidatePlain.add(`0${last10}`);
  }
  const exactValues = new Set<string>();
  for (const val of candidatePlain) {
    exactValues.add(val);
    exactValues.add(encryptDeterministic(val, targetDeviceId));
  }
  const clauses: Record<string, any>[] = [{ phoneNumber: { $in: Array.from(exactValues) } }];
  if (cleanNum.length >= 5) {
    const flexRegex = last10.split('').join('[^0-9]*');
    // Fallback strictly for legacy unencrypted historical records
    clauses.push({ phoneNumber: { $not: /^enc:/, $regex: flexRegex, $options: 'i' } });
  }
  return clauses;
}

/**
 * Block a Phone Number for a Device
 */
export const blockPhoneNumber = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ success: false, message: 'phoneNumber is required' });
    }

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const encPhone = encryptDeterministic(phoneNumber, targetDeviceId);
    const phoneMatchClauses = buildPhoneMatchClauses(phoneNumber, targetDeviceId);

    // 1. Add to Device.blockedPhoneNumbers (scoped to authenticated parent for defense in depth)
    const parentUserId = req.user?.userId;
    const device = await Device.findOneAndUpdate(
      {
        $or: [{ deviceId }, { deviceId: targetDeviceId }],
        ...(parentUserId ? { parentUserId } : {}),
      },
      { $addToSet: { blockedPhoneNumbers: encPhone } },
      { new: true }
    );
    if (!device) {
      return res.status(404).json({ success: false, message: 'Device not found' });
    }

    // 2. Update Contact if exists
    await Contact.updateMany(
      {
        deviceId: { $in: [deviceId, targetDeviceId] },
        $or: phoneMatchClauses,
      },
      { $set: { isBlocked: true } }
    );

    // 3. Update all CallLog entries for this number to isBlocked: true
    await CallLog.updateMany(
      {
        deviceId: { $in: [deviceId, targetDeviceId] },
        $or: phoneMatchClauses,
      },
      { $set: { isBlocked: true } }
    );

    const decryptedBlocked = (device?.blockedPhoneNumbers || []).map((p: string) => decryptDeterministic(p, targetDeviceId) || p);

    // 4. Notify Child Device via Socket.io
    const io = getSignalingIo();
    if (io) {
      io.to(targetDeviceId).emit('update-blocked-numbers', {
        blockedPhoneNumbers: decryptedBlocked,
      });
      if (targetDeviceId !== deviceId) {
        io.to(deviceId).emit('update-blocked-numbers', {
          blockedPhoneNumbers: decryptedBlocked,
        });
      }
    }

    return res.json({
      success: true,
      message: `Phone number ${phoneNumber} blocked successfully`,
      blockedPhoneNumbers: decryptedBlocked,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Unblock a Phone Number for a Device
 */
export const unblockPhoneNumber = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ success: false, message: 'phoneNumber is required' });
    }

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const cleanNum = phoneNumber.replace(/[^0-9]/g, '');
    const last10 = cleanNum.length >= 10 ? cleanNum.slice(-10) : cleanNum;
    const encPhone = encryptDeterministic(phoneNumber, targetDeviceId);
    const phoneMatchClauses = buildPhoneMatchClauses(phoneNumber, targetDeviceId);

    // 1. Remove all variations of this number from Device.blockedPhoneNumbers
    const currentDev = await Device.findOne({ $or: [{ deviceId }, { deviceId: targetDeviceId }] });
    const updatedBlocked = (currentDev?.blockedPhoneNumbers || []).filter((n: string) => {
      const dec = decryptDeterministic(n, targetDeviceId) || n;
      const c = dec.replace(/[^0-9]/g, '');
      const cLast10 = c.length >= 10 ? c.slice(-10) : c;
      return cLast10 !== last10 && dec !== phoneNumber && n !== phoneNumber && n !== encPhone;
    });

    const device = await Device.findOneAndUpdate(
      { $or: [{ deviceId }, { deviceId: targetDeviceId }] },
      { $set: { blockedPhoneNumbers: updatedBlocked } },
      { new: true }
    );

    // 2. Update Contact
    await Contact.updateMany(
      {
        deviceId: { $in: [deviceId, targetDeviceId] },
        $or: phoneMatchClauses,
      },
      { $set: { isBlocked: false } }
    );

    // 3. Update CallLog entries to isBlocked: false
    await CallLog.updateMany(
      {
        deviceId: { $in: [deviceId, targetDeviceId] },
        $or: phoneMatchClauses,
      },
      { $set: { isBlocked: false } }
    );

    const decryptedBlocked = (device?.blockedPhoneNumbers || []).map((p: string) => decryptDeterministic(p, targetDeviceId) || p);

    // 4. Notify Child Device via Socket.io
    const io = getSignalingIo();
    if (io) {
      io.to(targetDeviceId).emit('update-blocked-numbers', {
        blockedPhoneNumbers: decryptedBlocked,
      });
      if (targetDeviceId !== deviceId) {
        io.to(deviceId).emit('update-blocked-numbers', {
          blockedPhoneNumbers: decryptedBlocked,
        });
      }
    }

    return res.json({
      success: true,
      message: `Phone number ${phoneNumber} unblocked successfully`,
      blockedPhoneNumbers: decryptedBlocked,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Block Outgoing Calls to a Phone Number for a Device
 */
export const blockOutgoingPhoneNumber = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ success: false, message: 'phoneNumber is required' });
    }

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const encPhone = encryptDeterministic(phoneNumber, targetDeviceId);
    const phoneMatchClauses = buildPhoneMatchClauses(phoneNumber, targetDeviceId);

    // 1. Add to Device.blockedOutgoingPhoneNumbers
    const device = await Device.findOneAndUpdate(
      { $or: [{ deviceId }, { deviceId: targetDeviceId }] },
      { $addToSet: { blockedOutgoingPhoneNumbers: encPhone } },
      { new: true }
    );

    // 2. Update Contact if exists
    await Contact.updateMany(
      {
        deviceId: { $in: [deviceId, targetDeviceId] },
        $or: phoneMatchClauses,
      },
      { $set: { isOutgoingBlocked: true } }
    );

    // 3. Update all CallLog entries for this number to isOutgoingBlocked: true
    await CallLog.updateMany(
      {
        deviceId: { $in: [deviceId, targetDeviceId] },
        $or: phoneMatchClauses,
      },
      { $set: { isOutgoingBlocked: true } }
    );

    const decryptedBlocked = (device?.blockedOutgoingPhoneNumbers || []).map((p: string) => decryptDeterministic(p, targetDeviceId) || p);

    // 4. Notify Child Device via Socket.io
    const io = getSignalingIo();
    if (io) {
      io.to(targetDeviceId).emit('update-blocked-outgoing-numbers', {
        blockedOutgoingPhoneNumbers: decryptedBlocked,
      });
      if (targetDeviceId !== deviceId) {
        io.to(deviceId).emit('update-blocked-outgoing-numbers', {
          blockedOutgoingPhoneNumbers: decryptedBlocked,
        });
      }
    }

    return res.json({
      success: true,
      message: `Outgoing calls to ${phoneNumber} blocked successfully`,
      blockedOutgoingPhoneNumbers: decryptedBlocked,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Unblock Outgoing Calls to a Phone Number for a Device
 */
export const unblockOutgoingPhoneNumber = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { phoneNumber } = req.body;

    if (!phoneNumber) {
      return res.status(400).json({ success: false, message: 'phoneNumber is required' });
    }

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const cleanNum = phoneNumber.replace(/[^0-9]/g, '');
    const last10 = cleanNum.length >= 10 ? cleanNum.slice(-10) : cleanNum;
    const encPhone = encryptDeterministic(phoneNumber, targetDeviceId);
    const phoneMatchClauses = buildPhoneMatchClauses(phoneNumber, targetDeviceId);

    // 1. Remove all variations of this number from Device.blockedOutgoingPhoneNumbers
    const currentDev = await Device.findOne({ $or: [{ deviceId }, { deviceId: targetDeviceId }] });
    const updatedBlocked = (currentDev?.blockedOutgoingPhoneNumbers || []).filter((n: string) => {
      const dec = decryptDeterministic(n, targetDeviceId) || n;
      const c = dec.replace(/[^0-9]/g, '');
      const cLast10 = c.length >= 10 ? c.slice(-10) : c;
      return cLast10 !== last10 && dec !== phoneNumber && n !== phoneNumber && n !== encPhone;
    });

    const device = await Device.findOneAndUpdate(
      { $or: [{ deviceId }, { deviceId: targetDeviceId }] },
      { $set: { blockedOutgoingPhoneNumbers: updatedBlocked } },
      { new: true }
    );

    // 2. Update Contact
    await Contact.updateMany(
      {
        deviceId: { $in: [deviceId, targetDeviceId] },
        $or: phoneMatchClauses,
      },
      { $set: { isOutgoingBlocked: false } }
    );

    // 3. Update CallLog entries to isOutgoingBlocked: false
    await CallLog.updateMany(
      {
        deviceId: { $in: [deviceId, targetDeviceId] },
        $or: phoneMatchClauses,
      },
      { $set: { isOutgoingBlocked: false } }
    );

    const decryptedBlocked = (device?.blockedOutgoingPhoneNumbers || []).map((p: string) => decryptDeterministic(p, targetDeviceId) || p);

    // 4. Notify Child Device via Socket.io
    const io = getSignalingIo();
    if (io) {
      io.to(targetDeviceId).emit('update-blocked-outgoing-numbers', {
        blockedOutgoingPhoneNumbers: decryptedBlocked,
      });
      if (targetDeviceId !== deviceId) {
        io.to(deviceId).emit('update-blocked-outgoing-numbers', {
          blockedOutgoingPhoneNumbers: decryptedBlocked,
        });
      }
    }

    return res.json({
      success: true,
      message: `Outgoing calls to ${phoneNumber} unblocked successfully`,
      blockedOutgoingPhoneNumbers: decryptedBlocked,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch All Blocked Calls (both saved contacts and call history / unsaved)
 */
export const getBlockedCalls = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const targetDev = await Device.findOne({
      $or: [{ deviceId }, { deviceId: targetDeviceId }],
    });

    const devBlockedIncoming: string[] = (targetDev?.blockedPhoneNumbers || []).map(
      (n: string) => decryptDeterministic(n, targetDeviceId) || n
    );
    const devBlockedOutgoing: string[] = (targetDev?.blockedOutgoingPhoneNumbers || []).map(
      (n: string) => decryptDeterministic(n, targetDeviceId) || n
    );

    // Also query Contact collection for blocked flags
    const blockedContacts = await Contact.find({
      deviceId: { $in: [deviceId, targetDeviceId] },
      $or: [{ isBlocked: true }, { isOutgoingBlocked: true }],
    }).limit(2000);

    // Also query CallLog collection for blocked flags
    const blockedCallLogs = await CallLog.find({
      deviceId: { $in: [deviceId, targetDeviceId] },
      $or: [{ isBlocked: true }, { isOutgoingBlocked: true }],
    })
      .sort({ timestamp: -1 })
      .limit(500);

    // Fetch contacts to match numbers (bounded)
    const allContacts = await Contact.find({
      deviceId: { $in: [deviceId, targetDeviceId] },
    })
      .select('name phoneNumber')
      .limit(5000);

    const decryptContactFields = (c: any) => ({
      ...c.toObject ? c.toObject() : c,
      name: decryptText(c.name, targetDeviceId) || c.name || '',
      phoneNumber: decryptDeterministic(c.phoneNumber, targetDeviceId) || c.phoneNumber || '',
    });

    // Contact map for matching (by clean number and last 10 digits)
    const contactMap = new Map<string, any>();
    for (const rawC of allContacts) {
      const c = decryptContactFields(rawC);
      const addContactKey = (rawNum: string) => {
        const clean = (rawNum || '').replace(/[^0-9]/g, '');
        if (clean) {
          contactMap.set(clean, c);
          if (clean.length >= 10) {
            contactMap.set(clean.slice(-10), c);
          }
        }
      };
      addContactKey(c.phoneNumber);
      if (Array.isArray(rawC.additionalPhoneNumbers)) {
        for (const extra of rawC.additionalPhoneNumbers) {
          addContactKey(decryptDeterministic(extra, targetDeviceId) || extra);
        }
      }
    }

    // Call log map for names of unsaved numbers
    const callLogMap = new Map<string, string>();
    for (const log of blockedCallLogs) {
      const decPhone = decryptDeterministic(log.phoneNumber, targetDeviceId) || log.phoneNumber || '';
      const clean = decPhone.replace(/[^0-9]/g, '');
      const rawName = (log as any).name || (log as any).contactName || '';
      const name = decryptText(rawName, targetDeviceId) || rawName;
      if (clean && name && typeof name === 'string' && name.trim().length > 0 && !callLogMap.has(clean)) {
        callLogMap.set(clean, name.trim());
        if (clean.length >= 10) {
          callLogMap.set(clean.slice(-10), name.trim());
        }
      }
    }

    // Helper to resolve info for a phone number
    const resolveNumberInfo = (rawNumber: string) => {
      const clean = (rawNumber || '').replace(/[^0-9]/g, '');
      const last10 = clean.length >= 10 ? clean.slice(-10) : clean;
      const matchedContact = contactMap.get(clean) || (last10.length >= 7 ? contactMap.get(last10) : null);

      if (matchedContact) {
        return {
          id: matchedContact._id.toString(),
          deviceId: targetDeviceId,
          name: matchedContact.name || 'Unknown Contact',
          phoneNumber: matchedContact.phoneNumber || rawNumber,
          isSavedInContacts: true,
          photoUri: matchedContact.photoUri || '',
          photoKey: matchedContact.photoKey,
          contactSource: matchedContact.contactSource || 'Device',
          accountType: matchedContact.accountType || 'Device',
        };
      }

      const callLogName = callLogMap.get(clean) || (last10.length >= 7 ? callLogMap.get(last10) : '') || '';
      return {
        id: `unsaved_${clean || rawNumber}`,
        deviceId: targetDeviceId,
        name: callLogName || rawNumber,
        phoneNumber: rawNumber,
        isSavedInContacts: false,
        photoUri: '',
        contactSource: 'Call History',
        accountType: 'Call History',
      };
    };

    // Build incoming map
    const incomingMap = new Map<string, any>();

    for (const num of devBlockedIncoming) {
      const clean = (num || '').replace(/[^0-9]/g, '');
      const key = clean.length >= 10 ? clean.slice(-10) : clean;
      if (key && !incomingMap.has(key)) {
        const info = resolveNumberInfo(num);
        incomingMap.set(key, { ...info, isBlocked: true, isOutgoingBlocked: false });
      }
    }

    for (const rawC of blockedContacts) {
      if (rawC.isBlocked) {
        const c = decryptContactFields(rawC);
        const clean = (c.phoneNumber || '').replace(/[^0-9]/g, '');
        const key = clean.length >= 10 ? clean.slice(-10) : clean;
        if (key && !incomingMap.has(key)) {
          incomingMap.set(key, {
            id: c._id.toString(),
            deviceId: targetDeviceId,
            name: c.name || 'Unknown Contact',
            phoneNumber: c.phoneNumber,
            isSavedInContacts: true,
            photoUri: c.photoUri || '',
            photoKey: c.photoKey,
            contactSource: c.contactSource || 'Device',
            accountType: c.accountType || 'Device',
            isBlocked: true,
            isOutgoingBlocked: !!c.isOutgoingBlocked,
          });
        }
      }
    }

    for (const l of blockedCallLogs) {
      if (l.isBlocked) {
        const decPhone = decryptDeterministic(l.phoneNumber, targetDeviceId) || l.phoneNumber || '';
        const clean = decPhone.replace(/[^0-9]/g, '');
        const key = clean.length >= 10 ? clean.slice(-10) : clean;
        if (key && !incomingMap.has(key)) {
          const info = resolveNumberInfo(decPhone);
          incomingMap.set(key, { ...info, isBlocked: true, isOutgoingBlocked: !!l.isOutgoingBlocked });
        }
      }
    }

    // Build outgoing map
    const outgoingMap = new Map<string, any>();

    for (const num of devBlockedOutgoing) {
      const clean = (num || '').replace(/[^0-9]/g, '');
      const key = clean.length >= 10 ? clean.slice(-10) : clean;
      if (key && !outgoingMap.has(key)) {
        const info = resolveNumberInfo(num);
        outgoingMap.set(key, { ...info, isBlocked: false, isOutgoingBlocked: true });
      }
    }

    for (const rawC of blockedContacts) {
      if (rawC.isOutgoingBlocked) {
        const c = decryptContactFields(rawC);
        const clean = (c.phoneNumber || '').replace(/[^0-9]/g, '');
        const key = clean.length >= 10 ? clean.slice(-10) : clean;
        if (key && !outgoingMap.has(key)) {
          outgoingMap.set(key, {
            id: c._id.toString(),
            deviceId: targetDeviceId,
            name: c.name || 'Unknown Contact',
            phoneNumber: c.phoneNumber,
            isSavedInContacts: true,
            photoUri: c.photoUri || '',
            photoKey: c.photoKey,
            contactSource: c.contactSource || 'Device',
            accountType: c.accountType || 'Device',
            isBlocked: !!c.isBlocked,
            isOutgoingBlocked: true,
          });
        }
      }
    }

    for (const l of blockedCallLogs) {
      if (l.isOutgoingBlocked) {
        const decPhone = decryptDeterministic(l.phoneNumber, targetDeviceId) || l.phoneNumber || '';
        const clean = decPhone.replace(/[^0-9]/g, '');
        const key = clean.length >= 10 ? clean.slice(-10) : clean;
        if (key && !outgoingMap.has(key)) {
          const info = resolveNumberInfo(decPhone);
          outgoingMap.set(key, { ...info, isBlocked: !!l.isBlocked, isOutgoingBlocked: true });
        }
      }
    }

    // Cross-link blocked states
    for (const [key, item] of incomingMap) {
      if (outgoingMap.has(key)) {
        item.isOutgoingBlocked = true;
        outgoingMap.get(key).isBlocked = true;
      }
    }

    const presignContactList = async (list: any[]) =>
      Promise.all(
        list.map(async (item) => {
          if (item.photoKey) {
            item.photoUri = await generatePresignedGetUrl(item.photoKey, 900);
          }
          delete item.photoKey;
          return item;
        })
      );

    const [blockedIncoming, blockedOutgoing] = await Promise.all([
      presignContactList(Array.from(incomingMap.values())),
      presignContactList(Array.from(outgoingMap.values())),
    ]);

    return res.json({
      success: true,
      blockedIncoming,
      blockedOutgoing,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete Contact (Remote deletion from child device, preserves historical call logs)
 */
export const deleteContact = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId, id } = req.params;
    const phoneNumberQuery = (req.query.phoneNumber as string) || '';

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const contact = await Contact.findOne({
      deviceId: { $in: [deviceId, targetDeviceId] },
      $or: [
        ...(mongoose.isValidObjectId(id) ? [{ _id: id }] : []),
        { phoneNumber: id },
        ...(phoneNumberQuery ? [{ phoneNumber: phoneNumberQuery }] : []),
      ],
    });

    if (!contact) {
      return res.status(404).json({ success: false, message: 'Contact not found' });
    }

    const deletedNumber = contact.phoneNumber;
    const contactId = contact._id;
    const freedBytes = 250 + ((contact as any).photoFileSizeBytes || 0);

    // Delete contact record only. DO NOT delete CallLog records!
    if ((contact as any).photoKey) {
      bulkDeleteMediaFromR2([(contact as any).photoKey]).catch(() => {});
    }
    await Contact.deleteOne({ _id: contact._id });

    // Notify Child Device to delete contact remotely
    const io = getSignalingIo();
    if (io) {
      io.to(targetDeviceId).emit('remote-delete-contact', {
        contactId,
        phoneNumber: deletedNumber,
      });
    }

    return res.json({
      success: true,
      message: 'Contact deleted successfully. Historical call logs preserved.',
      freedBytes,
      bytesFreed: freedBytes,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch Call Recording Configuration Settings
 */
export const getCallRecordingSettings = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const device = await Device.findOne({ $or: [{ deviceId }, { deviceId: targetDeviceId }] });
    const mode = device?.callRecordingMode || 'all';
    const recordUnknown = device?.callRecordingRecordUnknown || false;
    const selectedNumbers = (device?.callRecordingSelectedNumbers || []).map(
      (n: string) => decryptDeterministic(n, targetDeviceId) || n
    );

    return res.json({
      success: true,
      settings: {
        mode,
        callRecordingMode: mode,
        recordUnknown,
        callRecordingRecordUnknown: recordUnknown,
        selectedNumbers,
        callRecordingSelectedNumbers: selectedNumbers,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Update Call Recording Configuration Settings
 */
export const updateCallRecordingSettings = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const mode = req.body.mode || req.body.callRecordingMode;
    const recordUnknown = req.body.recordUnknown !== undefined 
      ? req.body.recordUnknown 
      : req.body.callRecordingRecordUnknown;
    const selectedNumbers = Array.isArray(req.body.selectedNumbers)
      ? req.body.selectedNumbers
      : (Array.isArray(req.body.callRecordingSelectedNumbers) ? req.body.callRecordingSelectedNumbers : undefined);

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const update: any = {};
    if (mode) update.callRecordingMode = mode;
    if (recordUnknown !== undefined) update.callRecordingRecordUnknown = !!recordUnknown;
    if (Array.isArray(selectedNumbers)) {
      update.callRecordingSelectedNumbers = selectedNumbers.map((n: string) =>
        encryptDeterministic(String(n), targetDeviceId)
      );
    }

    const device = await Device.findOneAndUpdate(
      { $or: [{ deviceId }, { deviceId: targetDeviceId }] },
      { $set: update },
      { new: true }
    );

    const effectiveMode = device?.callRecordingMode || 'all';
    const effectiveRecordUnknown = device?.callRecordingRecordUnknown || false;
    const effectiveSelectedNumbers = (device?.callRecordingSelectedNumbers || []).map(
      (n: string) => decryptDeterministic(n, targetDeviceId) || n
    );

    // Notify Child Device via Socket.io
    const io = getSignalingIo();
    if (io) {
      const payload = {
        mode: effectiveMode,
        callRecordingMode: effectiveMode,
        recordUnknown: effectiveRecordUnknown,
        callRecordingRecordUnknown: effectiveRecordUnknown,
        selectedNumbers: effectiveSelectedNumbers,
        callRecordingSelectedNumbers: effectiveSelectedNumbers,
      };
      io.to(targetDeviceId).emit('update-call-recording-settings', payload);
      if (targetDeviceId !== deviceId) {
        io.to(deviceId).emit('update-call-recording-settings', payload);
      }
    }

    return res.json({
      success: true,
      message: 'Call recording settings updated successfully',
      settings: {
        mode: effectiveMode,
        callRecordingMode: effectiveMode,
        recordUnknown: effectiveRecordUnknown,
        callRecordingRecordUnknown: effectiveRecordUnknown,
        selectedNumbers: effectiveSelectedNumbers,
        callRecordingSelectedNumbers: effectiveSelectedNumbers,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch Aggregated Call Recording Contacts (Distinct Contacts/Numbers that have recordings)
 */
const cleanPhone = (p: string) => {
  if (!p) return '';
  try {
    return decodeURIComponent(p).replace(/%2B/gi, '+').trim();
  } catch {
    return p.replace(/%2B/gi, '+').trim();
  }
};

const cleanName = (n: string) => {
  if (!n) return '';
  try {
    return decodeURIComponent(n.replace(/\+/g, ' ')).trim();
  } catch {
    return n.replace(/\+/g, ' ').trim();
  }
};

export const getCallRecordingContacts = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    // Auto-clean any legacy encoded records in the database
    CallRecording.find({
      deviceId: { $in: [deviceId, targetDeviceId] },
      $or: [{ phoneNumber: /%/ }, { contactName: /\+/ }],
    }).limit(500).then(async (records) => {
      for (const rec of records) {
        let changed = false;
        if (rec.phoneNumber && (rec.phoneNumber.includes('%') || rec.phoneNumber.startsWith('%2B'))) {
          const cp = cleanPhone(rec.phoneNumber);
          if (cp !== rec.phoneNumber) {
            rec.phoneNumber = cp;
            changed = true;
          }
        }
        if (rec.contactName && (rec.contactName.includes('+') || rec.contactName.includes('%'))) {
          const cn = cleanName(rec.contactName);
          if (cn !== rec.contactName) {
            rec.contactName = cn;
            changed = true;
          }
        }
        if (changed) {
          await rec.save();
        }
      }
    }).catch((e) => console.error('Auto-clean recording error:', e));

    const [contactsAggregation, savedContacts] = await Promise.all([
      CallRecording.aggregate([
        { $match: { deviceId: { $in: [deviceId, targetDeviceId] } } },
        { $sort: { timestamp: -1 } },
        {
          $group: {
            _id: '$phoneNumber',
            phoneNumber: { $first: '$phoneNumber' },
            contactName: { $first: '$contactName' },
            count: { $sum: 1 },
            recordingCount: { $sum: 1 },
            latestTimestamp: { $first: '$timestamp' },
            lastRecordingAt: { $first: '$timestamp' },
            lastDurationSeconds: { $first: '$durationSeconds' },
            lastCallType: { $first: '$callType' },
          },
        },
        { $sort: { latestTimestamp: -1 } },
        { $limit: 500 },
      ]),
      Contact.find({ deviceId: { $in: [deviceId, targetDeviceId] } })
        .select('name phoneNumber')
        .limit(5000)
        .lean(),
    ]);

    const normalizeKey = (raw: string): string => {
      const d = (raw || '').replace(/[^0-9]/g, '');
      if (d.length >= 10) return d.slice(-10);
      if (d.length > 0) return d;
      return (raw || 'unknown').trim().toLowerCase();
    };

    const isPlaceholderName = (name: string): boolean => {
      const t = (name || '').trim();
      if (!t) return true;
      const lower = t.toLowerCase();
      if (lower === 'unknown' || lower === 'unknown caller' || lower === 'private number') return true;
      // Pure phone-number string (digits, +, -, spaces) is not a real saved name
      return /^[+\d\s()-]+$/.test(t);
    };

    // Map normalized phone key -> saved contact name from Contacts list
    const savedNameByKey = new Map<string, string>();
    for (const sc of savedContacts as any[]) {
      const scPhone = cleanPhone(decryptDeterministic(sc.phoneNumber, targetDeviceId) || sc.phoneNumber || '');
      const scName = cleanName(decryptText(sc.name, targetDeviceId) || sc.name || '');
      if (!scPhone || isPlaceholderName(scName)) continue;
      const k = normalizeKey(scPhone);
      if (!savedNameByKey.has(k)) {
        savedNameByKey.set(k, scName);
      }
    }

    // Merge duplicate groups (e.g. "8160590953" and "+918160590953") by last-10-digit key
    const mergedMap = new Map<string, any>();
    for (const c of contactsAggregation as any[]) {
      const decPhone = cleanPhone(decryptDeterministic(c.phoneNumber, targetDeviceId) || c.phoneNumber || '');
      const decName = cleanName(decryptText(c.contactName, targetDeviceId) || c.contactName || '');
      const key = normalizeKey(decPhone);
      const cTime = c.latestTimestamp ? new Date(c.latestTimestamp).getTime() : 0;

      const existing = mergedMap.get(key);
      if (!existing) {
        const resolvedName = !isPlaceholderName(decName) ? decName : (savedNameByKey.get(key) || decName);
        mergedMap.set(key, {
          ...c,
          _id: key,
          phoneNumber: decPhone,
          contactName: resolvedName,
          count: Number(c.count) || 0,
          recordingCount: Number(c.recordingCount) || 0,
          _latestMs: cTime,
        });
      } else {
        existing.count += Number(c.count) || 0;
        existing.recordingCount += Number(c.recordingCount) || 0;

        // Prefer formatted phone number (e.g. with +countryCode) or latest
        if (decPhone.length > existing.phoneNumber.length) {
          existing.phoneNumber = decPhone;
        }
        // Prefer real saved contact name over placeholder/number
        if (isPlaceholderName(existing.contactName) && !isPlaceholderName(decName)) {
          existing.contactName = decName;
        } else if (isPlaceholderName(existing.contactName) && savedNameByKey.has(key)) {
          existing.contactName = savedNameByKey.get(key);
        }

        if (cTime > existing._latestMs) {
          existing._latestMs = cTime;
          existing.latestTimestamp = c.latestTimestamp;
          existing.lastRecordingAt = c.lastRecordingAt;
          existing.lastDurationSeconds = c.lastDurationSeconds;
          existing.lastCallType = c.lastCallType;
          if (!isPlaceholderName(decName)) {
            existing.contactName = decName;
          }
        }
      }
    }

    const formattedContacts = Array.from(mergedMap.values())
      .sort((a, b) => b._latestMs - a._latestMs)
      .map(({ _latestMs, ...rest }) => rest);

    return res.json({
      success: true,
      contacts: formattedContacts,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch Call Recordings with filtering by phoneNumber, date, and pagination
 */
export const getCallRecordings = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { page = 1, limit = 50, phoneNumber, date, cursor, before } = req.query;

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const query: any = {
      deviceId: { $in: [deviceId, targetDeviceId] },
    };

    if (phoneNumber && String(phoneNumber).trim().length > 0) {
      query.$or = buildPhoneMatchClauses(String(phoneNumber), targetDeviceId);
    }

    if (date) {
      const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.timestamp = { $gte: bounds.start, $lte: bounds.end };
      }
    }

    const pageRes = await findWithCursorOrPage({
      model: CallRecording,
      query,
      sortField: 'timestamp',
      cursorRaw: cursor || before,
      pageRaw: page,
      limitRaw: limit,
      maxLimit: 200,
      defaultLimit: 50,
      useReadReplica: false,
    });
    const recordings = pageRes.docs;

    const baseUrl = getSafeRequestBaseUrl(req);

    const resolvePhotoUri = await buildContactPhotoLookup([deviceId, targetDeviceId], targetDeviceId);

    const formattedRecordings = await Promise.all(
      recordings.map(async (r: any) => {
        const obj = r.toObject ? r.toObject() : r;
        if (obj.audioUrl) {
          obj.audioUrl = await generatePresignedGetUrl(obj.audioUrl, 900);
        }
        obj.phoneNumber = cleanPhone(decryptDeterministic(obj.phoneNumber, targetDeviceId));
        obj.contactName = cleanName(decryptText(obj.contactName, targetDeviceId));
        obj.photoUri = await resolvePhotoUri(obj.phoneNumber);
        return obj;
      })
    );

    return res.json({
      success: true,
      recordings: formattedRecordings,
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Stream Call Recording Audio with HTTP 206 Partial Content (Range) Support
 * Works for both disk-based audio and legacy Base64 documents.
 */
export const streamCallRecording = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const recording = await CallRecording.findById(id);
    if (!recording || !recording.audioUrl) {
      return res.status(404).json({ success: false, message: 'Recording not found' });
    }

    if (recording.audioUrl.startsWith('/uploads')) {
      if (process.env.NODE_ENV === 'production') {
        return res.status(404).json({ success: false, message: 'Recording not found' });
      }
      const relativeUploadPath = recording.audioUrl.replace(/^\/uploads\/?/, '');
      if (relativeUploadPath.includes('\0') || relativeUploadPath.includes('..')) {
        return res.status(400).json({ success: false, message: 'Invalid recording path' });
      }
      const uploadsRoot = path.resolve(__dirname, '../../public/uploads');
      const resolvedPath = path.resolve(uploadsRoot, relativeUploadPath);
      if (!resolvedPath.startsWith(uploadsRoot + path.sep)) {
        return res.status(403).json({ success: false, message: 'Forbidden recording path' });
      }
      if (fs.existsSync(resolvedPath)) {
        return res.sendFile(resolvedPath);
      }
    }

    if (recording.audioUrl.startsWith('data:')) {
      const commaIndex = recording.audioUrl.indexOf(',');
      const base64Str = commaIndex !== -1 ? recording.audioUrl.substring(commaIndex + 1) : recording.audioUrl;
      const buffer = Buffer.from(base64Str, 'base64');

      res.set({
        'Content-Type': 'audio/mp4',
        'Content-Length': buffer.length.toString(),
        'Accept-Ranges': 'bytes',
      });
      return res.send(buffer);
    }

    if (/^https?:\/\//i.test(recording.audioUrl)) {
      let parsedHost = '';
      try {
        parsedHost = new URL(recording.audioUrl).hostname.toLowerCase();
      } catch {
        return res.status(400).json({ success: false, message: 'Invalid recording URL' });
      }
      const isAllowedMediaHost =
        parsedHost.endsWith('.r2.cloudflarestorage.com') ||
        parsedHost === 'media.childprotect.info' ||
        parsedHost === 'media.childprotect.app';
      if (!isAllowedMediaHost) {
        return res.status(400).json({ success: false, message: 'Recording host is not allowed' });
      }
    }
    const signedUrl = await generatePresignedGetUrl(recording.audioUrl, 900);
    if (!signedUrl) {
      return res.status(404).json({ success: false, message: 'Recording not found' });
    }
    return res.redirect(signedUrl);
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete a Single Call Recording
 */
export const deleteCallRecording = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const doc = await CallRecording.findById(id);
    if (!doc) {
      return res.status(404).json({ success: false, message: 'Call recording not found' });
    }

    const mediaUrl = (doc as any).mediaUrl || (doc as any).audioUrl || '';
    const bytes = (doc as any).fileSizeBytes || 0;
    const deviceId = doc.deviceId;

    await CallRecording.findByIdAndDelete(id);

    if (mediaUrl) {
      deleteMediaFromR2(mediaUrl).catch((err) => console.warn('[CALL-REC-DELETE-R2-ERROR]', err?.message));
    }

    const parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);
    if (parentUserId && bytes > 0) {
      StorageAccountingService.updateStorage(parentUserId, deviceId, 'audio', -Math.abs(bytes)).catch(() => {});
    }

    return res.json({ success: true, message: 'Call recording deleted successfully', freedBytes: bytes, bytesFreed: bytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Batch Delete Multiple Call Recordings by IDs
 */
export const deleteCallRecordingsBatch = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const rawIds: any[] = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 500) : [];
    const validIds = rawIds.map((x) => String(x).trim()).filter((x) => mongoose.isValidObjectId(x));
    if (validIds.length === 0) {
      return res.status(400).json({ success: false, message: 'ids[] is required' });
    }

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId).select('deviceId').lean();
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const query = {
      _id: { $in: validIds },
      deviceId: { $in: [deviceId, targetDeviceId] },
    };
    const docs = await CallRecording.find(query).select('_id mediaUrl audioUrl fileSizeBytes');
    const totalBytes = docs.reduce((acc, d: any) => acc + (d.fileSizeBytes || 0), 0);
    if (docs.length > 0) {
      const mediaUrls = docs.map((d: any) => d.mediaUrl || d.audioUrl || '').filter(Boolean);
      if (mediaUrls.length > 0) {
        bulkDeleteMediaFromR2(Array.from(new Set(mediaUrls))).catch((err) =>
          console.warn('[CALL-REC-BATCH-DELETE-R2-ERROR]', err?.message)
        );
      }
      const parentUserId = await StorageAccountingService.resolveParentUserId(targetDeviceId);
      if (parentUserId && totalBytes > 0) {
        StorageAccountingService.updateStorage(parentUserId, targetDeviceId, 'audio', -Math.abs(totalBytes)).catch(() => {});
      }
    }
    const result = await CallRecording.deleteMany(query);
    return res.json({
      success: true,
      deletedCount: result.deletedCount || 0,
      freedBytes: totalBytes,
      bytesFreed: totalBytes,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete Call Recordings for a Specific Day
 */
export const deleteCallRecordingsForDay = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, phoneNumber } = req.query;

    if (!date) {
      return res.status(400).json({ success: false, message: 'date query parameter is required (YYYY-MM-DD)' });
    }

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
    if (!bounds) {
      return res.status(400).json({ success: false, message: 'Invalid date format' });
    }

    const query: any = {
      deviceId: { $in: [deviceId, targetDeviceId] },
      timestamp: { $gte: bounds.start, $lte: bounds.end },
    };

    if (phoneNumber && String(phoneNumber).trim().length > 0) {
      query.$or = buildPhoneMatchClauses(String(phoneNumber), targetDeviceId);
    }

    const docs = await CallRecording.find(query).select('_id mediaUrl audioUrl fileSizeBytes deviceId');
    let totalBytes = 0;
    if (docs.length > 0) {
      const mediaUrls = docs.map((d: any) => d.mediaUrl || d.audioUrl || '').filter(Boolean);
      if (mediaUrls.length > 0) {
        bulkDeleteMediaFromR2(Array.from(new Set(mediaUrls))).catch((err) =>
          console.warn('[CALL-REC-DAY-DELETE-R2-ERROR]', err?.message)
        );
      }
      totalBytes = docs.reduce((acc, d: any) => acc + (d.fileSizeBytes || 0), 0);
      const parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);
      if (parentUserId && totalBytes > 0) {
        StorageAccountingService.updateStorage(parentUserId, deviceId, 'audio', -Math.abs(totalBytes)).catch(() => {});
      }
    }

    const result = await CallRecording.deleteMany(query);
    return res.json({
      success: true,
      message: `Deleted ${result.deletedCount} call recordings for ${date}`,
      deletedCount: result.deletedCount,
      freedBytes: totalBytes,
      bytesFreed: totalBytes,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete All Call Recordings for a Device (Optionally for a specific phone number)
 */
export const deleteAllCallRecordings = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { phoneNumber } = req.query;

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const query: any = {
      deviceId: { $in: [deviceId, targetDeviceId] },
    };

    if (phoneNumber && String(phoneNumber).trim().length > 0) {
      query.$or = buildPhoneMatchClauses(String(phoneNumber), targetDeviceId);
    }

    const docs = await CallRecording.find(query).select('_id mediaUrl audioUrl fileSizeBytes deviceId');
    let totalBytes = 0;
    if (docs.length > 0) {
      const mediaUrls = docs.map((d: any) => d.mediaUrl || d.audioUrl || '').filter(Boolean);
      if (mediaUrls.length > 0) {
        bulkDeleteMediaFromR2(Array.from(new Set(mediaUrls))).catch((err) =>
          console.warn('[CALL-REC-ALL-DELETE-R2-ERROR]', err?.message)
        );
      }
      totalBytes = docs.reduce((acc, d: any) => acc + (d.fileSizeBytes || 0), 0);
      const parentUserId = await StorageAccountingService.resolveParentUserId(deviceId);
      if (parentUserId && totalBytes > 0) {
        StorageAccountingService.updateStorage(parentUserId, deviceId, 'audio', -Math.abs(totalBytes)).catch(() => {});
      }
    }

    const result = await CallRecording.deleteMany(query);
    return res.json({
      success: true,
      message: `Deleted ${result.deletedCount} call recordings`,
      deletedCount: result.deletedCount,
      freedBytes: totalBytes,
      bytesFreed: totalBytes,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

const IGNORED_SYSTEM_PACKAGES = new Set([
  'com.childprotect.childapp',
  'com.parentprotect.childapp',
  'com.android.launcher',
  'com.sec.android.app.launcher',
  'com.miui.home',
  'com.oppo.launcher',
  'com.bbk.launcher2',
  'com.vivo.launcher',
  'com.huawei.android.launcher',
  'com.google.android.apps.nexuslauncher',
  'com.android.systemui',
  'com.google.android.permissioncontroller',
  'com.android.permissioncontroller',
  'com.google.android.packageinstaller',
  'com.android.packageinstaller',
  'com.google.android.photopicker',
  'com.android.server.telecom',
  'com.android.incallui',
  'com.android.phone',
  'com.oplus.stdsp',
  'com.oplus.wirelesssettings',
  'com.oplus.battery',
  'com.oplus.safecenter',
  'com.oplus.games',
  'com.oplus.appplatform',
  'com.coloros.assistantscreen',
  'com.coloros.smartslider',
  'com.coloros.safecenter',
  'com.oppo.quicksearchbox',
  'com.heytap.pictorial',
  'com.heytap.habit.analysis',
  'com.heytap.cloud',
  'com.heytap.mcs',
  'com.heytap.openid',
  'com.heytap.usercenter',
]);

export function isIgnoredSystemPackage(pkg: string): boolean {
  if (!pkg) return true;
  const lower = pkg.toLowerCase().trim();

  // Child app itself
  if (lower === 'com.childprotect.childapp' || lower === 'com.parentprotect.childapp') return true;

  if (IGNORED_SYSTEM_PACKAGES.has(lower)) return true;
  if (
    lower.includes('launcher') ||
    lower.includes('quicksearchbox') ||
    lower.includes('systemui') ||
    lower.includes('assistantscreen') ||
    lower.includes('photopicker') ||
    lower.includes('pictorial') ||
    lower.includes('lockscreen') ||
    lower.includes('magazine') ||
    lower.includes('server.telecom') ||
    lower.includes('incallui') ||
    lower.includes('wirelesssettings') ||
    lower.includes('permissioncontroller') ||
    lower.includes('packageinstaller') ||
    lower.includes('securitycenter') ||
    lower.includes('securityadd') ||
    lower.includes('guardprovider') ||
    lower.includes('cleanmaster') ||
    lower === 'com.google.android.gms' ||
    lower === 'com.google.android.gsf' ||
    lower.endsWith('.launcher') ||
    lower.endsWith('.home')
  ) {
    return true;
  }
  if (
    lower.startsWith('com.android.internal') ||
    lower.startsWith('com.google.android.overlay') ||
    lower.startsWith('com.android.providers.') ||
    lower.startsWith('com.google.android.providers.')
  ) {
    return true;
  }
  return false;
}

/**
 * Fetch App Usage & Screen Time (supports date, 90-day range startDate/endDate, and packageName)
 */
export const getAppUsage = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, startDate, endDate, packageName, limit = 1000 } = req.query;

    const parsedLimit = Number(limit);
    const safeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.floor(parsedLimit), 5000) : 1000;

    const query: any = { deviceId };

    if (typeof packageName === 'string' && packageName.trim().length > 0) {
      query.packageName = packageName.trim();
    }

    if (typeof date === 'string' && date.trim().length > 0) {
      query.date = date.trim();
    } else if (
      (typeof startDate === 'string' && startDate.trim().length > 0) ||
      (typeof endDate === 'string' && endDate.trim().length > 0)
    ) {
      query.date = {};
      if (typeof startDate === 'string' && startDate.trim().length > 0) query.date.$gte = startDate.trim();
      if (typeof endDate === 'string' && endDate.trim().length > 0) query.date.$lte = endDate.trim();
    }

    const rawItems = await AppUsage.find(query)
      .sort({ date: -1, usageDurationSeconds: -1 })
      .limit(safeLimit);

    // Deduplicate by packageName (for single date) or (packageName + date) for date ranges
    const dedupMap = new Map<string, any>();
    for (const item of rawItems) {
      if (isIgnoredSystemPackage(item.packageName)) continue;
      const key = date ? item.packageName : `${item.packageName}___${item.date}`;
      const existing = dedupMap.get(key);
      if (!existing) {
        dedupMap.set(key, item);
      } else {
        // Keep the record with the higher duration, or prefer non-raw appName
        const itemDur = item.usageDurationSeconds || 0;
        const existDur = existing.usageDurationSeconds || 0;
        if (itemDur > existDur || (itemDur === existDur && item.appName !== item.packageName && existing.appName === existing.packageName)) {
          dedupMap.set(key, item);
        }
      }
    }

    let items: any[] = Array.from(dedupMap.values());
    items = items.filter((item) => (item.usageDurationSeconds || 0) > 0);
    items.sort((a, b) => (b.usageDurationSeconds || 0) - (a.usageDurationSeconds || 0));

    const totalScreenTimeSeconds = items.reduce((acc, curr) => acc + (curr.usageDurationSeconds || 0), 0);

    items = items.map((item) => {
      const obj = item.toObject ? item.toObject() : { ...item };
      delete obj.appIcon;
      obj.appIconUrl = buildAppIconUrl(req, obj.packageName);
      return obj;
    });

    // Check device details & installed apps
    const dev = await Device.findOne({ deviceId }).select('isSyncingPastUsage pastUsageSynced lastUsageSyncTime installedApps');
    const filteredInstalled = (dev?.installedApps || [])
      .filter((a: any) => a && a.packageName && !isIgnoredSystemPackage(a.packageName))
      .map((a: any) => {
        const base: any = {
          packageName: a.packageName,
          appName: a.appName?.trim() || a.packageName,
          appIconUrl: buildAppIconUrl(req, a.packageName),
          category: a.category || 'General',
          isSystemApp: a.isSystemApp ?? false,
        };
        if (packageName && a.packageName === packageName) {
          base.versionName = a.versionName;
          base.versionCode = a.versionCode;
          base.permissions = a.permissions || [];
          base.grantedPermissions = a.grantedPermissions || [];
          base.targetSdkVersion = a.targetSdkVersion;
          base.minSdkVersion = a.minSdkVersion;
          base.installerPackage = a.installerPackage;
          base.firstInstallTime = a.firstInstallTime;
          base.lastUpdateTime = a.lastUpdateTime;
          base.apkSizeBytes = a.apkSizeBytes;
          base.apkDownloadSizeBytes = a.apkDownloadSizeBytes;
          base.isInstalled = a.isInstalled ?? true;
          base.uninstalledAt = a.uninstalledAt;
        }
        return base;
      })
      .sort((a: any, b: any) => {
        const nameA = (a.appName?.trim() || a.packageName || '').toLowerCase();
        const nameB = (b.appName?.trim() || b.packageName || '').toLowerCase();
        return nameA.localeCompare(nameB, undefined, { sensitivity: 'base' });
      });

    return res.json({
      success: true,
      totalScreenTimeSeconds,
      items,
      allInstalledApps: filteredInstalled,
      isSyncingPastUsage: dev?.isSyncingPastUsage ?? false,
      pastUsageSynced: dev?.pastUsageSynced ?? false,
      lastUsageSyncTime: dev?.lastUsageSyncTime,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch granular App Open/Close Sessions and Hourly Breakdown for an app on a selected date
 */
export const getAppSessions = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName, date } = req.query;

    if (!packageName) {
      return res.status(400).json({ success: false, message: 'packageName is required' });
    }

    const targetDate = (date && String(date).trim()) ? String(date).trim() : getISTDateString();

    if (isIgnoredSystemPackage(packageName as string)) {
      return res.json({
        success: true,
        sessions: [],
        hourlyTrend: new Array(24).fill(0).map((_, hour) => ({ hour, durationSeconds: 0 })),
        totalDurationSeconds: 0,
        date: targetDate,
        packageName,
      });
    }

    const rawSessions = await AppSession.find({
      deviceId,
      packageName,
      date: targetDate,
    })
      .sort({ startTime: 1 })
      .limit(1000);

    // Filter out transient normal launches (<= 5s) that coincide with a limit/blocked attempt at the same timestamp
    const attemptSessions = rawSessions.filter(
      (s: any) => s.sessionType === 'limit_exceeded_attempt' || s.sessionType === 'blocked_attempt'
    );

    const dedupedRawSessions = rawSessions.filter((sess: any) => {
      const sType = sess.sessionType || 'normal';
      if (sType !== 'normal') return true;

      const sStart = new Date(sess.startTime).getTime();
      const sEnd = new Date(sess.endTime).getTime();
      const sDur = sess.durationSeconds || Math.round((sEnd - sStart) / 1000);

      // Only suppress short transient launches killed by the blocker
      if (sDur > 5) return true;

      const isDupe = attemptSessions.some((att: any) => {
        const aStart = new Date(att.startTime).getTime();
        const aEnd = new Date(att.endTime).getTime();
        const startDiff = Math.abs(sStart - aStart);
        const endDiff = Math.abs(sEnd - aEnd);
        const overlaps = sStart <= aEnd + 3000 && sEnd >= aStart - 3000;
        return startDiff <= 5000 || endDiff <= 5000 || overlaps;
      });

      return !isDupe;
    });

    // Consolidate overlapping sessions only (gap <= 0 seconds) to preserve exact session boundaries
    const mergedSessions: any[] = [];
    for (const sess of dedupedRawSessions) {
      const obj = sess.toObject ? sess.toObject() : { ...sess };
      if (!obj.sessionType) {
        obj.sessionType = 'normal';
      }

      if (mergedSessions.length === 0) {
        mergedSessions.push(obj);
      } else {
        const last = mergedSessions[mergedSessions.length - 1];
        const lastEnd = new Date(last.endTime).getTime();
        const curStart = new Date(obj.startTime).getTime();
        const curEnd = new Date(obj.endTime).getTime();
        const gapSec = (curStart - lastEnd) / 1000;

        // Merge only overlapping foreground session ranges (gapSec <= 0)
        if (
          (last.sessionType === 'normal' || !last.sessionType) &&
          obj.sessionType === 'normal' &&
          gapSec <= 0
        ) {
          const newEnd = Math.max(lastEnd, curEnd);
          last.endTime = new Date(newEnd);
          last.durationSeconds = Math.max(0, Math.round((newEnd - new Date(last.startTime).getTime()) / 1000));
        } else {
          mergedSessions.push(obj);
        }
      }
    }

    // Compute hourly trend (24 hours: 0 to 23) for the selected date (normal sessions only)
    const hourlySeconds = new Array(24).fill(0);

    for (const sess of mergedSessions) {
      if (sess.sessionType && sess.sessionType !== 'normal') continue; // Do not count attempts in duration chart

      const start = new Date(sess.startTime);
      const end = new Date(sess.endTime);
      if (isNaN(start.getTime()) || isNaN(end.getTime()) || start.getTime() >= end.getTime()) continue;

      let curr = new Date(start.getTime());
      while (curr.getTime() < end.getTime()) {
        const istCurr = toIST(curr);
        const currH = istCurr.getUTCHours(); // Server-independent IST hour (0..23)

        const nextIstBoundary = new Date(istCurr);
        nextIstBoundary.setUTCMinutes(60, 0, 0);
        const nextTimeAbsolute = nextIstBoundary.getTime() - IST_OFFSET_MS;

        const nextTime = Math.min(end.getTime(), nextTimeAbsolute);
        const chunkSec = Math.max(0, Math.round((nextTime - curr.getTime()) / 1000));

        if (currH >= 0 && currH < 24) {
          hourlySeconds[currH] += chunkSec;
        }
        curr = new Date(nextTime);
      }
    }

    const hourlyTrend = hourlySeconds.map((seconds, hour) => ({
      hour,
      durationSeconds: seconds,
    }));

    const totalDurationSeconds = mergedSessions
      .filter((s) => !s.sessionType || s.sessionType === 'normal')
      .reduce((sum, s) => sum + (s.durationSeconds || 0), 0);

    // Return in reverse chronological order (latest session first)
    mergedSessions.sort((a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime());

    const dev = await Device.findOne({ deviceId }).select('lastUsageSyncTime');

    return res.json({
      success: true,
      sessions: mergedSessions,
      hourlyTrend,
      totalDurationSeconds,
      date: targetDate,
      packageName,
      lastUsageSyncTime: dev?.lastUsageSyncTime,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete a single app usage session by ID
 */
export const deleteAppSession = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    await AppSession.deleteMany({ $or: [{ _id: id }, { id }] });
    return res.json({ success: true, message: 'Session deleted' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete app usage history (sessions + daily usage totals) on a device - for one app when
 * packageName is given, otherwise for every app - optionally filtered to a single date.
 */
export const deleteAppUsageForDevice = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName, date } = req.query;

    const query: any = { deviceId };
    if (packageName) query.packageName = packageName as string;

    if (date && typeof date === 'string') {
      const bounds = getDayBounds(date, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.$or = [
          { timestamp: { $gte: bounds.start, $lte: bounds.end } },
          { createdAt: { $gte: bounds.start, $lte: bounds.end } }
        ];
      } else {
        query.date = date;
      }

      await Device.findOneAndUpdate(
        { deviceId },
        {
          $addToSet: { clearedAppUsageDates: date },
          $set: { lastAppUsageClearedAt: new Date() }
        }
      );
    }

    const [sessionResult, usageResult] = await Promise.all([
      AppSession.deleteMany(query),
      AppUsage.deleteMany(query),
    ]);

    const freedBytes = ((sessionResult.deletedCount || 0) + (usageResult.deletedCount || 0)) * 250;
    return res.json({
      success: true,
      deletedSessions: sessionResult.deletedCount,
      deletedUsageRecords: usageResult.deletedCount,
      freedBytes,
      bytesFreed: freedBytes,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch configured App Limits for a device
 */
export const getAppLimits = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const limits = await AppLimit.find({ deviceId }).sort({ createdAt: -1 });
    return res.json({ success: true, limits });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Save or update an App Limit
 */
export const saveAppLimit = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const {
      packageName,
      appName,
      isEnabled,
      limitDurationMinutes,
      scheduleType,
      selectedDays,
      selectedDate,
      notifyOnLimitReached,
      showDialogToChild,
    } = req.body;

    if (!packageName) {
      return res.status(400).json({ success: false, message: 'packageName is required' });
    }

    const limit = await AppLimit.findOneAndUpdate(
      { deviceId, packageName },
      {
        $set: {
          appName: appName || packageName,
          isEnabled: isEnabled ?? true,
          limitDurationMinutes: Number(limitDurationMinutes) || 240,
          scheduleType: scheduleType || 'all_days',
          selectedDays: Array.isArray(selectedDays) ? selectedDays : [],
          selectedDate: selectedDate || undefined,
          notifyOnLimitReached: notifyOnLimitReached ?? true,
          showDialogToChild: showDialogToChild ?? true,
        },
      },
      { new: true, upsert: true }
    );

    // Fetch all active limits for this device to push to child
    const allLimits = await AppLimit.find({ deviceId, isEnabled: true });

    // Notify child device via Socket.IO
    getSignalingIo()?.to(deviceId).emit('remote-command', {
      command: 'UPDATE_RULES',
      deviceId,
      appLimits: allLimits,
    });

    // Notify child device via FCM if token available
    const device = await Device.findOne({ deviceId });
    if (device?.fcmToken) {
      await sendFcmDataCommand(device.fcmToken, 'UPDATE_RULES', {
        action: 'UPDATE_APP_LIMITS',
      }, device.deviceId);
    }

    await cacheService.del(cacheService.keys.appLimits(deviceId));

    return res.json({ success: true, message: 'App limit saved successfully.', limit });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete an App Limit
 */
export const deleteAppLimit = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId, packageName } = req.params;

    await AppLimit.findOneAndDelete({ deviceId, packageName });

    // Fetch remaining active limits to push to child
    const allLimits = await AppLimit.find({ deviceId, isEnabled: true });

    // Notify child device via Socket.IO
    getSignalingIo()?.to(deviceId).emit('remote-command', {
      command: 'UPDATE_RULES',
      deviceId,
      appLimits: allLimits,
    });

    // Notify child device via FCM if token available
    const device = await Device.findOne({ deviceId });
    if (device?.fcmToken) {
      await sendFcmDataCommand(device.fcmToken, 'UPDATE_RULES', {
        action: 'UPDATE_APP_LIMITS',
      }, device.deviceId);
    }

    await cacheService.del(cacheService.keys.appLimits(deviceId));

    return res.json({ success: true, message: 'App limit deleted successfully.' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

const buildPhoneNumberMatchOr = (phoneNumber: string, targetDeviceId: string) =>
  buildPhoneMatchClauses(phoneNumber, targetDeviceId);

/**
 * Delete Call Logs for a specific date (Parent App / Database only)
 * Optionally scoped to a specific phoneNumber when deleting from per-contact history.
 */
export const deleteSelectedDayCallLogs = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, phoneNumber } = req.query;

    if (!date) {
      return res.status(400).json({ success: false, message: 'date query param (YYYY-MM-DD) is required' });
    }

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
    if (!bounds) {
      return res.status(400).json({ success: false, message: 'Invalid date format' });
    }

    const query: any = {
      deviceId: { $in: [deviceId, targetDeviceId] },
      timestamp: { $gte: bounds.start, $lte: bounds.end },
    };

    const hasPhoneFilter = typeof phoneNumber === 'string' && phoneNumber.trim().length > 0;
    if (hasPhoneFilter) {
      query.$or = buildPhoneNumberMatchOr(phoneNumber as string, targetDeviceId);
    }

    const result = await CallLog.deleteMany(query);

    if (!hasPhoneFilter) {
      const clearCutoffMs = Date.now();
      await Device.updateMany(
        { deviceId: { $in: [deviceId, targetDeviceId] } },
        {
          $set: { [`clearedCallLogDateCutoffs.${date as string}`]: clearCutoffMs },
          $pull: { clearedCallLogDates: date as string },
        }
      );
    }

    const freedBytes = (result.deletedCount || 0) * 250;
    return res.json({
      success: true,
      message: hasPhoneFilter
        ? `Deleted ${result.deletedCount} call logs for contact on ${date}`
        : `Deleted ${result.deletedCount} call logs for ${date}`,
      deletedCount: result.deletedCount,
      freedBytes,
      bytesFreed: freedBytes,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete All Call Logs for a device (Parent App / Database only)
 * Optionally scoped to a specific phoneNumber when deleting from per-contact history.
 */
export const deleteAllCallLogs = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { phoneNumber } = req.query;

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const query: any = {
      deviceId: { $in: [deviceId, targetDeviceId] },
    };

    const hasPhoneFilter = typeof phoneNumber === 'string' && phoneNumber.trim().length > 0;
    if (hasPhoneFilter) {
      query.$or = buildPhoneNumberMatchOr(phoneNumber as string, targetDeviceId);
    }

    const result = await CallLog.deleteMany(query);

    if (!hasPhoneFilter) {
      const clearTime = new Date();
      await Device.updateOne(
        { deviceId: { $in: [deviceId, targetDeviceId] } },
        { $set: { lastCallHistoryClearedAt: clearTime, clearedCallLogDates: [], clearedCallLogDateCutoffs: {} } }
      );

      const io = getSignalingIo();
      if (io) {
        io.to(targetDeviceId).emit('call-history-cleared', { timestamp: clearTime.getTime() });
        if (targetDeviceId !== deviceId) {
          io.to(deviceId).emit('call-history-cleared', { timestamp: clearTime.getTime() });
        }
      }
    }

    const freedBytes = (result.deletedCount || 0) * 250;
    return res.json({
      success: true,
      message: hasPhoneFilter
        ? `Deleted ${result.deletedCount} call logs for contact`
        : `Deleted all ${result.deletedCount} call logs for device`,
      deletedCount: result.deletedCount,
      freedBytes,
      bytesFreed: freedBytes,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Trigger child device to force re-sync call logs and contacts
 */
export const triggerDeviceSync = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    // Check if cloud storage is full
    const isBlocked = await checkQuotaBlocked(targetDeviceId);
    if (isBlocked) {
      return res.status(403).json({
        success: false,
        online: false,
        storageFull: true,
        message: 'Cloud storage is 100% full. Sync is disabled until storage is cleaned or upgraded.',
      });
    }

    await Device.updateOne(
      { deviceId: { $in: [deviceId, targetDeviceId] } },
      { $unset: { lastCallHistoryClearedAt: 1, clearedCallLogDates: 1 } }
    );

    // Optional per-feature sync: parent can request ONLY one feature's pending data
    // (e.g. { feature: "wifi" }) so opening the Wi-Fi screen doesn't flush everything.
    // When no feature is given, behaviour is the original full device sync.
    const feature = (req.body && req.body.feature) ? String(req.body.feature) : '';
    const io = getSignalingIo();

    // Is the child's realtime socket currently connected? Good proxy for "reachable now".
    // If the child has no internet / is powered off, it will NOT be in the signaling room,
    // so we must NOT pretend the sync happened (the parent relies on this to avoid showing
    // a fresh "last synced" time when nothing actually synced).
    // Cross-instance presence: correct across all backend servers (Redis adapter). Do NOT use
    // adapter.rooms here — it is local to one instance and breaks under horizontal scaling.
    let childOnline = false;
    if (io) {
      childOnline = await isChildOnline(targetDeviceId, deviceId);
    }
    if (!childOnline) {
      try {
        await Device.updateMany({ $or: [{ deviceId: targetDeviceId }, { deviceId }] }, { $set: { isOnline: false } });
        if (io) {
          io.to(targetDeviceId).emit('device-status-changed', {
            deviceId: targetDeviceId,
            isOnline: false,
          });
          if (deviceId !== targetDeviceId) {
            io.to(deviceId).emit('device-status-changed', {
              deviceId,
              isOnline: false,
            });
          }
        }
      } catch (_) {}
    }

    if (feature) {
      if (io) {
        io.to(targetDeviceId).emit('remote-command', { command: 'SYNC_FEATURE', deviceId: targetDeviceId, feature });
        if (targetDeviceId !== deviceId) {
          io.to(deviceId).emit('remote-command', { command: 'SYNC_FEATURE', deviceId, feature });
        }
      }
      const device = await Device.findOne({ deviceId: { $in: [deviceId, targetDeviceId] } });
      if (device?.fcmToken) {
        await sendFcmDataCommand(device.fcmToken, 'SYNC_FEATURE', { feature, force: 'true' }, device.deviceId).catch((e) => console.error('FCM feature sync error:', e));
      }
      return res.json({ success: true, online: childOnline, delivered: true, message: 'Feature sync signal sent' });
    }

    // ---- Full device sync (legacy / full "Sync Now") ----
    if (io) {
      io.to(targetDeviceId).emit('trigger-sync', { force: true });
      io.to(targetDeviceId).emit('remote-command', { command: 'TRIGGER_SYNC', deviceId: targetDeviceId });
      if (targetDeviceId !== deviceId) {
        io.to(deviceId).emit('trigger-sync', { force: true });
        io.to(deviceId).emit('remote-command', { command: 'TRIGGER_SYNC', deviceId });
      }
    }

    const device = await Device.findOne({ deviceId: { $in: [deviceId, targetDeviceId] } });
    if (device?.fcmToken) {
      await sendFcmDataCommand(device.fcmToken, 'TRIGGER_SYNC', { force: 'true' }, device.deviceId).catch((e) => console.error('FCM sync error:', e));
    }

    return res.json({
      success: true,
      online: childOnline,
      message: 'Sync signal transmitted to child device successfully',
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch configured App Block Rules for a device
 */
export const getAppBlockRules = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const rules = await AppBlockRule.find({ deviceId }).sort({ createdAt: -1 });
    return res.json({ success: true, rules });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Save or update an App Block Rule
 */
export const saveAppBlockRule = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const {
      packageName,
      appName,
      scheduleType,
      selectedDays,
      selectedDate,
      isFullDay,
      scheduleStartTime,
      scheduleEndTime,
      notifyParentOnAccess,
      notifyChildOnBlock,
      isBlocked,
    } = req.body;

    if (!packageName) {
      return res.status(400).json({ success: false, message: 'packageName is required' });
    }

    const validSchedules = ['all_days', 'weekdays', 'weekends', 'once', 'selected_days'];
    const fullDay = isFullDay ?? true;

    const rule = await AppBlockRule.findOneAndUpdate(
      { deviceId, packageName },
      {
        $set: {
          appName: appName || packageName,
          scheduleType: validSchedules.includes(scheduleType) ? scheduleType : 'all_days',
          selectedDays: Array.isArray(selectedDays) ? selectedDays.map(Number) : [],
          selectedDate: selectedDate || undefined,
          isFullDay: fullDay,
          scheduleStartTime: fullDay ? '00:00' : scheduleStartTime || '09:00',
          scheduleEndTime: fullDay ? '23:59' : scheduleEndTime || '17:00',
          notifyParentOnAccess: notifyParentOnAccess ?? true,
          notifyChildOnBlock: notifyChildOnBlock ?? true,
          isBlocked: isBlocked ?? true,
        },
        // Drop fields from the old schema so they can't shadow the new ones
        $unset: { blockType: 1, blockMode: 1, startTime: 1, endTime: 1, notifyParent: 1, notifyChild: 1 },
      },
      { upsert: true, new: true, strict: false }
    );

    // Push updated rules to child device via WebRTC/Socket and FCM
    const allRules = await AppBlockRule.find({ deviceId });
    const io = getSignalingIo();
    if (io) {
      io.to(deviceId).emit('update-rules', {
        type: 'UPDATE_RULES',
        appBlockRules: allRules,
      });
      io.to(deviceId).emit('remote-command', {
        command: 'UPDATE_RULES',
        deviceId,
        appBlockRules: allRules,
      });
    }

    const device = await Device.findOne({ deviceId });
    if (device?.fcmToken) {
      sendFcmDataCommand(device.fcmToken, 'UPDATE_RULES', {
        action: 'UPDATE_APP_BLOCKS',
      }, device.deviceId).catch((err) => console.warn('[FCM] Error pushing app block rule:', err.message));
    }

    await cacheService.del(cacheService.keys.appBlocks(deviceId));

    return res.json({ success: true, rule });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete an App Block Rule
 */
export const deleteAppBlockRule = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName } = req.query;

    if (!packageName) {
      return res.status(400).json({ success: false, message: 'packageName is required' });
    }

    await AppBlockRule.findOneAndDelete({ deviceId, packageName: packageName as string });

    const allRules = await AppBlockRule.find({ deviceId });
    const io = getSignalingIo();
    if (io) {
      io.to(deviceId).emit('update-rules', {
        type: 'UPDATE_RULES',
        appBlockRules: allRules,
      });
      io.to(deviceId).emit('remote-command', {
        command: 'UPDATE_RULES',
        deviceId,
        appBlockRules: allRules,
      });
    }

    const device = await Device.findOne({ deviceId });
    if (device?.fcmToken) {
      sendFcmDataCommand(device.fcmToken, 'UPDATE_RULES', {
        action: 'UPDATE_APP_BLOCKS',
      }, device.deviceId).catch((err) => console.warn('[FCM] Error pushing app block rules deletion:', err.message));
    }

    await cacheService.del(cacheService.keys.appBlocks(deviceId));

    return res.json({ success: true, message: 'Block rule removed successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ====================================================================================
// NOTIFICATION CENTER (all notifications the child device received, grouped by app)
// ====================================================================================

/**
 * One row per app that has ever posted a notification: unread/total counts + last activity,
 * for the Notification Center home screen.
 */
export const getNotificationApps = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;

    const agg = await ChildNotification.aggregate([
      { $match: { deviceId } },
      {
        $group: {
          _id: '$packageName',
          appName: { $last: '$appName' },
          totalCount: { $sum: 1 },
          unreadCount: { $sum: { $cond: [{ $eq: ['$isRead', false] }, 1, 0] } },
          lastNotificationAt: { $max: '$timestamp' },
        },
      },
      { $sort: { lastNotificationAt: -1 } },
    ]);

    const dev = await Device.findOne({ deviceId }).select('lastNotificationSyncTime');

    const apps = agg.map((a) => ({
      packageName: a._id,
      appName: a.appName,
      appIconUrl: buildAppIconUrl(req, a._id),
      totalCount: a.totalCount,
      unreadCount: a.unreadCount,
      lastNotificationAt: a.lastNotificationAt,
    }));

    return res.json({ success: true, apps, lastSyncTime: dev?.lastNotificationSyncTime || null });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch all installed apps on the child device
 */
export const getInstalledApps = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const device = await Device.findOne({ deviceId }).select('installedApps updatedAt lastUsageSyncTime');
    if (!device) {
      return res.status(404).json({ success: false, message: 'Device not found', apps: [] });
    }

    const apps = (device.installedApps || [])
      .filter((a: any) => a && a.packageName && !isIgnoredSystemPackage(a.packageName))
      .map((a: any) => ({
        packageName: a.packageName,
        appName: a.appName?.trim() || a.packageName,
        appIconUrl: buildAppIconUrl(req, a.packageName),
        isSystemApp: a.isSystemApp || false,
        versionName: a.versionName || '',
        versionCode: a.versionCode || null,
        firstInstallTime: a.firstInstallTime || null,
        lastUpdateTime: a.lastUpdateTime || null,
        permissions: a.permissions || [],
        grantedPermissions: a.grantedPermissions || [],
        category: a.category || '',
        targetSdkVersion: a.targetSdkVersion || null,
        minSdkVersion: a.minSdkVersion || null,
        apkSizeBytes: a.apkSizeBytes || null,
        apkDownloadSizeBytes: a.apkDownloadSizeBytes || null,
        isEnabled: a.isEnabled !== false,
        isInstalled: a.isInstalled !== false,
        uninstalledAt: a.uninstalledAt ?? null,
      }))
      .sort((a: any, b: any) => {
      const nameA = (a.appName?.trim() || a.packageName || '').toLowerCase();
      const nameB = (b.appName?.trim() || b.packageName || '').toLowerCase();
      return nameA.localeCompare(nameB, undefined, { sensitivity: 'base' });
    });

    return res.json({ success: true, apps, lastSyncedAt: device.updatedAt || device.lastUsageSyncTime || null });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message, apps: [] });
  }
};

/**
 * Notifications for one app on one day (defaults to today, IST).
 */
export const getNotificationsForApp = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName, date, page = 1, limit = 100, cursor, before } = req.query;

    if (!packageName) {
      return res.status(400).json({ success: false, message: 'packageName is required' });
    }

    const query: any = { deviceId, packageName };
    if (date && String(date).trim() !== '' && String(date).toLowerCase() !== 'all') {
      query.date = String(date).trim();
    }

    const pageRes = await findWithCursorOrPage({
      model: ChildNotification,
      query,
      sortField: 'timestamp',
      cursorRaw: cursor || before,
      pageRaw: page,
      limitRaw: limit,
      maxLimit: 200,
      defaultLimit: 100,
      useReadReplica: false,
    });
    const items = pageRes.docs;

    const decryptedItems = await Promise.all(
      items.map(async (doc: any) => {
        const obj = doc.toObject ? doc.toObject() : { ...doc };
        let imageUrl: string | undefined = undefined;
        if (obj.imageKey) {
          imageUrl = await generatePresignedGetUrl(obj.imageKey, 900);
          delete obj.imageKey;
        }
        return {
          ...obj,
          ...(imageUrl ? { imageUrl } : {}),
          title: decryptText(obj.title, deviceId),
          body: decryptText(obj.body, deviceId),
          subText: decryptText(obj.subText, deviceId),
          bigText: decryptText(obj.bigText, deviceId),
          summaryText: decryptText(obj.summaryText, deviceId),
          infoText: decryptText(obj.infoText, deviceId),
          messages: Array.isArray(obj.messages) ? obj.messages.map((m: string) => decryptText(m, deviceId)) : [],
        };
      })
    );

    return res.json({
      success: true,
      notifications: decryptedItems,
      date: query.date || 'all',
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Full detail of one notification. Marks it read the first time it's opened.
 */
export const getNotificationDetail = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId, id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid notification id' });
    }

    const doc = await ChildNotification.findOneAndUpdate(
      { _id: id, deviceId },
      { $set: { isRead: true } },
      { new: true }
    );

    if (!doc) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }

    const obj = doc.toObject ? doc.toObject() : { ...doc };
    let imageUrl: string | undefined = undefined;
    if (obj.imageKey) {
      imageUrl = await generatePresignedGetUrl(obj.imageKey, 900);
      delete obj.imageKey;
    }
    const decryptedDoc = {
      ...obj,
      ...(imageUrl ? { imageUrl } : {}),
      title: decryptText(obj.title, deviceId),
      body: decryptText(obj.body, deviceId),
      subText: decryptText(obj.subText, deviceId),
      bigText: decryptText(obj.bigText, deviceId),
      summaryText: decryptText(obj.summaryText, deviceId),
      infoText: decryptText(obj.infoText, deviceId),
      messages: Array.isArray(obj.messages) ? obj.messages.map((m: string) => decryptText(m, deviceId)) : [],
    };

    return res.json({ success: true, notification: decryptedDoc });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const deleteNotification = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId, id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid notification id' });
    }
    const deleted = await ChildNotification.findOneAndDelete({ _id: id, deviceId });
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Notification not found' });
    }
    if ((deleted as any).imageKey) {
      bulkDeleteMediaFromR2([(deleted as any).imageKey]).catch(() => {});
    }
    return res.json({ success: true, message: 'Notification deleted successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const deleteNotificationsBatch = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const rawIds: any[] = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 500) : [];
    const validIds = rawIds.map((x) => String(x).trim()).filter((x) => mongoose.isValidObjectId(x));
    if (validIds.length === 0) {
      return res.status(400).json({ success: false, message: 'ids[] is required' });
    }
    const filter = { deviceId, _id: { $in: validIds } };
    const withImg = await ChildNotification.find({
      ...filter,
      imageKey: { $exists: true, $nin: [null, ''] },
    }).select('imageKey imageFileSizeBytes').lean();
    const imgKeys = withImg.map((d: any) => d.imageKey).filter(Boolean);
    const imgBytes = withImg.reduce((acc: number, d: any) => acc + ((d as any).imageFileSizeBytes || 0), 0);
    if (imgKeys.length > 0) {
      bulkDeleteMediaFromR2(imgKeys).catch(() => {});
    }
    const result = await ChildNotification.deleteMany(filter);
    const freedBytes = (result.deletedCount || 0) * 400 + imgBytes;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const deleteNotificationsForDay = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName, date } = req.query;
    if (!packageName || !date) {
      return res.status(400).json({ success: false, message: 'packageName and date are required' });
    }
    const filter = { deviceId, packageName, date };
    const withImg = await ChildNotification.find({
      ...filter,
      imageKey: { $exists: true, $nin: [null, ''] },
    }).select('imageKey imageFileSizeBytes').lean();
    const imgKeys = withImg.map((d: any) => d.imageKey).filter(Boolean);
    const imgBytes = withImg.reduce((acc: number, d: any) => acc + ((d as any).imageFileSizeBytes || 0), 0);
    if (imgKeys.length > 0) {
      bulkDeleteMediaFromR2(imgKeys).catch(() => {});
    }
    const result = await ChildNotification.deleteMany(filter);
    const freedBytes = (result.deletedCount || 0) * 400 + imgBytes;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const deleteAllNotificationsForApp = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName } = req.query;
    // With packageName: that one app's notifications. Without: every notification on the device.
    const query: any = { deviceId };
    if (packageName) query.packageName = packageName as string;
    const withImg = await ChildNotification.find({
      ...query,
      imageKey: { $exists: true, $nin: [null, ''] },
    }).select('imageKey imageFileSizeBytes').lean();
    const imgKeys = withImg.map((d: any) => d.imageKey).filter(Boolean);
    const imgBytes = withImg.reduce((acc: number, d: any) => acc + ((d as any).imageFileSizeBytes || 0), 0);
    if (imgKeys.length > 0) {
      bulkDeleteMediaFromR2(imgKeys).catch(() => {});
    }
    const result = await ChildNotification.deleteMany(query);
    const freedBytes = (result.deletedCount || 0) * 400 + imgBytes;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Marks notifications read. With `packageName`, scopes to that one app (all its dates);
 * without it, marks every unread notification for the device across all apps.
 */
export const markAllNotificationsRead = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName } = req.query;

    const filter: any = { deviceId, isRead: false };
    if (packageName) filter.packageName = packageName;

    const result = await ChildNotification.updateMany(filter, { $set: { isRead: true } });
    return res.json({ success: true, modifiedCount: result.modifiedCount });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch Location History with Date Filter for Parent App
 */
export const getLocationHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, page = 1, limit = 100, cursor, before } = req.query;

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const dev = await Device.findById(deviceId);
      if (dev && dev.deviceId) {
        targetDeviceId = dev.deviceId;
      }
    }

    const query: any = {
      $or: [
        { deviceId },
        { deviceId: targetDeviceId },
      ],
    };

    if (date) {
      const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.$and = [
          { $or: [{ deviceId }, { deviceId: targetDeviceId }] },
          { timestamp: { $gte: bounds.start, $lte: bounds.end } },
        ];
        delete query.$or;
      }
    }

    const pageRes = await findWithCursorOrPage({
      model: LocationLog,
      query,
      sortField: 'timestamp',
      cursorRaw: cursor || before,
      pageRaw: page,
      limitRaw: limit,
      maxLimit: 300,
      defaultLimit: 100,
      useReadReplica: false,
    });
    const logs = pageRes.docs;

    const decryptedLogs = logs.map((log) => {
      const obj = log.toObject();
      const keyDevId = obj.deviceId || targetDeviceId;
      const decLat = decryptText(String(obj.latitude), keyDevId);
      const decLng = decryptText(String(obj.longitude), keyDevId);
      obj.latitude = parseFloat(decLat) || 0;
      obj.longitude = parseFloat(decLng) || 0;
      obj.locationName = decryptText(obj.locationName, keyDevId);
      obj.locationAddress = decryptText(obj.locationAddress, keyDevId);
      return obj;
    });

    const dev = await Device.findOne({ $or: [{ deviceId }, { deviceId: targetDeviceId }] }).select('lastLocationSyncTime lastLocation isOnline batteryLevel lastSeenAt');

    let decryptedLastLoc: any = null;
    if (dev?.lastLocation) {
      const ll = { ...dev.lastLocation };
      const decLat = decryptText(String(ll.latitude), targetDeviceId);
      const decLng = decryptText(String(ll.longitude), targetDeviceId);
      ll.latitude = parseFloat(decLat) || 0;
      ll.longitude = parseFloat(decLng) || 0;
      ll.address = decryptText(ll.address, targetDeviceId);
      decryptedLastLoc = ll;
    }

    let movingCount = 0;
    for (let i = 0; i < decryptedLogs.length; i++) {
      if (decryptedLogs[i].isMoving) movingCount++;
    }

    return res.json({
      success: true,
      data: decryptedLogs,
      items: decryptedLogs,
      totalCount: decryptedLogs.length,
      lastSyncTime: dev?.lastLocationSyncTime,
      lastLocation: decryptedLastLoc,
      isOnline: isDeviceFresh(dev), lastSeen: dev?.lastSeenAt,
      batteryLevel: dev?.batteryLevel || 100,
      summary: {
        movingCount,
        totalPoints: decryptedLogs.length,
      },
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get Child Live Location State
 */
export const getLiveLocation = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;

    let targetDeviceId = deviceId;
    if (mongoose.isValidObjectId(deviceId)) {
      const resolved = await Device.findById(deviceId).select('deviceId');
      if (resolved?.deviceId) {
        targetDeviceId = resolved.deviceId;
      }
    }

    const dev = await Device.findOne({ $or: [{ deviceId }, { deviceId: targetDeviceId }] }).select('lastLocation lastLocationSyncTime isOnline batteryLevel deviceName lastSeenAt');
    const latestLog = await LocationLog.findOne({ $or: [{ deviceId }, { deviceId: targetDeviceId }] }).sort({ timestamp: -1 });

    let liveData: any = null;
    if (dev?.lastLocation) {
      const ll = { ...dev.lastLocation };
      const decLat = decryptText(String(ll.latitude), targetDeviceId);
      const decLng = decryptText(String(ll.longitude), targetDeviceId);
      ll.latitude = parseFloat(decLat) || 0;
      ll.longitude = parseFloat(decLng) || 0;
      ll.address = decryptText(ll.address, targetDeviceId);
      liveData = ll;
    } else if (latestLog) {
      const keyDevId = latestLog.deviceId || targetDeviceId;
      const decLat = decryptText(String(latestLog.latitude), keyDevId);
      const decLng = decryptText(String(latestLog.longitude), keyDevId);
      liveData = {
        latitude: parseFloat(decLat) || 0,
        longitude: parseFloat(decLng) || 0,
        altitude: latestLog.altitude,
        speed: latestLog.speed,
        heading: latestLog.heading,
        accuracy: latestLog.accuracy,
        address: decryptText(latestLog.locationAddress || latestLog.locationName, keyDevId),
        activityType: latestLog.activityType,
        isMoving: latestLog.isMoving,
        updatedAt: latestLog.timestamp,
      };
    }

    return res.json({
      success: true,
      liveLocation: liveData,
      isOnline: isDeviceFresh(dev), lastSeen: dev?.lastSeenAt,
      batteryLevel: dev?.batteryLevel || 100,
      lastSyncTime: dev?.lastLocationSyncTime,
      deviceName: dev?.deviceName || 'Child Device',
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete Location History for a specific date
 */
export const deleteLocationHistoryForDay = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date } = req.query;

    if (!date || typeof date !== 'string') {
      return res.status(400).json({ success: false, message: 'date query parameter is required' });
    }

    const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
    const dateFilter: any = bounds
      ? {
          $or: [
            { timestamp: { $gte: bounds.start, $lte: bounds.end } },
            { createdAt: { $gte: bounds.start, $lte: bounds.end } },
          ],
        }
      : { date: date as string };

    await Device.findOneAndUpdate(
      { deviceId },
      {
        $addToSet: { clearedLocationDates: date as string },
        $set: { lastLocationClearedAt: new Date() }
      }
    );

    const result = await LocationLog.deleteMany({ deviceId, ...dateFilter });
    const freedBytes = (result.deletedCount || 0) * 200;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete All Location History for a device
 */
export const deleteAllLocationHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const result = await LocationLog.deleteMany({ deviceId });
    const freedBytes = (result.deletedCount || 0) * 200;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete a single Location log item by ID
 */
export const deleteLocationLogItem = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    await LocationLog.deleteMany({ $or: [{ _id: id }, { id }] });
    return res.json({ success: true, message: 'Location log entry deleted' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Get Driving History & Detected Trips for Parent App
 */
export const getDrivingHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, page = 1, limit = 50, cursor, before } = req.query;

    const query: any = { deviceId };
    if (date) {
      query.date = date as string;
    }

    const [dev, pageRes] = await Promise.all([
      Device.findOne({ deviceId }).select('lastLocationSyncTime isOnline batteryLevel lastSeenAt'),
      findWithCursorOrPage({
        model: DrivingTrip,
        query,
        sortField: 'startTime',
        cursorRaw: cursor || before,
        pageRaw: page,
        limitRaw: limit,
        maxLimit: 200,
        defaultLimit: 50,
        useReadReplica: false,
        lean: true,
      }),
    ]);
    const dbTrips = pageRes.docs;

    const filteredTrips = (dbTrips || []).filter((dt) => (dt.distanceKm >= 0.05 || dt.durationSeconds >= 30));

    const calculateDistanceMeters = (lat1: number, lon1: number, lat2: number, lon2: number): number => {
      if (!lat1 || !lon1 || !lat2 || !lon2) return 0;
      const R = 6371000;
      const dLat = ((lat2 - lat1) * Math.PI) / 180;
      const dLon = ((lon2 - lon1) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos((lat1 * Math.PI) / 180) *
          Math.cos((lat2 * Math.PI) / 180) *
          Math.sin(dLon / 2) *
          Math.sin(dLon / 2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      return R * c;
    };

    const finalTrips = filteredTrips.map((dt) => {
      const rawMode = String(dt.activityMode || '').toUpperCase();
      const mode = (rawMode === 'RUNNING' || rawMode === 'WALKING' || (dt.avgSpeedKmH || 0) <= 15) ? 'WALKING' : 'DRIVING';

      const startLat = parseFloat(decryptText(String(dt.startLat || 0), deviceId)) || 0;
      const startLng = parseFloat(decryptText(String(dt.startLng || 0), deviceId)) || 0;
      const endLat = parseFloat(decryptText(String(dt.endLat || 0), deviceId)) || 0;
      const endLng = parseFloat(decryptText(String(dt.endLng || 0), deviceId)) || 0;
      const startAddress = decryptText(dt.startAddress, deviceId);
      const endAddress = decryptText(dt.endAddress, deviceId);

      // Filter out redundant/bogus stops that sit right at Departure (< 100m) or Destination (< 100m)
      const rawStops = Array.isArray(dt.stops) ? dt.stops : [];
      const cleanStops = rawStops.map((s: any) => {
        const sLat = parseFloat(decryptText(String(s?.latitude || 0), deviceId)) || 0;
        const sLng = parseFloat(decryptText(String(s?.longitude || 0), deviceId)) || 0;
        const sAddr = decryptText(s?.address, deviceId);
        return {
          ...s,
          latitude: sLat,
          longitude: sLng,
          address: sAddr,
        };
      }).filter((s: any) => {
        if (!s.latitude || !s.longitude) return false;
        if (startLat && startLng) {
          const distFromStart = calculateDistanceMeters(s.latitude, s.longitude, startLat, startLng);
          if (distFromStart <= 150) return false;
        }
        if (endLat && endLng) {
          const distFromEnd = calculateDistanceMeters(s.latitude, s.longitude, endLat, endLng);
          if (distFromEnd <= 150) return false;
        }
        return true;
      });

      const cleanRoute = (Array.isArray(dt.routePoints) ? dt.routePoints : []).map((p: any) => ({
        ...p,
        latitude: parseFloat(decryptText(String(p?.latitude || 0), deviceId)) || 0,
        longitude: parseFloat(decryptText(String(p?.longitude || 0), deviceId)) || 0,
        address: decryptText(p?.address, deviceId),
      }));

      return {
        id: dt._id.toString(),
        tripId: dt.tripId,
        status: dt.status,
        activityMode: mode,
        distanceKm: Math.round((dt.distanceKm || 0) * 100.0) / 100.0,
        durationSeconds: dt.durationSeconds,
        durationText: dt.durationText,
        avgSpeedKmH: Math.min(120, dt.avgSpeedKmH || 0),
        maxSpeedKmH: Math.min(120, Math.max(dt.avgSpeedKmH || 0, dt.maxSpeedKmH || 0)),
        startTime: dt.startTime,
        endTime: dt.endTime,
        startAddress,
        endAddress,
        startLat,
        startLng,
        endLat,
        endLng,
        routePoints: cleanRoute,
        stops: cleanStops,
        date: dt.date,
      };
    });

    return res.json({
      success: true,
      trips: finalTrips,
      items: finalTrips,
      totalCount: finalTrips.length,
      lastSyncTime: dev?.lastLocationSyncTime,
      ...buildCursorPaginationMeta(pageRes),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};



/**
 * Delete Driving Trips for a specific day
 */
export const deleteDrivingHistoryForDay = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const date = (req.query.date as string) || (req.body?.date as string);

    if (!date) {
      return res.status(400).json({ success: false, message: 'date query parameter is required' });
    }

    const bounds = getDayBounds(date, resolveTzOffsetMinutes(req));
    const query: any = bounds
      ? {
          deviceId,
          $or: [
            { date },
            { startTime: { $gte: bounds.start, $lte: bounds.end } },
          ],
        }
      : { deviceId, date };

    const result = await DrivingTrip.deleteMany(query);
    const freedBytes = (result.deletedCount || 0) * 500;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete All Driving History for a device
 */
export const deleteAllDrivingHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const result = await DrivingTrip.deleteMany({ deviceId });
    const freedBytes = (result.deletedCount || 0) * 500;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete a single Driving Trip item by ID
 */
export const deleteDrivingTripItem = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    await DrivingTrip.deleteMany({ $or: [{ _id: id }, { tripId: id }] });
    return res.json({ success: true, message: 'Driving trip entry deleted' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ==========================================
// KEYBOARD TRACKER HANDLERS
// ==========================================

/**
 * Fetch list of monitored keywords for a device
 */
export const getMonitoredKeywords = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const device = await Device.findOne({ deviceId });
    const decryptedKeywords = (device?.monitoredKeywords || []).map((k: string) => decryptDeterministic(k, deviceId) || k);
    return res.json({
      success: true,
      keywords: decryptedKeywords,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Add a new monitored keyword
 */
export const addMonitoredKeyword = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const keyword = (req.body.keyword || '').toString().trim();
    if (!keyword) {
      return res.status(400).json({ success: false, message: 'keyword is required' });
    }

    const encKeyword = encryptDeterministic(keyword, deviceId);
    const existingDevice = await Device.findOne({ deviceId });
    if (existingDevice && existingDevice.monitoredKeywords && existingDevice.monitoredKeywords.length >= 50) {
      if (!existingDevice.monitoredKeywords.includes(encKeyword) && !existingDevice.monitoredKeywords.includes(keyword)) {
        return res.status(400).json({
          success: false,
          message: 'Maximum limit of 50 monitored keywords reached for this device',
          keywords: (existingDevice.monitoredKeywords || []).map((k: string) => decryptDeterministic(k, deviceId) || k),
        });
      }
    }

    const device = await Device.findOneAndUpdate(
      { deviceId },
      { $addToSet: { monitoredKeywords: encKeyword } },
      { new: true }
    );

    const updatedKeywords = (device?.monitoredKeywords || []).map((k: string) => decryptDeterministic(k, deviceId) || k);

    await cacheService.del([
      cacheService.keys.deviceInfo(deviceId),
      cacheService.keys.deviceRules(deviceId),
    ]).catch(() => {});

    // Socket.io push to child app (plaintext array so child can match keystrokes)
    const io = getSignalingIo();
    if (io) {
      io.to(deviceId).emit('update-monitored-keywords', { keywords: updatedKeywords });
    }
    if (device?.fcmToken) {
      try {
        const rawFcmToken = decryptText(device.fcmToken, deviceId);
        sendFcmDataCommand(rawFcmToken, 'UPDATE_KEYWORDS', {
          keywords: JSON.stringify(updatedKeywords),
        }).catch(() => {});
      } catch (_) {}
    }

    return res.json({
      success: true,
      message: `Keyword "${keyword}" added successfully`,
      keywords: updatedKeywords,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete a monitored keyword
 */
export const deleteMonitoredKeyword = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const keyword = (req.body.keyword || req.query.keyword || '').toString().trim();
    if (!keyword) {
      return res.status(400).json({ success: false, message: 'keyword is required' });
    }

    const encKeyword = encryptDeterministic(keyword, deviceId);
    const device = await Device.findOneAndUpdate(
      { deviceId },
      { $pull: { monitoredKeywords: { $in: [keyword, encKeyword] } as any } },
      { new: true }
    );

    const updatedKeywords = (device?.monitoredKeywords || []).map((k: string) => decryptDeterministic(k, deviceId) || k);

    await cacheService.del([
      cacheService.keys.deviceInfo(deviceId),
      cacheService.keys.deviceRules(deviceId),
    ]).catch(() => {});

    const io = getSignalingIo();
    if (io) {
      io.to(deviceId).emit('update-monitored-keywords', { keywords: updatedKeywords });
    }
    if (device?.fcmToken) {
      try {
        const rawFcmToken = decryptText(device.fcmToken, deviceId);
        sendFcmDataCommand(rawFcmToken, 'UPDATE_KEYWORDS', {
          keywords: JSON.stringify(updatedKeywords),
        }).catch(() => {});
      } catch (_) {}
    }

    return res.json({
      success: true,
      message: `Keyword "${keyword}" deleted successfully`,
      keywords: updatedKeywords,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch Keyboard History logs with optional date filter (YYYY-MM-DD)
 */
export const getKeyboardHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date, page = 1, limit = 100, cursor, before } = req.query;

    const query: any = { deviceId };

    if (date) {
      const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
      if (bounds) {
        query.timestamp = { $gte: bounds.start, $lte: bounds.end };
      }
    }

    const [pageRes, dev] = await Promise.all([
      findWithCursorOrPage({
        model: KeyboardLog,
        query,
        sortField: 'timestamp',
        cursorRaw: cursor || before,
        pageRaw: page,
        limitRaw: limit,
        maxLimit: 200,
        defaultLimit: 100,
        useReadReplica: false,
      }),
      Device.findOne({ deviceId }).select('lastKeyboardSyncTime isOnline batteryLevel lastSeenAt'),
    ]);
    const logs = pageRes.docs;

    const formattedLogs = await Promise.all(
      logs.map(async (doc) => {
        const obj = doc.toObject ? doc.toObject() : doc;
        if (obj.screenshotKey) {
          obj.screenshotUrl = await generatePresignedGetUrl(obj.screenshotKey, 900);
        } else if (obj.screenshotUrl) {
          obj.screenshotUrl = await generatePresignedGetUrl(obj.screenshotUrl, 900);
        }
        obj.capturedText = decryptText(obj.capturedText, deviceId);
        obj.matchedKeyword = decryptDeterministic(obj.matchedKeyword, deviceId);
        return obj;
      })
    );

    return res.json({
      success: true,
      data: formattedLogs,
      logs: formattedLogs,
      items: formattedLogs,
      ...buildCursorPaginationMeta(pageRes),
      lastSyncTime: dev?.lastKeyboardSyncTime,
      isOnline: isDeviceFresh(dev), lastSeen: dev?.lastSeenAt,
      batteryLevel: dev?.batteryLevel ?? 100,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete Keyboard History for a specific day
 */
export const deleteKeyboardHistoryForDay = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { date } = req.query;

    if (!date || typeof date !== 'string') {
      return res.status(400).json({ success: false, message: 'date query parameter is required' });
    }

    const bounds = getDayBounds(date as string, resolveTzOffsetMinutes(req));
    const dateFilter: any = bounds
      ? {
          $or: [
            { timestamp: { $gte: bounds.start, $lte: bounds.end } },
            { createdAt: { $gte: bounds.start, $lte: bounds.end } },
          ],
        }
      : { date: date as string };

    await Device.findOneAndUpdate(
      { deviceId },
      {
        $addToSet: { clearedKeyboardDates: date as string },
        $set: { lastKeyboardClearedAt: new Date() }
      }
    );

    // Collect R2 screenshot keys before deleting so keyword-tracker images aren't orphaned.
    const kbDocs = await KeyboardLog.find({ deviceId, ...dateFilter, screenshotUrl: { $exists: true, $nin: [null, ''] } }).select('_id screenshotUrl fileSizeBytes');
    const result = await KeyboardLog.deleteMany({ deviceId, ...dateFilter });
    const kbUrls = kbDocs.map((d: any) => d.screenshotUrl).filter(Boolean);
    const freedBytes = kbDocs.reduce((acc: number, d: any) => acc + (d.fileSizeBytes || 0), 0) + (result.deletedCount || 0) * 250;
    if (kbUrls.length > 0) {
      bulkDeleteMediaFromR2(Array.from(new Set(kbUrls))).catch((err) => console.warn('[KEYBOARD-DELETE-R2-ERROR]', err?.message));
    }
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete All Keyboard History for a device
 */
export const deleteAllKeyboardHistory = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    // Collect R2 screenshot keys before deleting so keyword-tracker images aren't orphaned.
    const kbDocs = await KeyboardLog.find({ deviceId, screenshotUrl: { $exists: true, $nin: [null, ''] } }).select('_id screenshotUrl fileSizeBytes');
    const result = await KeyboardLog.deleteMany({ deviceId });
    const kbUrls = kbDocs.map((d: any) => d.screenshotUrl).filter(Boolean);
    const freedBytes = kbDocs.reduce((acc: number, d: any) => acc + (d.fileSizeBytes || 0), 0) + (result.deletedCount || 0) * 250;
    if (kbUrls.length > 0) {
      bulkDeleteMediaFromR2(Array.from(new Set(kbUrls))).catch((err) => console.warn('[KEYBOARD-DELETE-ALL-R2-ERROR]', err?.message));
    }
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Delete a single Keyboard Log entry by ID
 */
export const deleteKeyboardLogItem = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const deleted = await KeyboardLog.findByIdAndDelete(id);
    const delUrl = deleted ? (deleted as any).screenshotUrl : null;
    const freedBytes = deleted ? ((deleted as any).fileSizeBytes || 0) : 0;
    if (delUrl) {
      bulkDeleteMediaFromR2([delUrl]).catch((err) => console.warn('[KEYBOARD-ITEM-DELETE-R2-ERROR]', err?.message));
    }
    return res.json({ success: true, message: 'Keyboard log entry deleted', freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /parent/device/:deviceId/chat-threads?packageName=&date=
 * Fetch conversation threads grouped by contact with last message preview
 */
export const getChatThreads = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName, date } = req.query;

    const parentUserId = req.user?.userId || (await StorageAccountingService.resolveParentUserId(deviceId));
    if (parentUserId) {
      const sub = await Subscription.findOne({ parentUserId }).lean();
      if (sub && sub.planSnapshot && sub.planSnapshot.isAllowSocialAppChatHistory === false) {
        return res.json({
          success: true,
          threads: [],
          total: 0,
          featureLocked: true,
          message: 'Social app chat history is not permitted by active plan',
        });
      }
    }

    const matchQuery: any = { deviceId };
    if (packageName) {
      matchQuery.packageName = packageName as string;
    }
    if (date && typeof date === 'string') {
      const bounds = getDayBounds(date, resolveTzOffsetMinutes(req));
      if (bounds) {
        matchQuery.timestamp = { $gte: bounds.start, $lte: bounds.end };
      }
    }

    const { page, limit } = req.query;
    const limitNum = Math.min(300, Math.max(1, parseInt(String(limit || '300'), 10) || 300));
    const pageNum = Math.max(1, parseInt(String(page || '1'), 10) || 1);
    const skipNum = (pageNum - 1) * limitNum;

    const rawThreads = await ChatMessage.aggregate([
      { $match: matchQuery },
      { $sort: { timestamp: -1, orderIndex: -1 } },
      {
        $group: {
          _id: '$contactId',
          contactId: { $first: '$contactId' },
          contactName: { $first: '$contactName' },
          contactNumber: { $first: '$contactNumber' },
          packageName: { $first: '$packageName' },
          lastMessage: { $first: '$text' },
          lastType: { $first: '$type' },
          lastDirection: { $first: '$direction' },
          lastTimestamp: { $first: '$timestamp' },
          messageCount: { $sum: 1 },
        },
      },
      { $sort: { lastTimestamp: -1 } },
      ...(skipNum > 0 ? [{ $skip: skipNum }] : []),
      { $limit: limitNum + 1 },
    ]);

    const hasMore = rawThreads.length > limitNum;
    const threads = hasMore ? rawThreads.slice(0, limitNum) : rawThreads;

    const decryptedThreads = threads.map((t: any) => ({
      ...t,
      contactName: decryptText(t.contactName, deviceId),
      contactNumber: decryptDeterministic(t.contactNumber, deviceId),
      lastMessage: decryptText(t.lastMessage, deviceId),
    }));

    const device = await Device.findOne({ deviceId }).select('lastChatSyncTime');

    return res.json({
      success: true,
      threads: decryptedThreads,
      page: pageNum,
      limit: limitNum,
      hasMore,
      lastSyncTime: device?.lastChatSyncTime || null,
    });
  } catch (error: any) {
    console.error('[GET-CHAT-THREADS] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /parent/device/:deviceId/chat-messages?packageName=&contactId=&before=&limit=
 * Paginated chat messages for a specific contact thread
 */
export const getChatMessages = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName, contactId, before, limit = 50 } = req.query;

    const parentUserId = req.user?.userId || (await StorageAccountingService.resolveParentUserId(deviceId));
    if (parentUserId) {
      const sub = await Subscription.findOne({ parentUserId }).lean();
      if (sub && sub.planSnapshot && sub.planSnapshot.isAllowSocialAppChatHistory === false) {
        return res.json({
          success: true,
          messages: [],
          total: 0,
          hasMore: false,
          featureLocked: true,
          message: 'Social app chat history is not permitted by active plan',
        });
      }
    }

    if (!contactId) {
      return res.status(400).json({ success: false, message: 'contactId is required' });
    }

    const query: any = {
      deviceId,
      contactId: contactId as string,
    };

    if (packageName) {
      query.packageName = packageName as string;
    }

    if (before) {
      query.timestamp = { $lt: new Date(before as string) };
    }

    const pageLimit = Math.min(Math.max(1, Number(limit) || 50), 100);

    const messages = await ChatMessage.find(query)
      .sort({ timestamp: -1, orderIndex: -1 })
      .limit(pageLimit)
      .lean();

    // Defense-in-depth: For Instagram, filter out any duplicate message text (length > 6)
    // within this thread to ensure the parent app view is always 100% deduplicated.
    let cleanMessages = messages;
    if (packageName === 'com.instagram.android') {
      const seen = new Set<string>();
      cleanMessages = messages.filter((m: any) => {
        const txt = (m.text || '').trim().toLowerCase();
        if (txt.length > 6) {
          const k = `${m.direction}|${m.type}|${txt}`;
          if (seen.has(k)) return false;
          seen.add(k);
        }
        return true;
      });
    }

    const decryptedMessages = cleanMessages.reverse().map((m: any) => ({
      ...m,
      text: decryptText(m.text, deviceId),
      contactName: decryptText(m.contactName, deviceId),
      contactNumber: decryptDeterministic(m.contactNumber, deviceId),
    }));

    return res.json({
      success: true,
      messages: decryptedMessages,
      hasMore: messages.length === pageLimit,
    });
  } catch (error: any) {
    console.error('[GET-CHAT-MESSAGES] Error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * DELETE /parent/device/:deviceId/chat-threads/:contactId?packageName=
 * Delete all messages for a specific contact thread
 */
export const deleteChatThread = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId, contactId } = req.params;
    const { packageName } = req.query;

    const query: any = { deviceId, contactId };
    if (packageName) query.packageName = packageName as string;

    const result = await ChatMessage.deleteMany(query);
    const freedBytes = (result.deletedCount || 0) * 300;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * DELETE /parent/device/:deviceId/chat-messages/day?packageName=&date=
 * Delete messages for a specific date
 */
export const deleteChatMessagesForDay = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName, date } = req.query;

    if (!date || typeof date !== 'string') {
      return res.status(400).json({ success: false, message: 'date query parameter is required (YYYY-MM-DD)' });
    }

    const bounds = getDayBounds(date, resolveTzOffsetMinutes(req));
    if (!bounds) {
      return res.status(400).json({ success: false, message: 'Invalid date format' });
    }

    const query: any = {
      deviceId,
      timestamp: { $gte: bounds.start, $lte: bounds.end },
    };
    if (packageName) query.packageName = packageName as string;

    const result = await ChatMessage.deleteMany(query);
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    const parentId = parentUserId || (await StorageAccountingService.resolveParentUserId(deviceId));
    if (parentId && result.deletedCount > 0) {
      await StorageAccountingService.updateStorage(parentId, deviceId, 'chat', -(result.deletedCount * 300));
    }
    const freedBytes = (result.deletedCount || 0) * 300;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * DELETE /parent/device/:deviceId/chat-messages/all?packageName=
 * Delete all chat messages for a device/package
 */
export const deleteAllChatMessages = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    const { packageName } = req.query;

    const query: any = { deviceId };
    if (packageName) query.packageName = packageName as string;

    const result = await ChatMessage.deleteMany(query);
    const parentUserId = (req as any).user?.userId || (req as any).user?.id || (req as any).user?._id;
    const parentId = parentUserId || (await StorageAccountingService.resolveParentUserId(deviceId));
    if (parentId && result.deletedCount > 0) {
      await StorageAccountingService.updateStorage(parentId, deviceId, 'chat', -(result.deletedCount * 300));
    }
    const freedBytes = (result.deletedCount || 0) * 300;
    return res.json({ success: true, deletedCount: result.deletedCount, freedBytes, bytesFreed: freedBytes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /parent/device/:deviceId/chat-storage
 * Returns per-packageName breakdown of stored chat messages, counts & bytes
 */
export const getChatStorageBreakdown = async (req: AuthRequest, res: Response) => {
  try {
    const { deviceId } = req.params;
    if (!deviceId) return res.status(400).json({ success: false, message: 'deviceId is required' });

    const appMeta: Record<string, { label: string; icon: string }> = {
      'com.whatsapp': { label: 'WhatsApp', icon: 'whatsapp' },
      'com.instagram.android': { label: 'Instagram', icon: 'instagram' },
      'com.snapchat.android': { label: 'Snapchat', icon: 'snapchat' },
      'com.facebook.orca': { label: 'Messenger', icon: 'facebook' },
      'com.facebook.katana': { label: 'Facebook', icon: 'facebook' },
    };

    const agg = await ChatMessage.aggregate([
      { $match: { deviceId } },
      {
        $group: {
          _id: '$packageName',
          count: { $sum: 1 },
          lastMessageAt: { $max: '$timestamp' },
        },
      },
      { $sort: { count: -1 } },
    ]);

    const categories: any[] = [];
    const seenPackages = new Set<string>();

    for (const item of agg) {
      const pkg = item._id || 'unknown';
      seenPackages.add(pkg);
      const meta = appMeta[pkg] || { label: pkg, icon: 'chat' };
      const bytes = item.count * 300;
      categories.push({
        packageName: pkg,
        label: meta.label,
        appName: meta.label,
        count: item.count,
        bytes,
        icon: meta.icon,
        lastMessageAt: item.lastMessageAt,
      });
    }

    const defaultApps = ['com.whatsapp', 'com.instagram.android', 'com.snapchat.android', 'com.facebook.orca'];
    for (const pkg of defaultApps) {
      if (!seenPackages.has(pkg)) {
        const meta = appMeta[pkg];
        categories.push({
          packageName: pkg,
          label: meta.label,
          appName: meta.label,
          count: 0,
          bytes: 0,
          icon: meta.icon,
          lastMessageAt: null,
        });
      }
    }

    const totalBytes = categories.reduce((sum, c) => sum + c.bytes, 0);
    const totalCount = categories.reduce((sum, c) => sum + c.count, 0);

    return res.json({
      success: true,
      deviceId,
      categories,
      apps: categories,
      totalBytes,
      totalCount,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Fetch and stream cached app icon by packageName with 24-hour client/CDN cache
 */
export const getAppIcon = async (req: any, res: Response) => {
  try {
    const { packageName } = req.params;
    if (
      !packageName ||
      typeof packageName !== 'string' ||
      packageName.length > 200 ||
      !/^[a-zA-Z0-9._-]+$/.test(packageName)
    ) {
      return res.status(400).send('Invalid package name');
    }
    const cached = await AppIconCache.findOne({ packageName }).lean();
    if (!cached || !cached.iconData) {
      return res.status(404).send('Icon not found');
    }

    const cleanB64 = String(cached.iconData).replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').trim();
    const buf = Buffer.from(cleanB64, 'base64');
    if (!buf || buf.length === 0) {
      return res.status(404).send('Icon not found');
    }

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    return res.send(buf);
  } catch (err: any) {
    return res.status(500).send('Internal server error');
  }
};





