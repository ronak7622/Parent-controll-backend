import { Config } from '../models/Config';
import { SUPPORTED_LANG_CODES, SUPPORTED_LANGUAGES_CONFIG, normalizeLangCode } from '../utils/lang';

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
  supportedLanguages: SUPPORTED_LANGUAGES_CONFIG,
  recordVideoQualityOptions: [
    {
      key: '480',
      value: 480,
      label: 'Medium (480p)',
      label_i18n: { en: 'Medium (480p)', hi: 'मध्यम (480p)', gu: 'મધ્યમ (480p)', es: 'Media (480p)', fr: 'Moyenne (480p)', pt: 'Médio (480p)', de: 'Mittel (480p)', it: 'Medio (480p)', id: 'Sedang (480p)', tr: 'Orta (480p)', ru: 'Средний (480p)', ja: '中 (480p)', ko: '중간(480p)', ms: 'Sederhana (480p)', 'zh-CN': '中（480p）', 'zh-TW': '中（480p）', nl: 'Gemiddeld (480p)', fil: 'Katamtaman (480p)', vi: 'Trung bình (480p)', th: 'ปานกลาง (480p)', pl: 'Średni (480p)', uk: 'Середній (480p)' },
      resolution: '640x480',
    },
    {
      key: '720',
      value: 720,
      label: 'High (720p HD)',
      label_i18n: { en: 'High (720p HD)', hi: 'उच्च (720p HD)', gu: 'ઉચ્ચ (720p HD)', es: 'Alta (720p HD)', fr: 'Haute (720p HD)', pt: 'Alto (720p HD)', de: 'Hoch (720p HD)', it: 'Alta (HD 720p)', id: 'Tinggi (HD 720p)', tr: 'Yüksek (720p HD)', ru: 'Высокий (720p HD)', ja: '高 (720p HD)', ko: '높음(720p HD)', ms: 'Tinggi (720p HD)', 'zh-CN': '高（720p 高清）', 'zh-TW': '高（720p 高清）', nl: 'Hoog (720p HD)', fil: 'Mataas (720p HD)', vi: 'Cao (HD 720p)', th: 'สูง (720p HD)', pl: 'Wysoka (720p HD)', uk: 'Високий (720p HD)' },
      resolution: '1280x720',
    },
    {
      key: '1080',
      value: 1080,
      label: 'Ultra (1080p Full HD)',
      label_i18n: { en: 'Ultra (1080p Full HD)', hi: 'अल्ट्रा (1080p Full HD)', gu: 'અલ્ટ્રા (1080p Full HD)', es: 'Ultra (1080p Full HD)', fr: 'Ultra (1080p Full HD)', pt: 'Ultra (1080p Full HD)', de: 'Ultra (1080p Full HD)', it: 'Ultra (1080p Full-HD)', id: 'Ultra (HD Penuh 1080p)', tr: 'Ultra (1080p Tam HD)', ru: 'Ультра (1080p Full HD)', ja: 'ウルトラ (1080p フル HD)', ko: '울트라(1080p 풀 HD)', ms: 'Ultra (1080p HD Penuh)', 'zh-CN': '超（1080p 全高清）', 'zh-TW': '超（1080p 全高清）', nl: 'Ultra (1080p Full HD)', fil: 'Ultra (1080p Full HD)', vi: 'Siêu (1080p Full HD)', th: 'อัลตร้า (1080p Full HD)', pl: 'Ultra (1080p Full HD)', uk: 'Ultra (1080p Full HD)' },
      resolution: '1920x1080',
    },
  ],
  recordVideoDefaultQuality: '720',

  recordVideoIntervalOptions: [
    { seconds: 10,  label: '10 sec', label_i18n: { en: '10 sec',  hi: '10 सेकंड', gu: '10 સેકન્ડ', es: '10 seg', fr: '10 sec', pt: '10 segundos', de: '10 Sek', it: '10 secondi', id: '10 detik', tr: '10 saniye', ru: '10 секунд', ja: '10秒', ko: '10초', ms: '10 saat', 'zh-CN': '10秒', 'zh-TW': '10秒', nl: '10 sec', fil: '10 seg', vi: '10 giây', th: '10 วินาที', pl: '10 sek', uk: '10 сек' } },
    { seconds: 15,  label: '15 sec', label_i18n: { en: '15 sec',  hi: '15 सेकंड', gu: '15 સેકન્ડ', es: '15 seg', fr: '15 sec', pt: '15 segundos', de: '15 Sek', it: '15 secondi', id: '15 detik', tr: '15 saniye', ru: '15 секунд', ja: '15秒', ko: '15초', ms: '15 saat', 'zh-CN': '15秒', 'zh-TW': '15秒', nl: '15 sec', fil: '15 seg', vi: '15 giây', th: '15 วินาที', pl: '15 sek', uk: '15 сек' } },
    { seconds: 30,  label: '30 sec', label_i18n: { en: '30 sec',  hi: '30 सेकंड', gu: '30 સેકન્ડ', es: '30 seg', fr: '30 sec', pt: '30 segundos', de: '30 Sek', it: '30 secondi', id: '30 detik', tr: '30 saniye', ru: '30 секунд', ja: '30秒', ko: '30초', ms: '30 saat', 'zh-CN': '30秒', 'zh-TW': '30秒', nl: '30 sec', fil: '30 seg', vi: '30 giây', th: '30 วินาที', pl: '30 sek', uk: '30 сек' } },
    { seconds: 60,  label: '1 min',  label_i18n: { en: '1 min',   hi: '1 मिनट',  gu: '1 મિનિટ', es: '1 min', fr: '1 min', pt: '1 minuto', de: '1 Minute', it: '1 minuto', id: '1 menit', tr: '1 dakika', ru: '1 мин.', ja: '1分', ko: '1분', ms: '1 min', 'zh-CN': '1分钟', 'zh-TW': '1分鐘', nl: '1 min', fil: '1 min', vi: '1 phút', th: '1 นาที', pl: '1 minuta', uk: '1 хв' } },
    { seconds: 120, label: '2 min',  label_i18n: { en: '2 min',   hi: '2 मिनट',  gu: '2 મિનિટ', es: '2 min', fr: '2 min', pt: '2 minutos', de: '2 Min', it: '2 minuti', id: '2 menit', tr: '2 dakika', ru: '2 мин', ja: '2分', ko: '2분', ms: '2 min', 'zh-CN': '2分钟', 'zh-TW': '2分鐘', nl: '2 minuten', fil: '2 min', vi: '2 phút', th: '2 นาที', pl: '2 minuty', uk: '2 хв' } },
    { seconds: 300, label: '5 min',  label_i18n: { en: '5 min',   hi: '5 मिनट',  gu: '5 મિનિટ', es: '5 min', fr: '5 min', pt: '5 minutos', de: '5 Min', it: '5 minuti', id: '5 menit', tr: '5 dakika', ru: '5 минут', ja: '5分', ko: '5분', ms: '5 min', 'zh-CN': '5分钟', 'zh-TW': '5分鐘', nl: '5 min', fil: '5 min', vi: '5 phút', th: '5 นาที', pl: '5 minut', uk: '5 хв' } },
    { seconds: 600, label: '10 min', label_i18n: { en: '10 min',  hi: '10 मिनट', gu: '10 મિનિટ', es: '10 min', fr: '10 min', pt: '10 minutos', de: '10 Min', it: '10 minuti', id: '10 menit', tr: '10 dakika', ru: '10 минут', ja: '10分', ko: '10분', ms: '10 min', 'zh-CN': '10分钟', 'zh-TW': '10分鐘', nl: '10 minuten', fil: '10 min', vi: '10 phút', th: '10 นาที', pl: '10 minut', uk: '10 хв' } },
  ],
  recordVideoDefaultInterval: 60,

  recordScreenQualityOptions: [
    {
      key: '360',
      value: 360,
      label: 'Low (360p)',
      label_i18n: { en: 'Low (360p)', hi: 'कम (360p)', gu: 'ઓછી (360p)', es: 'Baja (360p)', fr: 'Basse (360p)', pt: 'Baixo (360p)', de: 'Niedrig (360p)', it: 'Basso (360p)', id: 'Rendah (360p)', tr: 'Düşük (360p)', ru: 'Низкий (360p)', ja: '低 (360p)', ko: '낮음(360p)', ms: 'Rendah (360p)', 'zh-CN': '低（360p）', 'zh-TW': '低（360p）', nl: 'Laag (360p)', fil: 'Mababa (360p)', vi: 'Thấp (360p)', th: 'ต่ำ (360p)', pl: 'Niska (360p)', uk: 'Низький (360p)' },
      resolution: '640x360',
    },
    {
      key: '480',
      value: 480,
      label: 'Medium (480p)',
      label_i18n: { en: 'Medium (480p)', hi: 'मध्यम (480p)', gu: 'મધ્યમ (480p)', es: 'Media (480p)', fr: 'Moyenne (480p)', pt: 'Médio (480p)', de: 'Mittel (480p)', it: 'Medio (480p)', id: 'Sedang (480p)', tr: 'Orta (480p)', ru: 'Средний (480p)', ja: '中 (480p)', ko: '중간(480p)', ms: 'Sederhana (480p)', 'zh-CN': '中（480p）', 'zh-TW': '中（480p）', nl: 'Gemiddeld (480p)', fil: 'Katamtaman (480p)', vi: 'Trung bình (480p)', th: 'ปานกลาง (480p)', pl: 'Średni (480p)', uk: 'Середній (480p)' },
      resolution: '640x480',
    },
    {
      key: '720',
      value: 720,
      label: 'High (720p HD)',
      label_i18n: { en: 'High (720p HD)', hi: 'उच्च (720p HD)', gu: 'ઉચ્ચ (720p HD)', es: 'Alta (720p HD)', fr: 'Haute (720p HD)', pt: 'Alto (720p HD)', de: 'Hoch (720p HD)', it: 'Alta (HD 720p)', id: 'Tinggi (HD 720p)', tr: 'Yüksek (720p HD)', ru: 'Высокий (720p HD)', ja: '高 (720p HD)', ko: '높음(720p HD)', ms: 'Tinggi (720p HD)', 'zh-CN': '高（720p 高清）', 'zh-TW': '高（720p 高清）', nl: 'Hoog (720p HD)', fil: 'Mataas (720p HD)', vi: 'Cao (HD 720p)', th: 'สูง (720p HD)', pl: 'Wysoka (720p HD)', uk: 'Високий (720p HD)' },
      resolution: '1280x720',
    },
    {
      key: '1080',
      value: 1080,
      label: 'Ultra (1080p Full HD)',
      label_i18n: { en: 'Ultra (1080p Full HD)', hi: 'अल्ट्रा (1080p Full HD)', gu: 'અલ્ટ્રા (1080p Full HD)', es: 'Ultra (1080p Full HD)', fr: 'Ultra (1080p Full HD)', pt: 'Ultra (1080p Full HD)', de: 'Ultra (1080p Full HD)', it: 'Ultra (1080p Full-HD)', id: 'Ultra (HD Penuh 1080p)', tr: 'Ultra (1080p Tam HD)', ru: 'Ультра (1080p Full HD)', ja: 'ウルトラ (1080p フル HD)', ko: '울트라(1080p 풀 HD)', ms: 'Ultra (1080p HD Penuh)', 'zh-CN': '超（1080p 全高清）', 'zh-TW': '超（1080p 全高清）', nl: 'Ultra (1080p Full HD)', fil: 'Ultra (1080p Full HD)', vi: 'Siêu (1080p Full HD)', th: 'อัลตร้า (1080p Full HD)', pl: 'Ultra (1080p Full HD)', uk: 'Ultra (1080p Full HD)' },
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
    { seconds: 10,  label: '10 sec', label_i18n: { en: '10 sec',  hi: '10 सेकंड', gu: '10 સેકન્ડ', es: '10 seg', fr: '10 sec', pt: '10 segundos', de: '10 Sek', it: '10 secondi', id: '10 detik', tr: '10 saniye', ru: '10 секунд', ja: '10秒', ko: '10초', ms: '10 saat', 'zh-CN': '10秒', 'zh-TW': '10秒', nl: '10 sec', fil: '10 seg', vi: '10 giây', th: '10 วินาที', pl: '10 sek', uk: '10 сек' } },
    { seconds: 15,  label: '15 sec', label_i18n: { en: '15 sec',  hi: '15 सेकंड', gu: '15 સેકન્ડ', es: '15 seg', fr: '15 sec', pt: '15 segundos', de: '15 Sek', it: '15 secondi', id: '15 detik', tr: '15 saniye', ru: '15 секунд', ja: '15秒', ko: '15초', ms: '15 saat', 'zh-CN': '15秒', 'zh-TW': '15秒', nl: '15 sec', fil: '15 seg', vi: '15 giây', th: '15 วินาที', pl: '15 sek', uk: '15 сек' } },
    { seconds: 30,  label: '30 sec', label_i18n: { en: '30 sec',  hi: '30 सेकंड', gu: '30 સેકન્ડ', es: '30 seg', fr: '30 sec', pt: '30 segundos', de: '30 Sek', it: '30 secondi', id: '30 detik', tr: '30 saniye', ru: '30 секунд', ja: '30秒', ko: '30초', ms: '30 saat', 'zh-CN': '30秒', 'zh-TW': '30秒', nl: '30 sec', fil: '30 seg', vi: '30 giây', th: '30 วินาที', pl: '30 sek', uk: '30 сек' } },
    { seconds: 60,  label: '1 min',  label_i18n: { en: '1 min',   hi: '1 मिनट',  gu: '1 મિનિટ', es: '1 min', fr: '1 min', pt: '1 minuto', de: '1 Minute', it: '1 minuto', id: '1 menit', tr: '1 dakika', ru: '1 мин.', ja: '1分', ko: '1분', ms: '1 min', 'zh-CN': '1分钟', 'zh-TW': '1分鐘', nl: '1 min', fil: '1 min', vi: '1 phút', th: '1 นาที', pl: '1 minuta', uk: '1 хв' } },
    { seconds: 120, label: '2 min',  label_i18n: { en: '2 min',   hi: '2 मिनट',  gu: '2 મિનિટ', es: '2 min', fr: '2 min', pt: '2 minutos', de: '2 Min', it: '2 minuti', id: '2 menit', tr: '2 dakika', ru: '2 мин', ja: '2分', ko: '2분', ms: '2 min', 'zh-CN': '2分钟', 'zh-TW': '2分鐘', nl: '2 minuten', fil: '2 min', vi: '2 phút', th: '2 นาที', pl: '2 minuty', uk: '2 хв' } },
    { seconds: 300, label: '5 min',  label_i18n: { en: '5 min',   hi: '5 मिनट',  gu: '5 મિનિટ', es: '5 min', fr: '5 min', pt: '5 minutos', de: '5 Min', it: '5 minuti', id: '5 menit', tr: '5 dakika', ru: '5 минут', ja: '5分', ko: '5분', ms: '5 min', 'zh-CN': '5分钟', 'zh-TW': '5分鐘', nl: '5 min', fil: '5 min', vi: '5 phút', th: '5 นาที', pl: '5 minut', uk: '5 хв' } },
    { seconds: 600, label: '10 min', label_i18n: { en: '10 min',  hi: '10 मिनट', gu: '10 મિનિટ', es: '10 min', fr: '10 min', pt: '10 minutos', de: '10 Min', it: '10 minuti', id: '10 menit', tr: '10 dakika', ru: '10 минут', ja: '10分', ko: '10분', ms: '10 min', 'zh-CN': '10分钟', 'zh-TW': '10分鐘', nl: '10 minuten', fil: '10 min', vi: '10 phút', th: '10 นาที', pl: '10 minut', uk: '10 хв' } },
  ],
  recordScreenDefaultInterval: 60,

  recordAudioIntervalOptions: [
    { seconds: 10, label: '10 sec', label_i18n: { en: '10 sec', hi: '10 सेकंड', gu: '10 સેકન્ડ', es: '10 seg', fr: '10 sec', pt: '10 segundos', de: '10 Sek', it: '10 secondi', id: '10 detik', tr: '10 saniye', ru: '10 секунд', ja: '10秒', ko: '10초', ms: '10 saat', 'zh-CN': '10秒', 'zh-TW': '10秒', nl: '10 sec', fil: '10 seg', vi: '10 giây', th: '10 วินาที', pl: '10 sek', uk: '10 сек' } },
    { seconds: 15, label: '15 sec', label_i18n: { en: '15 sec', hi: '15 सेकंड', gu: '15 સેકન્ડ', es: '15 seg', fr: '15 sec', pt: '15 segundos', de: '15 Sek', it: '15 secondi', id: '15 detik', tr: '15 saniye', ru: '15 секунд', ja: '15秒', ko: '15초', ms: '15 saat', 'zh-CN': '15秒', 'zh-TW': '15秒', nl: '15 sec', fil: '15 seg', vi: '15 giây', th: '15 วินาที', pl: '15 sek', uk: '15 сек' } },
    { seconds: 30, label: '30 sec', label_i18n: { en: '30 sec', hi: '30 सेकंड', gu: '30 સેકન્ડ', es: '30 seg', fr: '30 sec', pt: '30 segundos', de: '30 Sek', it: '30 secondi', id: '30 detik', tr: '30 saniye', ru: '30 секунд', ja: '30秒', ko: '30초', ms: '30 saat', 'zh-CN': '30秒', 'zh-TW': '30秒', nl: '30 sec', fil: '30 seg', vi: '30 giây', th: '30 วินาที', pl: '30 sek', uk: '30 сек' } },
    { seconds: 60, label: '1 min', label_i18n: { en: '1 min', hi: '1 मिनट', gu: '1 મિનિટ', es: '1 min', fr: '1 min', pt: '1 minuto', de: '1 Minute', it: '1 minuto', id: '1 menit', tr: '1 dakika', ru: '1 мин.', ja: '1分', ko: '1분', ms: '1 min', 'zh-CN': '1分钟', 'zh-TW': '1分鐘', nl: '1 min', fil: '1 min', vi: '1 phút', th: '1 นาที', pl: '1 minuta', uk: '1 хв' } },
    { seconds: 120, label: '2 min', label_i18n: { en: '2 min', hi: '2 मिनट', gu: '2 મિનિટ', es: '2 min', fr: '2 min', pt: '2 minutos', de: '2 Min', it: '2 minuti', id: '2 menit', tr: '2 dakika', ru: '2 мин', ja: '2分', ko: '2분', ms: '2 min', 'zh-CN': '2分钟', 'zh-TW': '2分鐘', nl: '2 minuten', fil: '2 min', vi: '2 phút', th: '2 นาที', pl: '2 minuty', uk: '2 хв' } },
    { seconds: 300, label: '5 min', label_i18n: { en: '5 min', hi: '5 मिनट', gu: '5 મિનિટ', es: '5 min', fr: '5 min', pt: '5 minutos', de: '5 Min', it: '5 minuti', id: '5 menit', tr: '5 dakika', ru: '5 минут', ja: '5分', ko: '5분', ms: '5 min', 'zh-CN': '5分钟', 'zh-TW': '5分鐘', nl: '5 min', fil: '5 min', vi: '5 phút', th: '5 นาที', pl: '5 minut', uk: '5 хв' } },
    { seconds: 600, label: '10 min', label_i18n: { en: '10 min', hi: '10 मिनट', gu: '10 મિનિટ', es: '10 min', fr: '10 min', pt: '10 minutos', de: '10 Min', it: '10 minuti', id: '10 menit', tr: '10 dakika', ru: '10 минут', ja: '10分', ko: '10분', ms: '10 min', 'zh-CN': '10分钟', 'zh-TW': '10分鐘', nl: '10 minuten', fil: '10 min', vi: '10 phút', th: '10 นาที', pl: '10 minut', uk: '10 хв' } },
  ],
  recordAudioDefaultInterval: 60,

  manualScreenshotQuality: 80,
  keywordTrackerScreenshotQuality: 80,
  scheduleScreenshotOptions: [
    {
      seconds: 150,
      label: '2.5 min',
      label_i18n: { en: '2.5 min', hi: '2.5 मिनट', gu: '2.5 મિનિટ', es: '2.5 min', fr: '2,5 min', pt: '2,5 minutos', de: '2,5 Min', it: '2,5 minuti', id: '2,5 menit', tr: '2,5 dakika', ru: '2,5 мин.', ja: '2.5分', ko: '2.5분', ms: '2.5 min', 'zh-CN': '2.5分钟', 'zh-TW': '2.5分鐘', nl: '2,5 minuten', fil: '2.5 min', vi: '2,5 phút', th: '2.5 นาที', pl: '2,5 minuty', uk: '2,5 хв' },
      quality: 120,
      qualityLabel: 'Lowest (120p)',
      qualityLabel_i18n: { en: 'Lowest (120p)', hi: 'सबसे कम (120p)', gu: 'સૌથી ઓછી (120p)', es: 'La más baja (120p)', fr: 'Très basse (120p)', pt: 'Mais baixo (120p)', de: 'Niedrigste (120p)', it: 'Minimo (120p)', id: 'Terendah (120p)', tr: 'En düşük (120p)', ru: 'Самый низкий (120p)', ja: '最低 (120p)', ko: '최저(120p)', ms: 'Terendah (120p)', 'zh-CN': '最低 (120p)', 'zh-TW': '最低 (120p)', nl: 'Laagste (120p)', fil: 'Pinakamababa (120p)', vi: 'Thấp nhất (120p)', th: 'ต่ำสุด (120p)', pl: 'Najniższy (120p)', uk: 'Найнижчий (120p)' },
      approxSize: '15 KB',
    },
    {
      seconds: 300,
      label: '5 min',
      label_i18n: { en: '5 min', hi: '5 मिनट', gu: '5 મિનિટ', es: '5 min', fr: '5 min', pt: '5 minutos', de: '5 Min', it: '5 minuti', id: '5 menit', tr: '5 dakika', ru: '5 минут', ja: '5分', ko: '5분', ms: '5 min', 'zh-CN': '5分钟', 'zh-TW': '5分鐘', nl: '5 min', fil: '5 min', vi: '5 phút', th: '5 นาที', pl: '5 minut', uk: '5 хв' },
      quality: 240,
      qualityLabel: 'Low (240p)',
      qualityLabel_i18n: { en: 'Low (240p)', hi: 'कम (240p)', gu: 'ઓછી (240p)', es: 'Baja (240p)', fr: 'Basse (240p)', pt: 'Baixo (240p)', de: 'Niedrig (240p)', it: 'Basso (240p)', id: 'Rendah (240p)', tr: 'Düşük (240p)', ru: 'Низкий (240p)', ja: '低 (240p)', ko: '낮음(240p)', ms: 'Rendah (240p)', 'zh-CN': '低（240p）', 'zh-TW': '低（240p）', nl: 'Laag (240p)', fil: 'Mababa (240p)', vi: 'Thấp (240p)', th: 'ต่ำ (240p)', pl: 'Niska (240p)', uk: 'Низький (240p)' },
      approxSize: '25 KB',
    },
    {
      seconds: 600,
      label: '10 min',
      label_i18n: { en: '10 min', hi: '10 मिनट', gu: '10 મિનિટ', es: '10 min', fr: '10 min', pt: '10 minutos', de: '10 Min', it: '10 minuti', id: '10 menit', tr: '10 dakika', ru: '10 минут', ja: '10分', ko: '10분', ms: '10 min', 'zh-CN': '10分钟', 'zh-TW': '10分鐘', nl: '10 minuten', fil: '10 min', vi: '10 phút', th: '10 นาที', pl: '10 minut', uk: '10 хв' },
      quality: 480,
      qualityLabel: 'Medium (480p)',
      qualityLabel_i18n: { en: 'Medium (480p)', hi: 'मध्यम (480p)', gu: 'મધ્યમ (480p)', es: 'Media (480p)', fr: 'Moyenne (480p)', pt: 'Médio (480p)', de: 'Mittel (480p)', it: 'Medio (480p)', id: 'Sedang (480p)', tr: 'Orta (480p)', ru: 'Средний (480p)', ja: '中 (480p)', ko: '중간(480p)', ms: 'Sederhana (480p)', 'zh-CN': '中（480p）', 'zh-TW': '中（480p）', nl: 'Gemiddeld (480p)', fil: 'Katamtaman (480p)', vi: 'Trung bình (480p)', th: 'ปานกลาง (480p)', pl: 'Średni (480p)', uk: 'Середній (480p)' },
      approxSize: '35 KB',
    },
    {
      seconds: 900,
      label: '15 min',
      label_i18n: { en: '15 min', hi: '15 मिनट', gu: '15 મિનિટ', es: '15 min', fr: '15 min', pt: '15 minutos', de: '15 Min', it: '15 minuti', id: '15 menit', tr: '15 dakika', ru: '15 мин.', ja: '15分', ko: '15분', ms: '15 min', 'zh-CN': '15分钟', 'zh-TW': '15分鐘', nl: '15 minuten', fil: '15 min', vi: '15 phút', th: '15 นาที', pl: '15 minut', uk: '15 хв' },
      quality: 720,
      qualityLabel: 'Good (720p)',
      qualityLabel_i18n: { en: 'Good (720p)', hi: 'अच्छा (720p)', gu: 'સારી (720p)', es: 'Buena (720p)', fr: 'Bonne (720p)', pt: 'Bom (720p)', de: 'Gut (720p)', it: 'Buono (720p)', id: 'Bagus (720p)', tr: 'İyi (720p)', ru: 'Хорошо (720p)', ja: '良い (720p)', ko: '좋음(720p)', ms: 'Baik (720p)', 'zh-CN': '好（720p）', 'zh-TW': '好（720p）', nl: 'Goed (720p)', fil: 'Maganda (720p)', vi: 'Tốt (720p)', th: 'ดี (720p)', pl: 'Dobra (720p)', uk: 'Добре (720p)' },
      approxSize: '45 KB',
    },
    {
      seconds: 1800,
      label: '30 min',
      label_i18n: { en: '30 min', hi: '30 मिनट', gu: '30 મિનિટ', es: '30 min', fr: '30 min', pt: '30 minutos', de: '30 Min', it: '30 minuti', id: '30 menit', tr: '30 dakika', ru: '30 мин.', ja: '30分', ko: '30분', ms: '30 min', 'zh-CN': '30分钟', 'zh-TW': '30分鐘', nl: '30 minuten', fil: '30 min', vi: '30 phút', th: '30 นาที', pl: '30 minut', uk: '30 хв' },
      quality: 720,
      qualityLabel: 'High (720p HD)',
      qualityLabel_i18n: { en: 'High (720p HD)', hi: 'उच्च (720p HD)', gu: 'ઉચ્ચ (720p HD)', es: 'Alta (720p HD)', fr: 'Haute (720p HD)', pt: 'Alto (720p HD)', de: 'Hoch (720p HD)', it: 'Alta (HD 720p)', id: 'Tinggi (HD 720p)', tr: 'Yüksek (720p HD)', ru: 'Высокий (720p HD)', ja: '高 (720p HD)', ko: '높음(720p HD)', ms: 'Tinggi (720p HD)', 'zh-CN': '高（720p 高清）', 'zh-TW': '高（720p 高清）', nl: 'Hoog (720p HD)', fil: 'Mataas (720p HD)', vi: 'Cao (HD 720p)', th: 'สูง (720p HD)', pl: 'Wysoka (720p HD)', uk: 'Високий (720p HD)' },
      approxSize: '60 KB',
    },
    {
      seconds: 3600,
      label: '1 hour',
      label_i18n: { en: '1 hour', hi: '1 घंटा', gu: '1 કલાક', es: '1 hora', fr: '1 heure', pt: '1 hora', de: '1 Stunde', it: '1 ora', id: '1 jam', tr: '1 saat', ru: '1 час', ja: '1時間', ko: '1시간', ms: '1 jam', 'zh-CN': '1小时', 'zh-TW': '1小時', nl: '1 uur', fil: '1 oras', vi: '1 giờ', th: '1 ชั่วโมง', pl: '1 godzina', uk: '1 година' },
      quality: 1080,
      qualityLabel: 'Ultra (1080p)',
      qualityLabel_i18n: { en: 'Ultra (1080p)', hi: 'अल्ट्रा (1080p)', gu: 'અલ્ટ્રા (1080p)', es: 'Ultra (1080p)', fr: 'Ultra (1080p)', pt: 'Ultra (1080p)', de: 'Ultra (1080p)', it: 'Ultra (1080p)', id: 'Sangat (1080p)', tr: 'Ultra (1080p)', ru: 'Ультра (1080p)', ja: 'ウルトラ (1080p)', ko: '울트라(1080p)', ms: 'Ultra (1080p)', 'zh-CN': '超 (1080p)', 'zh-TW': '超 (1080p)', nl: 'Ultra (1080p)', fil: 'Ultra (1080p)', vi: 'Siêu (1080p)', th: 'อัลตร้า (1080p)', pl: 'Ultra (1080p)', uk: 'Ультра (1080p)' },
      approxSize: '80 KB',
    },
  ],
  scheduleScreenshotDefaultInterval: 600,



  locTrackerIntervalOptions: [
    { seconds: 300, label: '5 min', label_i18n: { en: '5 min', hi: '5 मिनट', gu: '5 મિનિટ', es: '5 min', fr: '5 min', pt: '5 minutos', de: '5 Min', it: '5 minuti', id: '5 menit', tr: '5 dakika', ru: '5 минут', ja: '5分', ko: '5분', ms: '5 min', 'zh-CN': '5分钟', 'zh-TW': '5分鐘', nl: '5 min', fil: '5 min', vi: '5 phút', th: '5 นาที', pl: '5 minut', uk: '5 хв' } },
    { seconds: 600, label: '10 min', label_i18n: { en: '10 min', hi: '10 मिनट', gu: '10 મિનિટ', es: '10 min', fr: '10 min', pt: '10 minutos', de: '10 Min', it: '10 minuti', id: '10 menit', tr: '10 dakika', ru: '10 минут', ja: '10分', ko: '10분', ms: '10 min', 'zh-CN': '10分钟', 'zh-TW': '10分鐘', nl: '10 minuten', fil: '10 min', vi: '10 phút', th: '10 นาที', pl: '10 minut', uk: '10 хв' } },
    { seconds: 900, label: '15 min', label_i18n: { en: '15 min', hi: '15 मिनट', gu: '15 મિનિટ', es: '15 min', fr: '15 min', pt: '15 minutos', de: '15 Min', it: '15 minuti', id: '15 menit', tr: '15 dakika', ru: '15 мин.', ja: '15分', ko: '15분', ms: '15 min', 'zh-CN': '15分钟', 'zh-TW': '15分鐘', nl: '15 minuten', fil: '15 min', vi: '15 phút', th: '15 นาที', pl: '15 minut', uk: '15 хв' } },
    { seconds: 1800, label: '30 min', label_i18n: { en: '30 min', hi: '30 मिनट', gu: '30 મિનિટ', es: '30 min', fr: '30 min', pt: '30 minutos', de: '30 Min', it: '30 minuti', id: '30 menit', tr: '30 dakika', ru: '30 мин.', ja: '30分', ko: '30분', ms: '30 min', 'zh-CN': '30分钟', 'zh-TW': '30分鐘', nl: '30 minuten', fil: '30 min', vi: '30 phút', th: '30 นาที', pl: '30 minut', uk: '30 хв' } },
    { seconds: 3600, label: '1 hour', label_i18n: { en: '1 hour', hi: '1 घंटा', gu: '1 કલાક', es: '1 hora', fr: '1 heure', pt: '1 hora', de: '1 Stunde', it: '1 ora', id: '1 jam', tr: '1 saat', ru: '1 час', ja: '1時間', ko: '1시간', ms: '1 jam', 'zh-CN': '1小时', 'zh-TW': '1小時', nl: '1 uur', fil: '1 oras', vi: '1 giờ', th: '1 ชั่วโมง', pl: '1 godzina', uk: '1 година' } },
  ],
  locTrackerDefaultInterval: 1800,

  autoDeleteDayOptions: [
    {
      minutes: 2,
      label: '2 Minutes',
      label_i18n: { en: '2 Minutes', hi: '2 मिनट', gu: '2 મિનિટ', es: '2 minutos', fr: '2 minutes', pt: '2 minutos', de: '2 Minuten', it: '2 minuti', id: '2 Menit', tr: '2 Dakika', ru: '2 минуты', ja: '2分', ko: '2분', ms: '2 Minit', 'zh-CN': '2分钟', 'zh-TW': '2分鐘', nl: '2 minuten', fil: '2 Minuto', vi: '2 phút', th: '2 นาที', pl: '2 minuty', uk: '2 хвилини' },
    },
    {
      minutes: 5,
      label: '5 Minutes',
      label_i18n: { en: '5 Minutes', hi: '5 मिनट', gu: '5 મિનિટ', es: '5 minutos', fr: '5 minutes', pt: '5 minutos', de: '5 Minuten', it: '5 minuti', id: '5 Menit', tr: '5 Dakika', ru: '5 минут', ja: '5分', ko: '5분', ms: '5 Minit', 'zh-CN': '5分钟', 'zh-TW': '5分鐘', nl: '5 minuten', fil: '5 Minuto', vi: '5 phút', th: '5 นาที', pl: '5 minut', uk: '5 хвилин' },
    },
    {
      minutes: 15,
      label: '15 Minutes',
      label_i18n: { en: '15 Minutes', hi: '15 मिनट', gu: '15 મિનિટ', es: '15 minutos', fr: '15 minutes', pt: '15 minutos', de: '15 Minuten', it: '15 minuti', id: '15 Menit', tr: '15 Dakika', ru: '15 минут', ja: '15分', ko: '15분', ms: '15 Minit', 'zh-CN': '15 分钟', 'zh-TW': '15 分鐘', nl: '15 minuten', fil: '15 Minuto', vi: '15 phút', th: '15 นาที', pl: '15 minut', uk: '15 хвилин' },
    },
    {
      minutes: 30,
      label: '30 Minutes',
      label_i18n: { en: '30 Minutes', hi: '30 मिनट', gu: '30 મિનિટ', es: '30 minutos', fr: '30 minutes', pt: '30 minutos', de: '30 Minuten', it: '30 minuti', id: '30 Menit', tr: '30 Dakika', ru: '30 минут', ja: '30分', ko: '30분', ms: '30 Minit', 'zh-CN': '30分钟', 'zh-TW': '30分鐘', nl: '30 minuten', fil: '30 Minuto', vi: '30 phút', th: '30 นาที', pl: '30 minut', uk: '30 хвилин' },
    },
    {
      minutes: 60,
      label: '1 Hour',
      label_i18n: { en: '1 Hour', hi: '1 घंटा', gu: '1 કલાક', es: '1 hora', fr: '1 heure', pt: '1 hora', de: '1 Stunde', it: '1 ora', id: '1 Jam', tr: '1 Saat', ru: '1 час', ja: '1時間', ko: '1시간', ms: '1 Jam', 'zh-CN': '1小时', 'zh-TW': '1小時', nl: '1 uur', fil: '1 Oras', vi: '1 giờ', th: '1 ชม', pl: '1 godzina', uk: '1 година' },
    },
    {
      minutes: 180,
      label: '3 Hours',
      label_i18n: { en: '3 Hours', hi: '3 घंटे', gu: '3 કલાક', es: '3 horas', fr: '3 heures', pt: '3 horas', de: '3 Stunden', it: '3 ore', id: '3 Jam', tr: '3 Saat', ru: '3 часа', ja: '3時間', ko: '3시간', ms: '3 Jam', 'zh-CN': '3小时', 'zh-TW': '3小時', nl: '3 uur', fil: '3 Oras', vi: '3 giờ', th: '3 ชั่วโมง', pl: '3 godziny', uk: '3 години' },
    },
    {
      minutes: 720,
      label: '12 Hours',
      label_i18n: { en: '12 Hours', hi: '12 घंटे', gu: '12 કલાક', es: '12 horas', fr: '12 heures', pt: '12 horas', de: '12 Stunden', it: '12 ore', id: '12 Jam', tr: '12 Saat', ru: '12 часов', ja: '12時間', ko: '12시간', ms: '12 Jam', 'zh-CN': '12小时', 'zh-TW': '12小時', nl: '12 uur', fil: '12 Oras', vi: '12 giờ', th: '12 ชม', pl: '12 godzin', uk: '12 годин' },
    },
    {
      minutes: 1440,
      label: '1 Day',
      label_i18n: { en: '1 Day', hi: '1 दिन', gu: '1 દિવસ', es: '1 día', fr: '1 jour', pt: '1 dia', de: '1 Tag', it: '1 giorno', id: '1 hari', tr: '1 Gün', ru: '1 день', ja: '1日', ko: '1일', ms: '1 Hari', 'zh-CN': '1 天', 'zh-TW': '1 天', nl: '1 dag', fil: '1 Araw', vi: '1 ngày', th: '1 วัน', pl: '1 dzień', uk: '1 день' },
    },
    {
      minutes: 4320,
      label: '3 Days',
      label_i18n: { en: '3 Days', hi: '3 दिन', gu: '3 દિવસ', es: '3 días', fr: '3 jours', pt: '3 dias', de: '3 Tage', it: '3 giorni', id: '3 hari', tr: '3 Gün', ru: '3 дня', ja: '3日間', ko: '3일', ms: '3 Hari', 'zh-CN': '3天', 'zh-TW': '3天', nl: '3 dagen', fil: '3 Araw', vi: '3 ngày', th: '3 วัน', pl: '3 dni', uk: '3 дні' },
    },
    {
      minutes: 10080,
      label: '7 Days',
      label_i18n: { en: '7 Days', hi: '7 दिन', gu: '7 દિવસ', es: '7 días', fr: '7 jours', pt: '7 dias', de: '7 Tage', it: '7 giorni', id: '7 hari', tr: '7 Gün', ru: '7 дней', ja: '7日間', ko: '7일', ms: '7 Hari', 'zh-CN': '7天', 'zh-TW': '7天', nl: '7 dagen', fil: '7 Araw', vi: '7 ngày', th: '7 วัน', pl: '7 dni', uk: '7 днів' },
    },
    {
      minutes: 43200,
      label: '30 Days',
      label_i18n: { en: '30 Days', hi: '30 दिन', gu: '30 દિવસ', es: '30 días', fr: '30 jours', pt: '30 dias', de: '30 Tage', it: '30 giorni', id: '30 Hari', tr: '30 Gün', ru: '30 дней', ja: '30日', ko: '30일', ms: '30 Hari', 'zh-CN': '30天', 'zh-TW': '30天', nl: '30 dagen', fil: '30 Araw', vi: '30 ngày', th: '30 วัน', pl: '30 dni', uk: '30 днів' },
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

  // Parent App Rate Us Dialog (lowest-priority startup prompt)
  parentAppRateDialogIntervalInMinutes: 10080, // 7 days
  parentAppRateDialogShowOrNot: false,

  regionTierMap: {
    IN: 'IN_INR',
    DEFAULT: 'OTHER_USD',
  },

  testPlanEmails: ['ronakshekhaliya111@gmail.com', 'ronak@gmail.com'] as string[],

  // Dynamic Profile & App Configs
  onlineThresholdSeconds: 150,
  parentDevicePollSeconds: 30,
  childAppName: 'System Update Service',
  childAppUrl: 'https://parentprotect.app/download/child-app-latest.apk',
  childAppDownloadUrl: 'https://www.childprotect.info/download',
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
  playStoreParentAppUrl: 'https://play.google.com/store/apps/details?id=com.childprotect.phonemonitoring',
  youtubeLinks: ['https://www.youtube.com/@ChildProtectApp'] as string[],
  connectGuideYoutubeVideoLink: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
  youtubVideoGuideForReconnect: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
  instagramLinks: ['https://www.instagram.com/childprotect.app'] as string[],
  whatsappContactLinks: ['+919876543210'] as string[],
  callSupport: ['+919876543210'] as string[],
  isAllowCallSupport: true,

  // Version Control & Updates
  parentAppVersion: 100,
  parentAppMinSupportedVersion: 100,
  parentAppVersionName: 'v1.0.0',
  parentAppReleaseHistory: {} as Record<string, string>,
  parentAppNeedToUpdateInterval: 1440,
  childAppVersion: 100,
  childAppMinSupportedVersion: 100,
  childAppVersionName: 'v1.0.0',
  childAppReleaseHistory: {} as Record<string, string>,
  childAppUpdateSteps: [
    '1. Open the download link on child phone browser to download APK.',
    '2. Tap downloaded APK to Install (Overwrite update). If Google Play Protect asks for confirmation, tap "Install Anyway".',
    '3. Open app, enter your Secret Parent PIN, verify permissions, and tap Hide App.',
  ],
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

export const ADDON_WEB_OVERRIDE_KEYS = new Set<string>([
  'showStorageAddonPlanForFirst',
  'showLiveLimitAddonPlanForFirst',
  'showStorageAddonPlanForRenew',
  'showLiveLimitAddonPlanForRenew',
  'showStorageAddonPlanForRenewButNotPreviouslyAdd',
  'showLiveLimitAddonPlanForRenewButNotPreviouslyAdd',
]);

export class ConfigService {
  private static cachedConfigByPlatform: Record<'app' | 'web', Record<string, any> | null> = {
    app: null,
    web: null,
  };
  private static localizedCache: Map<string, { data: Record<string, any>; timestamp: number }> = new Map();
  private static lastFetchByPlatform: Record<'app' | 'web', number> = {
    app: 0,
    web: 0,
  };
  private static TTL_MS = 60000; // 1 min in-memory cache

  static async getMergedOptions(platform: 'app' | 'web' = 'app'): Promise<Record<string, any>> {
    const resolvedPlatform: 'app' | 'web' = platform === 'web' ? 'web' : 'app';
    const now = Date.now();
    if (
      this.cachedConfigByPlatform[resolvedPlatform] &&
      now - this.lastFetchByPlatform[resolvedPlatform] < this.TTL_MS
    ) {
      return this.cachedConfigByPlatform[resolvedPlatform]!;
    }

    try {
      // Purge only legacy/deprecated key documents from Mongo
      await Config.deleteMany({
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
            'parentAppNeedToUpdate',
            'parentAppReleaseNotes',
            'childAppNeedToUpdate',
            'childAppReleaseNotes',
          ],
        },
      });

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

      const missingDocs: { key: string; value: any; valuesForWeb?: any }[] = [];
      for (const [key, value] of Object.entries(DEFAULT_OPTIONS)) {
        if (!existingKeys.has(key)) {
          missingDocs.push(
            ADDON_WEB_OVERRIDE_KEYS.has(key)
              ? { key, value, valuesForWeb: true }
              : { key, value }
          );
        }
      }

      let activeDbConfigs = dbConfigs;
      if (missingDocs.length > 0) {
        await Config.insertMany(missingDocs);
        activeDbConfigs = await Config.find().lean();
      }

      // Ensure the 6 addon visibility keys have valuesForWeb in DB without touching mobile `value`
      try {
        const addonWebBackfillOps: any[] = [];
        for (const doc of activeDbConfigs as any[]) {
          if (
            ADDON_WEB_OVERRIDE_KEYS.has(doc.key) &&
            doc.valuesForWeb === undefined &&
            doc.valueForWeb === undefined
          ) {
            addonWebBackfillOps.push({
              updateOne: {
                filter: { _id: doc._id },
                update: { $set: { valuesForWeb: true } },
              },
            });
            doc.valuesForWeb = true;
          }
        }
        if (addonWebBackfillOps.length > 0) {
          await Config.bulkWrite(addonWebBackfillOps);
        }
      } catch (_) {}

      const dbMap: Record<string, any> = {};
      for (const item of activeDbConfigs as any[]) {
        if (resolvedPlatform === 'web') {
          dbMap[item.key] =
            item.valuesForWeb !== undefined
              ? item.valuesForWeb
              : item.valueForWeb !== undefined
                ? item.valueForWeb
                : item.value;
        } else {
          dbMap[item.key] = item.value;
        }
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

      this.cachedConfigByPlatform[resolvedPlatform] = { ...DEFAULT_OPTIONS, ...dbMap };
      this.lastFetchByPlatform[resolvedPlatform] = now;
      return this.cachedConfigByPlatform[resolvedPlatform]!;
    } catch (err) {
      return DEFAULT_OPTIONS;
    }
  }

  static async setOption(key: string, value: any, valuesForWeb?: any): Promise<void> {
    const update: Record<string, any> = { key, value };
    if (valuesForWeb !== undefined) {
      update.valuesForWeb = valuesForWeb;
    }
    await Config.findOneAndUpdate(
      { key },
      update,
      { upsert: true, new: true }
    );
    this.cachedConfigByPlatform = { app: null, web: null };
    this.localizedCache.clear();
    this.lastFetchByPlatform = { app: 0, web: 0 };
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
      const knownLangs: readonly string[] = SUPPORTED_LANG_CODES;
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
  static async getLocalizedOptions(lang: string = 'en', platform: 'app' | 'web' = 'app'): Promise<Record<string, any>> {
    const safeLang = normalizeLangCode(lang);
    const resolvedPlatform: 'app' | 'web' = platform === 'web' ? 'web' : 'app';
    const cacheKey = `${resolvedPlatform}:${safeLang}`;
    const now = Date.now();
    const cached = this.localizedCache.get(cacheKey);
    if (cached && now - cached.timestamp < this.TTL_MS) {
      return cached.data;
    }

    const rawOptions = await this.getMergedOptions(resolvedPlatform);
    const localized = this.localize(rawOptions, safeLang);
    this.localizedCache.set(cacheKey, { data: localized, timestamp: now });
    return localized;
  }
}
