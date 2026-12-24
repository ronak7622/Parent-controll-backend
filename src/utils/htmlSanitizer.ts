/**
 * Sanitizes blog HTML content before returning it to clients for dangerouslySetInnerHTML.
 * Strips dangerous tags (<script>, <style>, <iframe>, <object>, <embed>, <svg>, <form>, etc.),
 * inline event handlers (on*="..."), and javascript:/vbscript:/data:text/html URLs.
 */
export function sanitizeBlogHtml(rawHtml: string): string {
  if (!rawHtml || typeof rawHtml !== 'string') return '';

  let html = rawHtml;

  // Remove dangerous block tags and their inner content
  html = html.replace(
    /<\s*(script|style|iframe|object|embed|svg|math|form|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
    ''
  );

  // Remove self-closing or unclosed dangerous tags
  html = html.replace(
    /<\s*\/?\s*(script|style|iframe|object|embed|svg|math|form|input|button|textarea|select|meta|link|base)\b[^>]*>/gi,
    ''
  );

  // Strip inline event handlers (onclick, onerror, onload, etc.)
  html = html.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Strip style="..." attributes to prevent CSS expression/url() injection
  html = html.replace(/\s+style\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Neutralize javascript:, vbscript:, and data:text/html URLs in href/src/xlink:href (quoted or unquoted)
  html = html.replace(
    /(\s(?:href|src|xlink:href)\s*=\s*(?:"|')?)\s*(?:javascript|vbscript|data\s*:\s*text\/html)\s*:[^\s>"']*/gi,
    '$1#'
  );
  // Strip entity-encoded schemes in href/src/xlink:href (e.g. &#106;avascript:)
  html = html.replace(
    /(\s(?:href|src|xlink:href)\s*=\s*(?:"|')?)\s*&#[^>\s"']*/gi,
    '$1#'
  );

  // For <img> tags, allow https: sources only (strip any non-https <img>)
  html = html.replace(/<img\b([^>]*)>/gi, (full, attrs: string) => {
    const srcMatch = attrs.match(/\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const srcVal = (srcMatch?.[1] || srcMatch?.[2] || srcMatch?.[3] || '').trim();
    if (!/^https:\/\/\S+/i.test(srcVal)) {
      return '';
    }
    return full;
  });

  return html.trim();
}
