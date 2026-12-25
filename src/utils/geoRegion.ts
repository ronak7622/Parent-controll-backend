import { Request } from 'express';
import geoip from 'geoip-lite';

export type BillingRegion = 'IN_INR' | 'OTHER_USD';

const INVALID_COUNTRY_CODES = new Set(['', 'XX', 'T1', 'UNKNOWN', 'NULL', 'UNDEFINED']);

function normalizeIp(raw: string): string {
  let ip = raw.trim();
  if (!ip) return '';
  // Remove IPv6 brackets if present, e.g. [::1]
  if (ip.startsWith('[') && ip.includes(']')) {
    ip = ip.slice(1, ip.indexOf(']'));
  }
  // Strip IPv4-mapped IPv6 prefix
  if (ip.toLowerCase().startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  // Strip :port from IPv4:port
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
    ip = ip.split(':')[0];
  }
  return ip;
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  if (!ip) return true;
  if (ip === '::1' || ip === '::' || ip === '0.0.0.0') return true;
  if (ip.startsWith('127.')) return true;
  if (ip.startsWith('10.')) return true;
  if (ip.startsWith('192.168.')) return true;
  if (ip.startsWith('169.254.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  const lower = ip.toLowerCase();
  if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
  return false;
}

function headerValues(val: string | string[] | undefined): string[] {
  if (!val) return [];
  const joined = Array.isArray(val) ? val.join(',') : val;
  return joined
    .split(',')
    .map(normalizeIp)
    .filter(Boolean);
}

/**
 * Extracts the best client public IP from Express + reverse-proxy headers (Caddy, Cloudflare, Nginx, ALB).
 */
export function extractClientIp(req: Request): string | null {
  const trustProxyHeaders = process.env.TRUST_EDGE_COUNTRY_HEADERS === 'true' || process.env.NODE_ENV !== 'production';
  const candidates: string[] = trustProxyHeaders
    ? [
        ...headerValues(req.headers['cf-connecting-ip']),
        ...headerValues(req.headers['x-real-ip']),
        ...headerValues(req.headers['x-forwarded-for']),
        ...headerValues(req.ip),
        ...headerValues(req.socket?.remoteAddress),
      ]
    : [
        ...headerValues(req.ip),
        ...headerValues(req.socket?.remoteAddress),
      ];

  for (const ip of candidates) {
    if (!isPrivateOrLoopbackIp(ip)) {
      return ip;
    }
  }
  return candidates[0] || null;
}

/**
 * Resolves the client ISO country code (e.g. 'IN', 'US', 'GB') or explicit region override:
 * 1. Explicit query param (?region= or ?country=)
 * 2. Edge/CDN country header (cf-ipcountry, x-vercel-ip-country, cloudfront-viewer-country, x-country-code)
 * 3. Offline MaxMind GeoLite2 lookup on client public IP via geoip-lite
 * 4. Fallback 'IN' only for local/private dev IPs or unmapped addresses
 */
export function resolveClientCountryCode(req: Request, explicitOverride?: string): string {
  const clientIp = extractClientIp(req);
  const isProdPublic = process.env.NODE_ENV === 'production' && Boolean(clientIp && !isPrivateOrLoopbackIp(clientIp));

  // Explicit server-passed override is always allowed; client-supplied ?region= / x-country-code
  // are only honored in non-production or loopback dev environments to prevent USD -> INR spoofing.
  const overrideRaw = String(
    explicitOverride || (!isProdPublic ? (req.query.region || req.query.country || '') : '')
  )
    .trim()
    .toUpperCase();
  if (overrideRaw && !INVALID_COUNTRY_CODES.has(overrideRaw)) {
    return overrideRaw;
  }

  const trustEdgeCountry = process.env.TRUST_EDGE_COUNTRY_HEADERS === 'true' || !isProdPublic;
  const headerCountryCandidates = trustEdgeCountry
    ? [
        req.headers['cf-ipcountry'],
        req.headers['x-vercel-ip-country'],
        req.headers['cloudfront-viewer-country'],
        ...(!isProdPublic ? [req.headers['x-country-code']] : []),
      ]
    : [];
  for (const rawHeader of headerCountryCandidates) {
    const code = String(Array.isArray(rawHeader) ? rawHeader[0] : rawHeader || '')
      .trim()
      .toUpperCase();
    if (code && !INVALID_COUNTRY_CODES.has(code)) {
      return code;
    }
  }

  if (clientIp && !isPrivateOrLoopbackIp(clientIp)) {
    const geo = geoip.lookup(clientIp);
    const geoCountry = String(geo?.country || '').trim().toUpperCase();
    if (geoCountry && !INVALID_COUNTRY_CODES.has(geoCountry)) {
      return geoCountry;
    }
  }

  return 'IN';
}

/**
 * Resolves billing currency tier ('IN_INR' vs 'OTHER_USD') from country/IP + ConfigService regionTierMap.
 */
export function resolveBillingRegion(
  req: Request,
  regionTierMap?: Record<string, string>,
  explicitOverride?: string
): { resolvedRegion: BillingRegion; countryCode: string; clientIp: string | null } {
  const clientIp = extractClientIp(req);
  const countryCode = resolveClientCountryCode(req, explicitOverride);
  const mapped = (regionTierMap && regionTierMap[countryCode]) || countryCode;
  const resolvedRegion: BillingRegion = mapped === 'IN_INR' || mapped === 'IN' ? 'IN_INR' : 'OTHER_USD';
  return { resolvedRegion, countryCode, clientIp };
}

/**
 * Formats an ISO-2 country code (e.g. 'US') into a human-readable English country name ('United States').
 */
export function formatCountryDisplayName(countryCode: string): string {
  const code = String(countryCode || '').trim().toUpperCase();
  if (!code || INVALID_COUNTRY_CODES.has(code)) return 'India';
  if (code === 'IN' || code === 'IN_INR') return 'India';
  if (code === 'US') return 'United States';
  if (code === 'GB') return 'United Kingdom';
  if (code === 'AE') return 'UAE';
  try {
    const dn = new Intl.DisplayNames(['en'], { type: 'region' });
    return dn.of(code) || code;
  } catch {
    return code;
  }
}
