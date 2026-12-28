import type { MediaItem, MediaKind } from '@viddock/shared';
import {
  dedupeKey,
  deriveHlsFromSmooth,
  describeDash,
  describeHls,
  isAudioUrlOrMime,
  kindFromMime,
  parseManualUrls,
  sanitizeFilename,
} from '@viddock/shared';
import { tabScopedMediaId } from './media_store.ts';
import { fetchWithTimeout, IS_DASH, IS_DIRECT, IS_HLS, IS_SMOOTH, readManifestText } from './sniffer.ts';

const GENERIC_FILENAMES = new Set([
  'master',
  'index',
  'playlist',
  'manifest',
  'stream',
  'video',
  'audio',
  'media',
  'chunklist',
  'play',
  'watch',
]);

const HEAD_FALLBACK_STATUSES = new Set([400, 403, 405, 501]);

/** Derive a clean, human-readable title from a pasted stream URL. */
export function deriveManualTitle(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const decode = (segment: string): string => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    };

    if (segments.length > 0) {
      const lastRaw = decode(segments[segments.length - 1]!);
      const stem = lastRaw.replace(/\.[^./]+$/, '').trim();
      if (stem && !GENERIC_FILENAMES.has(stem.toLowerCase())) {
        return sanitizeFilename(stem);
      }
      if (segments.length >= 2) {
        const parentRaw = decode(segments[segments.length - 2]!)
          .replace(/\.[^./]+$/, '')
          .trim();
        if (parentRaw && !GENERIC_FILENAMES.has(parentRaw.toLowerCase())) {
          return sanitizeFilename(parentRaw);
        }
      }
      if (stem) {
        return sanitizeFilename(`${parsed.hostname} - ${stem}`);
      }
    }
    return sanitizeFilename(parsed.hostname || 'Manual Stream');
  } catch {
    return 'Manual Stream';
  }
}

function parseContentType(response: Response): string {
  return (response.headers?.get?.('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

function parseSizeFromHeaders(response: Response): number | undefined {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > 0) return declared;
  const range = /bytes\s+\d+-\d+\/(\d+)/i.exec(response.headers?.get?.('content-range') ?? '');
  if (range?.[1]) {
    const total = Number(range[1]);
    if (Number.isFinite(total) && total > 0) return total;
  }
  return undefined;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {}
}

function formatFetchError(err: unknown): string {
  if (err instanceof DOMException && err.name === 'AbortError') {
    return 'Request timed out while probing the URL.';
  }
  const msg = err instanceof Error ? err.message : String(err);
  return msg ? `Could not reach URL: ${msg}` : 'Could not reach URL.';
}

function buildManifestItem(
  kind: 'hls' | 'dash',
  finalUrl: string,
  text: string,
  tabId: number,
  mimeType?: string,
): MediaItem {
  const described = kind === 'hls' ? describeHls(text, finalUrl) : describeDash(text, finalUrl);
  if (described.unsupportedReason) {
    throw new Error(described.unsupportedReason);
  }

  return {
    id: tabScopedMediaId('manual', tabId, dedupeKey(finalUrl)),
    tabId,
    kind,
    url: finalUrl,
    title: deriveManualTitle(finalUrl),
    pageUrl: finalUrl,
    durationSec: described.durationSec,
    qualities: described.qualities.length > 0 ? described.qualities : [{ id: 'q0', label: 'Default', ref: finalUrl }],
    audioTracks: described.audioTracks,
    subtitles: described.subtitles,
    mimeType,
    source: 'manual',
    hasVideo: described.hasVideo,
    hasAudio: described.hasAudio,
    isLive: described.isLive,
    detectedAt: Date.now(),
  };
}

function buildDirectItem(finalUrl: string, tabId: number, mimeType?: string, sizeBytes?: number): MediaItem {
  const audioOnly = isAudioUrlOrMime(mimeType, finalUrl);
  return {
    id: tabScopedMediaId('manual', tabId, dedupeKey(finalUrl)),
    tabId,
    kind: 'direct',
    url: finalUrl,
    title: deriveManualTitle(finalUrl),
    pageUrl: finalUrl,
    qualities: [{ id: 'direct0', label: 'Original', ref: finalUrl, sizeBytes }],
    audioTracks: [],
    subtitles: [],
    mimeType,
    sizeBytes,
    source: 'manual',
    hasVideo: !audioOnly,
    hasAudio: true,
    detectedAt: Date.now(),
  };
}

async function fetchManifestAndBuild(kind: 'hls' | 'dash', targetUrl: string, tabId: number): Promise<MediaItem> {
  let response: Response;
  try {
    response = await fetchWithTimeout(targetUrl, { credentials: 'include' });
  } catch (err: unknown) {
    throw new Error(formatFetchError(err));
  }

  if (!response.ok) {
    await discardBody(response);
    throw new Error(`Could not reach URL (HTTP ${response.status}).`);
  }

  const finalUrl = response.url || targetUrl;
  const contentType = parseContentType(response);
  if (contentType === 'text/html') {
    await discardBody(response);
    throw new Error('URL returned a web page (text/html) instead of a media manifest.');
  }

  const text = await readManifestText(response);
  return buildManifestItem(kind, finalUrl, text, tabId, contentType || undefined);
}

/**
 * Validate, probe (with browser credentials), and classify a manually pasted URL into a
 * downloadable `MediaItem`. Supports HLS, DASH, Smooth Streaming, direct media, and extensionless
 * URLs classified via `Content-Type` or manifest header inspection.
 */
export async function resolveManualMediaUrl(rawUrl: string, tabId = -1): Promise<MediaItem> {
  const parsed = parseManualUrls(rawUrl);
  if (parsed.invalidEntries.length > 0) {
    throw new Error(parsed.invalidEntries[0]!.error);
  }
  if (parsed.validUrls.length === 0) {
    throw new Error('Enter a valid http:// or https:// stream URL.');
  }

  const url = parsed.validUrls[0]!;

  // 1. URL-pattern classification for known manifest extensions
  if (IS_HLS.test(url)) {
    return fetchManifestAndBuild('hls', url, tabId);
  }
  if (IS_DASH.test(url)) {
    return fetchManifestAndBuild('dash', url, tabId);
  }
  if (IS_SMOOTH.test(url)) {
    return fetchManifestAndBuild('hls', deriveHlsFromSmooth(url), tabId);
  }

  // 2. Direct media extension: probe reachability, Content-Type, and size
  if (IS_DIRECT.test(url)) {
    let response: Response;
    try {
      response = await fetchWithTimeout(url, { method: 'HEAD', credentials: 'include' });
    } catch (err: unknown) {
      throw new Error(formatFetchError(err));
    }

    if (!response.ok && HEAD_FALLBACK_STATUSES.has(response.status)) {
      await discardBody(response);
      try {
        response = await fetchWithTimeout(url, {
          headers: { range: 'bytes=0-0' },
          credentials: 'include',
        });
      } catch (err: unknown) {
        throw new Error(formatFetchError(err));
      }
    }

    if (!response.ok && response.status !== 206) {
      await discardBody(response);
      throw new Error(`Could not reach URL (HTTP ${response.status}).`);
    }

    const finalUrl = response.url || url;
    const contentType = parseContentType(response);
    const sizeBytes = parseSizeFromHeaders(response);
    await discardBody(response);

    if (contentType === 'text/html') {
      throw new Error('URL returned a web page (text/html) instead of a media file.');
    }

    const mimeKind = contentType ? kindFromMime(contentType, finalUrl) : undefined;
    if (mimeKind === 'hls' || mimeKind === 'dash') {
      return fetchManifestAndBuild(mimeKind, finalUrl, tabId);
    }

    return buildDirectItem(finalUrl, tabId, contentType || undefined, sizeBytes);
  }

  // 3. Extensionless URL: credentialed HEAD first, then GET fallback for Content-Type / manifest sniffing
  let head: Response;
  try {
    head = await fetchWithTimeout(url, { method: 'HEAD', credentials: 'include' });
  } catch (err: unknown) {
    throw new Error(formatFetchError(err));
  }

  if (head.ok) {
    const headUrl = head.url || url;
    const contentType = parseContentType(head);
    const sizeBytes = parseSizeFromHeaders(head);
    await discardBody(head);

    if (contentType === 'text/html') {
      throw new Error('URL returned a web page (text/html), not a supported media stream.');
    }

    const detected = contentType ? kindFromMime(contentType, headUrl) : undefined;
    if (detected === 'direct') {
      return buildDirectItem(headUrl, tabId, contentType || undefined, sizeBytes);
    }
    if (detected === 'hls') {
      return fetchManifestAndBuild('hls', headUrl, tabId);
    }
    if (detected === 'dash') {
      return fetchManifestAndBuild('dash', headUrl, tabId);
    }
    if (detected === 'smooth') {
      return fetchManifestAndBuild('hls', deriveHlsFromSmooth(headUrl), tabId);
    }
    // Ambiguous Content-Type (e.g. text/plain, application/xml, application/octet-stream, or missing):
    // fall through to GET to inspect manifest text.
  } else if (!HEAD_FALLBACK_STATUSES.has(head.status)) {
    await discardBody(head);
    throw new Error(`Could not reach URL (HTTP ${head.status}).`);
  } else {
    await discardBody(head);
  }

  let getResp: Response;
  try {
    getResp = await fetchWithTimeout(url, { credentials: 'include' });
  } catch (err: unknown) {
    throw new Error(formatFetchError(err));
  }

  if (!getResp.ok) {
    await discardBody(getResp);
    throw new Error(`Could not reach URL (HTTP ${getResp.status}).`);
  }

  const finalUrl = getResp.url || url;
  const contentType = parseContentType(getResp);
  const sizeBytes = parseSizeFromHeaders(getResp);

  if (contentType === 'text/html') {
    await discardBody(getResp);
    throw new Error('URL returned a web page (text/html), not a supported media stream.');
  }

  const detected: MediaKind | 'smooth' | undefined = contentType ? kindFromMime(contentType, finalUrl) : undefined;
  if (detected === 'direct') {
    await discardBody(getResp);
    return buildDirectItem(finalUrl, tabId, contentType || undefined, sizeBytes);
  }
  if (detected === 'smooth') {
    await discardBody(getResp);
    return fetchManifestAndBuild('hls', deriveHlsFromSmooth(finalUrl), tabId);
  }

  const text = await readManifestText(getResp);
  const trimmed = text.trimStart();

  if (detected === 'hls' || trimmed.startsWith('#EXTM3U')) {
    return buildManifestItem('hls', finalUrl, text, tabId, contentType || 'application/vnd.apple.mpegurl');
  }
  if (detected === 'dash' || /<MPD[\s>]/i.test(trimmed)) {
    return buildManifestItem('dash', finalUrl, text, tabId, contentType || 'application/dash+xml');
  }

  throw new Error(
    `Unsupported media type (${contentType || 'unknown'}). Paste an HLS (.m3u8), DASH (.mpd), or direct video/audio URL.`,
  );
}
