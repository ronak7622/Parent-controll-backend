import mongoose from 'mongoose';
import { StorageUsage, IStorageUsage } from '../models/StorageUsage';
import { Device } from '../models/Device';
import { DEFAULT_TZ_OFFSET_MINUTES, getDayBounds } from '../utils/date.utils';
import { Recording } from '../models/Recording';
import { MediaCapture } from '../models/MediaCapture';
import { CallRecording } from '../models/CallRecording';
import { Subscription } from '../models/Subscription';
import { User } from '../models/User';
import { cacheService } from './cache.service';

import { BrowserHistory } from '../models/BrowserHistory';
import { YouTubeHistory } from '../models/YouTubeHistory';
import { YouTubeSession } from '../models/YouTubeSession';
import { CallLog } from '../models/CallLog';
import { AppUsage } from '../models/AppUsage';
import { AppSession } from '../models/AppSession';
import { Contact } from '../models/Contact';
import { ChildNotification } from '../models/ChildNotification';
import { LocationLog } from '../models/LocationLog';
import { DrivingTrip } from '../models/DrivingTrip';
import { KeyboardLog } from '../models/KeyboardLog';
import { WifiLog } from '../models/wifi-log.model';
import { InternetLog } from '../models/internet-log.model';
import { ChildMessage } from '../models/ChildMessage';
import { ChatMessage } from '../models/ChatMessage';
import { bulkDeleteMediaFromR2 } from './r2.service';

export class StorageAccountingService {
  private static CACHE_PREFIX = 'storage:usage:';
  private static CACHE_TTL_SEC = 15; // 15 seconds cache for real-time multi-box responsiveness
  private static MAX_MEMORY_CACHE_ENTRIES = 5000;
  private static inMemoryCache = new Map<string, { data: any; expiresAt: number }>();

  private static setMemoryCache(key: string, data: any, now: number): void {
    if (this.inMemoryCache.has(key)) {
      this.inMemoryCache.delete(key);
    } else if (this.inMemoryCache.size >= this.MAX_MEMORY_CACHE_ENTRIES) {
      const oldestKey = this.inMemoryCache.keys().next().value;
      if (oldestKey) this.inMemoryCache.delete(oldestKey);
    }
    this.inMemoryCache.set(key, { data, expiresAt: now + 3000 });
  }

  /**
   * Helper to resolve parentUserId for a given deviceId or parentUserId
   */
  static async resolveParentUserId(deviceIdOrParentUserId: string): Promise<string | null> {
    if (!deviceIdOrParentUserId) return null;
    try {
      const orConditions: any[] = [{ deviceId: deviceIdOrParentUserId }];
      if (mongoose.isValidObjectId(deviceIdOrParentUserId)) {
        orConditions.push({ _id: deviceIdOrParentUserId });
      }
      const device = await Device.findOne({ $or: orConditions }).select('parentUserId');
      if (device && device.parentUserId) {
        return device.parentUserId.toString();
      }
      return deviceIdOrParentUserId; // Assume it's parentUserId if not found as device
    } catch {
      return deviceIdOrParentUserId;
    }
  }

  /**
   * Recalculates storage usage directly from actual MongoDB documents across all parent devices
   */
  static async recalculateStorage(parentUserId: string): Promise<any> {
    if (!parentUserId) return null;

    const parentAccountExists = mongoose.isValidObjectId(parentUserId)
      ? await User.exists({ _id: parentUserId })
      : await User.exists({ $or: [{ firebaseUid: parentUserId }, { email: parentUserId }] });
    if (!parentAccountExists) {
      await StorageUsage.deleteMany({ parentUserId }).catch(() => {});
      this.invalidateCache(parentUserId).catch(() => {});
      return null;
    }

    const devices = await Device.find({ parentUserId, isPaired: true }).select('deviceId deviceName deviceModel');
    const deviceMap = new Map<string, string>();
    for (const d of devices) {
      deviceMap.set(d.deviceId, d.deviceName || d.deviceModel || 'Child Device');
    }
    const deviceIds = devices.map((d) => d.deviceId);

    let parentTotalVideo = 0;
    let parentTotalAudio = 0;
    let parentTotalPhoto = 0;
    let parentTotalText = 0;
    let parentTotalChat = 0;

    const perDeviceMap: Record<string, { videoBytes: number; audioBytes: number; photoBytes: number; textBytes: number; chatBytes: number; totalBytes: number }> = {};

    for (const dId of deviceIds) {
      perDeviceMap[dId] = { videoBytes: 0, audioBytes: 0, photoBytes: 0, textBytes: 0, chatBytes: 0, totalBytes: 0 };
    }

    if (deviceIds.length > 0) {
      // 1. Recordings (video, screen, audio)
      const recordingAgg = await Recording.aggregate([
        { $match: { deviceId: { $in: deviceIds }, status: 'completed' } },
        {
          $group: {
            _id: { deviceId: '$deviceId', recordingType: '$recordingType' },
            totalBytes: { $sum: '$fileSizeBytes' },
          },
        },
      ]);

      for (const item of recordingAgg) {
        const dId = item._id.deviceId;
        const rType = item._id.recordingType;
        const bytes = item.totalBytes || 0;

        if (!perDeviceMap[dId]) {
          perDeviceMap[dId] = { videoBytes: 0, audioBytes: 0, photoBytes: 0, textBytes: 0, chatBytes: 0, totalBytes: 0 };
        }

        if (rType === 'video' || rType === 'screen') {
          perDeviceMap[dId].videoBytes += bytes;
          parentTotalVideo += bytes;
        } else if (rType === 'audio') {
          perDeviceMap[dId].audioBytes += bytes;
          parentTotalAudio += bytes;
        }
      }

      // 2. Call Recordings (audio)
      const callAgg = await CallRecording.aggregate([
        { $match: { deviceId: { $in: deviceIds } } },
        { $group: { _id: '$deviceId', totalBytes: { $sum: '$fileSizeBytes' } } },
      ]);

      for (const item of callAgg) {
        const dId = item._id;
        const bytes = item.totalBytes || 0;
        if (!perDeviceMap[dId]) {
          perDeviceMap[dId] = { videoBytes: 0, audioBytes: 0, photoBytes: 0, textBytes: 0, chatBytes: 0, totalBytes: 0 };
        }
        perDeviceMap[dId].audioBytes += bytes;
        parentTotalAudio += bytes;
      }

      // 3. MediaCaptures (photos / screenshots)
      const PHOTO_CAPTURE_TYPES = ['screenshot', 'front_photo', 'back_photo', 'photo', 'manual_photo'];
      const mediaAgg = await MediaCapture.aggregate([
        { $match: { deviceId: { $in: deviceIds }, type: { $in: PHOTO_CAPTURE_TYPES } } },
        { $group: { _id: '$deviceId', totalBytes: { $sum: '$fileSizeBytes' } } },
      ]);

      for (const item of mediaAgg) {
        const dId = item._id;
        const bytes = item.totalBytes || 0;
        if (!perDeviceMap[dId]) {
          perDeviceMap[dId] = { videoBytes: 0, audioBytes: 0, photoBytes: 0, textBytes: 0, chatBytes: 0, totalBytes: 0 };
        }
        perDeviceMap[dId].photoBytes += bytes;
        parentTotalPhoto += bytes;
      }

      // 3b. Keyboard screenshots, SMS/MMS images, Notification images, and Contact photos stored in R2
      //     Counted under Text History & App Logs (textBytes) alongside their text records.
      const [keyboardImgAgg, msgImgAgg, notifImgAgg, contactImgAgg] = await Promise.all([
        KeyboardLog.aggregate([
          { $match: { deviceId: { $in: deviceIds }, fileSizeBytes: { $gt: 0 } } },
          { $group: { _id: '$deviceId', totalBytes: { $sum: '$fileSizeBytes' } } },
        ]),
        ChildMessage.aggregate([
          { $match: { deviceId: { $in: deviceIds }, $or: [{ imageSizeBytes: { $gt: 0 } }, { contactPhotoSizeBytes: { $gt: 0 } }] } },
          { $group: { _id: '$deviceId', totalBytes: { $sum: { $add: [{ $ifNull: ['$imageSizeBytes', 0] }, { $ifNull: ['$contactPhotoSizeBytes', 0] }] } } } },
        ]),
        ChildNotification.aggregate([
          { $match: { deviceId: { $in: deviceIds }, $or: [{ imageSizeBytes: { $gt: 0 } }, { contactPhotoSizeBytes: { $gt: 0 } }] } },
          { $group: { _id: '$deviceId', totalBytes: { $sum: { $add: [{ $ifNull: ['$imageSizeBytes', 0] }, { $ifNull: ['$contactPhotoSizeBytes', 0] }] } } } },
        ]),
        Contact.aggregate([
          { $match: { deviceId: { $in: deviceIds }, photoSizeBytes: { $gt: 0 } } },
          { $group: { _id: '$deviceId', totalBytes: { $sum: '$photoSizeBytes' } } },
        ]),
      ]);
      const textImgBytesByDevice: Record<string, number> = {};
      for (const agg of [keyboardImgAgg, msgImgAgg, notifImgAgg, contactImgAgg]) {
        for (const item of agg as any[]) {
          const dId = item._id;
          textImgBytesByDevice[dId] = (textImgBytesByDevice[dId] || 0) + (item.totalBytes || 0);
        }
      }

      // 4. Text & Database Logs
      for (const dId of deviceIds) {
        const [
          browserCount,
          internetCount,
          wifiCount,
          ytHistCount,
          ytSessCount,
          appUsageCount,
          appSessCount,
          callCount,
          contactCount,
          smsCount,
          notifCount,
          keylogCount,
          locCount,
          drivingCount,
          chatCount,
        ] = await Promise.all([
          BrowserHistory.countDocuments({ deviceId: dId }),
          InternetLog.countDocuments({ deviceId: dId }),
          WifiLog.countDocuments({ deviceId: dId }),
          YouTubeHistory.countDocuments({ deviceId: dId }),
          YouTubeSession.countDocuments({ deviceId: dId }),
          AppUsage.countDocuments({ deviceId: dId }),
          AppSession.countDocuments({ deviceId: dId }),
          CallLog.countDocuments({ deviceId: dId }),
          Contact.countDocuments({ deviceId: dId }),
          ChildMessage.countDocuments({ deviceId: dId }),
          ChildNotification.countDocuments({ deviceId: dId }),
          KeyboardLog.countDocuments({ deviceId: dId }),
          LocationLog.countDocuments({ deviceId: dId }),
          DrivingTrip.countDocuments({ deviceId: dId }),
          ChatMessage.countDocuments({ deviceId: dId }),
        ]);

        const textSum =
          browserCount * 350 +
          internetCount * 350 +
          wifiCount * 200 +
          (ytHistCount + ytSessCount) * 300 +
          appUsageCount * 250 +
          appSessCount * 250 +
          (callCount + contactCount) * 250 +
          smsCount * 300 +
          notifCount * 400 +
          keylogCount * 250 +
          locCount * 200 +
          drivingCount * 500 +
          (textImgBytesByDevice[dId] || 0);

        const chatSum = chatCount * 300;

        if (!perDeviceMap[dId]) {
          perDeviceMap[dId] = { videoBytes: 0, audioBytes: 0, photoBytes: 0, textBytes: 0, chatBytes: 0, totalBytes: 0 };
        }
        perDeviceMap[dId].textBytes = textSum;
        perDeviceMap[dId].chatBytes = chatSum;
        parentTotalText += textSum;
        parentTotalChat += chatSum;
      }
    }

    const perDeviceList = Object.keys(perDeviceMap).map((dId) => {
      const item = perDeviceMap[dId];
      const sum = item.videoBytes + item.audioBytes + item.photoBytes + item.textBytes + (item.chatBytes || 0);
      return {
        deviceId: dId,
        deviceName: deviceMap.get(dId) || 'Child Device',
        videoBytes: item.videoBytes,
        audioBytes: item.audioBytes,
        photoBytes: item.photoBytes,
        textBytes: item.textBytes,
        chatBytes: item.chatBytes || 0,
        totalBytes: sum,
      };
    });

    const grandTotal = parentTotalVideo + parentTotalAudio + parentTotalPhoto + parentTotalText + parentTotalChat;

    // Never recreate an orphan StorageUsage doc if the parent User has been deleted
    const userExists = mongoose.isValidObjectId(parentUserId)
      ? await User.exists({ _id: parentUserId })
      : null;
    if (!userExists) {
      await StorageUsage.deleteMany({ parentUserId }).catch(() => {});
      await this.invalidateCache(parentUserId);
      return null;
    }

    if (deviceIds.length === 0) {
      await StorageUsage.deleteMany({ parentUserId }).catch(() => {});
      await this.invalidateCache(parentUserId).catch(() => {});
      return null;
    }

    const usageDoc = await StorageUsage.findOneAndUpdate(
      { parentUserId },
      {
        $set: {
          parentUserId,
          totalBytes: grandTotal,
          videoBytes: parentTotalVideo,
          audioBytes: parentTotalAudio,
          photoBytes: parentTotalPhoto,
          textBytes: parentTotalText,
          chatBytes: parentTotalChat,
          perDevice: perDeviceList,
        },
      },
      { upsert: true, new: true }
    ).lean();

    // Check if storage is full and broadcast update
    try {
      const sub = await Subscription.findOne({ parentUserId });
      const allowedBytes = (sub?.planSnapshot?.storageBytes || 10737418240) + (sub?.addonStorageBytes || 0);
      const isStorageFull = grandTotal >= allowedBytes;

      const { getSignalingIo } = require('../signaling/webrtc.signaling');
      const io = getSignalingIo();

      // If storage is full, immediately auto-stop any active recording sessions on child devices and save
      if (isStorageFull && deviceIds.length > 0) {
        const activeRecordings = await Recording.find({
          deviceId: { $in: deviceIds },
          status: { $in: ['in_progress', 'saving'] },
        });

        if (activeRecordings.length > 0) {
          for (const rec of activeRecordings) {
            console.log(`[STORAGE-FULL-AUTO-STOP] Storage is full (${grandTotal}/${allowedBytes} bytes). Auto-stopping active ${rec.recordingType} recording ${rec.sessionId} on device ${rec.deviceId}...`);
            if (io) {
              io.to(rec.deviceId).emit('remote-command', {
                command: 'STOP_RECORDING',
                deviceId: rec.deviceId,
                sessionId: rec.sessionId,
                reason: 'STORAGE_FULL',
              });
              io.to(`user_${parentUserId}`).emit('recording-stopped-storage-full', {
                deviceId: rec.deviceId,
                sessionId: rec.sessionId,
                recordingType: rec.recordingType,
              });
            }
          }
        }
      }

      if (io) {
        const payload = {
          storageUsage: {
            ...usageDoc,
            isFull: isStorageFull,
          },
          isFull: isStorageFull,
          timestamp: Date.now(),
        };
        io.to(`user_${parentUserId}`).emit('storage-updated', payload);
        for (const dId of deviceIds) {
          io.to(dId).emit('storage-updated', payload);
        }
      }
    } catch (e: any) {
      console.warn('[STORAGE-BROADCAST-WARN]', e?.message);
    }

    return usageDoc;
  }

  /**
   * Get detailed text & database log storage breakdown for a single device across all 12 categories
   */
  static async getTextStorageBreakdown(deviceId: string, dateStr?: string, tzOffsetMinutes: number = DEFAULT_TZ_OFFSET_MINUTES) {
    if (!deviceId) return { deviceId, date: dateStr || 'all', categories: [], totalBytes: 0, totalCount: 0 };

    const breakdownCacheKey = `text_breakdown:${deviceId}:${dateStr || 'all'}:${tzOffsetMinutes}`;
    try {
      const cached = await cacheService.get<any>(breakdownCacheKey);
      if (cached) return cached;
    } catch {}

    const filter = () => {
      const f: any = { deviceId };
      if (dateStr && dateStr !== 'all' && dateStr.trim() !== '') {
        const bounds = getDayBounds(dateStr, tzOffsetMinutes);
        if (bounds) {
          f.$or = [
            { createdAt: { $gte: bounds.start, $lte: bounds.end } },
            { timestamp: { $gte: bounds.start, $lte: bounds.end } },
            { startTime: { $gte: bounds.start, $lte: bounds.end } },
            { recordedAt: { $gte: bounds.start, $lte: bounds.end } },
          ];
        }
      }
      return f;
    };

    const queryFilter = filter();

    const [
      browserCount,
      internetCount,
      wifiCount,
      ytHistCount,
      ytSessCount,
      appUsageCount,
      appSessCount,
      callCount,
      contactCount,
      smsCount,
      notifCount,
      keylogCount,
      locCount,
      drivingCount,
      keylogImgAgg,
      contactImgAgg,
      smsImgAgg,
      notifImgAgg,
    ] = await Promise.all([
      BrowserHistory.countDocuments(queryFilter),
      InternetLog.countDocuments(queryFilter),
      WifiLog.countDocuments(queryFilter),
      YouTubeHistory.countDocuments(queryFilter),
      YouTubeSession.countDocuments(queryFilter),
      AppUsage.countDocuments(queryFilter),
      AppSession.countDocuments(queryFilter),
      CallLog.countDocuments(queryFilter),
      Contact.countDocuments(queryFilter),
      ChildMessage.countDocuments(queryFilter),
      ChildNotification.countDocuments(queryFilter),
      KeyboardLog.countDocuments(queryFilter),
      LocationLog.countDocuments(queryFilter),
      DrivingTrip.countDocuments(queryFilter),
      // Real R2 bytes of keyword-tracker screenshots for this scope.
      KeyboardLog.aggregate([
        { $match: { ...queryFilter, fileSizeBytes: { $gt: 0 } } },
        { $group: { _id: null, totalBytes: { $sum: '$fileSizeBytes' } } },
      ]),
      // Real R2 bytes of contact photos, SMS/MMS images, and notification images
      Contact.aggregate([
        { $match: { ...queryFilter, photoSizeBytes: { $gt: 0 } } },
        { $group: { _id: null, totalBytes: { $sum: '$photoSizeBytes' } } },
      ]),
      ChildMessage.aggregate([
        { $match: { ...queryFilter, $or: [{ imageSizeBytes: { $gt: 0 } }, { contactPhotoSizeBytes: { $gt: 0 } }] } },
        { $group: { _id: null, totalBytes: { $sum: { $add: [{ $ifNull: ['$imageSizeBytes', 0] }, { $ifNull: ['$contactPhotoSizeBytes', 0] }] } } } },
      ]),
      ChildNotification.aggregate([
        { $match: { ...queryFilter, $or: [{ imageSizeBytes: { $gt: 0 } }, { contactPhotoSizeBytes: { $gt: 0 } }] } },
        { $group: { _id: null, totalBytes: { $sum: { $add: [{ $ifNull: ['$imageSizeBytes', 0] }, { $ifNull: ['$contactPhotoSizeBytes', 0] }] } } } },
      ]),
    ]);

    const keylogImgBytes = (keylogImgAgg as any[])?.[0]?.totalBytes || 0;
    const contactImgBytes = (contactImgAgg as any[])?.[0]?.totalBytes || 0;
    const smsImgBytes = (smsImgAgg as any[])?.[0]?.totalBytes || 0;
    const notifImgBytes = (notifImgAgg as any[])?.[0]?.totalBytes || 0;

    const categories = [
      {
        category: 'browser_history',
        label: 'Browser History',
        count: browserCount,
        bytes: browserCount * 350,
        icon: 'language',
      },
      {
        category: 'internet_history',
        label: 'Internet History',
        count: internetCount,
        bytes: internetCount * 350,
        icon: 'public',
      },
      {
        category: 'wifi_history',
        label: 'Wi-Fi History',
        count: wifiCount,
        bytes: wifiCount * 200,
        icon: 'wifi',
      },
      {
        category: 'youtube_history',
        label: 'YouTube History',
        count: ytHistCount + ytSessCount,
        bytes: (ytHistCount + ytSessCount) * 300,
        icon: 'play_circle',
      },
      {
        category: 'app_usage_history',
        label: 'App Uses History',
        count: appUsageCount,
        bytes: appUsageCount * 250,
        icon: 'apps',
      },
      {
        category: 'app_session_history',
        label: 'App Session History',
        count: appSessCount,
        bytes: appSessCount * 250,
        icon: 'hourglass_empty',
      },
      {
        category: 'call_history',
        label: 'Call History & Contacts',
        count: callCount + contactCount,
        bytes: (callCount + contactCount) * 250 + contactImgBytes,
        icon: 'phone',
      },
      {
        category: 'sms_history',
        label: 'SMS History',
        count: smsCount,
        bytes: smsCount * 300 + smsImgBytes,
        icon: 'sms',
      },
      {
        category: 'notification_history',
        label: 'Notification History',
        count: notifCount,
        bytes: notifCount * 400 + notifImgBytes,
        icon: 'notifications',
      },
      {
        category: 'keyword_tracker_history',
        label: 'Keyword Tracker History',
        count: keylogCount,
        bytes: keylogCount * 250 + keylogImgBytes,
        icon: 'keyboard',
      },
      {
        category: 'location_history',
        label: 'Location History',
        count: locCount,
        bytes: locCount * 200,
        icon: 'location_on',
      },
      {
        category: 'driving_history',
        label: 'Driving Detection History',
        count: drivingCount,
        bytes: drivingCount * 500,
        icon: 'directions_car',
      },
    ];

    const totalBytes = categories.reduce((sum, c) => sum + c.bytes, 0);
    const totalCount = categories.reduce((sum, c) => sum + c.count, 0);

    const result = {
      deviceId,
      date: dateStr || 'all',
      categories,
      totalBytes,
      totalCount,
    };
    try {
      await cacheService.set(breakdownCacheKey, result, 60);
    } catch {}
    return result;
  }

  /**
   * Clear text category data for a specific device and category (or all categories)
   */
  static async clearTextCategoryData(
    deviceId: string,
    category: string,
    dateStr?: string,
    parentUserId?: string,
    tzOffsetMinutes: number = DEFAULT_TZ_OFFSET_MINUTES
  ) {
    if (!deviceId) return false;

    const buildFilter = () => {
      const f: any = { deviceId };
      if (dateStr && dateStr !== 'all' && dateStr.trim() !== '') {
        const bounds = getDayBounds(dateStr, tzOffsetMinutes);
        if (bounds) {
          f.$or = [
            { createdAt: { $gte: bounds.start, $lte: bounds.end } },
            { timestamp: { $gte: bounds.start, $lte: bounds.end } },
            { startTime: { $gte: bounds.start, $lte: bounds.end } },
            { recordedAt: { $gte: bounds.start, $lte: bounds.end } },
          ];
        }
      }
      return f;
    };

    const f = buildFilter();

    const deleteContactR2Images = async () => {
      const docs = await Contact.find({
        ...f,
        $or: [{ photoKey: { $exists: true, $nin: [null, ''] } }, { photoUrl: { $exists: true, $nin: [null, ''] } }],
      }).select('photoKey photoUrl');
      const keys = docs.flatMap((d: any) => [d.photoKey, d.photoUrl]).filter(Boolean);
      if (keys.length > 0) await bulkDeleteMediaFromR2(Array.from(new Set(keys))).catch(() => {});
    };

    const deleteMessageR2Images = async () => {
      const docs = await ChildMessage.find({
        ...f,
        $or: [
          { imageKey: { $exists: true, $nin: [null, ''] } },
          { imageUrl: { $exists: true, $nin: [null, ''] } },
          { contactPhotoKey: { $exists: true, $nin: [null, ''] } },
        ],
      }).select('imageKey imageUrl contactPhotoKey');
      const keys = docs.flatMap((d: any) => [d.imageKey, d.imageUrl, d.contactPhotoKey]).filter(Boolean);
      if (keys.length > 0) await bulkDeleteMediaFromR2(Array.from(new Set(keys))).catch(() => {});
    };

    const deleteNotificationR2Images = async () => {
      const docs = await ChildNotification.find({
        ...f,
        $or: [
          { imageKey: { $exists: true, $nin: [null, ''] } },
          { imageUrl: { $exists: true, $nin: [null, ''] } },
          { contactPhotoKey: { $exists: true, $nin: [null, ''] } },
        ],
      }).select('imageKey imageUrl contactPhotoKey');
      const keys = docs.flatMap((d: any) => [d.imageKey, d.imageUrl, d.contactPhotoKey]).filter(Boolean);
      if (keys.length > 0) await bulkDeleteMediaFromR2(Array.from(new Set(keys))).catch(() => {});
    };

    switch (category) {
      case 'browser_history':
        await BrowserHistory.deleteMany(f);
        break;
      case 'internet_history':
        await InternetLog.deleteMany(f);
        break;
      case 'wifi_history':
        await WifiLog.deleteMany(f);
        break;
      case 'youtube_history':
        await Promise.all([
          YouTubeHistory.deleteMany(f),
          YouTubeSession.deleteMany(f),
        ]);
        break;
      case 'app_usage_history':
        await AppUsage.deleteMany(f);
        break;
      case 'app_session_history':
        await AppSession.deleteMany(f);
        break;
      case 'call_history':
        await deleteContactR2Images();
        await Promise.all([
          CallLog.deleteMany(f),
          Contact.deleteMany(f),
        ]);
        break;
      case 'sms_history':
        await deleteMessageR2Images();
        await ChildMessage.deleteMany(f);
        break;
      case 'notification_history':
        await deleteNotificationR2Images();
        await ChildNotification.deleteMany(f);
        break;
      case 'keyword_tracker_history': {
        const kbDocs = await KeyboardLog.find({ ...f, screenshotUrl: { $exists: true, $nin: [null, ''] } }).select('_id screenshotUrl');
        const kbUrls = kbDocs.map((d: any) => d.screenshotUrl).filter(Boolean);
        if (kbUrls.length > 0) { await bulkDeleteMediaFromR2(Array.from(new Set(kbUrls))).catch(() => {}); }
        await KeyboardLog.deleteMany(f);
        break;
      }
      case 'location_history':
        await LocationLog.deleteMany(f);
        break;
      case 'driving_history':
        await DrivingTrip.deleteMany(f);
        break;
      case 'all':
      case 'all_text':
      default: {
        const kbDocs = await KeyboardLog.find({ ...f, screenshotUrl: { $exists: true, $nin: [null, ''] } }).select('_id screenshotUrl');
        const kbUrls = kbDocs.map((d: any) => d.screenshotUrl).filter(Boolean);
        await Promise.all([
          kbUrls.length > 0 ? bulkDeleteMediaFromR2(Array.from(new Set(kbUrls))).catch(() => {}) : Promise.resolve(),
          deleteContactR2Images(),
          deleteMessageR2Images(),
          deleteNotificationR2Images(),
        ]);
        await Promise.all([
          BrowserHistory.deleteMany(f),
          InternetLog.deleteMany(f),
          WifiLog.deleteMany(f),
          YouTubeHistory.deleteMany(f),
          YouTubeSession.deleteMany(f),
          AppUsage.deleteMany(f),
          AppSession.deleteMany(f),
          CallLog.deleteMany(f),
          Contact.deleteMany(f),
          ChildMessage.deleteMany(f),
          ChildNotification.deleteMany(f),
          KeyboardLog.deleteMany(f),
          LocationLog.deleteMany(f),
          DrivingTrip.deleteMany(f),
        ]);
        break;
      }
    }

    const parentId = parentUserId || (await this.resolveParentUserId(deviceId));
    if (parentId) {
      await this.recalculateStorage(parentId);
    }
    return true;
  }

  /**
   * Invalidate in-memory and Redis storage cache for parent
   */
  static async invalidateCache(parentUserId: string): Promise<void> {
    if (!parentUserId) return;
    try {
      this.inMemoryCache.delete(parentUserId);
      await cacheService.del(`${this.CACHE_PREFIX}${parentUserId}`);
    } catch (_) {}
  }

  /**
   * Reset storage usage accounting to 0 and broadcast realtime update
   */
  static async zeroStorage(parentUserId: string): Promise<void> {
    if (!parentUserId) return;
    try {
      await this.invalidateCache(parentUserId);
      const userExists = mongoose.isValidObjectId(parentUserId)
        ? await User.exists({ _id: parentUserId })
        : null;
      if (!userExists) {
        await StorageUsage.deleteMany({ parentUserId }).catch(() => {});
        return;
      }
      const usageDoc = await StorageUsage.findOneAndUpdate(
        { parentUserId },
        {
          $set: {
            parentUserId,
            totalBytes: 0,
            videoBytes: 0,
            audioBytes: 0,
            photoBytes: 0,
            chatBytes: 0,
            textBytes: 0,
            perDevice: [],
          },
        },
        { upsert: true, new: true }
      ).lean();

      try {
        const { getSignalingIo } = require('../signaling/webrtc.signaling');
        const io = getSignalingIo();
        if (io) {
          const payload = {
            storageUsage: {
              ...usageDoc,
              isFull: false,
            },
            isFull: false,
            timestamp: Date.now(),
          };
          io.to(`user_${parentUserId}`).emit('storage-updated', payload);
        }
      } catch (e: any) {
        console.warn('[STORAGE-ZERO-BROADCAST-WARN]', e?.message);
      }
    } catch (err: any) {
      console.error(`[STORAGE-ZERO-ERROR] Failed to zero storage for ${parentUserId}: ${err?.message}`);
    }
  }

  /**
   * Update storage atomically by byteDelta when a StorageUsage doc exists,
   * avoiding full 15-collection countDocuments recalculations on every ingest/delete at 10M scale.
   */
  static async updateStorage(
    parentUserId: string,
    deviceId: string,
    category: 'video' | 'audio' | 'photo' | 'text' | 'chat',
    byteDelta: number
  ): Promise<void> {
    if (!parentUserId || byteDelta === 0) return;
    try {
      this.inMemoryCache.delete(parentUserId);
      await cacheService.del(`${this.CACHE_PREFIX}${parentUserId}`);

      const catField = `${category}Bytes`;
      // Atomic aggregation-pipeline update prevents read-modify-write races across
      // concurrent multi-box ingests/deletes for the same parent account.
      const updateRes = await StorageUsage.updateOne(
        { parentUserId, 'perDevice.deviceId': deviceId },
        [
          {
            $set: {
              totalBytes: { $max: [0, { $add: [{ $ifNull: ['$totalBytes', 0] }, byteDelta] }] },
              [catField]: { $max: [0, { $add: [{ $ifNull: [`$${catField}`, 0] }, byteDelta] }] },
              perDevice: {
                $map: {
                  input: '$perDevice',
                  as: 'd',
                  in: {
                    $cond: [
                      { $eq: ['$$d.deviceId', deviceId] },
                      {
                        $mergeObjects: [
                          '$$d',
                          {
                            totalBytes: {
                              $max: [0, { $add: [{ $ifNull: ['$$d.totalBytes', 0] }, byteDelta] }],
                            },
                            [catField]: {
                              $max: [0, { $add: [{ $ifNull: [`$$d.${catField}`, 0] }, byteDelta] }],
                            },
                          },
                        ],
                      },
                      '$$d',
                    ],
                  },
                },
              },
            },
          },
        ]
      );

      if (updateRes.matchedCount > 0) {
        return;
      }

      // Fallback to full recalculation only when doc or perDevice entry does not yet exist
      await this.recalculateStorage(parentUserId);
    } catch (err: any) {
      console.error(`[STORAGE-ACCOUNTING-ERROR] Failed to update storage for ${parentUserId}: ${err?.message}`);
    }
  }

  /**
   * Fetch StorageUsage for parent with 3-tier ultra-fast caching:
   * 1. In-memory JS Map (30s) -> 0ms
   * 2. Redis cache (30s) -> <5ms
   * 3. Fresh Mongo StorageUsage doc (<60s) -> <10ms
   * 4. Full DB recalculation fallback
   */
  static async getStorageUsage(parentUserId: string, force: boolean = false): Promise<any | null> {
    if (!parentUserId) return null;

    const now = Date.now();
    const cacheKey = `${this.CACHE_PREFIX}${parentUserId}`;

    if (!force) {
      // Tier 1: Shared Redis cache first so multi-box OVH reads never see stale local L1 data
      const redisHit = await cacheService.get<any>(cacheKey);
      if (redisHit) {
        this.setMemoryCache(parentUserId, redisHit, now);
        return redisHit;
      }

      // Tier 2: Short local in-memory fallback (3s) when Redis misses / unavailable
      const memHit = this.inMemoryCache.get(parentUserId);
      if (memHit && memHit.expiresAt > now) {
        return memHit.data;
      }

      // Tier 3: Fresh Mongo StorageUsage doc (<60s)
      const existingDoc = await StorageUsage.findOne({ parentUserId }).lean();
      if (existingDoc && existingDoc.updatedAt) {
        const docAgeMs = now - new Date(existingDoc.updatedAt).getTime();
        if (docAgeMs < 60000) {
          this.setMemoryCache(parentUserId, existingDoc, now);
          await cacheService.set(cacheKey, existingDoc, this.CACHE_TTL_SEC);
          return existingDoc;
        }
      }
    }

    const usageDoc = await this.recalculateStorage(parentUserId);
    if (usageDoc) {
      this.setMemoryCache(parentUserId, usageDoc, now);
      await cacheService.set(cacheKey, usageDoc, this.CACHE_TTL_SEC);
    }
    return usageDoc;
  }
}
