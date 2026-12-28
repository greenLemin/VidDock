/**
 * Shared URL validation and sanitization for popup poster thumbnails and
 * user-initiated inline media previews.
 */

export interface PosterUrlContext {
  pageUrl?: string;
  mediaUrl?: string;
}

export interface PreviewUrlContext {
  pageUrl?: string;
}

export type PreviewBlockReason = 'invalid' | 'scheme' | 'credentials' | 'private-host' | 'http-downgrade';

export type PreviewUrlValidationResult =
  { ok: true; url: string } | { ok: false; code: PreviewBlockReason; reason: string };

export function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

/** Private, loopback, link-local, CGNAT, localhost and unspecified hosts. */
export function isPrivateHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    if (/^fe[89ab]/.test(host)) return true; // fe80::/10 link-local
    if (/^f[cd]/.test(host)) return true; // fc00::/7 unique-local
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice('::ffff:'.length);
      if (mapped.includes('.')) return isPrivateHostname(mapped);
      const hexParts = mapped.split(':');
      if (hexParts.length === 2 && hexParts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) {
        const hi = parseInt(hexParts[0]!, 16);
        const lo = parseInt(hexParts[1]!, 16);
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateHostname(ipv4);
      }
      return true;
    }
    return false;
  }
  const octets = host.split('.');
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    const first = Number(octets[0]);
    const second = Number(octets[1]);
    return (
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    );
  }
  return false;
}

export function hostnameOf(raw: string | undefined): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const host = normalizeHostname(new URL(raw).hostname);
    return host || null;
  } catch {
    return null;
  }
}

export function schemeOf(raw: string | undefined): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    return new URL(raw).protocol;
  } catch {
    return null;
  }
}

/**
 * Defense-in-depth for poster thumbnails. A thumbnail is rendered only when
 * all of these hold: absolute https (or http on an http page) URL, no embedded
 * credentials, no private/loopback/link-local host, and the thumbnail host is
 * the item page or media host. This stops a hostile page's poster metadata from
 * turning the popup into a cross-origin beacon. Otherwise the caller renders
 * the inline-SVG fallback and no img.src is ever assigned.
 */
export function sanitizePosterUrl(raw: unknown, context: PosterUrlContext = {}): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;

  const host = normalizeHostname(parsed.hostname);
  if (!host || isPrivateHostname(host)) return null;

  const allowedHosts = new Set(
    [hostnameOf(context.pageUrl), hostnameOf(context.mediaUrl)].filter((value): value is string => value !== null),
  );
  if (allowedHosts.size === 0 || !allowedHosts.has(host)) return null;

  // Plain http is only acceptable when the page itself is plain http.
  if (parsed.protocol === 'http:' && schemeOf(context.pageUrl) !== 'http:') return null;

  return parsed.href;
}

/**
 * Validate a user-initiated preview media or manifest URL.
 *
 * Unlike passive poster thumbnails, user-initiated previews may load media from
 * public cross-origin CDNs, while still blocking non-http(s) schemes, embedded
 * credentials, HTTP downgrades on HTTPS pages, and private/loopback/link-local
 * hosts.
 */
export function validatePreviewUrl(raw: unknown, context: PreviewUrlContext = {}): PreviewUrlValidationResult {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'invalid', reason: 'Preview unavailable: missing or invalid stream URL.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, code: 'invalid', reason: 'Preview unavailable: missing or invalid stream URL.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'invalid', reason: 'Preview unavailable: invalid stream URL.' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, code: 'scheme', reason: 'Preview blocked: only HTTP(S) stream URLs can be previewed.' };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: 'credentials',
      reason: 'Preview blocked: stream URL contains embedded credentials.',
    };
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host || isPrivateHostname(host)) {
    return {
      ok: false,
      code: 'private-host',
      reason: 'Preview blocked for private or local network URLs. Download controls remain available.',
    };
  }
  if (parsed.protocol === 'http:' && schemeOf(context.pageUrl) !== 'http:') {
    return {
      ok: false,
      code: 'http-downgrade',
      reason: 'Preview blocked: insecure HTTP stream cannot be previewed from an HTTPS page.',
    };
  }
  return { ok: true, url: parsed.href };
}

/** Return a sanitized preview URL or null when blocked. */
export function sanitizePreviewUrl(raw: unknown, context: PreviewUrlContext = {}): string | null {
  const result = validatePreviewUrl(raw, context);
  return result.ok ? result.url : null;
}
