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

/**
 * True for literal private/loopback/link-local/dev addresses and `localhost` names.
 *
 * Used both for poster privacy (SEC-D1) and native-host request filtering (SEC-D2). DNS names are
 * not resolved here; this only classifies the literal hostname the URL parser produced (URL
 * normalisation already turns decimal/hex IPv4 variants into dotted-quad form).
 */
export function isPrivateOrLocalHostname(rawHostname: string): boolean {
  let host = (rawHostname ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);

  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '::' || host === '0.0.0.0') return true;

  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (mapped) return isPrivateOrLocalHostname(mapped[1]!);

  // IPv4-mapped IPv6 in canonical hex form (`[::ffff:7f00:1]`), which is how WHATWG URL normalises
  // `[::ffff:127.0.0.1]`. Without this, loopback/private addresses are reachable via mapped IPv6.
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return isPrivateOrLocalHostname(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
  }

  // IPv6 with an embedded dotted IPv4 tail (e.g. `64:ff9b::192.168.1.1`).
  if (host.includes(':')) {
    const trailingV4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
    if (trailingV4) return isPrivateOrLocalHostname(trailingV4[1]!);
  }

  if (/^[0-9a-f:]+$/i.test(host) && host.includes(':')) {
    // IPv6 link-local (fe80::/10), unique-local (fc00::/7), and deprecated site-local (fec0::/10).
    if (/^(?:fe[89ab][0-9a-f]?:|fc[0-9a-f]{2}:|fd[0-9a-f]{2}:|fec[0-9a-f]?:)/i.test(host)) return true;
    return false;
  }

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const octets = v4.slice(1).map(Number);
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24 documentation
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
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

/** Query parameters that commonly carry credentials, CDN tokens, or signatures. */
const CREDENTIAL_QUERY_PARAM_PATTERN =
  /^(token|access_token|auth|auth_key|jwt|sig|signature|expires|expire|exp|hdnts|hmac|policy|key|key-pair-id|__gda__|x-amz-.+|x-goog-.+)$/i;

const EMBEDDED_HTTP_URL_PATTERN = /https?:\/\/[^\s"'<>`]+/gi;

function countChar(value: string, target: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === target) count++;
  }
  return count;
}

/**
 * Remove credential-like query parameters, URL userinfo (`username`/`password`), and URL fragments
 * (`#...`) from a URL while preserving non-credential query parameters. Non-URL values are returned
 * unchanged.
 */
export function redactUrlCredentials(raw: string): string;
export function redactUrlCredentials(raw: string | undefined): string | undefined;
export function redactUrlCredentials(raw: string | undefined): string | undefined {
  if (!raw) return raw;
  try {
    const url = new URL(raw);
    let changed = false;
    if (url.username) {
      url.username = '';
      changed = true;
    }
    if (url.password) {
      url.password = '';
      changed = true;
    }
    if (url.hash || raw.includes('#')) {
      url.hash = '';
      changed = true;
    }
    for (const name of Array.from(url.searchParams.keys())) {
      if (CREDENTIAL_QUERY_PARAM_PATTERN.test(name)) {
        url.searchParams.delete(name);
        changed = true;
      }
    }
    return changed ? url.toString() : raw;
  } catch {
    return raw;
  }
}

/**
 * Detect embedded `http://` and `https://` URLs inside free-form text (such as error or warning
 * messages) and apply `redactUrlCredentials` to each match without corrupting surrounding text.
 */
export function redactUrlsInText(text: string): string;
export function redactUrlsInText(text: string | undefined): string | undefined;
export function redactUrlsInText(text: string | undefined): string | undefined {
  if (!text) return text;
  return text.replace(EMBEDDED_HTTP_URL_PATTERN, (match) => {
    let candidate = match;
    let trailing = '';
    while (candidate.length > 0) {
      const last = candidate[candidate.length - 1]!;
      const isTrailingPunct =
        last === '.' || last === ',' || last === ';' || last === ':' || last === '!' || last === '?';
      const isUnmatchedClose =
        (last === ')' && countChar(candidate, ')') > countChar(candidate, '(')) ||
        (last === ']' && countChar(candidate, ']') > countChar(candidate, '[')) ||
        (last === '}' && countChar(candidate, '}') > countChar(candidate, '{'));
      if (!isTrailingPunct && !isUnmatchedClose) break;
      trailing = last + trailing;
      candidate = candidate.slice(0, -1);
    }
    return `${redactUrlCredentials(candidate)}${trailing}`;
  });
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
