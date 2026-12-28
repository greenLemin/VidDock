/**
 * Pure browser-only VOD HLS fetcher and assembler.
 *
 * Runs inside the MV3 offscreen document:
 * - Reuses `@viddock/shared` `parseHls` for master/media playlists, EXT-X-MAP, EXT-X-BYTERANGE, and DRM detection.
 * - Enforces RFC 8216 §4.3.2.4 explicit IV check for AES-128 encrypted EXT-X-MAP init sections.
 * - Uses `fetch(url, { credentials: 'include' })` so Chrome's native per-origin cookie jar is used directly.
 * - Decrypts AES-128-CBC locally with Web Crypto (`crypto.subtle`) without persisting keys or cookies.
 * - Writes decrypted segment bytes sequentially to an OPFS scratch file using bounded concurrency and lookahead.
 */
import type { HlsKey, HlsMedia, TaskProgress } from '@viddock/shared';
import { emptyProgress, parseHls } from '@viddock/shared';
import { DiskSpaceError, type OpfsScratchFile, type OpfsScratchStore, sanitizeScratchFileName } from './opfs.ts';

/** Match apps/extension/src/background/cookies.ts:L14 manifest byte cap. */
export const MAX_HLS_MANIFEST_BYTES = 2 * 1024 * 1024;
const MANIFEST_FETCH_TIMEOUT_MS = 10_000;
const SEGMENT_FETCH_TIMEOUT_MS = 20_000;
const KEY_FETCH_TIMEOUT_MS = 10_000;
const PROGRESS_EMIT_INTERVAL_MS = 400;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 6;
const MAX_RETRIES_CAP = 8;

export class BrowserHlsError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = 'BrowserHlsError';
    this.code = code;
  }
}

export interface BrowserHlsPart {
  url: string;
  byteRange?: { length: number; offset: number };
  isInit?: boolean;
  key?: {
    url: string;
    iv: Uint8Array;
  };
}

export interface BrowserHlsPlan {
  parts: BrowserHlsPart[];
  ext: string;
  mimeType: string;
  totalDurationSec: number;
  segmentCount: number;
}

export interface BrowserHlsDownloadRequest {
  taskId: string;
  runId: string;
  url: string;
  variantUrl?: string;
  audioUrl?: string;
  audioOnly?: boolean;
  options: {
    segmentConcurrency: number;
    maxRetries: number;
    retryBaseMs: number;
  };
}

export interface BrowserHlsDownloadResult {
  scratchName: string;
  scratchFile: OpfsScratchFile;
  ext: string;
  mimeType: string;
  outputBytes: number;
  segmentsTotal: number;
}

export interface BrowserHlsDownloadDeps {
  fetchFn?: typeof fetch;
  subtle?: SubtleCrypto;
  store: OpfsScratchStore;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  maxManifestBytes?: number;
}

export interface BrowserHlsCallbacks {
  onProgress?: (state: 'preparing' | 'downloading', progress: TaskProgress) => void;
}

/** Strip query parameters and credentials from URLs before any error reporting. */
export function redactUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return 'stream resource';
  }
}

/** Parse an HLS hexadecimal IV string (0x...) into a 16-byte big-endian Uint8Array. */
export function parseHexIv(iv: string): Uint8Array {
  const hex = iv.replace(/^0x/i, '').padStart(32, '0');
  if (!/^[0-9a-f]{32}$/i.test(hex)) {
    throw new BrowserHlsError('Invalid HLS key IV', 'BAD_PLAYLIST');
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Derive the RFC 8216 default 128-bit big-endian IV from a segment's media sequence number. */
export function defaultSequenceIv(seq: number): Uint8Array {
  const bytes = new Uint8Array(16);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, Math.floor(seq / 2 ** 32) >>> 0, false);
  view.setUint32(12, seq >>> 0, false);
  return bytes;
}

/**
 * RFC 8216 §4.3.2.4: when an EXT-X-MAP initialization section is encrypted with AES-128,
 * the active EXT-X-KEY MUST specify an explicit IV attribute.
 */
export function resolveInitKey(initKey: (HlsKey & { url?: string }) | undefined): BrowserHlsPart['key'] | undefined {
  if (!initKey || initKey.method !== 'AES-128' || !initKey.url) return undefined;
  if (!initKey.iv) {
    throw new BrowserHlsError(
      'AES-128 encrypted HLS initialization section (#EXT-X-MAP) requires an explicit EXT-X-KEY IV attribute',
      'BAD_PLAYLIST',
    );
  }
  return { url: initKey.url, iv: parseHexIv(initKey.iv) };
}

function mediaTypeExt(url: string, fallback: string): string {
  try {
    const m = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(`${new URL(url).pathname}?`);
    return m ? (m[1] as string).toLowerCase() : fallback;
  } catch {
    return fallback;
  }
}

/** Derive output file extension from stream format (mirrors packages/native-host/src/plans.ts:L150-L151). */
export function deriveHlsExtension(hasMap: boolean, firstSegmentUrl: string, audioOnly = false): string {
  if (hasMap) return 'mp4';
  if (/\.(aac|mp3|m4a|ac3|eac3)(\?|$)/i.test(firstSegmentUrl)) {
    return mediaTypeExt(firstSegmentUrl, 'aac');
  }
  if (audioOnly) return 'aac';
  return 'ts';
}

export function mimeTypeForExtension(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'mp4':
      return 'video/mp4';
    case 'm4a':
      return 'audio/mp4';
    case 'aac':
      return 'audio/aac';
    case 'mp3':
      return 'audio/mpeg';
    case 'ts':
      return 'video/mp2t';
    default:
      return 'application/octet-stream';
  }
}

function createAbortError(): DOMException {
  return new DOMException('Download cancelled', 'AbortError');
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.message === 'Download cancelled');
}

async function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw createAbortError();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal: AbortSignal,
  fetchFn: typeof fetch,
): Promise<Response> {
  if (parentSignal.aborted) throw createAbortError();
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetchFn(url, {
      ...init,
      credentials: 'include',
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch (err) {
    if (parentSignal.aborted) throw createAbortError();
    if (timedOut) throw new BrowserHlsError('Network request timed out while fetching stream.', 'TIMEOUT');
    throw err;
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
}

async function readBoundedText(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    try {
      await response.body?.cancel();
    } catch {}
    throw new BrowserHlsError(`HLS playlist exceeds maximum allowed size (${limit} bytes).`, 'BAD_PLAYLIST');
  }

  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > limit) {
      throw new BrowserHlsError(`HLS playlist exceeds maximum allowed size (${limit} bytes).`, 'BAD_PLAYLIST');
    }
    return text;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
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
        throw new BrowserHlsError(`HLS playlist exceeds maximum allowed size (${limit} bytes).`, 'BAD_PLAYLIST');
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

function classifyHttpError(status: number, context: 'playlist' | 'key' | 'init' | 'segment'): BrowserHlsError {
  if (status === 401) {
    return new BrowserHlsError('Authentication required (HTTP 401). Sign in and retry.', 'HTTP_401');
  }
  if (status === 403) {
    return new BrowserHlsError('Access forbidden (HTTP 403). Session may have expired.', 'HTTP_403');
  }
  if (status === 404 || status === 410) {
    if (context === 'init') {
      return new BrowserHlsError(`Initialization segment is missing (HTTP ${status}).`, 'SEGMENT_MISSING');
    }
    if (context === 'segment') {
      return new BrowserHlsError(`Stream segment is missing (HTTP ${status}).`, 'SEGMENT_MISSING');
    }
    if (context === 'key') {
      return new BrowserHlsError(`HLS decryption key is unavailable (HTTP ${status}).`, 'KEY_FETCH_FAILED');
    }
    return new BrowserHlsError(`HLS playlist could not be found (HTTP ${status}).`, 'BAD_PLAYLIST');
  }
  return new BrowserHlsError(`Failed to fetch ${context} (HTTP ${status}).`, `HTTP_${status}`);
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

async function withRetries<T>(
  operation: () => Promise<T>,
  maxRetries: number,
  retryBaseMs: number,
  signal: AbortSignal,
  sleep: (ms: number, signal: AbortSignal) => Promise<void>,
): Promise<T> {
  const attempts = Math.max(0, Math.min(MAX_RETRIES_CAP, Math.floor(maxRetries))) + 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (signal.aborted) throw createAbortError();
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      if (isAbortError(err) || err instanceof DiskSpaceError) throw err;
      if (err instanceof BrowserHlsError) {
        const retryable =
          err.code === 'TIMEOUT' || err.code === 'HTTP_408' || err.code === 'HTTP_429' || /^HTTP_5\d\d$/.test(err.code);
        if (!retryable) throw err;
      }
      if (attempt + 1 >= attempts) break;
      const delay = Math.min(10_000, Math.max(50, retryBaseMs) * 2 ** attempt);
      await sleep(delay, signal);
    }
  }
  throw lastError;
}

/** Build an ordered BrowserHlsPlan from a parsed HlsMedia playlist. */
export function buildBrowserHlsPlan(playlist: HlsMedia, audioOnly = false): BrowserHlsPlan {
  if (playlist.drm) {
    throw new BrowserHlsError(`${playlist.drm}. VidDock does not bypass DRM.`, 'DRM');
  }
  if (playlist.isLive) {
    throw new BrowserHlsError('Live HLS streams require the VidDock companion to record.', 'LIVE_REQUIRES_COMPANION');
  }
  if (playlist.segments.length === 0) {
    throw new BrowserHlsError('Playlist contains no segments', 'BAD_PLAYLIST');
  }

  const parts: BrowserHlsPart[] = [];
  let lastMapKey = '';
  let hasMap = false;

  for (const seg of playlist.segments) {
    if (seg.map) {
      hasMap = true;
      const mapKey = `${seg.map.url}|${seg.map.byteRange?.offset ?? ''}|${seg.map.byteRange?.length ?? ''}`;
      if (mapKey !== lastMapKey) {
        lastMapKey = mapKey;
        parts.push({
          url: seg.map.url,
          byteRange: seg.map.byteRange,
          isInit: true,
          key: resolveInitKey(seg.map.key),
        });
      }
    }

    let segKey: BrowserHlsPart['key'] | undefined;
    if (seg.key && seg.key.method !== 'NONE') {
      if (seg.key.method !== 'AES-128' || !seg.key.url) {
        throw new BrowserHlsError(`Unsupported HLS encryption method "${seg.key.method}".`, 'DRM');
      }
      segKey = {
        url: seg.key.url,
        iv: seg.key.iv ? parseHexIv(seg.key.iv) : defaultSequenceIv(seg.seq),
      };
    }

    parts.push({
      url: seg.url,
      byteRange: seg.byteRange,
      key: segKey,
    });
  }

  const firstSegmentUrl = playlist.segments[0]?.url ?? '';
  const ext = deriveHlsExtension(hasMap, firstSegmentUrl, audioOnly);
  return {
    parts,
    ext,
    mimeType: mimeTypeForExtension(ext),
    totalDurationSec: playlist.totalDuration,
    segmentCount: playlist.segments.length,
  };
}

/**
 * Fetch and parse the target HLS playlist(s) into a flat, ordered BrowserHlsPlan.
 */
export async function resolveBrowserHlsPlan(
  request: Pick<BrowserHlsDownloadRequest, 'url' | 'variantUrl' | 'audioUrl' | 'audioOnly' | 'options'>,
  signal: AbortSignal,
  deps: Pick<BrowserHlsDownloadDeps, 'fetchFn' | 'sleep' | 'maxManifestBytes'>,
): Promise<BrowserHlsPlan> {
  const fetchFn = deps.fetchFn ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const maxBytes = deps.maxManifestBytes ?? MAX_HLS_MANIFEST_BYTES;

  const fetchPlaylist = async (playlistUrl: string): Promise<{ text: string; finalUrl: string }> => {
    return withRetries(
      async () => {
        const response = await fetchWithTimeout(playlistUrl, {}, MANIFEST_FETCH_TIMEOUT_MS, signal, fetchFn);
        if (!response.ok) {
          throw classifyHttpError(response.status, 'playlist');
        }
        const text = await readBoundedText(response, maxBytes);
        return { text, finalUrl: response.url || playlistUrl };
      },
      request.options.maxRetries,
      request.options.retryBaseMs,
      signal,
      sleep,
    );
  };

  // When audioOnly has an explicit audioUrl, fetch it directly.
  const initialUrl = request.audioOnly && request.audioUrl ? request.audioUrl : request.url;
  const root = await fetchPlaylist(initialUrl);
  const parsed = parseHls(root.text, root.finalUrl);

  if (parsed.type === 'media') {
    return buildBrowserHlsPlan(parsed, request.audioOnly);
  }

  if (parsed.drm) {
    throw new BrowserHlsError(`${parsed.drm}. VidDock does not bypass DRM.`, 'DRM');
  }

  if (request.audioOnly) {
    const audioWithUri = parsed.audio.filter((a) => a.uri);
    const chosenAudio =
      (request.audioUrl ? audioWithUri.find((a) => a.uri === request.audioUrl) : undefined) ??
      audioWithUri.find((a) => a.isDefault) ??
      audioWithUri.find((a) => a.autoselect) ??
      audioWithUri[0];
    if (chosenAudio?.uri) {
      const audioPlaylist = await fetchPlaylist(chosenAudio.uri);
      const audioMedia = parseHls(audioPlaylist.text, audioPlaylist.finalUrl);
      if (audioMedia.type !== 'media') {
        throw new BrowserHlsError('Expected an audio media playlist but found a master playlist.', 'BAD_PLAYLIST');
      }
      return buildBrowserHlsPlan(audioMedia, true);
    }
    throw new BrowserHlsError('This HLS stream has no separate audio track.', 'BAD_PLAYLIST');
  }

  if (parsed.variants.length === 0) {
    throw new BrowserHlsError('Master playlist has no variants', 'BAD_PLAYLIST');
  }

  const chosenVariant =
    (request.variantUrl ? parsed.variants.find((v) => v.url === request.variantUrl) : undefined) ??
    [...parsed.variants].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0]!;

  // Verify the selected variant does not require separate audio muxing.
  const externalAudio = parsed.audio.filter((a) => Boolean(a.uri));
  const needsSeparateAudio = chosenVariant.audioGroup
    ? externalAudio.some((a) => a.groupId === chosenVariant.audioGroup)
    : externalAudio.length > 0;
  if (needsSeparateAudio) {
    throw new BrowserHlsError(
      'This HLS stream has separate video and audio tracks. Install the VidDock companion to mux them.',
      'SPLIT_AUDIO_REQUIRES_COMPANION',
    );
  }

  const mediaRes = await fetchPlaylist(chosenVariant.url);
  const mediaPl = parseHls(mediaRes.text, mediaRes.finalUrl);
  if (mediaPl.type !== 'media') {
    throw new BrowserHlsError('Expected a media playlist but found a master playlist.', 'BAD_PLAYLIST');
  }
  return buildBrowserHlsPlan(mediaPl, false);
}

/**
 * Execute a full browser-only VOD HLS download: plan -> fetch/decrypt with bounded concurrency
 * -> sequential OPFS assembly -> return closed scratch file ready for Blob URL handoff.
 */
export async function downloadBrowserHls(
  request: BrowserHlsDownloadRequest,
  signal: AbortSignal,
  callbacks: BrowserHlsCallbacks,
  deps: BrowserHlsDownloadDeps,
): Promise<BrowserHlsDownloadResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const subtle = deps.subtle ?? globalThis.crypto?.subtle;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const startedAt = now();

  const emitPreparing = () => {
    const p: TaskProgress = emptyProgress();
    p.stage = 'preparing';
    p.elapsedMs = Math.max(0, now() - startedAt);
    callbacks.onProgress?.('preparing', p);
  };
  emitPreparing();

  // 1. Check storage quota headroom before doing network/OPFS work.
  await deps.store.checkQuota();

  // 2. Fetch and parse playlist(s) with error URL sanitization.
  let plan: BrowserHlsPlan;
  try {
    plan = await resolveBrowserHlsPlan(request, signal, deps);
  } catch (err) {
    if (isAbortError(err) || signal.aborted) {
      throw createAbortError();
    }
    if (err instanceof BrowserHlsError || err instanceof DiskSpaceError) {
      throw err;
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = rawMsg.replace(/https?:\/\/\S+/gi, (m) => redactUrlForError(m));
    throw new BrowserHlsError(safeMsg || 'Failed to fetch HLS playlist.', 'BAD_PLAYLIST');
  }
  if (signal.aborted) throw createAbortError();

  // 3. Create OPFS scratch file.
  const scratchName = sanitizeScratchFileName(request.taskId, request.runId, plan.ext);
  const scratchFile = await deps.store.createScratchFile(scratchName, plan.mimeType);

  const keyCache = new Map<string, Promise<CryptoKey>>();
  const getCryptoKey = (keyUrl: string): Promise<CryptoKey> => {
    let pending = keyCache.get(keyUrl);
    if (!pending) {
      pending = withRetries(
        async () => {
          if (!subtle) {
            throw new BrowserHlsError('Web Crypto API is unavailable for AES-128 decryption.', 'CRYPTO_UNAVAILABLE');
          }
          const response = await fetchWithTimeout(keyUrl, {}, KEY_FETCH_TIMEOUT_MS, signal, fetchFn);
          if (!response.ok) {
            throw classifyHttpError(response.status, 'key');
          }
          const rawKey = await response.arrayBuffer();
          if (rawKey.byteLength !== 16) {
            throw new BrowserHlsError(
              `Invalid AES-128 key length (${rawKey.byteLength} bytes; expected 16).`,
              'KEY_FETCH_FAILED',
            );
          }
          return subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
        },
        request.options.maxRetries,
        request.options.retryBaseMs,
        signal,
        sleep,
      );
      keyCache.set(keyUrl, pending);
    }
    return pending;
  };

  const fetchPartBytes = async (part: BrowserHlsPart): Promise<Uint8Array> => {
    const headers: Record<string, string> = {};
    if (part.byteRange) {
      const end = part.byteRange.offset + part.byteRange.length - 1;
      headers.Range = `bytes=${part.byteRange.offset}-${end}`;
    }

    const rawBytes = await withRetries(
      async () => {
        const response = await fetchWithTimeout(
          part.url,
          Object.keys(headers).length > 0 ? { headers } : {},
          SEGMENT_FETCH_TIMEOUT_MS,
          signal,
          fetchFn,
        );
        if (!response.ok) {
          throw classifyHttpError(response.status, part.isInit ? 'init' : 'segment');
        }
        return new Uint8Array(await response.arrayBuffer());
      },
      request.options.maxRetries,
      request.options.retryBaseMs,
      signal,
      sleep,
    );

    if (!part.key) return rawBytes;

    const cryptoKey = await getCryptoKey(part.key.url);
    if (!subtle) {
      throw new BrowserHlsError('Web Crypto API is unavailable for AES-128 decryption.', 'CRYPTO_UNAVAILABLE');
    }
    try {
      const decrypted = await subtle.decrypt(
        { name: 'AES-CBC', iv: part.key.iv as BufferSource },
        cryptoKey,
        rawBytes as BufferSource,
      );
      return new Uint8Array(decrypted);
    } catch {
      throw new BrowserHlsError('Failed to decrypt AES-128 HLS segment.', 'DECRYPT_FAILED');
    }
  };

  const concurrency = Math.max(
    MIN_CONCURRENCY,
    Math.min(MAX_CONCURRENCY, Math.floor(request.options.segmentConcurrency || 4)),
  );
  // Bounded lookahead keeps RAM flat for long VODs while allowing concurrent segment fetches.
  const maxLookahead = Math.max(concurrency * 2, 4);
  const totalParts = plan.parts.length;
  const totalMediaSegments = plan.segmentCount;

  let nextFetchIndex = 0;
  let nextWriteIndex = 0;
  let mediaSegmentsDone = 0;
  let bytesDownloaded = 0;
  let lastProgressEmitAt = 0;
  let fatalError: unknown = null;

  const readyChunks = new Map<number, Uint8Array>();
  let writeChain: Promise<void> = Promise.resolve();
  const waiters: (() => void)[] = [];

  const notifyWaiters = () => {
    while (waiters.length > 0) {
      const wake = waiters.shift();
      wake?.();
    }
  };

  const waitForWindow = (): Promise<void> =>
    new Promise<void>((resolve) => {
      waiters.push(resolve);
    });

  const emitProgress = (force = false) => {
    const current = now();
    if (!force && current - lastProgressEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;
    lastProgressEmitAt = current;
    const elapsedMs = Math.max(1, current - startedAt);
    const bytesPerSec = Math.round((bytesDownloaded * 1000) / elapsedMs);
    const percent =
      totalMediaSegments > 0 ? Math.min(99, Math.round((mediaSegmentsDone / totalMediaSegments) * 100)) : 0;
    const etaMs =
      mediaSegmentsDone > 0 && mediaSegmentsDone < totalMediaSegments
        ? Math.round((elapsedMs / mediaSegmentsDone) * (totalMediaSegments - mediaSegmentsDone))
        : undefined;
    callbacks.onProgress?.('downloading', {
      bytesDownloaded,
      bytesPerSec,
      segmentsDone: mediaSegmentsDone,
      segmentsTotal: totalMediaSegments,
      percent,
      stage: 'downloading',
      elapsedMs,
      etaMs,
    });
  };

  const scheduleDrain = () => {
    writeChain = writeChain.then(async () => {
      while (!fatalError && !signal.aborted && readyChunks.has(nextWriteIndex)) {
        const chunk = readyChunks.get(nextWriteIndex)!;
        readyChunks.delete(nextWriteIndex);
        const part = plan.parts[nextWriteIndex]!;
        nextWriteIndex += 1;
        notifyWaiters();

        await scratchFile.write(chunk);
        bytesDownloaded += chunk.byteLength;
        if (!part.isInit) {
          mediaSegmentsDone += 1;
        }
        emitProgress(mediaSegmentsDone === totalMediaSegments);
      }
    });
  };

  const internalAbort = new AbortController();
  const onParentAbort = () => {
    internalAbort.abort();
    notifyWaiters();
  };
  signal.addEventListener('abort', onParentAbort, { once: true });

  const worker = async () => {
    while (!fatalError && !internalAbort.signal.aborted) {
      if (nextFetchIndex >= totalParts) return;
      if (nextFetchIndex - nextWriteIndex >= maxLookahead) {
        await waitForWindow();
        continue;
      }
      const idx = nextFetchIndex++;
      const part = plan.parts[idx]!;
      try {
        const bytes = await fetchPartBytes(part);
        if (fatalError || internalAbort.signal.aborted) return;
        readyChunks.set(idx, bytes);
        scheduleDrain();
      } catch (err) {
        if (!fatalError) {
          fatalError = err;
          internalAbort.abort();
          notifyWaiters();
        }
        return;
      }
    }
  };

  try {
    emitProgress(true);
    const workers = Array.from({ length: Math.min(concurrency, totalParts) }, () => worker());
    await Promise.all(workers);
    await writeChain;

    if (fatalError) throw fatalError;
    if (signal.aborted) throw createAbortError();

    await scratchFile.close();
    return {
      scratchName,
      scratchFile,
      ext: plan.ext,
      mimeType: plan.mimeType,
      outputBytes: bytesDownloaded,
      segmentsTotal: totalMediaSegments,
    };
  } catch (err) {
    readyChunks.clear();
    await scratchFile.abort().catch(() => {});
    await deps.store.removeScratchFile(scratchName).catch(() => {});
    if (isAbortError(err) || signal.aborted) {
      throw createAbortError();
    }
    if (err instanceof BrowserHlsError || err instanceof DiskSpaceError) {
      throw err;
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    // Sanitize any accidentally embedded URLs in low-level fetch errors.
    const safeMsg = rawMsg.replace(/https?:\/\/\S+/gi, (m) => redactUrlForError(m));
    throw new BrowserHlsError(safeMsg || 'HLS download failed.', 'DOWNLOAD_FAILED');
  } finally {
    signal.removeEventListener('abort', onParentAbort);
  }
}

export function isRetryableHttpStatus(status: number): boolean {
  return isRetryableStatus(status);
}
