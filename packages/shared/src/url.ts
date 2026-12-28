/** URL helpers and stream classification. */

export type UrlClass =
  | { type: 'hls' }
  | { type: 'dash' }
  | { type: 'direct'; audioOnly: boolean; ext: string }
  | { type: 'subtitle' }
  | { type: 'segment' }
  | { type: 'ignore' };

const DIRECT_VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv', 'ogv']);
const DIRECT_AUDIO_EXT = new Set(['mp3', 'm4a', 'ogg', 'oga', 'opus', 'flac', 'wav', 'aac']);
const SEGMENT_EXT = new Set(['ts', 'm4s', 'm4f', 'cmfv', 'cmfa', 'fmp4', 'key', 'vtt-seg']);
/**
 * Parameters that never affect resource identity, regardless of their value. Signed URL
 * signatures/expiries can be short (`Signature=abcdef`), so length-based heuristics must not
 * decide whether these are stripped.
 */
const ALWAYS_VOLATILE_PARAMS = new Set([
  'token',
  'access_token',
  'auth_key',
  'jwt',
  'md5',
  'hash',
  'sig',
  'signature',
  'expires',
  'expire',
  'exp',
  'hdnts',
  'hmac',
  'policy',
  'key-pair-id',
  '__gda__',
  'range',
  'bytestart',
  'byteend',
]);

/**
 * Parameter names that *may* carry a rotating signature/expiry but are also used for semantic
 * values. They are only removed when their value looks opaque (see `looksLikeSignatureOrExpiry`),
 * so `t=120` (start offset), `e=1` (episode) and similar stay part of the key.
 */
const AMBIGUOUS_VOLATILE_PARAMS = new Set(['t', 'ts', 'timestamp', 'e', 'st', 'cb', 'rand', 'nocache']);

/** Tracking parameters that never affect the resource identity. */
const ALWAYS_IGNORED_PARAMS = new Set(['fbclid', 'gclid']);

function isAlwaysIgnoredParam(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('utm_') || ALWAYS_IGNORED_PARAMS.has(lower) || lower.startsWith('x-amz-');
}

/**
 * True when a volatile-looking parameter's value is an opaque token/epoch rather than a short
 * semantic value. Short values (t=120, e=2) must remain part of the key.
 */
function looksLikeSignatureOrExpiry(value: string): boolean {
  const v = value.trim();
  if (!v) return true;

  // Epoch seconds (>= 2001) / milliseconds. Short numbers stay semantic.
  if (/^\d+$/.test(v)) return Number(v) >= 1_000_000_000;

  // Dates and human-readable slugs are semantic even when long: `t=lecture-03-recording`,
  // `e=2023-10-27`. Opaque signatures/expiries are hex/base64 blobs without word-like segments.
  if (/^\d{4}-\d{2}-\d{2}(?:[T _-].*)?$/.test(v)) return false;
  if (looksLikeWordSlug(v)) return false;

  if (v.length < 12) return false;

  // Hex digests (md5/sha1/sha256, ids).
  if (/^[0-9a-f]+$/i.test(v)) return true;

  // Base64/base64url-ish opaque values (JWT, hdnts, CloudFront signatures, ...).
  return /^[A-Za-z0-9\-_+/=.~%:]+$/.test(v);
}

/**
 * `lecture-03-recording`, `part_2_of_5`, `season-1-episode-4` are content, not signatures. An
 * opaque blob such as `a1b2c3d4e5f6` or `st=123~exp=456` is not word-like and is treated
 * elsewhere as a rotating signature.
 */
function looksLikeWordSlug(value: string): boolean {
  if (!/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+$/.test(value)) return false;
  const parts = value.split(/[-_]/);
  if (parts.length < 2 || parts.length > 12) return false;
  return parts.every((part) => part.length <= 24) && parts.some((part) => /[A-Za-z]{3,}/.test(part));
}

function isVolatileParam(name: string, value: string): boolean {
  if (isAlwaysIgnoredParam(name)) return true;
  const lower = name.toLowerCase();
  if (ALWAYS_VOLATILE_PARAMS.has(lower)) return true;
  if (!AMBIGUOUS_VOLATILE_PARAMS.has(lower)) return false;
  return looksLikeSignatureOrExpiry(value);
}

/** True when a parameter never contributes to the identity of an SPA route. */
function isRouteVolatileParam(name: string): boolean {
  if (isAlwaysIgnoredParam(name)) return true;
  const lower = name.toLowerCase();
  return ALWAYS_VOLATILE_PARAMS.has(lower) || AMBIGUOUS_VOLATILE_PARAMS.has(lower);
}

const AD_HOST_PATTERNS = [
  /(^|\.)doubleclick\.net$/,
  /(^|\.)googlesyndication\.com$/,
  /(^|\.)googleadservices\.com$/,
  /(^|\.)imasdk\.googleapis\.com$/,
  /(^|\.)moatads\.com$/,
  /(^|\.)scorecardresearch\.com$/,
  /(^|\.)adnxs\.com$/,
  /(^|\.)adsrvr\.org$/,
  /(^|\.)advertising\.com$/,
  /(^|\.)taboola\.com$/,
  /(^|\.)outbrain\.com$/,
  /(^|\.)criteo\.(com|net)$/,
  /(^|\.)pubmatic\.com$/,
  /(^|\.)rubiconproject\.com$/,
  /(^|\.)spotxchange\.com$/,
  /(^|\.)freewheel\.tv$/,
  /(^|\.)google-analytics\.com$/,
  /(^|\.)facebook\.net$/,
  /(^|\.)hotjar\.com$/,
];
const AD_PATH_PATTERNS = [/\/ads?\//i, /\/vast[/.?]/i, /\/adserver/i, /[/_-]preroll/i, /\/pixel[/.?]/i, /\/beacon/i];

export function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function parseUrl(value: string, base?: string): URL | undefined {
  try {
    return new URL(value, base);
  } catch {
    return undefined;
  }
}

export function resolveUrl(ref: string, base: string): string {
  return new URL(ref, base).toString();
}

export function getExtension(url: string): string {
  const u = parseUrl(url);
  if (!u) return '';
  const last = u.pathname.split('/').pop() ?? '';
  const idx = last.lastIndexOf('.');
  if (idx < 0) return '';
  return last.slice(idx + 1).toLowerCase();
}

export function isAdOrTracker(url: string): boolean {
  const u = parseUrl(url);
  if (!u) return true;
  const host = u.hostname.toLowerCase();
  if (AD_HOST_PATTERNS.some((p) => p.test(host))) return true;
  return AD_PATH_PATTERNS.some((p) => p.test(u.pathname));
}

/** Heuristic: does this URL look like one media segment of a larger stream? */
export function isLikelySegment(url: string): boolean {
  const u = parseUrl(url);
  if (!u) return false;
  const ext = getExtension(url);
  if (SEGMENT_EXT.has(ext)) return true;
  if (/\/(seg|segment|chunk|frag|fragment)[-_]?\d+/i.test(u.pathname)) return true;
  if (/[-_/]\d+\.(m4s|ts|aac|mp4)$/i.test(u.pathname) && ext !== 'mp4') return true;
  if (/\/(init|initialization)[^/]*\.(mp4|m4s)$/i.test(u.pathname)) return true;
  if (u.searchParams.has('bytestart') || u.searchParams.has('range')) return true;
  return false;
}

export function classifyUrl(url: string, contentType?: string): UrlClass {
  if (!isHttpUrl(url)) return { type: 'ignore' };
  if (isAdOrTracker(url)) return { type: 'ignore' };
  const ext = getExtension(url);
  const ct = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';

  if (ext === 'm3u8' || ext === 'm3u' || /mpegurl/.test(ct)) return { type: 'hls' };
  if (ext === 'mpd' || ct === 'application/dash+xml') return { type: 'dash' };
  if (ext === 'vtt' || ext === 'srt' || ext === 'ttml' || ct === 'text/vtt') return { type: 'subtitle' };
  if (ct === 'video/mp2t' || ct === 'video/iso.segment' || ct === 'audio/mp2t') return { type: 'segment' };
  if (isLikelySegment(url)) return { type: 'segment' };

  if (ct.startsWith('video/') || DIRECT_VIDEO_EXT.has(ext)) {
    if (ct === 'video/mp2t') return { type: 'segment' };
    return { type: 'direct', audioOnly: false, ext: ext || extFromMime(ct) };
  }
  if (ct.startsWith('audio/') || DIRECT_AUDIO_EXT.has(ext)) {
    return { type: 'direct', audioOnly: true, ext: ext || extFromMime(ct) };
  }
  return { type: 'ignore' };
}

export function extFromMime(mime: string): string {
  const m = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  const map: Record<string, string> = {
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/x-m4v': 'm4v',
    'video/x-matroska': 'mkv',
    'video/ogg': 'ogv',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg',
    'audio/opus': 'opus',
    'audio/flac': 'flac',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/webm': 'webm',
  };
  return map[m] ?? '';
}

/**
 * Key used to deduplicate detections of the same resource.
 *
 * Authentication/tracking/byte-range parameters are always removed, while ambiguous names such as
 * `t`/`e` are removed only when their value looks like a rotating signature/expiry. Short semantic
 * query values therefore remain part of the identity. Duplicate query keys are sorted by name *and*
 * value to keep the key deterministic regardless of detection order.
 */
export function dedupeKey(url: string): string {
  const u = parseUrl(url);
  if (!u) return url;
  const params = [...u.searchParams.entries()]
    .filter(([k, v]) => !isVolatileParam(k, v))
    .sort(([a, av], [b, bv]) => a.localeCompare(b) || (av < bv ? -1 : av > bv ? 1 : 0));
  const qs = params.map(([k, v]) => `${k}=${v}`).join('&');
  return `${u.protocol}//${u.host.toLowerCase()}${u.pathname}${qs ? `?${qs}` : ''}`;
}

/**
 * Canonical identity of an SPA route: origin + pathname + sorted meaningful query parameters, plus
 * the fragment only when it encodes a route (`#/watch/1`, `#!/route`). Anchor/timestamp navigation
 * (`#part-2`, `#t=90`) happens inside the same document and must not invalidate media detected for
 * it; hash-routed SPAs do need to prune when the route part of the fragment changes.
 */
export function routeKey(url: string): string {
  const u = parseUrl(url);
  if (!u) return '';
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !isRouteVolatileParam(k))
    .sort(([a, av], [b, bv]) => a.localeCompare(b) || (av < bv ? -1 : av > bv ? 1 : 0));
  const qs = params.map(([k, v]) => `${k}=${v}`).join('&');
  const hash = u.hash ?? '';
  const routeLikeFragment = hash.startsWith('#/') || hash.startsWith('#!/') ? hash : '';
  return `${u.origin}${u.pathname}${qs ? `?${qs}` : ''}${routeLikeFragment}`;
}

function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return undefined;
  const octets = v4.slice(1).map(Number);
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return undefined;
  return octets as [number, number, number, number];
}

function parseIpv6Groups(host: string): number[] | undefined {
  let normalized = host;
  const trailingV4 = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(normalized);
  if (trailingV4) {
    const octets = parseIpv4Octets(trailingV4[1]!);
    if (!octets) return undefined;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, trailingV4.index)}:${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return undefined;
  const parsePart = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return undefined;
      out.push(parseInt(token, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  if (!left) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const right = parsePart(halves[1]!);
  if (!right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * True for literal private/loopback/link-local/multicast/reserved/dev addresses and local names.
 *
 * Used both for poster privacy (SEC-D1) and native-host request filtering (SEC-D2). Synchronous
 * and browser-safe; DNS resolution is handled separately in the native host.
 */
export function isPrivateOrLocalHostname(rawHostname: string): boolean {
  let host = (rawHostname ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zoneIdx = host.indexOf('%');
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);

  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === 'local' || host.endsWith('.local')) return true;
  if (host === '::1' || host === '::' || host === '0.0.0.0') return true;

  if (host.includes(':')) {
    const groups = parseIpv6Groups(host);
    if (groups) {
      const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
        number,
        number,
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      // Unspecified (::) and loopback (::1).
      if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
        return true;
      }
      // IPv4-mapped IPv6 (::ffff:0:0/96), including WHATWG hex-normalized forms.
      if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
        return isPrivateOrLocalHostname(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
      }
      // NAT64 well-known prefix (64:ff9b::/96) and local-use prefix (64:ff9b:1::/48).
      if (g0 === 0x0064 && g1 === 0xff9b) {
        if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
        if (g2 === 0x0001) return true;
      }
      // Link-local (fe80::/10), deprecated site-local (fec0::/10), unique-local (fc00::/7), multicast (ff00::/8).
      if ((g0 & 0xffc0) === 0xfe80) return true;
      if ((g0 & 0xffc0) === 0xfec0) return true;
      if ((g0 & 0xfe00) === 0xfc00) return true;
      if ((g0 & 0xff00) === 0xff00) return true;
      return false;
    }
    const trailingV4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
    if (trailingV4) return isPrivateOrLocalHostname(trailingV4[1]!);
    return false;
  }

  // Single-label hostnames without dots (e.g. `intranet`, `nas`, `metadata`) are local/private.
  if (!host.includes('.')) return true;

  const octets = parseIpv4Octets(host);
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24 documentation
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved & broadcast
  return false;
}

export interface ThumbnailContext {
  /** Base URI used to resolve a relative poster reference. */
  base?: string;
  /** URL of the page that declared the poster (first-party check + scheme policy). */
  pageUrl?: string;
  /** URL of the media item the poster belongs to (accepted first-party host). */
  mediaUrl?: string;
}

function hostnameOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return undefined;
  }
}

function protocolOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).protocol;
  } catch {
    return undefined;
  }
}

/**
 * Validate a page-controlled poster/thumbnail URL before it can enter a media item.
 *
 * SEC-D1 hardening (round 2): the UI must never issue an extension-origin GET to a page-chosen
 * host. A poster is kept only when it is first-party (host equals the page host or the media URL
 * host), uses https (or http only when the page itself is http), is not a private/loopback/
 * link-local/localhost target, has no credentials and fits the 4 KiB cap. Everything else is
 * dropped so the UI falls back to its inline SVG placeholder.
 */
export function sanitizeThumbnailUrl(raw: unknown, context: ThumbnailContext = {}): string | undefined {
  const MAX_THUMBNAIL_URL = 4096;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_THUMBNAIL_URL) return undefined;

  const pageProtocol = protocolOf(context.pageUrl) ?? protocolOf(context.base);
  const firstPartyHosts = new Set(
    [hostnameOf(context.pageUrl), hostnameOf(context.mediaUrl)].filter((host): host is string => Boolean(host)),
  );
  if (firstPartyHosts.size === 0) return undefined;

  let parsed: URL;
  try {
    parsed = context.base ? new URL(trimmed, context.base) : new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  if (parsed.protocol === 'http:' && pageProtocol !== 'http:') return undefined;

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || isPrivateOrLocalHostname(host) || !firstPartyHosts.has(host)) return undefined;

  parsed.username = '';
  parsed.password = '';
  const href = parsed.toString();
  return href.length > MAX_THUMBNAIL_URL ? undefined : href;
}

/** Remove credentials/tokens from a URL for safe logging. */
export function redactUrl(url: string): string {
  const u = parseUrl(url);
  if (!u) return '[invalid-url]';
  u.username = '';
  u.password = '';
  u.search = u.search ? '?…' : '';
  u.hash = '';
  return u.toString();
}

/** Header values must not contain control characters (header injection). */
export function isSafeHeaderValue(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u0008\u000a-\u001f\u007f]/.test(value) && value.length < 16384;
}
