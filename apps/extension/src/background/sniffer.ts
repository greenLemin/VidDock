import type {
  ContentReport,
  DescribedMedia,
  DetectedMediaItem,
  DomMediaReport,
  MediaDetectedReport,
  MediaItem,
  MediaKind,
  MediasiteMediaUrl,
  MediasiteReport,
  Quality,
  SubtitleTrack,
} from '@viddock/shared';
import {
  dedupeKey,
  describeDash,
  describeHls,
  deriveHlsFromSmooth,
  isAudioUrlOrMime,
  kindFromMime,
  parseHls,
  parsePlayerOptions,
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
      await this.handleMediasiteReport(tabId, report, sender?.frameId);
    } else if (report.type === 'MEDIA_DETECTED') {
      await this.handleMediaDetectedReport(tabId, report, sender);
    }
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
      let pageUrl = optionsUrl;
      try {
        if (typeof chrome !== 'undefined' && chrome.tabs) {
          const tab = await chrome.tabs.get(tabId);
          if (tab?.url) pageUrl = tab.url;
        }
      } catch {}

      await this.handleMediasiteReport(
        tabId,
        {
          type: 'mediasiteOptions',
          pageUrl,
          payload: json,
        },
        frameId,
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
    const rawMedia = report.media as unknown;
    const mediaItems: DetectedMediaItem[] = Array.isArray(rawMedia)
      ? rawMedia
      : rawMedia && typeof rawMedia === 'object'
        ? [rawMedia as DetectedMediaItem]
        : [];

    for (const media of mediaItems) {
      if (!media || !media.url) continue;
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

      const item: MediaItem = {
        id: isSafeMediaId(media.id) ? media.id : deriveMediaId('dom', dedupeKey(media.url)),
        tabId,
        kind,
        url: media.url,
        title: sanitizeFilename(pageTitle),
        pageUrl: report.pageUrl || sender?.tab?.url || media.url,
        durationSec: media.duration,
        // SEC-D1: first-party https-only thumbs; never an extension-origin GET to a page-chosen host.
        thumbnail: sanitizeThumbnailUrl(media.posterUrl, {
          pageUrl: report.pageUrl || sender?.tab?.url,
          mediaUrl: media.url,
        }),
        qualities: [qualityItem],
        audioTracks: [],
        subtitles: [],
        source: media.source === 'network_sniff' ? 'network' : media.source === 'mediasite' ? 'mediasite' : 'dom',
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
    let pageTitle = report.ogTitle || report.pageTitle;
    let pageUrl = report.pageUrl || sender?.tab?.url || '';
    const isGenericTitle = !pageTitle || pageTitle === 'Web Video' || pageTitle === 'Player' || pageTitle === 'player';

    if ((sender?.frameId && sender.frameId !== 0) || isGenericTitle) {
      if (sender?.tab?.title) {
        pageTitle = sender.tab.title;
      } else {
        try {
          if (typeof chrome !== 'undefined' && chrome.tabs) {
            const tab = await chrome.tabs.get(tabId);
            if (tab?.title) pageTitle = tab.title;
            if (!pageUrl && tab?.url) pageUrl = tab.url;
          }
        } catch {}
      }
    }
    pageTitle = pageTitle || 'Web Video';

    for (const media of report.media) {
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
          : media.blob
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
          pageUrl: report.pageUrl || pageUrl,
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

  private async handleMediasiteReport(tabId: number, report: MediasiteReport, frameId?: number): Promise<void> {
    if (tabId <= 0) return;
    const pres = parsePlayerOptions(report.payload, report.pageUrl);
    if (!pres || pres.streams.length === 0) return;

    const groupId = isSafeMediaId(pres.presentationId)
      ? pres.presentationId
      : deriveMediaId('pres', pres.presentationId || report.pageUrl || pres.title || 'presentation');
    let defaultLayout: MediaItem['layout'] = 'side-by-side';
    try {
      defaultLayout = (await taskCoordinator.getSettings()).dualStreamLayout || 'side-by-side';
    } catch {}

    const presSubtitles: SubtitleTrack[] = pres.captions.map((c, i) => ({
      id: `c_${i}`,
      label: c.label,
      language: c.language,
      url: c.url,
      format: 'vtt',
    }));

    for (const s of pres.streams) {
      if (s.slidesOnly || s.urls.length === 0) continue;

      const resolved = await this.resolveMediasiteStream(s.urls, s.streamType);
      if (!resolved) continue;

      const { streamUrl, streamKind, isAudio, described, unsupportedReason } = resolved;

      const mergedSubtitles: SubtitleTrack[] = [...presSubtitles];
      const seenSubtitleUrls = new Set(presSubtitles.map((sub) => sub.url));
      for (const sub of described.subtitles) {
        if (!seenSubtitleUrls.has(sub.url)) {
          seenSubtitleUrls.add(sub.url);
          mergedSubtitles.push(sub);
        }
      }

      const hasVideo = !isAudio && described.hasVideo;
      const hasAudio = isAudio ? true : s.hasAudio !== undefined ? s.hasAudio : described.hasAudio;

      // Tab-scoped so the same Mediasite presentation open in two tabs cannot collide.
      const rawItemId = `ms_${tabId}_${groupId}_${s.index}`;
      const item: MediaItem = {
        id: isSafeMediaId(rawItemId) ? rawItemId : deriveMediaId('ms', rawItemId),
        tabId,
        kind: streamKind,
        url: streamUrl,
        title: `${sanitizeFilename(pres.title)} - ${s.label}`,
        pageUrl: report.pageUrl,
        durationSec: pres.durationSec ?? described.durationSec,
        qualities:
          described.qualities.length > 0 ? described.qualities : [{ id: 'q0', label: 'Default', ref: streamUrl }],
        audioTracks: described.audioTracks,
        subtitles: mergedSubtitles,
        source: 'mediasite',
        groupId,
        trackLabel: s.label,
        layout: defaultLayout,
        hasVideo,
        hasAudio,
        isLive: described.isLive,
        unsupportedReason,
        detectedAt: Date.now(),
      };
      if (frameId !== undefined) (item as StoredMediaItem).frameId = frameId;

      await mediaStore.addMediaItem(item);
    }
  }

  private async resolveMediasiteStream(
    urls: MediasiteMediaUrl[],
    streamType?: number,
  ): Promise<
    | {
        streamUrl: string;
        streamKind: MediaKind;
        isAudio: boolean;
        described: DescribedMedia;
        unsupportedReason?: string;
      }
    | undefined
  > {
    // Prefer native HLS, DASH, and direct candidates over derived Smooth Streaming URLs.
    const orderedUrls = [...urls.filter((u) => u.kind !== 'smooth'), ...urls.filter((u) => u.kind === 'smooth')];

    type CandidateResult = {
      streamUrl: string;
      streamKind: MediaKind;
      isAudio: boolean;
      described: DescribedMedia;
      unsupportedReason?: string;
    };

    let timeoutFallback: CandidateResult | undefined;
    let firstFailure: CandidateResult | undefined;

    for (const candidate of orderedUrls) {
      const usesDerivedHls = candidate.kind === 'smooth' && Boolean(candidate.derivedHls);
      const streamUrl = usesDerivedHls ? (candidate.derivedHls as string) : candidate.url;
      const streamKind: MediaKind = candidate.kind === 'smooth' ? 'hls' : candidate.kind;
      const isAudio = streamType === 2 || isAudioUrlOrMime(candidate.mimeType, streamUrl);

      if (candidate.kind === 'smooth' && !candidate.derivedHls) {
        if (!firstFailure) {
          firstFailure = {
            streamUrl,
            streamKind,
            isAudio,
            described: {
              qualities: [{ id: 'q0', label: 'Default', ref: streamUrl }],
              audioTracks: [],
              subtitles: [],
              hasVideo: !isAudio,
              hasAudio: true,
            },
            unsupportedReason: 'Smooth Streaming manifest has no verified HLS derivative',
          };
        }
        continue;
      }

      if (streamKind === 'direct') {
        return {
          streamUrl,
          streamKind,
          isAudio,
          described: {
            qualities: [{ id: 'direct0', label: 'Original', ref: streamUrl }],
            audioTracks: [],
            subtitles: [],
            hasVideo: !isAudio,
            hasAudio: true,
          },
        };
      }

      let response: Response | undefined;
      let fetchFailed = false;
      try {
        response = await fetchWithTimeout(
          streamUrl,
          { credentials: 'include' },
          usesDerivedHls ? VERIFY_TIMEOUT_MS : MANIFEST_FETCH_TIMEOUT_MS,
        );
      } catch {
        fetchFailed = true;
      }

      if (fetchFailed) {
        if (usesDerivedHls) {
          // Never present a derived URL as if it were verified.
          if (!firstFailure) {
            firstFailure = {
              streamUrl,
              streamKind,
              isAudio,
              described: {
                qualities: [{ id: 'q0', label: 'Default', ref: streamUrl }],
                audioTracks: [],
                subtitles: [],
                hasVideo: !isAudio,
                hasAudio: true,
              },
              unsupportedReason: 'Derived HLS URL could not be verified (Smooth Streaming)',
            };
          }
        } else if (!timeoutFallback) {
          // Keep native manifest downloadable with a default quality if no later candidate succeeds.
          timeoutFallback = {
            streamUrl,
            streamKind,
            isAudio,
            described: {
              qualities: [{ id: 'q0', label: 'Default', ref: streamUrl }],
              audioTracks: [],
              subtitles: [],
              hasVideo: !isAudio,
              hasAudio: true,
            },
          };
        }
        continue;
      }

      if (!response || !response.ok) {
        if (!firstFailure) {
          firstFailure = {
            streamUrl,
            streamKind,
            isAudio,
            described: {
              qualities: [{ id: 'q0', label: 'Default', ref: streamUrl }],
              audioTracks: [],
              subtitles: [],
              hasVideo: !isAudio,
              hasAudio: true,
            },
            unsupportedReason: usesDerivedHls
              ? 'Derived HLS URL could not be verified (Smooth Streaming)'
              : response
                ? `Manifest request failed (HTTP ${response.status})`
                : 'Manifest request failed',
          };
        }
        continue;
      }

      let text = '';
      try {
        text = await readManifestText(response);
      } catch {
        if (!firstFailure) {
          firstFailure = {
            streamUrl,
            streamKind,
            isAudio,
            described: {
              qualities: [{ id: 'q0', label: 'Default', ref: streamUrl }],
              audioTracks: [],
              subtitles: [],
              hasVideo: !isAudio,
              hasAudio: true,
            },
            unsupportedReason: usesDerivedHls
              ? 'Derived HLS URL could not be verified (Smooth Streaming)'
              : 'Manifest could not be read',
          };
        }
        continue;
      }

      let described: DescribedMedia;
      try {
        described = streamKind === 'hls' ? describeHls(text, streamUrl) : describeDash(text, streamUrl);
      } catch {
        if (!firstFailure) {
          firstFailure = {
            streamUrl,
            streamKind,
            isAudio,
            described: {
              qualities: [{ id: 'q0', label: 'Default', ref: streamUrl }],
              audioTracks: [],
              subtitles: [],
              hasVideo: !isAudio,
              hasAudio: true,
            },
            unsupportedReason: usesDerivedHls
              ? 'Derived HLS URL could not be verified (Smooth Streaming)'
              : 'Manifest could not be parsed',
          };
        }
        continue;
      }

      if (described.unsupportedReason) {
        if (!firstFailure) {
          firstFailure = {
            streamUrl,
            streamKind,
            isAudio,
            described,
            unsupportedReason: described.unsupportedReason,
          };
        }
        continue;
      }

      return {
        streamUrl,
        streamKind,
        isAudio,
        described,
      };
    }

    return timeoutFallback ?? firstFailure;
  }
}

export const sniffer = new MediaSniffer();
