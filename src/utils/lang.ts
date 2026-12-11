export const SUPPORTED_LANG_CODES = [
  'en',
  'hi',
  'gu',
  'es',
  'pt',
  'fr',
  'de',
  'it',
  'id',
  'tr',
  'ru',
  'ja',
  'ko',
  'ms',
  'zh-CN',
  'zh-TW',
  'nl',
  'fil',
  'vi',
  'th',
  'pl',
  'uk',
] as const;

export type SupportedLangCode = (typeof SUPPORTED_LANG_CODES)[number];

export interface SupportedLanguageConfig {
  code: SupportedLangCode;
  name: string;
  nativeName: string;
  isActiveForWeb: boolean;
  isActiveForChildApp: boolean;
  isActiveForWebApp: boolean;
}

export const SUPPORTED_LANGUAGES_CONFIG: SupportedLanguageConfig[] = [
  { code: 'en', name: 'English', nativeName: 'English', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'gu', name: 'Gujarati', nativeName: 'ગુજરાતી', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'es', name: 'Spanish', nativeName: 'Español', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'pt', name: 'Portuguese', nativeName: 'Português', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'fr', name: 'French', nativeName: 'Français', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'de', name: 'German', nativeName: 'Deutsch', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'it', name: 'Italian', nativeName: 'Italiano', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'tr', name: 'Turkish', nativeName: 'Türkçe', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'ru', name: 'Russian', nativeName: 'Русский', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'ja', name: 'Japanese', nativeName: '日本語', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'ko', name: 'Korean', nativeName: '한국어', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'ms', name: 'Malay', nativeName: 'Bahasa Melayu', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'zh-CN', name: 'Chinese (Simplified)', nativeName: '简体中文', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'zh-TW', name: 'Chinese (Traditional)', nativeName: '繁體中文', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'nl', name: 'Dutch', nativeName: 'Nederlands', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'fil', name: 'Filipino', nativeName: 'Filipino', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'vi', name: 'Vietnamese', nativeName: 'Tiếng Việt', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'th', name: 'Thai', nativeName: 'ไทย', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'pl', name: 'Polish', nativeName: 'Polski', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
  { code: 'uk', name: 'Ukrainian', nativeName: 'Українська', isActiveForWeb: true, isActiveForChildApp: true, isActiveForWebApp: true },
];

const SUPPORTED_SET = new Set<string>(SUPPORTED_LANG_CODES);

/**
 * Normalizes a query/header language value (e.g. "zh-CN", "zh_TW", "en-US,en;q=0.9", "tl")
 * into one of the 22 supported language codes, preserving regional Chinese variants.
 */
export function normalizeLangCode(raw: unknown): SupportedLangCode {
  const first = Array.isArray(raw) ? raw[0] : raw;
  const primary = String(first || 'en')
    .split(',')[0]
    .split(';')[0]
    .trim()
    .replace(/_/g, '-');

  if (!primary) return 'en';
  const lower = primary.toLowerCase();

  if (lower === 'zh-cn' || lower === 'zh-sg' || lower === 'zh-hans' || lower === 'zh') {
    return 'zh-CN';
  }
  if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo' || lower === 'zh-hant') {
    return 'zh-TW';
  }
  if (lower === 'tl' || lower === 'fil') {
    return 'fil';
  }
  if (lower === 'in') {
    return 'id';
  }

  const base = lower.split('-')[0];
  if (SUPPORTED_SET.has(base)) {
    return base as SupportedLangCode;
  }
  return 'en';
}
