/**
 * Sanitizes blog HTML content before returning it to clients for dangerouslySetInnerHTML.
 * Uses a multi-pass fixed-point loop to neutralize nested/obfuscated dangerous tags
 * (e.g. <scr<script>ipt>), inline event handlers (on*="..."), style attributes,
 * and javascript:/vbscript:/data: non-image URLs while preserving legitimate blog formatting.
 */
const DANGEROUS_BLOCK_TAG_RE =
  /<\s*(script|style|iframe|object|embed|svg|math|form|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const DANGEROUS_VOID_OR_UNCLOSED_RE =
  /<\s*\/?\s*(script|style|iframe|object|embed|svg|math|form|input|button|textarea|select|meta|link|base|noscript|template)\b[^>]*>/gi;
const EVENT_HANDLER_RE = /[\s/]+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>/]+)/gi;
const STYLE_ATTR_RE = /[\s/]+style\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>/]+)/gi;
const DANGEROUS_URL_ATTR_RE =
  /([\s/](?:href|src|xlink:href|formaction|action)\s*=\s*(?:"|')?)\s*(?:javascript|vbscript|data\s*:\s*(?!image\/(?:png|jpeg|jpg|gif|webp)\b)[^\s>"']*)\s*:?[^\s>"']*/gi;
const ENTITY_SCHEME_ATTR_RE =
  /([\s/](?:href|src|xlink:href|formaction|action)\s*=\s*(?:"|')?)\s*&#[^>\s"']*/gi;
const ALLOWED_TAGS = new Set([
  'a', 'abbr', 'b', 'blockquote', 'br', 'code', 'del', 'div', 'em', 'figcaption',
  'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'li',
  'mark', 'ol', 'p', 'pre', 's', 'small', 'span', 'strong', 'sub', 'sup', 'table',
  'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
]);

export function sanitizeBlogHtml(rawHtml: string): string {
  if (!rawHtml || typeof rawHtml !== 'string') return '';

  let html = rawHtml;
  // Remove HTML comments that can hide payloads across parsers
  html = html.replace(/<!--[\s\S]*?-->/g, '');

  // Iterate until fixed-point (capped at 10 passes) to defeat nested tag bypasses like <scr<script>ipt>
  for (let pass = 0; pass < 10; pass++) {
    const prev = html;
    html = html.replace(DANGEROUS_BLOCK_TAG_RE, '');
    html = html.replace(DANGEROUS_VOID_OR_UNCLOSED_RE, '');
    html = html.replace(EVENT_HANDLER_RE, '');
    html = html.replace(STYLE_ATTR_RE, '');
    html = html.replace(DANGEROUS_URL_ATTR_RE, '$1#');
    html = html.replace(ENTITY_SCHEME_ATTR_RE, '$1#');

    // Enforce tag allowlist: strip any unknown HTML tag while keeping its inner text
    html = html.replace(/<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9:-]*)\b[^>]*>/g, (full, _slash: string, tag: string) => {
      return ALLOWED_TAGS.has(tag.toLowerCase()) ? full : '';
    });

    if (html === prev) break;
  }

  // For <img> tags, allow https: sources only (strip any non-https <img>)
  html = html.replace(/<img\b([^>]*)>/gi, (full, attrs: string) => {
    const srcMatch = attrs.match(/[\s/]src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>/]+))/i);
    const srcVal = (srcMatch?.[1] || srcMatch?.[2] || srcMatch?.[3] || '').trim();
    if (!/^https:\/\/\S+/i.test(srcVal)) {
      return '';
    }
    return full;
  });

  return html.trim();
}
