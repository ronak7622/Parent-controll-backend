import { Router } from 'express';
import { cacheService } from '../services/cache.service';
import { mediaRateLimiter, ingestRateLimiter, pairingAttemptRateLimiter, pairingFallbackRateLimiter, failedOrderRateLimiter, geocodeRateLimiter } from '../middleware/rateLimiter';
import { getPublicReviews, createReview, getPublicFaqs } from '../controllers/public.controller';
import {
  getPublicBlogs,
  getPublicBlogSlugs,
  getPublicBlogBySlug,
  getAdminBlogs,
  createAdminBlog,
  updateAdminBlog,
  deleteAdminBlog,
  blogImageUploadMiddleware,
  uploadAdminBlogImage,
} from '../controllers/blog.controller';
import {
  authenticateFirebase,
  authRateLimiter,
  authFallbackRateLimiter,
  updateUserLanguage,
  updateUserTimezone,
  updateParentFcmToken,
  logout,
  refreshSession,
  validateEmailAddress,
} from '../controllers/auth.controller';
import {
  createRazorpayPayment,
  verifyRazorpayPayment,
  cancelRazorpayPayment,
  failRazorpayPayment,
  checkPendingRazorpayOrders,
  handleRazorpayWebhook,
  verifyGooglePayment,
  recordGooglePendingPurchase,
  recordGoogleFailedPurchase,
  handleGooglePlayWebhook,
} from '../controllers/payment.controller';
import {
  getOptionsConfig,
  getPlans,
  subscribe,
  purchaseAddon,
  activateTrial,
  getSubscriptionStatus,
  activateQueuedPlanNow,
  dismissLifecycleNotice,
  getAutoDeleteConfig,
  updateAutoDeleteConfig,
  getPurchaseHistory,
  deleteAccount,
} from '../controllers/subscription.controller';
import {
  generatePairingCode,
  checkPairingStatus,
  pairDeviceWithCode,
  pairChildDevice,
  completeChildSetup,
  checkSetupStatus,
  getParentDevices,
  getDeviceDetails,
  updateDeviceSettings,
  updateDeviceProtection,
  verifyChildSecretCode,
  sendRemoteCommand,
  disconnectDevice,
  clearAllDeviceData,
  getTextStorageBreakdown,
  clearTextCategoryData,
  getChildAppLimits,
  reportLimitReached,
  getChildAppBlocks,
  reportBlockedAppAttempt,
  reportAppRemoved,
} from '../controllers/device.controller';
import {
  updateHeartbeat,
  ingestBrowserHistory,
  ingestYouTubeHistory,
  ingestYouTubeSession,
  uploadCapturedMedia,
  uploadBatchCapturedMedia,
  getPresignedUploadUrl,
  registerMediaMetadata,
  ingestGeneralLogs,
  ingestCallLogs,
  ingestContacts,
  ingestCallRecording,
  ingestCallRecordingStream,
  getCallRecordingPresignedUrl,
  completeCallRecordingUpload,
  ingestAppSessions,
  updateDeviceSyncStatus,
  ingestInstalledApps,
  ingestNotifications,
  ingestLocationHistory,
  ingestLiveLocation,
  ingestDrivingTrips,
  ingestKeyboardLogs,
  ingestChatMessagesBatch,
} from '../controllers/ingest.controller';
import {
  ingestMessages,
  getConversations,
  getMessagesForConversation,
  getMessageDetail,
  markAllMessagesRead,
  deleteMessage,
  deleteMessagesForDevice,
} from '../controllers/message.controller';
import {
  getBrowserHistory,
  deleteBrowserHistory,
  deleteBrowserHistoryBatch,
  deleteBrowserHistoryForDevice,
  getYouTubeHistory,
  getYouTubeSessions,
  deleteYouTubeSession,
  deleteYouTubeSessionsForDevice,
  deleteYouTubeHistory,
  deleteYouTubeHistoryForDevice,
  getCapturedMedia,
  getScheduleConfig,
  updateScheduleConfig,
  deleteCapturedMedia,
  getContacts,
  deleteContact,
  getCallLogs,
  deleteSelectedDayCallLogs,
  deleteAllCallLogs,
  triggerDeviceSync,
  blockPhoneNumber,
  unblockPhoneNumber,
  blockOutgoingPhoneNumber,
  unblockOutgoingPhoneNumber,
  getBlockedCalls,
  getCallRecordings,
  streamCallRecording,
  getCallRecordingSettings,
  updateCallRecordingSettings,
  getCallRecordingContacts,
  deleteCallRecording,
  deleteCallRecordingsBatch,
  deleteCallRecordingsForDay,
  deleteAllCallRecordings,
  getAppUsage,
  getAppSessions,
  deleteAppSession,
  deleteAppUsageForDevice,
  getAppLimits,
  saveAppLimit,
  deleteAppLimit,
  getAppBlockRules,
  saveAppBlockRule,
  deleteAppBlockRule,
  getNotificationApps,
  getInstalledApps,
  getNotificationsForApp,
  getNotificationDetail,
  deleteNotification,
  deleteNotificationsBatch,
  deleteNotificationsForDay,
  deleteAllNotificationsForApp,
  markAllNotificationsRead,
  getLocationHistory,
  getLiveLocation,
  getDrivingHistory,
  deleteDrivingHistoryForDay,
  deleteAllDrivingHistory,
  deleteDrivingTripItem,
  deleteLocationHistoryForDay,
  deleteAllLocationHistory,
  deleteLocationLogItem,
  getMonitoredKeywords,
  addMonitoredKeyword,
  deleteMonitoredKeyword,
  getKeyboardHistory,
  deleteKeyboardHistoryForDay,
  deleteAllKeyboardHistory,
  deleteKeyboardLogItem,
  getChatThreads,
  getChatMessages,
  deleteChatThread,
  deleteChatMessagesForDay,
  deleteAllChatMessages,
  getChatStorageBreakdown,
  getAppIcon,
} from '../controllers/parent.controller';


import {
  ingestWifiLog,
  ingestWifiLogsBatch,
  getWifiHistory,
  deleteWifiHistoryForDay,
  deleteWifiHistoryAll,
  deleteWifiLogItem,
} from '../controllers/wifi.controller';
import {
  ingestInternetLog,
  ingestInternetLogsBatch,
  getInternetHistory,
  deleteInternetHistoryDay,
  deleteInternetHistoryAll,
  deleteInternetLogItem,
} from '../controllers/internet.controller';
import { authenticateJwt, authenticateDevice, optionalAuthenticateJwt, requireAdmin } from '../middleware/auth';
import { verifyDeviceOwnership, verifyRecordOwnership } from '../middleware/ownership';
import { BrowserHistory } from '../models/BrowserHistory';
import { YouTubeSession } from '../models/YouTubeSession';
import { YouTubeHistory } from '../models/YouTubeHistory';
import { CallRecording } from '../models/CallRecording';
import { AppSession } from '../models/AppSession';
import { ChildMessage } from '../models/ChildMessage';
import { WifiLog } from '../models/wifi-log.model';
import { InternetLog } from '../models/internet-log.model';
import { DrivingTrip } from '../models/DrivingTrip';
import { LocationLog } from '../models/LocationLog';
import { KeyboardLog } from '../models/KeyboardLog';
import { getRemoteConfig, getPermissionCatalog } from '../controllers/config.controller';
import recordingRoutes from './recording.routes';

const router = Router();
router.use('/', recordingRoutes);

// Remote Dynamic Config & optionAPI Route
router.get('/config/remote', getRemoteConfig);
router.get('/config/options', getOptionsConfig);
router.get('/config/permission-catalog', getPermissionCatalog);

// Cached Reverse Geocoding Proxy (prevents direct client calls to public Nominatim at scale)
router.get('/geocode/reverse', authenticateJwt, geocodeRateLimiter, async (req: any, res: any) => {
  try {
    const lat = Number(req.query.lat);
    const lon = Number(req.query.lon ?? req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      return res.status(400).json({ success: false, message: 'Valid lat and lon are required' });
    }
    const cellLat = lat.toFixed(4);
    const cellLon = lon.toFixed(4);
    const cacheKey = `geocode:rev:${cellLat}:${cellLon}`;
    const cached = await cacheService.get<any>(cacheKey);
    if (cached) {
      return res.json({ success: true, cached: true, data: cached });
    }
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${encodeURIComponent(cellLat)}&lon=${encodeURIComponent(cellLon)}&zoom=18&addressdetails=1`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const upstream = await fetch(url, {
      headers: {
        'User-Agent': 'ChildProtectBackend/1.0 (+https://childprotect.info)',
        'Accept-Language': 'en',
      },
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
    if (!upstream.ok) {
      return res.status(upstream.status).json({ success: false, message: 'Geocoding upstream error' });
    }
    const data = await upstream.json();
    await cacheService.set(cacheKey, data, 7 * 24 * 3600).catch(() => {});
    return res.json({ success: true, cached: false, data });
  } catch (err: any) {
    return res.status(502).json({ success: false, message: err?.message || 'Reverse geocode failed' });
  }
});

// Public Reviews, Multi-language FAQs & Blogs
router.get('/reviews', optionalAuthenticateJwt, getPublicReviews);
router.post('/reviews', authenticateJwt, createReview);
router.get('/faqs', getPublicFaqs);
router.get('/blogs', getPublicBlogs);
router.get('/blogs/slugs', getPublicBlogSlugs);
router.get('/blogs/:slug', getPublicBlogBySlug);

// Admin Blog CRUD (Protected by requireAdmin + ADMIN_EMAILS)
router.get('/admin/blogs', requireAdmin, getAdminBlogs);
router.post('/admin/blogs/upload-image', requireAdmin, blogImageUploadMiddleware, uploadAdminBlogImage);
router.post('/admin/blogs', requireAdmin, createAdminBlog);
router.put('/admin/blogs/:id', requireAdmin, updateAdminBlog);
router.delete('/admin/blogs/:id', requireAdmin, deleteAdminBlog);

// Online Payment Routes (Razorpay for Web, Google Play for App)
router.post('/payment/razorpay/create', authenticateJwt, createRazorpayPayment);
router.post('/payment/razorpay/verify', authenticateJwt, verifyRazorpayPayment);
router.post('/payment/razorpay/cancel', authenticateJwt, cancelRazorpayPayment);
router.post('/payment/razorpay/fail', authenticateJwt, failRazorpayPayment);
router.post('/payment/razorpay/check-pending', authenticateJwt, checkPendingRazorpayOrders);
router.post('/payment/razorpay/webhook', handleRazorpayWebhook);
router.post('/payment/google/verify', authenticateJwt, verifyGooglePayment);
router.post('/payment/google/pending', authenticateJwt, failedOrderRateLimiter, recordGooglePendingPurchase);
router.post('/payment/google/failed', authenticateJwt, failedOrderRateLimiter, recordGoogleFailedPurchase);
router.post('/payment/google/webhook', handleGooglePlayWebhook);

// Subscription, Plans, Add-ons & Auto-Delete Routes
router.get('/plans', optionalAuthenticateJwt, getPlans);
router.post('/subscribe', authenticateJwt, subscribe);
router.post('/trial/activate', authenticateJwt, activateTrial);
router.post('/purchase-addon', authenticateJwt, purchaseAddon);
router.get('/subscription/status', authenticateJwt, getSubscriptionStatus);
router.post('/subscription/activate-queued-now', authenticateJwt, activateQueuedPlanNow);
router.post('/subscription/notice-dismiss', authenticateJwt, dismissLifecycleNotice);
router.get('/subscription/history', authenticateJwt, getPurchaseHistory);
router.get('/storage/auto-delete', authenticateJwt, getAutoDeleteConfig);
router.post('/storage/auto-delete', authenticateJwt, updateAutoDeleteConfig);

// Parent Storage & Plan Management Routes
router.get('/parent/storage-status', authenticateJwt, getSubscriptionStatus);
router.post('/parent/purchase-plan', authenticateJwt, subscribe);
router.post('/parent/purchase-addon', authenticateJwt, purchaseAddon);
router.get('/parent/purchase-history', authenticateJwt, getPurchaseHistory);
router.delete('/parent/delete-account', authenticateJwt, deleteAccount);
router.post('/parent/delete-account', authenticateJwt, deleteAccount);
router.post('/parent/auto-delete-settings', authenticateJwt, updateAutoDeleteConfig);


// ===================================
// 1. Auth Routes (Parent App & Web - Unified Firebase Gateway)
// ===================================
router.post('/auth/firebase', authFallbackRateLimiter, authRateLimiter, authenticateFirebase);
router.post('/auth/validate-email', authFallbackRateLimiter, authRateLimiter, validateEmailAddress);
router.post('/auth/refresh', authFallbackRateLimiter, authRateLimiter, refreshSession);
router.post('/auth/logout', authenticateJwt, logout);
router.post('/user/language', authenticateJwt, updateUserLanguage);
router.put('/user/language', authenticateJwt, updateUserLanguage);
router.post('/user/timezone', authenticateJwt, updateUserTimezone);
router.put('/user/timezone', authenticateJwt, updateUserTimezone);
router.post('/user/fcm-token', authenticateJwt, updateParentFcmToken);
router.put('/user/fcm-token', authenticateJwt, updateParentFcmToken);

// ===================================
// 2. Device Pairing & Management Routes
// ===================================
router.post('/device/pair-code', authenticateJwt, generatePairingCode);
router.get('/device/pair-status/:code', optionalAuthenticateJwt, pairingFallbackRateLimiter, pairingAttemptRateLimiter, checkPairingStatus);
router.post('/parent/pair-device', authenticateJwt, pairingFallbackRateLimiter, pairingAttemptRateLimiter, pairDeviceWithCode);
router.post('/device/pair', pairingFallbackRateLimiter, pairingAttemptRateLimiter, pairChildDevice);
router.post('/device/complete-setup', pairingFallbackRateLimiter, pairingAttemptRateLimiter, completeChildSetup);
router.get('/device/setup-status/:code', optionalAuthenticateJwt, pairingFallbackRateLimiter, pairingAttemptRateLimiter, checkSetupStatus);
router.get('/parent/devices', authenticateJwt, getParentDevices);
router.get('/device/list', authenticateJwt, getParentDevices);
router.get('/parent/device/:deviceId', authenticateJwt, verifyDeviceOwnership, getDeviceDetails);
router.put('/device/:deviceId/settings', authenticateJwt, verifyDeviceOwnership, updateDeviceSettings);
router.put('/device/:deviceId/restrictions', authenticateJwt, verifyDeviceOwnership, updateDeviceSettings);
router.put('/parent/device/:deviceId/settings', authenticateJwt, verifyDeviceOwnership, updateDeviceSettings);
router.put('/parent/device/:deviceId/restrictions', authenticateJwt, verifyDeviceOwnership, updateDeviceSettings);
router.post('/parent/device/:deviceId/restrictions', authenticateJwt, verifyDeviceOwnership, updateDeviceSettings);
router.post('/device/:deviceId/settings', authenticateJwt, verifyDeviceOwnership, updateDeviceSettings);
router.post('/device/:deviceId/command', authenticateJwt, verifyDeviceOwnership, sendRemoteCommand);
router.post('/parent/device/:deviceId/command', authenticateJwt, verifyDeviceOwnership, sendRemoteCommand);
router.post('/parent/device/:deviceId/request-screenshot', authenticateJwt, verifyDeviceOwnership, sendRemoteCommand);
router.post('/device/:deviceId/request-screenshot', authenticateJwt, verifyDeviceOwnership, sendRemoteCommand);
router.put('/parent/device/:deviceId/protection', authenticateJwt, verifyDeviceOwnership, updateDeviceProtection);
router.post('/parent/device/:deviceId/protection', authenticateJwt, verifyDeviceOwnership, updateDeviceProtection);
router.post('/device/verify-secret-code', pairingFallbackRateLimiter, pairingAttemptRateLimiter, authenticateDevice, verifyChildSecretCode);
router.post('/parent/device/:deviceId/disconnect', pairingFallbackRateLimiter, pairingAttemptRateLimiter, authenticateJwt, verifyDeviceOwnership, disconnectDevice);
router.post('/parent/device/:deviceId/clear-all-data', authenticateJwt, verifyDeviceOwnership, clearAllDeviceData);
router.delete('/parent/device/:deviceId/clear-all-data', authenticateJwt, verifyDeviceOwnership, clearAllDeviceData);
router.get('/parent/device/:deviceId/text-storage-breakdown', authenticateJwt, verifyDeviceOwnership, getTextStorageBreakdown);
router.post('/parent/device/:deviceId/clear-text-category', authenticateJwt, verifyDeviceOwnership, clearTextCategoryData);
router.post('/device/:deviceId/report-removed', authenticateDevice, reportAppRemoved);
router.post('/device/report-removed', authenticateDevice, reportAppRemoved);
router.post('/device/unpair', pairingFallbackRateLimiter, pairingAttemptRateLimiter, authenticateDevice, disconnectDevice);
router.delete('/device/:deviceId', pairingFallbackRateLimiter, pairingAttemptRateLimiter, authenticateJwt, verifyDeviceOwnership, disconnectDevice);
router.get('/parent/device/:deviceId/schedule-config', authenticateJwt, verifyDeviceOwnership, getScheduleConfig);
router.post('/parent/device/:deviceId/schedule-config', authenticateJwt, verifyDeviceOwnership, updateScheduleConfig);
router.put('/parent/device/:deviceId/schedule-config', authenticateJwt, verifyDeviceOwnership, updateScheduleConfig);
router.get('/device/schedule-config', authenticateDevice, getScheduleConfig);
router.get('/device/:deviceId/schedule-config', authenticateJwt, verifyDeviceOwnership, getScheduleConfig);
router.post('/device/:deviceId/schedule-config', authenticateJwt, verifyDeviceOwnership, updateScheduleConfig);
router.get('/parent/device/:deviceId/installed-apps', authenticateJwt, verifyDeviceOwnership, getInstalledApps);
router.get('/device/:deviceId/installed-apps', authenticateJwt, verifyDeviceOwnership, getInstalledApps);
router.get('/apps/icon/:packageName', getAppIcon);
router.get('/parent/apps/icon/:packageName', getAppIcon);


// ===================================
// 3. Child App Data Ingestion Routes (Device Token Protected)
// ===================================
router.use('/ingest', ingestRateLimiter);
router.post('/device/heartbeat', ingestRateLimiter, authenticateDevice, updateHeartbeat);
router.post('/ingest/heartbeat', authenticateDevice, updateHeartbeat);
router.post('/ingest/browser-history', authenticateDevice, ingestBrowserHistory);
router.post('/ingest/youtube-history', authenticateDevice, ingestYouTubeHistory);
router.post('/ingest/youtube-session', authenticateDevice, ingestYouTubeSession);
router.post('/ingest/media-capture', authenticateDevice, uploadCapturedMedia);
router.post('/ingest/media-captures/batch', authenticateDevice, uploadBatchCapturedMedia);
router.post('/ingest/media-captures/presigned-url', authenticateDevice, getPresignedUploadUrl);
router.post('/ingest/media-captures/metadata', authenticateDevice, registerMediaMetadata);
router.post('/ingest/general-logs', authenticateDevice, ingestGeneralLogs);
router.post('/ingest/call-log', authenticateDevice, ingestCallLogs);
router.post('/ingest/call-logs', authenticateDevice, ingestCallLogs);
router.post('/ingest/app-usage', authenticateDevice, ingestGeneralLogs);
router.post('/ingest/contact', authenticateDevice, ingestContacts);
router.post('/ingest/contacts', authenticateDevice, ingestContacts);
router.post('/ingest/call-recording', authenticateDevice, ingestCallRecording);
router.post('/ingest/call-recording-stream', authenticateDevice, ingestCallRecordingStream);
router.post('/ingest/call-recording/presigned-url', authenticateDevice, getCallRecordingPresignedUrl);
router.post('/ingest/call-recording/complete', authenticateDevice, completeCallRecordingUpload);
router.post('/ingest/app-sessions', authenticateDevice, ingestAppSessions);
router.post('/ingest/installed-apps', authenticateDevice, ingestInstalledApps);
router.post('/ingest/notifications', authenticateDevice, ingestNotifications);
router.post('/ingest/messages', authenticateDevice, ingestMessages);
router.post('/device/sync-status', authenticateDevice, updateDeviceSyncStatus);

// ===================================
// 4. Parent Data Retrieval & Deletion Routes (90+ Days Calendar History)
// ===================================
router.get('/parent/device/:deviceId/browser-history', authenticateJwt, verifyDeviceOwnership, getBrowserHistory);
router.delete('/parent/browser-history/:id', authenticateJwt, verifyRecordOwnership(BrowserHistory), deleteBrowserHistory);
router.post('/parent/browser-history/batch-delete', authenticateJwt, deleteBrowserHistoryBatch);
router.delete('/parent/device/:deviceId/browser-history', authenticateJwt, verifyDeviceOwnership, deleteBrowserHistoryForDevice);
router.get('/parent/device/:deviceId/youtube-history', authenticateJwt, verifyDeviceOwnership, getYouTubeHistory);
router.get('/parent/device/:deviceId/youtube-sessions', authenticateJwt, verifyDeviceOwnership, getYouTubeSessions);
router.delete('/parent/youtube-session/:id', authenticateJwt, verifyRecordOwnership(YouTubeSession), deleteYouTubeSession);
router.delete('/parent/device/:deviceId/youtube-sessions', authenticateJwt, verifyDeviceOwnership, deleteYouTubeSessionsForDevice);
router.delete('/parent/youtube-history/:id', authenticateJwt, verifyRecordOwnership(YouTubeHistory), deleteYouTubeHistory);
router.delete('/parent/device/:deviceId/youtube-history', authenticateJwt, verifyDeviceOwnership, deleteYouTubeHistoryForDevice);
router.get('/parent/device/:deviceId/media-captures', authenticateJwt, verifyDeviceOwnership, mediaRateLimiter, getCapturedMedia);
router.delete('/parent/device/:deviceId/media-captures', authenticateJwt, verifyDeviceOwnership, deleteCapturedMedia);
router.get('/parent/device/:deviceId/screenshot-schedule', authenticateJwt, verifyDeviceOwnership, getScheduleConfig);
router.post('/parent/device/:deviceId/screenshot-schedule', authenticateJwt, verifyDeviceOwnership, updateScheduleConfig);
router.get('/parent/device/:deviceId/contacts', authenticateJwt, verifyDeviceOwnership, getContacts);
router.delete('/parent/device/:deviceId/contacts/:id', authenticateJwt, verifyDeviceOwnership, deleteContact);
router.get('/parent/device/:deviceId/call-logs', authenticateJwt, verifyDeviceOwnership, getCallLogs);
router.delete('/parent/device/:deviceId/call-logs', authenticateJwt, verifyDeviceOwnership, deleteSelectedDayCallLogs);
router.delete('/parent/device/:deviceId/call-logs/all', authenticateJwt, verifyDeviceOwnership, deleteAllCallLogs);
router.post('/parent/device/:deviceId/trigger-sync', authenticateJwt, verifyDeviceOwnership, triggerDeviceSync);
router.post('/parent/device/:deviceId/calls/block', authenticateJwt, verifyDeviceOwnership, blockPhoneNumber);
router.post('/parent/device/:deviceId/calls/unblock', authenticateJwt, verifyDeviceOwnership, unblockPhoneNumber);
router.post('/parent/device/:deviceId/calls/block-outgoing', authenticateJwt, verifyDeviceOwnership, blockOutgoingPhoneNumber);
router.post('/parent/device/:deviceId/calls/unblock-outgoing', authenticateJwt, verifyDeviceOwnership, unblockOutgoingPhoneNumber);
router.get('/parent/device/:deviceId/blocked-calls', authenticateJwt, verifyDeviceOwnership, getBlockedCalls);
router.get('/parent/device/:deviceId/call-recording-settings', authenticateJwt, verifyDeviceOwnership, getCallRecordingSettings);
router.post('/parent/device/:deviceId/call-recording-settings', authenticateJwt, verifyDeviceOwnership, updateCallRecordingSettings);
router.get('/parent/device/:deviceId/call-recording-contacts', authenticateJwt, verifyDeviceOwnership, getCallRecordingContacts);
router.get('/parent/device/:deviceId/call-recordings', authenticateJwt, verifyDeviceOwnership, mediaRateLimiter, getCallRecordings);
router.get('/parent/call-recording/:id/stream', authenticateJwt, mediaRateLimiter, verifyRecordOwnership(CallRecording), streamCallRecording);
router.delete('/parent/call-recording/:id', authenticateJwt, verifyRecordOwnership(CallRecording), deleteCallRecording);
router.post('/parent/device/:deviceId/call-recordings/batch-delete', authenticateJwt, verifyDeviceOwnership, deleteCallRecordingsBatch);
router.delete('/parent/device/:deviceId/call-recordings/day', authenticateJwt, verifyDeviceOwnership, deleteCallRecordingsForDay);
router.delete('/parent/device/:deviceId/call-recordings/all', authenticateJwt, verifyDeviceOwnership, deleteAllCallRecordings);
router.get('/parent/device/:deviceId/app-usage', authenticateJwt, verifyDeviceOwnership, getAppUsage);
router.get('/parent/device/:deviceId/app-sessions', authenticateJwt, verifyDeviceOwnership, getAppSessions);
router.delete('/parent/app-session/:id', authenticateJwt, verifyRecordOwnership(AppSession), deleteAppSession);
router.delete('/parent/device/:deviceId/app-usage', authenticateJwt, verifyDeviceOwnership, deleteAppUsageForDevice);
router.get('/parent/device/:deviceId/app-limits', authenticateJwt, verifyDeviceOwnership, getAppLimits);
router.post('/parent/device/:deviceId/app-limits', authenticateJwt, verifyDeviceOwnership, saveAppLimit);
router.delete('/parent/device/:deviceId/app-limits/:packageName', authenticateJwt, verifyDeviceOwnership, deleteAppLimit);
router.get('/parent/device/:deviceId/app-blocks', authenticateJwt, verifyDeviceOwnership, getAppBlockRules);
router.post('/parent/device/:deviceId/app-blocks', authenticateJwt, verifyDeviceOwnership, saveAppBlockRule);
router.delete('/parent/device/:deviceId/app-blocks', authenticateJwt, verifyDeviceOwnership, deleteAppBlockRule);

// Notification Center
router.get('/parent/device/:deviceId/notification-apps', authenticateJwt, verifyDeviceOwnership, getNotificationApps);
router.get('/parent/device/:deviceId/notifications', authenticateJwt, verifyDeviceOwnership, getNotificationsForApp);
router.get('/parent/device/:deviceId/notifications/:id', authenticateJwt, verifyDeviceOwnership, getNotificationDetail);
router.delete('/parent/device/:deviceId/notifications/day', authenticateJwt, verifyDeviceOwnership, deleteNotificationsForDay);
router.delete('/parent/device/:deviceId/notifications/all', authenticateJwt, verifyDeviceOwnership, deleteAllNotificationsForApp);
router.post('/parent/device/:deviceId/notifications/batch-delete', authenticateJwt, verifyDeviceOwnership, deleteNotificationsBatch);
router.post('/parent/device/:deviceId/notifications/mark-all-read', authenticateJwt, verifyDeviceOwnership, markAllNotificationsRead);
router.delete('/parent/device/:deviceId/notifications/:id', authenticateJwt, verifyDeviceOwnership, deleteNotification);

// Messages (SMS/MMS)
router.get('/parent/device/:deviceId/messages', authenticateJwt, verifyDeviceOwnership, getConversations);
router.get('/parent/device/:deviceId/messages/thread', authenticateJwt, verifyDeviceOwnership, getMessagesForConversation);
router.post('/parent/device/:deviceId/messages/mark-all-read', authenticateJwt, verifyDeviceOwnership, markAllMessagesRead);
router.delete('/parent/device/:deviceId/messages', authenticateJwt, verifyDeviceOwnership, deleteMessagesForDevice);
router.get('/parent/message/:id', authenticateJwt, verifyRecordOwnership(ChildMessage), getMessageDetail);
router.delete('/parent/message/:id', authenticateJwt, verifyRecordOwnership(ChildMessage), deleteMessage);

// Child App Limits & Alert Routes
router.get('/device/app-limits', authenticateDevice, getChildAppLimits);
router.post('/device/limit-reached', authenticateDevice, reportLimitReached);
router.get('/device/app-blocks', authenticateDevice, getChildAppBlocks);
router.post('/device/blocked-attempt', authenticateDevice, reportBlockedAppAttempt);

// Wi-Fi Routes
router.post('/ingest/wifi-log', authenticateDevice, ingestWifiLog);
router.post('/ingest/wifi-logs/batch', authenticateDevice, ingestWifiLogsBatch);
router.get('/parent/device/:deviceId/wifi-history', authenticateJwt, verifyDeviceOwnership, getWifiHistory);
router.delete('/parent/device/:deviceId/wifi-history/day', authenticateJwt, verifyDeviceOwnership, deleteWifiHistoryForDay);
router.delete('/parent/device/:deviceId/wifi-history/all', authenticateJwt, verifyDeviceOwnership, deleteWifiHistoryAll);
router.delete('/parent/wifi-history/:id', authenticateJwt, verifyRecordOwnership(WifiLog), deleteWifiLogItem);

// Mobile Data / Internet Routes
router.post('/ingest/internet-log', authenticateDevice, ingestInternetLog);
router.post('/ingest/internet-logs/batch', authenticateDevice, ingestInternetLogsBatch);
router.get('/parent/device/:deviceId/internet-history', authenticateJwt, verifyDeviceOwnership, getInternetHistory);
router.delete('/parent/device/:deviceId/internet-history/day', authenticateJwt, verifyDeviceOwnership, deleteInternetHistoryDay);
router.delete('/parent/device/:deviceId/internet-history/all', authenticateJwt, verifyDeviceOwnership, deleteInternetHistoryAll);
router.delete('/parent/internet-history/:id', authenticateJwt, verifyRecordOwnership(InternetLog), deleteInternetLogItem);

// Location Tracker & History Routes
router.post('/ingest/location-history', authenticateDevice, ingestLocationHistory);
router.post('/ingest/location-live', authenticateDevice, ingestLiveLocation);
router.post('/ingest/driving-trips', authenticateDevice, ingestDrivingTrips);
router.post('/child/ingest-driving-trips', ingestRateLimiter, authenticateDevice, ingestDrivingTrips);
router.get('/parent/device/:deviceId/location-history', authenticateJwt, verifyDeviceOwnership, getLocationHistory);
router.get('/parent/device/:deviceId/location-live', authenticateJwt, verifyDeviceOwnership, getLiveLocation);
router.get('/parent/device/:deviceId/driving-history', authenticateJwt, verifyDeviceOwnership, getDrivingHistory);
router.delete('/parent/device/:deviceId/driving-history/day', authenticateJwt, verifyDeviceOwnership, deleteDrivingHistoryForDay);
router.delete('/parent/device/:deviceId/driving-history/all', authenticateJwt, verifyDeviceOwnership, deleteAllDrivingHistory);
router.delete('/parent/driving-trip/:id', authenticateJwt, verifyRecordOwnership(DrivingTrip), deleteDrivingTripItem);
router.delete('/parent/device/:deviceId/location-history/day', authenticateJwt, verifyDeviceOwnership, deleteLocationHistoryForDay);
router.delete('/parent/device/:deviceId/location-history/all', authenticateJwt, verifyDeviceOwnership, deleteAllLocationHistory);
router.delete('/parent/location-history/:id', authenticateJwt, verifyRecordOwnership(LocationLog), deleteLocationLogItem);

// Keyboard Tracker Routes
router.post('/ingest/keyboard-logs', authenticateDevice, ingestKeyboardLogs);
router.get('/parent/device/:deviceId/monitored-keywords', authenticateJwt, verifyDeviceOwnership, getMonitoredKeywords);
router.post('/parent/device/:deviceId/monitored-keywords', authenticateJwt, verifyDeviceOwnership, addMonitoredKeyword);
router.delete('/parent/device/:deviceId/monitored-keywords', authenticateJwt, verifyDeviceOwnership, deleteMonitoredKeyword);
router.get('/parent/device/:deviceId/keyboard-history', authenticateJwt, verifyDeviceOwnership, mediaRateLimiter, getKeyboardHistory);
router.delete('/parent/device/:deviceId/keyboard-history/day', authenticateJwt, verifyDeviceOwnership, deleteKeyboardHistoryForDay);
router.delete('/parent/device/:deviceId/keyboard-history/all', authenticateJwt, verifyDeviceOwnership, deleteAllKeyboardHistory);
router.delete('/parent/keyboard-history/:id', authenticateJwt, verifyRecordOwnership(KeyboardLog), deleteKeyboardLogItem);

// Social Chat Routes
router.post('/ingest/chat-messages/batch', authenticateDevice, ingestChatMessagesBatch);
router.get('/parent/device/:deviceId/chat-threads', authenticateJwt, verifyDeviceOwnership, getChatThreads);
router.get('/parent/device/:deviceId/chat-messages', authenticateJwt, verifyDeviceOwnership, getChatMessages);
router.delete('/parent/device/:deviceId/chat-threads/:contactId', authenticateJwt, verifyDeviceOwnership, deleteChatThread);
router.delete('/parent/device/:deviceId/chat-messages/day', authenticateJwt, verifyDeviceOwnership, deleteChatMessagesForDay);
router.delete('/parent/device/:deviceId/chat-messages/all', authenticateJwt, verifyDeviceOwnership, deleteAllChatMessages);
router.get('/parent/device/:deviceId/chat-storage', authenticateJwt, verifyDeviceOwnership, getChatStorageBreakdown);

export default router;
