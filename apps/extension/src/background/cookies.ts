/** Per-origin cookie collection for native companion requests. */
import type { NativeDownloadRequest } from '@viddock/shared';
import { isHttpUrl, isPrivateOrLocalHostname, isSafeHeaderValue } from '@viddock/shared';

/** Keep in sync with packages/shared/src/protocol.ts (MAX_COOKIE_ORIGINS / MAX_COOKIE_HEADER). */
const MAX_COOKIE_ORIGINS = 16;
const MAX_COOKIE_HEADER = 8192;
/** Hard bounds so a hostile page cannot make cookie collection issue unbounded getAll calls. */
const MAX_COOKIE_URLS_TOTAL = 64;
const MAX_COOKIE_URLS_PER_ORIGIN = 8;

/** HLS manifests are fetched only to discover key/init/rendition origins that need cookies. */
const MAX_HLS_MANIFESTS = 6;
const MAX_HLS_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_HLS_TOTAL_MANIFEST_BYTES = 6 * 1024 * 1024;
const MAX_HLS_CONCURRENT_MANIFEST_FETCHES = 3;
const MAX_HLS_RESOURCE_URIS = 64;
const HLS_MANIFEST_TIMEOUT_MS = 8000;
const HLS_URI_TAG = /^#EXT-X-(?:KEY|MAP|MEDIA):/i;
const URI_ATTRIBUTE = /(?:^|[,:])\s*URI\s*=\s*(?:"([^"]*)"|'([^']*)'|([^,]*))/i;

interface ManifestByteBudget {
  remainingBytes: number;
}

interface FetchedManifest {
  text: string;
  finalUrl: string;
}

export interface CollectCookiesOptions {
  /** Authoritative page URL whose site boundary is allowed for manifest-discovered resources. */
  pageUrl?: string;
  /** Additional seed URLs whose site boundaries are allowed for manifest-discovered resources. */
  allowedSiteUrls?: string[];
}

interface CookieEntry {
  name: string;
  value: string;
  path: string;
}

/** Common multi-label public suffixes so registrable site boundaries do not collapse e.g. `.co.uk`. */
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'edu.au',
  'com.au',
  'net.au',
  'org.au',
  'gov.au',
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'com.br',
  'org.br',
  'gov.br',
  'edu.br',
  'co.nz',
  'ac.nz',
  'govt.nz',
  'co.in',
  'ac.in',
  'edu.in',
  'gov.in',
  'com.cn',
  'edu.cn',
  'gov.cn',
  'co.kr',
  'ac.kr',
  'go.kr',
  'com.mx',
  'edu.mx',
  'gob.mx',
  'co.za',
  'ac.za',
  'gov.za',
  'com.sg',
  'edu.sg',
  'gov.sg',
  'com.hk',
  'edu.hk',
  'gov.hk',
  'com.tw',
  'edu.tw',
  'gov.tw',
  'edu.ca',
  'qc.ca',
  'on.ca',
  'bc.ca',
]);

/** Derives a registrable site key (eTLD+1 approximation) for origin-boundary checks. */
export function siteKeyForHostname(rawHostname: string): string {
  let host = (rawHostname ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return '';
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return host;
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

function firstParsedHttpUrl(urls: Iterable<string | undefined>): URL | undefined {
  for (const raw of urls) {
    if (!raw) continue;
    const parsed = parseHttpUrl(raw);
    if (parsed) return parsed;
  }
  return undefined;
}

function buildCookieBoundary(
  seedUrls: string[],
  options?: CollectCookiesOptions,
): { allowPrivateHosts: boolean; allowedSites: Set<string> } {
  const primarySeed = (options?.pageUrl ? parseHttpUrl(options.pageUrl) : undefined) ?? firstParsedHttpUrl(seedUrls);
  const allowPrivateHosts = primarySeed ? isPrivateOrLocalHostname(primarySeed.hostname) : false;

  const allowedSites = new Set<string>();
  const addSite = (raw?: string) => {
    if (!raw) return;
    const parsed = parseHttpUrl(raw);
    if (!parsed) return;
    if (!allowPrivateHosts && isPrivateOrLocalHostname(parsed.hostname)) return;
    const site = siteKeyForHostname(parsed.hostname);
    if (site) allowedSites.add(site);
  };

  addSite(options?.pageUrl);
  for (const raw of options?.allowedSiteUrls ?? []) addSite(raw);
  for (const raw of seedUrls) addSite(raw);

  return { allowPrivateHosts, allowedSites };
}

function isUrlWithinBoundary(url: URL, allowPrivateHosts: boolean, allowedSites: Set<string>): boolean {
  if (!allowPrivateHosts && isPrivateOrLocalHostname(url.hostname)) return false;
  if (allowedSites.size === 0) return false;
  const site = siteKeyForHostname(url.hostname);
  return Boolean(site && allowedSites.has(site));
}

function parseHttpUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function resolveHttpUrl(raw: string, base: string): string | undefined {
  try {
    const resolved = new URL(raw, base);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return undefined;
    return resolved.toString();
  } catch {
    return undefined;
  }
}

async function fetchManifestText(url: string, budget: ManifestByteBudget): Promise<FetchedManifest | undefined> {
  if (budget.remainingBytes <= 0) return undefined;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('HLS manifest fetch timed out'));
    }, HLS_MANIFEST_TIMEOUT_MS);
  });

  const read = (async (): Promise<FetchedManifest | undefined> => {
    const response = await fetch(url, { credentials: 'include', signal: controller.signal, redirect: 'follow' });
    if (response.ok === false) return undefined;

    const finalUrl = response.url && isHttpUrl(response.url) ? response.url : url;

    const declaredLength = Number(response.headers?.get?.('content-length') ?? 0);
    const cap = Math.min(MAX_HLS_MANIFEST_BYTES, budget.remainingBytes);
    if (cap <= 0) return undefined;
    if (Number.isFinite(declaredLength) && declaredLength > cap) return undefined;

    // Reserve from the shared byte budget before reading the body. Reservations are released
    // (minus the actual text length) once the body arrives, so small manifests do not starve
    // later ones while oversized bodies still cannot exceed the total cap.
    const reservedBytes = Number.isFinite(declaredLength) && declaredLength > 0 ? Math.min(declaredLength, cap) : cap;
    budget.remainingBytes -= reservedBytes;

    const text = await response.text();
    if (!text || text.length > reservedBytes) return undefined;
    budget.remainingBytes += reservedBytes - text.length;
    return { text, finalUrl };
  })();

  try {
    // Race the whole read, not just the fetch: a body that ignores AbortSignal must still time out.
    return await Promise.race([read, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Best-effort discovery of HLS resources that require their own cookies.
 *
 * The companion host cannot see the browser cookie jar, and key/init/rendition origins are not
 * known until the manifest is parsed. Fetch at most six manifests (2 MB / 8 s each, 6 MB total)
 * in bounded batches, resolve relative URIs against the post-redirect `response.url`, keep only
 * URLs within the allowed private-host and site boundary (at most 64 absolute http(s) URLs),
 * and never throw: failed manifests simply contribute no URLs.
 */
export async function collectHlsResourceUrls(
  manifestUrls: string[],
  options?: CollectCookiesOptions,
): Promise<string[]> {
  const { allowPrivateHosts, allowedSites } = buildCookieBoundary(manifestUrls, options);

  const manifests: string[] = [];
  for (const raw of manifestUrls) {
    const parsed = parseHttpUrl(raw);
    if (!parsed) continue;
    if (!isUrlWithinBoundary(parsed, allowPrivateHosts, allowedSites)) continue;
    const normalized = parsed.toString();
    if (!manifests.includes(normalized)) manifests.push(normalized);
    if (manifests.length >= MAX_HLS_MANIFESTS) break;
  }

  const resources = new Set<string>();
  const budget: ManifestByteBudget = { remainingBytes: MAX_HLS_TOTAL_MANIFEST_BYTES };

  const collectFromManifest = async (manifestUrl: string) => {
    if (resources.size >= MAX_HLS_RESOURCE_URIS) return;
    try {
      const fetched = await fetchManifestText(manifestUrl, budget);
      if (!fetched) return;
      const parsedFinal = parseHttpUrl(fetched.finalUrl);
      if (!parsedFinal || !isUrlWithinBoundary(parsedFinal, allowPrivateHosts, allowedSites)) return;

      for (const rawLine of fetched.text.split(/\r?\n/)) {
        if (resources.size >= MAX_HLS_RESOURCE_URIS) break;
        const line = rawLine.trim();
        if (!HLS_URI_TAG.test(line)) continue;
        const match = URI_ATTRIBUTE.exec(line);
        const uri = match?.[1] ?? match?.[2] ?? match?.[3];
        if (!uri) continue;
        const absolute = resolveHttpUrl(uri.trim(), fetched.finalUrl);
        if (!absolute) continue;
        const parsedResource = parseHttpUrl(absolute);
        if (!parsedResource || !isUrlWithinBoundary(parsedResource, allowPrivateHosts, allowedSites)) continue;
        resources.add(parsedResource.toString());
      }
    } catch {
      // Best-effort: a manifest that cannot be read contributes no origins.
    }
  };

  for (let index = 0; index < manifests.length; index += MAX_HLS_CONCURRENT_MANIFEST_FETCHES) {
    const batch = manifests.slice(index, index + MAX_HLS_CONCURRENT_MANIFEST_FETCHES);
    await Promise.all(batch.map(collectFromManifest));
  }

  return Array.from(resources);
}

/** Alias kept descriptive for callers that only care about manifest URI discovery. */
export const collectHlsManifestUrls = collectHlsResourceUrls;

/** Alias matching the protocol vocabulary used by the host. */
export const collectHlsManifestResourceUrls = collectHlsResourceUrls;

/** HLS playlists that may reference key/init/rendition URLs (never DASH manifests). */
export function hlsManifestUrlsForDownload(request: Pick<NativeDownloadRequest, 'tracks'>): string[] {
  const urls = new Set<string>();
  for (const track of request.tracks) {
    if (track.type !== 'hls') continue;
    if (isHttpUrl(track.url)) urls.add(track.url);
    if (track.variantUrl && isHttpUrl(track.variantUrl)) urls.add(track.variantUrl);
    if (track.audioUrl && isHttpUrl(track.audioUrl)) urls.add(track.audioUrl);
  }
  return Array.from(urls);
}

function cookieDomainMatches(url: URL, cookie: chrome.cookies.Cookie): boolean {
  const domain = (cookie.domain ?? '').replace(/^\./, '').toLowerCase();
  // chrome.cookies.getAll({url}) already scopes by domain; test doubles may omit it.
  if (!domain) return true;
  const host = url.hostname.toLowerCase();
  return cookie.hostOnly ? host === domain : host === domain || host.endsWith(`.${domain}`);
}

function cookiePathMatches(url: URL, cookie: chrome.cookies.Cookie): boolean {
  const path = cookie.path || '/';
  if (path === '/') return true;
  return url.pathname === path || url.pathname.startsWith(path.endsWith('/') ? path : `${path}/`);
}

function cookieMatchesUrl(cookie: chrome.cookies.Cookie, rawUrl: string): boolean {
  const url = parseHttpUrl(rawUrl);
  if (!url) return false;
  if (cookie.secure && url.protocol !== 'https:') return false;
  return cookieDomainMatches(url, cookie) && cookiePathMatches(url, cookie);
}

/**
 * Pure helper: choose one cookie header value per name for the supplied request URLs.
 * Chrome's getAll({url}) already filters by domain/path; this re-checks and then picks the
 * most specific matching path when the same cookie name is visible from several URLs.
 */
export function buildCookieHeader(cookies: chrome.cookies.Cookie[], requestUrls: string[]): string {
  const urls = requestUrls.filter((u) => isHttpUrl(u));
  if (urls.length === 0) return '';

  const byName = new Map<string, CookieEntry>();
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string') continue;
    if (!cookie.name || /[\s;,=]/.test(cookie.name) || /[;\r\n]/.test(cookie.value)) continue;
    if (!urls.every((u) => cookieMatchesUrl(cookie, u))) continue;

    const entry: CookieEntry = {
      name: cookie.name,
      value: cookie.value,
      path: cookie.path || '/',
    };
    const current = byName.get(entry.name);
    if (!current || entry.path.length > current.path.length) {
      byName.set(entry.name, entry);
    }
  }

  let header = '';
  for (const entry of Array.from(byName.values()).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const part = `${entry.name}=${entry.value}`;
    if (!isSafeHeaderValue(part)) continue;
    const next = header ? `${header}; ${part}` : part;
    if (next.length > MAX_COOKIE_HEADER) continue;
    header = next;
  }
  return header;
}

/**
 * Build the exact list of URLs the companion host will request for a download.
 *
 * HLS: manifest + selected variant + selected audio playlist.
 * DASH: manifest only — quality/audio refs are representation ids, not URLs.
 * Subtitles are only requested when subtitleMode is enabled.
 */
export function requestUrlsForDownload(
  request: Pick<NativeDownloadRequest, 'tracks' | 'subtitles' | 'subtitleMode'>,
): string[] {
  const urls = new Set<string>();

  for (const track of request.tracks) {
    if (!isHttpUrl(track.url)) continue;
    urls.add(track.url);

    if (track.type === 'hls') {
      if (track.variantUrl && isHttpUrl(track.variantUrl)) urls.add(track.variantUrl);
      if (track.audioUrl && isHttpUrl(track.audioUrl)) urls.add(track.audioUrl);
    }
    // DASH track refs (videoRepId/audioRepId) are representation ids, never request URLs.
  }

  if (request.subtitleMode !== 'none') {
    for (const subtitle of request.subtitles) {
      if (isHttpUrl(subtitle.url)) urls.add(subtitle.url);
    }
  }

  return Array.from(urls);
}

/** Collect Cookie header values keyed by exact http(s) origin. */
export async function collectCookiesForRequest(
  urls: string[],
  hlsManifestUrls?: string[],
  options?: CollectCookiesOptions,
): Promise<Record<string, string>> {
  if (typeof chrome === 'undefined' || !chrome.cookies?.getAll) return {};

  const { allowPrivateHosts, allowedSites } = buildCookieBoundary(urls, options);

  const safeDirectUrls = urls.filter((raw) => {
    const parsed = parseHttpUrl(raw);
    if (!parsed) return false;
    return isUrlWithinBoundary(parsed, allowPrivateHosts, allowedSites);
  });

  const manifests = (
    hlsManifestUrls ?? safeDirectUrls.filter((url) => parseHttpUrl(url)?.pathname.toLowerCase().endsWith('.m3u8'))
  ).filter((raw) => {
    const parsed = parseHttpUrl(raw);
    return Boolean(parsed && isUrlWithinBoundary(parsed, allowPrivateHosts, allowedSites));
  });

  const discovered =
    manifests.length > 0
      ? await collectHlsResourceUrls(manifests, {
          pageUrl: options?.pageUrl,
          allowedSiteUrls: [...safeDirectUrls, ...(options?.allowedSiteUrls ?? [])],
        })
      : [];
  const requestUrls = discovered.length > 0 ? [...safeDirectUrls, ...discovered] : safeDirectUrls;

  const urlsByOrigin = new Map<string, Set<string>>();
  let totalUrls = 0;
  for (const raw of requestUrls) {
    if (totalUrls >= MAX_COOKIE_URLS_TOTAL) break;
    const url = parseHttpUrl(raw);
    if (!url) continue;
    if (!isUrlWithinBoundary(url, allowPrivateHosts, allowedSites)) continue;

    let originUrls = urlsByOrigin.get(url.origin);
    if (!originUrls) {
      if (urlsByOrigin.size >= MAX_COOKIE_ORIGINS) {
        // Cap the number of origins to match the host's protocol limit.
        // Input order intentionally puts the manifest origin first.
        continue;
      }
      originUrls = new Set<string>();
      urlsByOrigin.set(url.origin, originUrls);
    }
    if (originUrls.size >= MAX_COOKIE_URLS_PER_ORIGIN) continue;

    const normalized = url.toString();
    if (originUrls.has(normalized)) continue;
    originUrls.add(normalized);
    totalUrls++;
  }

  const result: Record<string, string> = {};
  for (const [origin, originUrls] of urlsByOrigin) {
    const cookies: chrome.cookies.Cookie[] = [];
    for (const url of originUrls) {
      try {
        const found = await chrome.cookies.getAll({ url });
        cookies.push(...found);
      } catch {
        // Ignore unreadable origins; cookies are best-effort.
      }
    }
    const header = buildCookieHeader(cookies, Array.from(originUrls));
    if (header) result[origin] = header;
  }
  return result;
}
