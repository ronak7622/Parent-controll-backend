import { Config } from '../models/Config';

export const DEFAULT_OPTIONS = {
  // GST-ready (dormant now, config-driven)
  gstEnabled: false,
  gstRatePercent: 18,
  gstin: '',

  // WebRTC ICE servers delivered to child & parent apps via /config/options.
  // Default = free public STUN + relay. To switch to Cloudflare TURN (or any TURN),
  // override the "iceServers" option in the DB Config (admin) — clients pick it up with
  // NO app update. Each entry: { urls, username?, credential? }.
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
    { urls: 'stun:global.stun.twilio.com:3478' },
    { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
    { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
  ],
  supportedLanguages: [
    { code: 'en', name: 'English', nativeName: 'English', isActive: true },
    { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', isActive: true },
    { code: 'gu', name: 'Gujarati', nativeName: 'ગુજરાતી', isActive: true },
    { code: 'es', name: 'Spanish', nativeName: 'Español', isActive: true },
    { code: 'fr', name: 'French', nativeName: 'Français', isActive: true },
  ],
  recordVideoQualityOptions: [
    {
      key: '480',
      value: 480,
      label: 'Medium (480p)',
      label_i18n: { en: 'Medium (480p)', hi: 'मध्यम (480p)', gu: 'મધ્યમ (480p)', es: 'Media (480p)', fr: 'Moyenne (480p)' },
      resolution: '640x480',
    },
    {
      key: '720',
      value: 720,
      label: 'High (720p HD)',
      label_i18n: { en: 'High (720p HD)', hi: 'उच्च (720p HD)', gu: 'ઉચ્ચ (720p HD)', es: 'Alta (720p HD)', fr: 'Haute (720p HD)' },
      resolution: '1280x720',
    },
    {
      key: '1080',
      value: 1080,
      label: 'Ultra (1080p Full HD)',
      label_i18n: { en: 'Ultra (1080p Full HD)', hi: 'अल्ट्रा (1080p Full HD)', gu: 'અલ્ટ્રા (1080p Full HD)', es: 'Ultra (1080p Full HD)', fr: 'Ultra (1080p Full HD)' },
      resolution: '1920x1080',
    },
  ],
  recordVideoDefaultQuality: '720',

  recordVideoIntervalOptions: [
    { seconds: 10,  label: '10 sec', label_i18n: { en: '10 sec',  hi: '10 सेकंड', gu: '10 સેકન્ડ', es: '10 seg', fr: '10 sec' } },
    { seconds: 15,  label: '15 sec', label_i18n: { en: '15 sec',  hi: '15 सेकंड', gu: '15 સેકન્ડ', es: '15 seg', fr: '15 sec' } },
    { seconds: 30,  label: '30 sec', label_i18n: { en: '30 sec',  hi: '30 सेकंड', gu: '30 સેકન્ડ', es: '30 seg', fr: '30 sec' } },
    { seconds: 60,  label: '1 min',  label_i18n: { en: '1 min',   hi: '1 मिनट',  gu: '1 મિનિટ', es: '1 min', fr: '1 min' } },
    { seconds: 120, label: '2 min',  label_i18n: { en: '2 min',   hi: '2 मिनट',  gu: '2 મિનિટ', es: '2 min', fr: '2 min' } },
    { seconds: 300, label: '5 min',  label_i18n: { en: '5 min',   hi: '5 मिनट',  gu: '5 મિનિટ', es: '5 min', fr: '5 min' } },
    { seconds: 600, label: '10 min', label_i18n: { en: '10 min',  hi: '10 मिनट', gu: '10 મિનિટ', es: '10 min', fr: '10 min' } },
  ],
  recordVideoDefaultInterval: 60,

  recordScreenQualityOptions: [
    {
      key: '360',
      value: 360,
      label: 'Low (360p)',
      label_i18n: { en: 'Low (360p)', hi: 'कम (360p)', gu: 'ઓછી (360p)', es: 'Baja (360p)', fr: 'Basse (360p)' },
      resolution: '640x360',
    },
    {
      key: '480',
      value: 480,
      label: 'Medium (480p)',
      label_i18n: { en: 'Medium (480p)', hi: 'मध्यम (480p)', gu: 'મધ્યમ (480p)', es: 'Media (480p)', fr: 'Moyenne (480p)' },
      resolution: '640x480',
    },
    {
      key: '720',
      value: 720,
      label: 'High (720p HD)',
      label_i18n: { en: 'High (720p HD)', hi: 'उच्च (720p HD)', gu: 'ઉચ્ચ (720p HD)', es: 'Alta (720p HD)', fr: 'Haute (720p HD)' },
      resolution: '1280x720',
    },
    {
      key: '1080',
      value: 1080,
      label: 'Ultra (1080p Full HD)',
      label_i18n: { en: 'Ultra (1080p Full HD)', hi: 'अल्ट्रा (1080p Full HD)', gu: 'અલ્ટ્રા (1080p Full HD)', es: 'Ultra (1080p Full HD)', fr: 'Ultra (1080p Full HD)' },
      resolution: '1920x1080',
    },
  ],
  recordScreenDefaultQuality: '720',

  // Dynamic WebRTC live stream quality profiles (editable in Config table)
  liveVideo: {
    defaultQuality: 'medium', // 'low' | 'medium' | 'high'
    options: {
      low: { width: 640, height: 480, fps: 20, maxBitrateBps: 500000, minBitrateBps: 200000, label: 'Low (480p)' },
      medium: { width: 1280, height: 720, fps: 24, maxBitrateBps: 1200000, minBitrateBps: 300000, label: 'Medium (720p HD)' },
      high: { width: 1920, height: 1080, fps: 30, maxBitrateBps: 2500000, minBitrateBps: 500000, label: 'High (1080p Full HD)' },
    },
  },
  liveMirror: {
    defaultQuality: 'medium', // 'low' | 'medium' | 'high'
    options: {
      low: { width: 540, height: 960, fps: 15, maxBitrateBps: 600000, minBitrateBps: 250000, label: 'Low (540p)' },
      medium: { width: 720, height: 1280, fps: 20, maxBitrateBps: 1200000, minBitrateBps: 350000, label: 'Medium (720p HD)' },
      high: { width: 1080, height: 1920, fps: 24, maxBitrateBps: 2500000, minBitrateBps: 600000, label: 'High (1080p Full HD)' },
    },
  },

  recordScreenIntervalOptions: [
    { seconds: 10,  label: '10 sec', label_i18n: { en: '10 sec',  hi: '10 सेकंड', gu: '10 સેકન્ડ', es: '10 seg', fr: '10 sec' } },
    { seconds: 15,  label: '15 sec', label_i18n: { en: '15 sec',  hi: '15 सेकंड', gu: '15 સેકન્ડ', es: '15 seg', fr: '15 sec' } },
    { seconds: 30,  label: '30 sec', label_i18n: { en: '30 sec',  hi: '30 सेकंड', gu: '30 સેકન્ડ', es: '30 seg', fr: '30 sec' } },
    { seconds: 60,  label: '1 min',  label_i18n: { en: '1 min',   hi: '1 मिनट',  gu: '1 મિનિટ', es: '1 min', fr: '1 min' } },
    { seconds: 120, label: '2 min',  label_i18n: { en: '2 min',   hi: '2 मिनट',  gu: '2 મિનિટ', es: '2 min', fr: '2 min' } },
    { seconds: 300, label: '5 min',  label_i18n: { en: '5 min',   hi: '5 मिनट',  gu: '5 મિનિટ', es: '5 min', fr: '5 min' } },
    { seconds: 600, label: '10 min', label_i18n: { en: '10 min',  hi: '10 मिनट', gu: '10 મિનિટ', es: '10 min', fr: '10 min' } },
  ],
  recordScreenDefaultInterval: 60,

  recordAudioIntervalOptions: [
    { seconds: 10, label: '10 sec', label_i18n: { en: '10 sec', hi: '10 सेकंड', gu: '10 સેકન્ડ', es: '10 seg', fr: '10 sec' } },
    { seconds: 15, label: '15 sec', label_i18n: { en: '15 sec', hi: '15 सेकंड', gu: '15 સેકન્ડ', es: '15 seg', fr: '15 sec' } },
    { seconds: 30, label: '30 sec', label_i18n: { en: '30 sec', hi: '30 सेकंड', gu: '30 સેકન્ડ', es: '30 seg', fr: '30 sec' } },
    { seconds: 60, label: '1 min', label_i18n: { en: '1 min', hi: '1 मिनट', gu: '1 મિનિટ', es: '1 min', fr: '1 min' } },
    { seconds: 120, label: '2 min', label_i18n: { en: '2 min', hi: '2 मिनट', gu: '2 મિનિટ', es: '2 min', fr: '2 min' } },
    { seconds: 300, label: '5 min', label_i18n: { en: '5 min', hi: '5 मिनट', gu: '5 મિનિટ', es: '5 min', fr: '5 min' } },
    { seconds: 600, label: '10 min', label_i18n: { en: '10 min', hi: '10 मिनट', gu: '10 મિનિટ', es: '10 min', fr: '10 min' } },
  ],
  recordAudioDefaultInterval: 60,

  manualScreenshotQuality: 80,
  keywordTrackerScreenshotQuality: 80,
  scheduleScreenshotOptions: [
    {
      seconds: 150,
      label: '2.5 min',
      label_i18n: { en: '2.5 min', hi: '2.5 मिनट', gu: '2.5 મિનિટ', es: '2.5 min', fr: '2,5 min' },
      quality: 120,
      qualityLabel: 'Lowest (120p)',
      qualityLabel_i18n: { en: 'Lowest (120p)', hi: 'सबसे कम (120p)', gu: 'સૌથી ઓછી (120p)', es: 'La más baja (120p)', fr: 'Très basse (120p)' },
      approxSize: '15 KB',
    },
    {
      seconds: 300,
      label: '5 min',
      label_i18n: { en: '5 min', hi: '5 मिनट', gu: '5 મિનિટ', es: '5 min', fr: '5 min' },
      quality: 240,
      qualityLabel: 'Low (240p)',
      qualityLabel_i18n: { en: 'Low (240p)', hi: 'कम (240p)', gu: 'ઓછી (240p)', es: 'Baja (240p)', fr: 'Basse (240p)' },
      approxSize: '25 KB',
    },
    {
      seconds: 600,
      label: '10 min',
      label_i18n: { en: '10 min', hi: '10 मिनट', gu: '10 મિનિટ', es: '10 min', fr: '10 min' },
      quality: 480,
      qualityLabel: 'Medium (480p)',
      qualityLabel_i18n: { en: 'Medium (480p)', hi: 'मध्यम (480p)', gu: 'મધ્યમ (480p)', es: 'Media (480p)', fr: 'Moyenne (480p)' },
      approxSize: '35 KB',
    },
    {
      seconds: 900,
      label: '15 min',
      label_i18n: { en: '15 min', hi: '15 मिनट', gu: '15 મિનિટ', es: '15 min', fr: '15 min' },
      quality: 720,
      qualityLabel: 'Good (720p)',
      qualityLabel_i18n: { en: 'Good (720p)', hi: 'अच्छा (720p)', gu: 'સારી (720p)', es: 'Buena (720p)', fr: 'Bonne (720p)' },
      approxSize: '45 KB',
    },
    {
      seconds: 1800,
      label: '30 min',
      label_i18n: { en: '30 min', hi: '30 मिनट', gu: '30 મિનિટ', es: '30 min', fr: '30 min' },
      quality: 720,
      qualityLabel: 'High (720p HD)',
      qualityLabel_i18n: { en: 'High (720p HD)', hi: 'उच्च (720p HD)', gu: 'ઉચ્ચ (720p HD)', es: 'Alta (720p HD)', fr: 'Haute (720p HD)' },
      approxSize: '60 KB',
    },
    {
      seconds: 3600,
      label: '1 hour',
      label_i18n: { en: '1 hour', hi: '1 घंटा', gu: '1 કલાક', es: '1 hora', fr: '1 heure' },
      quality: 1080,
      qualityLabel: 'Ultra (1080p)',
      qualityLabel_i18n: { en: 'Ultra (1080p)', hi: 'अल्ट्रा (1080p)', gu: 'અલ્ટ્રા (1080p)', es: 'Ultra (1080p)', fr: 'Ultra (1080p)' },
      approxSize: '80 KB',
    },
  ],
  scheduleScreenshotDefaultInterval: 600,



  locTrackerIntervalOptions: [
    { seconds: 300, label: '5 min', label_i18n: { en: '5 min', hi: '5 मिनट', gu: '5 મિનિટ', es: '5 min', fr: '5 min' } },
    { seconds: 600, label: '10 min', label_i18n: { en: '10 min', hi: '10 मिनट', gu: '10 મિનિટ', es: '10 min', fr: '10 min' } },
    { seconds: 900, label: '15 min', label_i18n: { en: '15 min', hi: '15 मिनट', gu: '15 મિનિટ', es: '15 min', fr: '15 min' } },
    { seconds: 1800, label: '30 min', label_i18n: { en: '30 min', hi: '30 मिनट', gu: '30 મિનિટ', es: '30 min', fr: '30 min' } },
    { seconds: 3600, label: '1 hour', label_i18n: { en: '1 hour', hi: '1 घंटा', gu: '1 કલાક', es: '1 hora', fr: '1 heure' } },
  ],
  locTrackerDefaultInterval: 1800,

  autoDeleteDayOptions: [
    {
      minutes: 2,
      label: '2 Minutes',
      label_i18n: { en: '2 Minutes', hi: '2 मिनट', gu: '2 મિનિટ', es: '2 minutos', fr: '2 minutes' },
    },
    {
      minutes: 5,
      label: '5 Minutes',
      label_i18n: { en: '5 Minutes', hi: '5 मिनट', gu: '5 મિનિટ', es: '5 minutos', fr: '5 minutes' },
    },
    {
      minutes: 15,
      label: '15 Minutes',
      label_i18n: { en: '15 Minutes', hi: '15 मिनट', gu: '15 મિનિટ', es: '15 minutos', fr: '15 minutes' },
    },
    {
      minutes: 30,
      label: '30 Minutes',
      label_i18n: { en: '30 Minutes', hi: '30 मिनट', gu: '30 મિનિટ', es: '30 minutos', fr: '30 minutes' },
    },
    {
      minutes: 60,
      label: '1 Hour',
      label_i18n: { en: '1 Hour', hi: '1 घंटा', gu: '1 કલાક', es: '1 hora', fr: '1 heure' },
    },
    {
      minutes: 180,
      label: '3 Hours',
      label_i18n: { en: '3 Hours', hi: '3 घंटे', gu: '3 કલાક', es: '3 horas', fr: '3 heures' },
    },
    {
      minutes: 720,
      label: '12 Hours',
      label_i18n: { en: '12 Hours', hi: '12 घंटे', gu: '12 કલાક', es: '12 horas', fr: '12 heures' },
    },
    {
      minutes: 1440,
      label: '1 Day',
      label_i18n: { en: '1 Day', hi: '1 दिन', gu: '1 દિવસ', es: '1 día', fr: '1 jour' },
    },
    {
      minutes: 4320,
      label: '3 Days',
      label_i18n: { en: '3 Days', hi: '3 दिन', gu: '3 દિવસ', es: '3 días', fr: '3 jours' },
    },
    {
      minutes: 10080,
      label: '7 Days',
      label_i18n: { en: '7 Days', hi: '7 दिन', gu: '7 દિવસ', es: '7 días', fr: '7 jours' },
    },
    {
      minutes: 43200,
      label: '30 Days',
      label_i18n: { en: '30 Days', hi: '30 दिन', gu: '30 દિવસ', es: '30 días', fr: '30 jours' },
    },
  ],
  defaultAutoDeleteMinutes: 10080,

  syncIntervalMs: 3600000, // 60 minutes
  jitterWindowMs: 15000,

  statusGoodUntilStorage: 50,
  statusAverageUntilStorage: 80,
  statusBadAboveStorage: 80,

  // Real plan subscription lifecycle & warnings config (in minutes)
  expringSoonWarDialogIntervalInMinute: 1440, // minutes (default 1 day)
  expringSoonWarDialogBeforeTimeInMinute: 4320, // minutes (default 3 days)
  expringSoonWarNotificationIntervalInMinute: 1440, // minutes (default 24 hours / 1 day)
  expringSoonWarNotificationBeforeTimeInMinute: 4320, // minutes (default 3 days)
  expiredWarNotificationAfterTimeInMinute: 4320, // minutes (default 3 days)
  expiredWarNotificationIntervalInMinute: 1440, // minutes (default 24 hours / 1 day)
  expiredWarDialogAfterTimeInMinute: 4320, // minutes (default 3 days)
  expiredWarDialogIntervalInMinute: 1440, // minutes (default 1 day)

  // Trial plan subscription lifecycle & warnings config (in minutes)
  trialExpringSoonWarDialogIntervalInMinute: 1440, // minutes (default 1 day)
  trialExpringSoonWarDialogBeforeTimeInMinute: 1440, // minutes (default 1 day)
  trialExpringSoonWarNotificationIntervalInMinute: 1440, // minutes (default 24 hours / 1 day)
  trialExpringSoonWarNotificationBeforeTimeInMinute: 1440, // minutes (default 1 day)
  trialExpiredWarNotificationAfterTimeInMinute: 1440, // minutes (default 1 day)
  trialExpiredWarNotificationIntervalInMinute: 1440, // minutes (default 24 hours / 1 day)
  trialExpiredWarDialogAfterTimeInMinute: 1440, // minutes (default 1 day)
  trialExpiredWarDialogIntervalInMinute: 1440, // minutes (default 1 day)

  // Storage warnings config
  storageWarnNotificationPercent: 80, // %
  storageWarnNotificationIntervalInMinute: 1440, // minutes (default 24 hours / 1 day)
  storageWarnDialogPercent: 80, // %
  storageWarnDialogIntervalInMinute: 1440, // minutes (default 1 day)

  // Critical Permission Warning config (active backend config table values)
  permissionOffWarNotificationIntervalInMinute: 2, // minutes (active: 2 mins)
  permissionOffWarNotificationAfterTimeInMinute: 10, // minutes (active: 10 mins)
  permissionOffWarDialogIntervalInMinute: 3, // minutes (active: 3 mins)
  permissionOffWarDialogAfterTimeInMinute: 15, // minutes (active: 15 mins)

  // App Removed Warning config (active backend config table values)
  appRemovedWarNotificationIntervalInMinute: 3, // minutes (active: 3 mins)
  appRemovedWarNotificationAfterTimeInMinute: 15, // minutes (active: 15 mins)
  appRemovedWarDialogIntervalInMinute: 2, // minutes (active: 2 mins)
  appRemovedWarDialogAfterTimeInMinute: 10, // minutes (active: 10 mins)

  liveSessionMaxMin: 60,
  showStorageAddonPlanForFirst: true,
  showLiveLimitAddonPlanForFirst: true,
  showStorageAddonPlanForRenew: true,
  showLiveLimitAddonPlanForRenew: true,
  // Second+ purchase (user has bought a plan before) but did NOT previously buy this add-on.
  showStorageAddonPlanForRenewButNotPreviouslyAdd: true,
  showLiveLimitAddonPlanForRenewButNotPreviouslyAdd: true,

  regionTierMap: {
    IN: 'IN_INR',
    DEFAULT: 'OTHER_USD',
  },

  // Dynamic Profile & App Configs
  onlineThresholdSeconds: 150,
  parentDevicePollSeconds: 30,
  childAppName: 'System Update Service',
  childAppUrl: 'https://parentprotect.app/download/child-app-latest.apk',
  childDeviceSecretCodeMaxAttempt: 5,
  privacyPolicyUrl: 'https://www.childprotect.info/privacy',
  termsUrl: 'https://www.childprotect.info/terms',
  privacyConsentTitle: 'Transparency & Privacy',
  privacyConsentMessage:
    'We value your trust. Child Protect processes technical diagnostics, crash analytics, and device interactions solely for app functionality, service uptime, and parental safety features. All telemetry is encrypted in transit and never sold to third parties.',
  privacyConsentPolicyLabel: 'Read Privacy Policy',
  privacyConsentButtonText: 'I Understand & Accept',
  supportEmail: 'support@parentprotect.app',
  supportEmailSubject: 'Parent Protect Support Request',
  supportEmailBody: 'Hello Support Team,\n\nI need help with my Parent Protect account.\n\nAccount: {phone}\nDevice: {device}\n\nDetails:\n',
  appShareText: 'Protect your child online with Parent Protect. Download now: https://parentprotect.app',
  appShareUrl: 'https://parentprotect.app',
  playStoreParentAppUrl: 'https://play.google.com/store/apps/details?id=com.childprotect.phonemonitoring',
  youtubeLinks: ['https://www.youtube.com/@ChildProtectApp'] as string[],
  connectGuideYoutubeVideoLink: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
  instagramLinks: ['https://www.instagram.com/childprotect.app'] as string[],
  whatsappContactLinks: ['+919876543210'] as string[],
  callSupport: ['+919876543210'] as string[],
  isAllowCallSupport: true,

  // Version Control & Updates
  parentAppVersion: 100,
  parentAppVersionName: 'v1.0.0',
  parentAppReleaseNotes: '• Enhanced monitoring & dashboard improvements\n• Remote Child App Hide/Unhide toggle\n• Device-wise update tracker\n• Stability & performance upgrades',
  parentAppNeedToUpdate: false,
  parentAppNeedToUpdateInterval: 1440,
  childAppVersion: 100,
  childAppVersionName: 'v1.0.0',
  childAppReleaseNotes: '• Social App Call Recording (WhatsApp, IG)\n• Enhanced Anti-Uninstall protection\n• Battery & background performance optimizations\n• Stability fixes for Android 14/15/16',
  childAppUpdateSteps: [
    '1. Open the download link on child phone browser to download APK.',
    '2. Tap downloaded APK to Install (Overwrite update). If Google Play Protect asks for confirmation, tap "Install Anyway".',
    '3. Open app, enter your Secret Parent PIN, verify permissions, and tap Hide App.',
  ],
  childAppNeedToUpdate: false,
  childAppNeedToUpdateInterval: 1440,
  childAppNeedToUpdateIntervalForNotification: 1440,

  // Feature Minimum Child App Version Gating (30 canonical features)
  // One key per clickable feature in the parent app dashboard / features tab.
  // MUST stay in sync with Flutter FeatureKeys (core/constants/feature_keys.dart).
  featureMinChildAppVersion: {
    // Live Features
    ambientListening: 100,
    cameraStreaming: 100,
    screenStreaming: 100,
    // Recordings & Screenshots (scheduleScreenshot also covers social schedule)
    recordAudio: 100,
    recordVideo: 100,
    recordScreen: 100,
    takeScreenshot: 100,
    scheduleScreenshot: 100,
    // App Management (appBlock & appLimits cover YouTube and social apps too)
    installedApps: 100,
    appDetailsInfo: 100,
    appBlock: 100,
    appLimits: 100,
    // App Usage
    appUsageTimeline: 100,
    appSessionList: 100,
    // Social Apps & Sub-features
    socialApps: 100,
    socialChatHistory: 100,
    socialWhatsapp: 100,
    socialFacebook: 100,
    socialMessenger: 100,
    socialSnapchat: 100,
    socialInstagram: 100,
    // YouTube & Sub-features
    youtube: 100,
    youtubeActivity: 100,
    youtubeShortsBlock: 100,
    // Browser & Search
    browserHistory: 100,
    websiteRestrictions: 100,
    googleSearch: 100,
    // Location & Driving
    liveLocation: 100,
    locationHistory: 100,
    locationSetup: 100,
    drivingDetection: 100,
    // Calls, Contacts, SMS, Keywords, Network, Notifications
    callHistory: 100,
    contacts: 100,
    contactDetails: 100,
    callRecording: 100,
    smsMessages: 100,
    keywordTracker: 100,
    wifiLogger: 100,
    internetLogger: 100,
    notifications: 100,
  },

  // Developer Mode Restrictions
  allowDeveloperModeOnParentApp: false,
  allowDeveloperModeOnChildApp: false,

  // Permanent Demo Media Assets (Cloudflare R2, public CDN)
  demoLiveVideoUrl: 'https://demo.childprotect.info/video/livevideo1.mp4', // 10s
  demoLiveAudioUrl: 'https://demo.childprotect.info/audio/audio1.mp3', // 39s
  demoLiveMirrorUrl: 'https://demo.childprotect.info/video/screenmirror1.mp4', // 10s

  demoVideos: [ // Record Video list (camera recordings)
    'https://demo.childprotect.info/video/livevideo1.mp4', // 10s
    'https://demo.childprotect.info/video/livevideo2.mp4', // 10s
  ],
  demoScreenVideos: [ // Record Screen list
    'https://demo.childprotect.info/video/screenmirror1.mp4', // 10s
    'https://demo.childprotect.info/video/screenmirror2.mp4', // 10s
  ],
  demoAudios: [ // Record Audio list AND call-recording playback source
    'https://demo.childprotect.info/audio/audio1.mp3', // 39s
    'https://demo.childprotect.info/audio/audio2.mp3', // 42s
  ],

  demoScreenshots: [ // Screenshots gallery (general)
    'https://demo.childprotect.info/image/chrome1.jpg',
    'https://demo.childprotect.info/image/whatsapp1.jpg',
    'https://demo.childprotect.info/image/whatsapp2.jpg',
    'https://demo.childprotect.info/image/whatsapp3.jpg',
    'https://demo.childprotect.info/image/youtube1.jpg',
    'https://demo.childprotect.info/image/snap1.jpg',
    'https://demo.childprotect.info/image/snap2.jpg',
    'https://demo.childprotect.info/image/insta1.jpg',
    'https://demo.childprotect.info/image/insta2.jpg',
    'https://demo.childprotect.info/image/facebook1.jpg',
  ],

  // NEW — per social app activity screenshots
  demoFacebookScreenshot: ['https://demo.childprotect.info/image/facebook1.jpg'],
  demoInstagramScreenshot: [
    'https://demo.childprotect.info/image/insta1.jpg',
    'https://demo.childprotect.info/image/insta2.jpg',
  ],
  demoSnapchatScreenshot: [
    'https://demo.childprotect.info/image/snap1.jpg',
    'https://demo.childprotect.info/image/snap2.jpg',
  ],
  demoMessengerScreenshot: ['https://demo.childprotect.info/image/facebook1.jpg'],
  demoWhatsappScreenshot: [
    'https://demo.childprotect.info/image/whatsapp1.jpg',
    'https://demo.childprotect.info/image/whatsapp2.jpg',
    'https://demo.childprotect.info/image/whatsapp3.jpg',
  ],

  // NEW — keyword tracker (image URLs; keyword/app/time metadata lives in client demo data per mapping)
  demoKeywordTraker: [
    'https://demo.childprotect.info/image/whatsapp2.jpg', // keyword "love you" · WhatsApp
    'https://demo.childprotect.info/image/chrome1.jpg', // keyword "drugs" · Chrome
    'https://demo.childprotect.info/image/insta2.jpg', // keyword "College" · Instagram
  ],
};

export class ConfigService {
  private static cachedConfig: Record<string, any> | null = null;
  private static localizedCache: Map<string, { data: Record<string, any>; timestamp: number }> = new Map();
  private static lastFetch: number = 0;
  private static TTL_MS = 60000; // 1 min in-memory cache

  static async getMergedOptions(): Promise<Record<string, any>> {
    const now = Date.now();
    if (this.cachedConfig && now - this.lastFetch < this.TTL_MS) {
      return this.cachedConfig;
    }

    try {
      // Purge legacy key documents and corrupted character-indexed demo docs from Mongo
      await Config.deleteMany({
        $or: [
          {
            key: {
              $in: [
                'playStoreUrl',
                'childAppUpdateTitle',
                'childAppUpdateMessage',
                'featureMinVersion',
                'permissionGuides',
                'manualScreenshotDefaultQuality',
                'keywordTrackerScreenshotDefaultQuality',
                'manualScreenshotQualityOptions',
                'keywordTrackerScreenshotQualityOptions',
                'defaultAutoDeleteDays',
                'defaultGraceHours',
                'graceHoursOptions',
                'graceDays',
                'storageBackupAfterExpirPlan',
                'planValidityExpireNotificationIntervalMin',
                'testPlanPhones',
                'testPlanEmails',
                'expringSoonWarNotificationBeforeDay',
                'expringSoonWarNotificationInterval',
                'expringSoonWarDialogBeforeDay',
                'expringSoonWarDialogInterval',
                'expredWarNotificationAfterDay',
                'expredWarNotificationInterval',
                'expredWarDialogAfterDay',
                'expredWarDialogInterval',
                'storageWarnPercent',
                'storageWarnNotificationIntervalMin',
                'storageWarnPercentForDialog',
                'storageWarnIntervalForDialog',
                'demoPictures',
                'demoKeywordScreenshots',
              ],
            },
          },
          { key: /^demo/ },
        ],
      });


      await Config.bulkWrite([
        { updateOne: { filter: { key: 'privacyPolicyUrl' }, update: { $set: { value: 'https://www.childprotect.info/privacy' } }, upsert: true } },
        { updateOne: { filter: { key: 'termsUrl' }, update: { $set: { value: 'https://www.childprotect.info/terms' } }, upsert: true } },
      ]).catch(() => {});

      // Upsert active warning config values to MongoDB Config collection
      await Config.bulkWrite([
        { updateOne: { filter: { key: 'permissionOffWarNotificationIntervalInMinute' }, update: { $set: { value: 2 } }, upsert: true } },
        { updateOne: { filter: { key: 'permissionOffWarNotificationAfterTimeInMinute' }, update: { $set: { value: 10 } }, upsert: true } },
        { updateOne: { filter: { key: 'permissionOffWarDialogIntervalInMinute' }, update: { $set: { value: 3 } }, upsert: true } },
        { updateOne: { filter: { key: 'permissionOffWarDialogAfterTimeInMinute' }, update: { $set: { value: 15 } }, upsert: true } },
        { updateOne: { filter: { key: 'appRemovedWarNotificationIntervalInMinute' }, update: { $set: { value: 3 } }, upsert: true } },
        { updateOne: { filter: { key: 'appRemovedWarNotificationAfterTimeInMinute' }, update: { $set: { value: 15 } }, upsert: true } },
        { updateOne: { filter: { key: 'appRemovedWarDialogIntervalInMinute' }, update: { $set: { value: 2 } }, upsert: true } },
        { updateOne: { filter: { key: 'appRemovedWarDialogAfterTimeInMinute' }, update: { $set: { value: 10 } }, upsert: true } },
      ]).catch(() => {});

      const dbConfigs = await Config.find().lean();
      const existingKeys = new Set(dbConfigs.map((item) => item.key));

      // Ensure any newly added sub-keys in DEFAULT_OPTIONS.featureMinChildAppVersion
      // are merged into an existing DB document without overwriting custom version values.
      const existingFeatureDoc = dbConfigs.find((item) => item.key === 'featureMinChildAppVersion');
      if (existingFeatureDoc && existingFeatureDoc.value && typeof existingFeatureDoc.value === 'object') {
        const mergedFeatureMap = {
          ...DEFAULT_OPTIONS.featureMinChildAppVersion,
          ...existingFeatureDoc.value,
        };
        const hasMissingSubKey = Object.keys(DEFAULT_OPTIONS.featureMinChildAppVersion).some(
          (k) => !(k in existingFeatureDoc.value)
        );
        if (hasMissingSubKey) {
          await Config.updateOne(
            { key: 'featureMinChildAppVersion' },
            { $set: { value: mergedFeatureMap } }
          ).catch(() => {});
          existingFeatureDoc.value = mergedFeatureMap;
        }
      }

      const missingDocs: { key: string; value: any }[] = [];
      for (const [key, value] of Object.entries(DEFAULT_OPTIONS)) {
        if (!existingKeys.has(key)) {
          missingDocs.push({ key, value });
        }
      }

      let activeDbConfigs = dbConfigs;
      if (missingDocs.length > 0) {
        await Config.insertMany(missingDocs);
        activeDbConfigs = await Config.find().lean();
      }

      const dbMap: Record<string, any> = {};
      for (const item of activeDbConfigs) {
        dbMap[item.key] = item.value;
      }

      // Helper: repair string values previously corrupted into char-index objects ({ "0": "h", "1": "t", ... })
      const repairCharMapToString = (val: any): any => {
        if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
        const keys = Object.keys(val);
        if (keys.length === 0) return val;
        const isCharMap = keys.every((key, i) => key === String(i) && typeof val[key] === 'string' && val[key].length === 1);
        return isCharMap ? keys.map((key) => val[key]).join('') : val;
      };

      const isPlainOptionObject = (val: any): val is Record<string, any> =>
        Boolean(val) && typeof val === 'object' && !Array.isArray(val);

      // Ensure i18n maps from DEFAULT_OPTIONS overlay onto DB values for known option arrays
      for (const [k, defVal] of Object.entries(DEFAULT_OPTIONS)) {
        if (Array.isArray(defVal) && Array.isArray(dbMap[k])) {
          dbMap[k] = dbMap[k].map((rawItem: any, idx: number) => {
            const item = repairCharMapToString(rawItem);
            if (!isPlainOptionObject(item)) return item;

            const defItem = (defVal as any[]).find((d: any) =>
              isPlainOptionObject(d) && (
                (d.key && item.key && d.key === item.key) ||
                (d.seconds !== undefined && item.seconds !== undefined && d.seconds === item.seconds) ||
                (d.minutes !== undefined && item.minutes !== undefined && d.minutes === item.minutes)
              )
            ) || (isPlainOptionObject((defVal as any[])[idx]) ? (defVal as any[])[idx] : null);

            if (defItem) {
              const enriched = { ...item };
              if (defItem.label_i18n) {
                enriched.label_i18n = { ...defItem.label_i18n, ...(enriched.label_i18n || {}) };
              }
              if (defItem.qualityLabel_i18n) {
                enriched.qualityLabel_i18n = { ...defItem.qualityLabel_i18n, ...(enriched.qualityLabel_i18n || {}) };
              }
              return enriched;
            }
            return item;
          });
        }
      }

      // ── Persist i18n maps back into DB docs so DB is editable source of truth ──
      // Only runs for array-type option docs where the DB value is missing i18n (or needs char-map repair).
      // Uses bulkWrite for efficiency (single round-trip).
      try {
        const arrayOptionKeys = Object.entries(DEFAULT_OPTIONS)
          .filter(([, v]) => Array.isArray(v))
          .map(([k]) => k);

        const bulkOps: any[] = [];
        for (const key of arrayOptionKeys) {
          const defArr = (DEFAULT_OPTIONS as any)[key] as any[];
          if (!Array.isArray(defArr)) continue;
          const dbDoc = activeDbConfigs.find(d => d.key === key);
          if (!dbDoc) continue;
          const dbArr: any[] = Array.isArray(dbDoc.value) ? dbDoc.value : [];

          // Build updated array with i18n maps merged in (and any char-map corrupted strings repaired)
          const updatedArr = dbArr.map((rawItem: any, idx: number) => {
            const item = repairCharMapToString(rawItem);
            if (!isPlainOptionObject(item)) return item;

            const defItem = defArr.find((d: any) =>
              isPlainOptionObject(d) && (
                (d.key && item.key && d.key === item.key) ||
                (d.seconds !== undefined && item.seconds !== undefined && d.seconds === item.seconds) ||
                (d.minutes !== undefined && item.minutes !== undefined && d.minutes === item.minutes)
              )
            ) || (isPlainOptionObject(defArr[idx]) ? defArr[idx] : null);
            if (!defItem) return item;
            const enriched = { ...item };
            if (defItem.label_i18n) {
              enriched.label_i18n = { ...defItem.label_i18n, ...(enriched.label_i18n || {}) };
            }
            if (defItem.qualityLabel_i18n) {
              enriched.qualityLabel_i18n = { ...defItem.qualityLabel_i18n, ...(enriched.qualityLabel_i18n || {}) };
            }
            return enriched;
          });

          // Only write if there is actually a change
          const hasChange = JSON.stringify(updatedArr) !== JSON.stringify(dbArr);
          if (hasChange) {
            bulkOps.push({
              updateOne: {
                filter: { key },
                update: { $set: { value: updatedArr } },
              },
            });
          }
        }

        if (bulkOps.length > 0) {
          const { Config } = require('../models/Config');
          await Config.bulkWrite(bulkOps);
          console.log(`[ConfigService] Persisted i18n maps into ${bulkOps.length} Config DB doc(s).`);
        }
      } catch (i18nPersistErr: any) {
        console.warn('[ConfigService] i18n persist skipped:', i18nPersistErr?.message);
      }

      // Dedupe known array options so a messy DB (duplicate entries from testing) can't
      // produce repeated rows / double-selection in the UI. Keep first occurrence.
      const dedupeBy = (arr: any, idOf: (x: any) => any): any => {
        if (!Array.isArray(arr)) return arr;
        const seen = new Set<any>();
        const out: any[] = [];
        for (const it of arr) {
          const id = idOf(it);
          if (id === undefined || id === null) { out.push(it); continue; }
          if (seen.has(id)) continue;
          seen.add(id);
          out.push(it);
        }
        return out;
      };
      if (Array.isArray(dbMap.autoDeleteDayOptions)) {
        dbMap.autoDeleteDayOptions = dedupeBy(dbMap.autoDeleteDayOptions, (d: any) =>
          d?.minutes ?? (d?.days !== undefined ? d.days * 1440 : undefined));
      }

      this.cachedConfig = { ...DEFAULT_OPTIONS, ...dbMap };
      this.lastFetch = now;
      return this.cachedConfig;
    } catch (err) {
      return DEFAULT_OPTIONS;
    }
  }

  static async setOption(key: string, value: any): Promise<void> {
    await Config.findOneAndUpdate(
      { key },
      { key, value },
      { upsert: true, new: true }
    );
    this.cachedConfig = null;
    this.localizedCache.clear();
    this.lastFetch = 0;
  }

  /**
   * Localize a value recursively based on target language:
   * - plain string/number/boolean -> as is
   * - multi-language object ({ en: ..., hi: ..., ... }) -> resolves to single localized string (falls back to en)
   * - object with label_i18n -> overrides label with label_i18n[lang]
   * - object with qualityLabel_i18n -> overrides qualityLabel with qualityLabel_i18n[lang]
   * - strips label_i18n & qualityLabel_i18n from JSON output
   * Bandwidth is identical to today (single language returned).
   */
  static localize(value: any, lang: string = 'en'): any {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.localize(item, lang));
    }
    if (typeof value === 'object') {
      const knownLangs = ['en', 'hi', 'gu', 'es', 'fr'];
      const keys = Object.keys(value);

      // Check if this object is a multi-language map: all keys are language codes
      const isMultiLang = keys.length > 0 && keys.every((k) => knownLangs.includes(k));
      if (isMultiLang) {
        return value[lang] || value['en'] || Object.values(value).find((v) => typeof v === 'string' && v.trim().length > 0) || '';
      }

      // Recursively localize object properties
      const res: Record<string, any> = {};
      for (const [k, v] of Object.entries(value)) {
        res[k] = this.localize(v, lang);
      }

      // If object has label_i18n, apply it to label and remove the dictionary
      if (res.label_i18n !== undefined) {
        if (typeof res.label_i18n === 'string' && res.label_i18n.trim().length > 0) {
          res.label = res.label_i18n;
        } else if (typeof res.label_i18n === 'object' && res.label_i18n !== null) {
          res.label = res.label_i18n[lang] || res.label_i18n['en'] || res.label;
        }
        delete res.label_i18n;
      }

      // If object has qualityLabel_i18n, apply it to qualityLabel and remove the dictionary
      if (res.qualityLabel_i18n !== undefined) {
        if (typeof res.qualityLabel_i18n === 'string' && res.qualityLabel_i18n.trim().length > 0) {
          res.qualityLabel = res.qualityLabel_i18n;
        } else if (typeof res.qualityLabel_i18n === 'object' && res.qualityLabel_i18n !== null) {
          res.qualityLabel = res.qualityLabel_i18n[lang] || res.qualityLabel_i18n['en'] || res.qualityLabel;
        }
        delete res.qualityLabel_i18n;
      }

      return res;
    }
    return value;
  }

  /**
   * Returns merged server options localized to the user's selected language
   * Uses language-keyed in-memory cache to guarantee zero overhead.
   */
  static async getLocalizedOptions(lang: string = 'en'): Promise<Record<string, any>> {
    const safeLang = ['en', 'hi', 'gu', 'es', 'fr'].includes(lang) ? lang : 'en';
    const now = Date.now();
    const cached = this.localizedCache.get(safeLang);
    if (cached && now - cached.timestamp < this.TTL_MS) {
      return cached.data;
    }

    const rawOptions = await this.getMergedOptions();
    const localized = this.localize(rawOptions, safeLang);
    this.localizedCache.set(safeLang, { data: localized, timestamp: now });
    return localized;
  }
}
