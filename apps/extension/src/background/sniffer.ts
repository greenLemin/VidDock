import type {
  ContentReport,
  DescribedMedia,
  DetectedMediaItem,
  DomMediaReport,
  MediaDetectedReport,
  MediaItem,
  MediaKind,
  MediasiteReport,
  Quality,
} from '@viddock/shared';
import {
  dedupeKey,
  describeDash,
  describeHls,
  deriveHlsFromSmooth,
  isAudioUrlOrMime,
  isHttpUrl,
  isPrivateOrLocalHostname,
  kindFromMime,
  parseHls,
  parsePlayerOptions,
  parseUrl,
  sanitizeFilename,
  sanitizeThumbnailUrl,
} from '@viddock/shared';
import { deriveMediaId, isSafeMediaId, mediaStore, tabScopedMediaId, type StoredMediaItem } from './media_store.ts';
import { taskCoordinator } from './task_coordinator.ts';

const DEFAULT_MIN_DIRECT_BYTES = 262144;
const MANIFEST_FETCH_TIMEOUT_MS = 10000;
const VERIFY_TIMEOUT_MS = 5000;
/** Upper bound for HLS/DASH/Mediasite response bodies read by the background worker. */
export const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;

export class ManifestTooLargeError extends Error {
  readonly bytes: number;
  readonly limit: number;

  constructor(bytes: number, limit = MAX_MANIFEST_BYTES) {
    super(`Manifest response is too large (${bytes} bytes > ${limit} byte limit)`);
    this.name = 'ManifestTooLargeError';
    this.bytes = bytes;
    this.limit = limit;
  }
}

/**
 * Reads a response body with a hard byte cap. Checks Content-Length first, then counts decoded
 * chunks so chunked/compressed responses cannot bypass the limit. Oversized bodies are cancelled
 * and rejected instead of being buffered in the service worker.
 */
export async function readManifestText(response: Response, limit = MAX_MANIFEST_BYTES): Promise<string> {
  const declared = Number(response.headers?.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    try {
      await response.body?.cancel();
    } catch {}
    throw new ManifestTooLargeError(declared, limit);
  }

  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > limit) throw new ManifestTooLargeError(bytes, limit);
    return text;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > limit) {
        try {
          await reader.cancel();
        } catch {}
        throw new ManifestTooLargeError(bytes, limit);
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join('');
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

async function readManifestJson(response: Response): Promise<unknown> {
  const text = await readManifestText(response);
  return JSON.parse(text) as unknown;
}

// Ignore media segments, chunks, icons, telemetry
export const CHUNK_OR_IGNORABLE = /\.(ts|m4s|m4i|vtt|srt|key|png|jpg|jpeg|gif|svg|ico|css|js|woff|woff2)(\?|#|$)/i;
export const IS_AAC_SEGMENT = /[/_-](?:seg|segment|chunk|frag|part)[-_0-9]+.*\.aac(\?|#|$)/i;
export const IS_HLS = /\.m3u8(\?|#|$)/i;
export const IS_DASH = /\.mpd(\?|#|$)/i;
export const IS_SMOOTH = /\.ism\/manifest/i;
export const IS_DIRECT = /\.(mp4|m4v|webm|mov|mkv|mp3|m4a|aac)(\?|#|$)/i;
export const IS_MEDIASITE_OPTIONS =
  /(PlayerService\.svc\/json\/GetPlayerOptions|\/api\/v1\/player\/options|playeroptions)/i;
const IS_REPLAYABLE_MEDIASITE_OPTIONS =
  /(?:\/PlayerService\.svc\/json\/GetPlayerOptions|\/api\/v1\/player\/options)(?:[/?#]|$)/i;

const IS_SEGMENT_EXTENSION = /\.(?:m4s|m4i|m4f|cmfv|cmfa|ts)(\?|#|$)/i;
const IS_INIT_FILE = /\/(?:init|initialization)[^/]*\.(?:mp4|m4s|m4v|cmfv|cmfa)(\?|#|$)/i;
const IS_CHUNK_FILE =
  /(?:^|[/_-])(?:seg|segment|chunk|frag|fragment|part)[-_][^/]*\.(?:mp4|m4s|m4v|cmfv|cmfa|webm|aac|ts)(\?|#|$)/i;
/** Numbered DASH/HLS fragments such as `/123.mp4` are usually not user-facing media. */
const IS_NUMBERED_FRAGMENT = /\/\d{1,8}\.(?:mp4|m4s|m4v|cmfv|cmfa|webm|aac|ts)(\?|#|$)/i;

export interface SegmentFilterOptions {
  /**
   * Set when the response/media element itself corroborates standalone direct media (large
   * Content-Length plus a video/audio MIME type, or an explicit `<video>`/`<audio>` element).
   * A numbered filename such as `/lectures/12345678.mp4` is then a legitimate title, not a
   * fragment; init maps, `.m4s`/`.ts` extensions, chunk naming and byte-range requests are still
   * always rejected.
   */
  directMediaEvidence?: boolean;
}

/** True for initialisation maps and media fragments that must never become download cards. */
export function isInitOrSegmentUrl(url: string, options: SegmentFilterOptions = {}): boolean {
  return (
    IS_SEGMENT_EXTENSION.test(url) ||
    IS_INIT_FILE.test(url) ||
    IS_CHUNK_FILE.test(url) ||
    (!options.directMediaEvidence && IS_NUMBERED_FRAGMENT.test(url)) ||
    /[?&](?:bytestart|byteend)=/i.test(url)
  );
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = MANIFEST_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DOMException('Request timed out', 'AbortError'));
    }, timeoutMs);
  });
  try {
    // Race the timeout as well as aborting: a fetch implementation that ignores AbortSignal must
    // still release the per-tab in-flight entry.
    return await Promise.race([fetch(url, { ...init, signal: controller.signal }), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** True when a URL targets a literal loopback, link-local, or private-network host. */
function isPrivateUrl(rawUrl: string): boolean {
  const parsed = parseUrl(rawUrl);
  if (!parsed) return false;
  return isPrivateOrLocalHostname(parsed.hostname);
}

/**
 * Validates a page-reported media, stream, or caption URL:
 * - Must be http(s).
 * - Public tabs may never introduce private/loopback targets.
 */
function isAllowedReportedUrl(rawUrl: string, tabIsPrivate: boolean): boolean {
  if (!isHttpUrl(rawUrl)) return false;
  if (!tabIsPrivate && isPrivateUrl(rawUrl)) return false;
  return true;
}

export class MediaSniffer {
  /** In-flight requests are per tab so the same stream in two tabs is detected in both. */
  private processingUrls = new Set<string>();

  onTabUpdated = async (tabId: number, changeInfo: chrome.tabs.TabChangeInfo, _tab: chrome.tabs.Tab): Promise<void> => {
    if (tabId <= 0) return;
    const url = changeInfo.url ?? _tab.url ?? '';
    // Extension pages (popup opened in a tab, dashboard, settings) cannot host page media; clearing
    // them would also discard a snapshot a caller deliberately seeded for diagnostics/verification.
    if (url.startsWith('chrome-extension://')) return;
    if (changeInfo.status === 'loading') {
      await mediaStore.clearTabMedia(tabId);
    } else if (changeInfo.url) {
      await mediaStore.pruneStaleRouteMedia(tabId, changeInfo.url);
    }
  };

  onTabRemoved = async (tabId: number): Promise<void> => {
    if (tabId <= 0) return;
    await mediaStore.clearTabMedia(tabId);
  };

  onTabActivated = async (activeInfo: chrome.tabs.TabActiveInfo): Promise<void> => {
    if (activeInfo.tabId <= 0) return;
    await mediaStore.updateTabBadge(activeInfo.tabId);
  };

  onBeforeRequest = (details: chrome.webRequest.WebRequestBodyDetails): void => {
    if (details.tabId <= 0 || !details.url) return;
    const url = details.url;

    if (CHUNK_OR_IGNORABLE.test(url) || IS_AAC_SEGMENT.test(url) || isInitOrSegmentUrl(url)) return;

    // Direct media is intentionally *not* added here: wait for onHeadersReceived so we know the
    // real content type/size and can enforce minDirectBytes / init+segment rejection.
    if (IS_HLS.test(url) || IS_DASH.test(url) || IS_SMOOTH.test(url)) {
      void this.processMediaUrl(details.tabId, url, undefined, undefined, details.frameId);
    } else if (IS_REPLAYABLE_MEDIASITE_OPTIONS.test(url) && (details.method || 'GET').toUpperCase() === 'GET') {
      void this.fetchAndProcessMediasite(details.tabId, url, { method: 'GET' }, details.frameId);
    }
  };

  onHeadersReceived = async (details: chrome.webRequest.WebResponseHeadersDetails): Promise<void> => {
    if (details.tabId <= 0 || !details.url || !details.responseHeaders) return;
    const url = details.url;
    if (CHUNK_OR_IGNORABLE.test(url) || IS_AAC_SEGMENT.test(url)) return;

    let mimeType = '';
    let contentLength = 0;

    for (const h of details.responseHeaders) {
      const name = h.name.toLowerCase();
      if (name === 'content-type' && h.value) {
        mimeType = h.value.split(';')[0]?.trim().toLowerCase() || '';
      } else if (name === 'content-length' && h.value) {
        contentLength = parseInt(h.value, 10) || 0;
      }
    }

    const kind = kindFromMime(mimeType, url);
    if (!kind) return;

    if (kind === 'direct') {
      // Reject structurally-recognised segments/init fragments BEFORE any network probe: probing
      // them with credentials would send authenticated requests for URLs we are about to discard.
      if (
        IS_SEGMENT_EXTENSION.test(url) ||
        IS_INIT_FILE.test(url) ||
        IS_CHUNK_FILE.test(url) ||
        /[?&](?:bytestart|byteend)=/i.test(url)
      ) {
        return;
      }
      const minimum = await this.getMinDirectBytes();
      // Chunked/streamed responses often omit Content-Length; probe HEAD / Range once so the
      // user-configured minDirectBytes floor still applies. Unknown size is allowed (best effort).
      const sizeBytes = contentLength > 0 ? contentLength : await this.probeDirectMediaSize(url);
      const corroboratedDirect = sizeBytes !== undefined && sizeBytes >= minimum;
      if (isInitOrSegmentUrl(url, { directMediaEvidence: corroboratedDirect })) return;
      if (sizeBytes !== undefined && sizeBytes > 0 && sizeBytes < minimum) {
        // Below the configured threshold - likely an audio blip, sprite, or ad beacon.
        return;
      }
      await this.processMediaUrl(details.tabId, url, mimeType, sizeBytes ?? 0, details.frameId);
      return;
    }

    await this.processMediaUrl(details.tabId, url, mimeType, contentLength, details.frameId);
  };

  /**
   * Ask the server for the total size of a direct media response that arrived without
   * Content-Length (chunked/streamed). HEAD first, then `Range: bytes=0-0` for CDNs that reject
   * HEAD. Always abort-safe, bounded, and the response body is cancelled immediately.
   */
  private async probeDirectMediaSize(url: string): Promise<number | undefined> {
    const totalFrom = (response: Response): number | undefined => {
      const declared = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > 0) return declared;
      const range = /bytes\s+\d+-\d+\/(\d+)/i.exec(response.headers?.get?.('content-range') ?? '');
      if (range?.[1]) {
        const total = Number(range[1]);
        if (Number.isFinite(total) && total > 0) return total;
      }
      return undefined;
    };
    const discard = async (response: Response): Promise<void> => {
      try {
        await response.body?.cancel();
      } catch {}
    };

    try {
      const head = await fetchWithTimeout(url, { method: 'HEAD', credentials: 'include' }, VERIFY_TIMEOUT_MS);
      const total = totalFrom(head);
      await discard(head);
      if (total !== undefined) return total;
    } catch {}

    try {
      const ranged = await fetchWithTimeout(
        url,
        { headers: { range: 'bytes=0-0' }, credentials: 'include' },
        VERIFY_TIMEOUT_MS,
      );
      const total = totalFrom(ranged);
      await discard(ranged);
      return total;
    } catch {
      return undefined;
    }
  }

  private async getMinDirectBytes(): Promise<number> {
    try {
      const settings = await taskCoordinator.getSettings();
      const configured = settings?.minDirectBytes;
      return typeof configured === 'number' && Number.isFinite(configured) && configured >= 0
        ? configured
        : DEFAULT_MIN_DIRECT_BYTES;
    } catch {
      return DEFAULT_MIN_DIRECT_BYTES;
    }
  }

  async handleContentReport(
    tabId: number,
    report: ContentReport,
    sender?: chrome.runtime.MessageSender,
  ): Promise<void> {
    if (tabId <= 0) return;
    if (report.type === 'domMedia') {
      await this.handleDomReport(tabId, report, sender);
    } else if (report.type === 'mediasiteOptions') {
      await this.handleMediasiteReport(tabId, report, sender);
    } else if (report.type === 'MEDIA_DETECTED') {
      await this.handleMediaDetectedReport(tabId, report, sender);
    }
  }

  /**
   * Derives the authoritative tab pageUrl from `sender.tab.url` (or `chrome.tabs.get(tabId)`
   * when absent). Rejects reports whose resolved pageUrl is missing or not http(s).
   */
  private async resolveAuthoritativePageUrl(
    tabId: number,
    sender?: chrome.runtime.MessageSender,
  ): Promise<string | undefined> {
    let candidate = sender?.tab?.url;
    if (!candidate) {
      try {
        if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
          const tab = await chrome.tabs.get(tabId);
          candidate = tab?.url;
        }
      } catch {
        candidate = undefined;
      }
    }
    if (!candidate || !isHttpUrl(candidate)) return undefined;
    return candidate;
  }

  private async processMediaUrl(
    tabId: number,
    rawUrl: string,
    mimeType?: string,
    sizeBytes?: number,
    frameId?: number,
  ): Promise<void> {
    if (tabId <= 0) return;
    const processKey = `${tabId}:${rawUrl}`;
    if (this.processingUrls.has(processKey)) return;
    this.processingUrls.add(processKey);

    try {
      let targetUrl = rawUrl;
      let kind: MediaKind = 'direct';

      if (IS_HLS.test(rawUrl)) {
        kind = 'hls';
      } else if (IS_DASH.test(rawUrl)) {
        kind = 'dash';
      } else if (IS_SMOOTH.test(rawUrl)) {
        targetUrl = deriveHlsFromSmooth(rawUrl);
        kind = 'hls';
      } else if (mimeType) {
        const k = kindFromMime(mimeType, rawUrl);
        if (k === 'smooth') {
          targetUrl = deriveHlsFromSmooth(rawUrl);
          kind = 'hls';
        } else if (k === 'hls' || k === 'dash' || k === 'direct') {
          kind = k;
        }
      }

      let tabTitle = 'Unknown Video';
      let pageUrl = rawUrl;
      try {
        if (typeof chrome !== 'undefined' && chrome.tabs) {
          const tab = await chrome.tabs.get(tabId);
          if (tab?.title) tabTitle = tab.title;
          if (tab?.url) pageUrl = tab.url;
        }
      } catch {}

      let described: DescribedMedia = {
        qualities: [],
        audioTracks: [],
        subtitles: [],
        hasVideo: true,
        hasAudio: true,
      };
      let isHlsMaster = false;

      if (kind === 'hls' || kind === 'dash') {
        let response: Response | undefined;
        let fetchFailed = false;
        try {
          // HLS/DASH must be fetched and parsed *before* an item is offered.
          response = await fetchWithTimeout(targetUrl, { credentials: 'include' });
        } catch {
          fetchFailed = true;
        }

        if (fetchFailed) {
          // Timeouts/network blips must not make an otherwise downloadable manifest disappear.
          described = {
            qualities: [{ id: 'q0', label: 'Default', ref: targetUrl }],
            audioTracks: [],
            subtitles: [],
            hasVideo: true,
            hasAudio: true,
          };
        } else if (!response || !response.ok) {
          // A non-ok manifest fetch (401/403/404/...) must not produce a normal-looking item.
          return;
        } else {
          let text = '';
          try {
            text = await readManifestText(response);
          } catch {
            // Unreadable/oversized manifests are skipped; the in-flight entry is cleared in finally.
            return;
          }

          if (kind === 'hls') {
            try {
              const playlist = parseHls(text, targetUrl);
              isHlsMaster = playlist.type === 'master';
              described = describeHls(text, targetUrl);

              if (playlist.type === 'media') {
                const targetKey = dedupeKey(targetUrl);
                const existing = await mediaStore.getTabMedia(tabId);
                const master = existing.find(
                  (item) => item.kind === 'hls' && dedupeKey(item.url) !== targetKey && this.isMasterHlsItem(item),
                );
                if (master) return;
              }
            } catch {
              return;
            }
          } else {
            try {
              described = describeDash(text, targetUrl);
            } catch {
              return;
            }
          }
        }
      } else {
        // Direct media - use the real MIME/URL to keep audio-only items accurate.
        const audioOnly = isAudioUrlOrMime(mimeType, targetUrl);
        described = {
          qualities: [{ id: 'direct0', label: 'Original', ref: targetUrl, sizeBytes }],
          audioTracks: [],
          subtitles: [],
          hasVideo: !audioOnly,
          hasAudio: true,
        };
      }

      const mediaItem: MediaItem = {
        id: tabScopedMediaId('media', tabId, dedupeKey(targetUrl)),
        tabId,
        kind,
        url: targetUrl,
        title: sanitizeFilename(tabTitle),
        pageUrl,
        durationSec: described.durationSec,
        qualities:
          described.qualities.length > 0 ? described.qualities : [{ id: 'q0', label: 'Default', ref: targetUrl }],
        audioTracks: described.audioTracks,
        subtitles: described.subtitles,
        mimeType,
        sizeBytes,
        source: 'network',
        hasVideo: described.hasVideo,
        hasAudio: described.hasAudio,
        isLive: described.isLive,
        unsupportedReason: described.unsupportedReason,
        detectedAt: Date.now(),
      };
      if (frameId !== undefined) (mediaItem as StoredMediaItem).frameId = frameId;

      await mediaStore.addMediaItem(mediaItem);

      if (kind === 'hls' && isHlsMaster) {
        const childUrls = [...described.qualities.map((q) => q.ref), ...described.audioTracks.map((a) => a.ref)].filter(
          (ref): ref is string => Boolean(ref) && ref !== targetUrl && ref !== rawUrl,
        );
        if (childUrls.length > 0) {
          await mediaStore.removeMediaByUrls(tabId, childUrls);
        }
      }
    } catch {
    } finally {
      this.processingUrls.delete(processKey);
    }
  }

  private isMasterHlsItem(item: MediaItem): boolean {
    if (item.kind !== 'hls') return false;
    if (/master(?:[._-][^/]*)?\.m3u8(\?|#|$)/i.test(item.url)) return true;
    return (
      item.qualities.some((q) => Boolean(q.ref) && q.ref !== item.url) ||
      item.audioTracks.some((a) => Boolean(a.ref) && a.ref !== item.url)
    );
  }

  private async fetchAndProcessMediasite(
    tabId: number,
    optionsUrl: string,
    init?: RequestInit,
    frameId?: number,
  ): Promise<void> {
    if (tabId <= 0) return;
    const processKey = `${tabId}:${optionsUrl}:options`;
    if (this.processingUrls.has(processKey)) return;
    this.processingUrls.add(processKey);

    try {
      const response = await fetchWithTimeout(
        optionsUrl,
        { credentials: 'include', ...(init ?? {}) },
        MANIFEST_FETCH_TIMEOUT_MS,
      );
      if (!response.ok) {
        // Keep the store clean when the replay is unauthorised/unsupported.
        return;
      }
      const json = await readManifestJson(response);
      let sender: chrome.runtime.MessageSender = { frameId };
      try {
        if (typeof chrome !== 'undefined' && chrome.tabs) {
          const tab = await chrome.tabs.get(tabId);
          if (tab) sender = { frameId, tab };
        }
      } catch {}

      await this.handleMediasiteReport(
        tabId,
        {
          type: 'mediasiteOptions',
          pageUrl: sender.tab?.url || optionsUrl,
          payload: json,
        },
        sender,
      );
    } catch {
    } finally {
      this.processingUrls.delete(processKey);
    }
  }

  private async handleMediaDetectedReport(
    tabId: number,
    report: MediaDetectedReport,
    sender?: chrome.runtime.MessageSender,
  ): Promise<void> {
    if (tabId <= 0) return;
    const pageUrl = await this.resolveAuthoritativePageUrl(tabId, sender);
    if (!pageUrl) return;
    const tabIsPrivate = isPrivateUrl(pageUrl);

    const rawMedia = report.media as unknown;
    const mediaItems: DetectedMediaItem[] = Array.isArray(rawMedia)
      ? rawMedia
      : rawMedia && typeof rawMedia === 'object'
        ? [rawMedia as DetectedMediaItem]
        : [];

    for (const media of mediaItems) {
      if (!media || !media.url) continue;
      if (!isAllowedReportedUrl(media.url, tabIsPrivate)) continue;
      // A content-script report came from a real <video>/<audio> element: numbered filenames are
      // legitimate titles, not playlist fragments.
      if (
        CHUNK_OR_IGNORABLE.test(media.url) ||
        IS_AAC_SEGMENT.test(media.url) ||
        isInitOrSegmentUrl(media.url, { directMediaEvidence: true })
      ) {
        continue;
      }

      let pageTitle = media.title || report.pageTitle;
      const isGeneric = !pageTitle || pageTitle === 'Web Video' || pageTitle === 'Player' || pageTitle === 'player';
      if ((sender?.frameId && sender.frameId !== 0) || isGeneric) {
        if (sender?.tab?.title) {
          pageTitle = sender.tab.title;
        }
      }
      pageTitle = pageTitle || 'Web Video';

      let kind: MediaKind = 'direct';
      if (media.protocol === 'hls' || IS_HLS.test(media.url)) kind = 'hls';
      else if (media.protocol === 'dash' || IS_DASH.test(media.url)) kind = 'dash';

      const qualityLabel = media.quality || 'Original';
      const qualityItem: Quality = {
        id: 'q0',
        label: qualityLabel,
        ref: media.url,
        width: media.width,
        height: media.height,
      };

      const unsupportedReason =
        media.unsupportedReason ||
        (media.drmDetected ? 'DRM-protected stream (EME / Widevine / PlayReady)' : undefined);
      const audioOnly = kind === 'direct' && isAudioUrlOrMime(undefined, media.url);
      const source = media.source === 'network_sniff' ? 'network' : media.source === 'mediasite' ? 'mediasite' : 'dom';
      const idPrefix = source === 'dom' ? 'dom' : source === 'mediasite' ? 'ms' : 'media';

      const item: MediaItem = {
        id: tabScopedMediaId(idPrefix, tabId, dedupeKey(media.url)),
        tabId,
        kind,
        url: media.url,
        title: sanitizeFilename(pageTitle),
        pageUrl,
        durationSec: media.duration,
        // SEC-D1: first-party https-only thumbs; never an extension-origin GET to a page-chosen host.
        thumbnail: sanitizeThumbnailUrl(media.posterUrl, {
          pageUrl,
          mediaUrl: media.url,
        }),
        qualities: [qualityItem],
        audioTracks: [],
        subtitles: [],
        source,
        hasVideo: !audioOnly,
        hasAudio: true,
        unsupportedReason,
        detectedAt: Date.now(),
      };
      if (sender?.frameId !== undefined) (item as StoredMediaItem).frameId = sender.frameId;

      await mediaStore.addMediaItem(item);
    }
  }

  private async handleDomReport(
    tabId: number,
    report: DomMediaReport,
    sender?: chrome.runtime.MessageSender,
  ): Promise<void> {
    if (tabId <= 0) return;
    const pageUrl = await this.resolveAuthoritativePageUrl(tabId, sender);
    if (!pageUrl) return;
    const tabIsPrivate = isPrivateUrl(pageUrl);

    let pageTitle = report.ogTitle || report.pageTitle;
    const isGenericTitle = !pageTitle || pageTitle === 'Web Video' || pageTitle === 'Player' || pageTitle === 'player';

    if ((sender?.frameId && sender.frameId !== 0) || isGenericTitle) {
      if (sender?.tab?.title) {
        pageTitle = sender.tab.title;
      } else {
        try {
          if (typeof chrome !== 'undefined' && chrome.tabs) {
            const tab = await chrome.tabs.get(tabId);
            if (tab?.title) pageTitle = tab.title;
          }
        } catch {}
      }
    }
    pageTitle = pageTitle || 'Web Video';

    for (const media of report.media) {
      if (!media || !media.url) continue;
      const isBlobUrl = /^blob:/i.test(media.url);
      if (!isBlobUrl && !isAllowedReportedUrl(media.url, tabIsPrivate)) continue;
      // Reports originate from explicit <video>/<audio> elements: numbered filenames are legitimate.
      if (
        CHUNK_OR_IGNORABLE.test(media.url) ||
        IS_AAC_SEGMENT.test(media.url) ||
        isInitOrSegmentUrl(media.url, { directMediaEvidence: true })
      ) {
        continue;
      }

      let kind: MediaKind = 'direct';
      if (IS_HLS.test(media.url)) kind = 'hls';
      else if (IS_DASH.test(media.url)) kind = 'dash';

      let qualities: Quality[] = [{ id: 'orig', label: 'Original', ref: media.url }];
      if (media.width || media.height) {
        qualities = [
          {
            id: 'orig',
            label: media.height ? `${media.height}p` : 'Original',
            ref: media.url,
            width: media.width,
            height: media.height,
          },
        ];
      }

      const unsupportedReason =
        media.unsupportedReason ||
        (media.drmDetected
          ? 'DRM-protected stream (EME / Widevine / PlayReady)'
          : media.blob || isBlobUrl
            ? 'In-memory blob stream (intercepted manifests preferred)'
            : undefined);

      const item: MediaItem = {
        id: tabScopedMediaId('dom', tabId, dedupeKey(media.url)),
        tabId,
        kind,
        url: media.url,
        title: sanitizeFilename(media.title || pageTitle),
        pageUrl,
        durationSec: media.duration,
        // SEC-D1: first-party https-only thumbs; never an extension-origin GET to a page-chosen host.
        thumbnail: sanitizeThumbnailUrl(media.poster, {
          pageUrl,
          mediaUrl: media.url,
        }),
        qualities,
        audioTracks: [],
        subtitles: [],
        source: 'dom',
        hasVideo: media.kind === 'video',
        hasAudio: true,
        unsupportedReason,
        detectedAt: Date.now(),
      };
      if (sender?.frameId !== undefined) (item as StoredMediaItem).frameId = sender.frameId;

      await mediaStore.addMediaItem(item);
    }
  }

  private async handleMediasiteReport(
    tabId: number,
    report: MediasiteReport,
    sender?: chrome.runtime.MessageSender,
  ): Promise<void> {
    if (tabId <= 0) return;
    const pageUrl = await this.resolveAuthoritativePageUrl(tabId, sender);
    if (!pageUrl) return;
    const tabIsPrivate = isPrivateUrl(pageUrl);

    const pres = parsePlayerOptions(report.payload, pageUrl);
    if (!pres || pres.streams.length === 0) return;

    const groupId = isSafeMediaId(pres.presentationId)
      ? pres.presentationId
      : deriveMediaId('pres', pres.presentationId || pageUrl || pres.title || 'presentation');
    let defaultLayout: MediaItem['layout'] = 'side-by-side';
    try {
      defaultLayout = (await taskCoordinator.getSettings()).dualStreamLayout || 'side-by-side';
    } catch {}

    const validCaptions = pres.captions.filter((c) => isAllowedReportedUrl(c.url, tabIsPrivate));

    for (const s of pres.streams) {
      if (s.slidesOnly || s.urls.length === 0) continue;
      const primaryUrl = s.urls[0];
      if (!primaryUrl) continue;

      const usesDerivedHls = Boolean(primaryUrl.derivedHls);
      const streamUrl = primaryUrl.derivedHls || primaryUrl.url;
      if (!isAllowedReportedUrl(streamUrl, tabIsPrivate)) continue;
      const streamKind = primaryUrl.kind === 'smooth' ? 'hls' : primaryUrl.kind;
      const isAudio = s.streamType === 2 || isAudioUrlOrMime(primaryUrl.mimeType, streamUrl);

      let unsupportedReason: string | undefined;
      if (primaryUrl.kind === 'smooth' && !primaryUrl.derivedHls) {
        unsupportedReason = 'Smooth Streaming manifest has no verified HLS derivative';
      } else if (usesDerivedHls && !(await this.verifyUrlReachable(streamUrl))) {
        // Never present a derived URL as if it were verified.
        unsupportedReason = 'Derived HLS URL could not be verified (Smooth Streaming)';
      }

      const item: MediaItem = {
        id: tabScopedMediaId('ms', tabId, dedupeKey(streamUrl)),
        tabId,
        kind: streamKind as MediaKind,
        url: streamUrl,
        title: `${sanitizeFilename(pres.title)} - ${s.label}`,
        pageUrl,
        durationSec: pres.durationSec,
        qualities: [{ id: 'best', label: 'Best Quality', ref: streamUrl }],
        audioTracks: [],
        subtitles: validCaptions.map((c, i) => ({
          id: `c_${i}`,
          label: c.label,
          language: c.language,
          url: c.url,
          format: 'vtt',
        })),
        source: 'mediasite',
        groupId,
        trackLabel: s.label,
        layout: defaultLayout,
        hasVideo: !isAudio,
        hasAudio: true,
        unsupportedReason,
        detectedAt: Date.now(),
      };
      if (sender?.frameId !== undefined) (item as StoredMediaItem).frameId = sender.frameId;

      await mediaStore.addMediaItem(item);
    }
  }

  private async verifyUrlReachable(url: string): Promise<boolean> {
    try {
      const head = await fetchWithTimeout(url, { method: 'HEAD', credentials: 'include' }, VERIFY_TIMEOUT_MS);
      if (head.ok) return true;
      // Some CDNs reject HEAD; a cheap ranged/short GET is the fallback.
      const get = await fetchWithTimeout(url, { credentials: 'include' }, VERIFY_TIMEOUT_MS);
      return get.ok;
    } catch {
      return false;
    }
  }
}

export const sniffer = new MediaSniffer();
