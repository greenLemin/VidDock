/** Native-messaging protocol and strict request validation (shared by both sides). */
import type {
  Container,
  DownloadOptions,
  DualStreamLayout,
  LiveMode,
  NativeDownloadRequest,
  NativeSlide,
  NativeSubtitle,
  NativeTrack,
  RequestHeaders,
  TaskInfo,
} from './types.ts';
import { isHttpUrl, isSafeHeaderValue } from './url.ts';

export const NATIVE_HOST_NAME = 'com.viddock.host';
/** v3: per-origin `headers.cookies`, validated `audioOnly`, and per-run generation ids. */
export const PROTOCOL_VERSION = 3;

const MAX_COOKIE_ORIGINS = 16;
const MAX_COOKIE_HEADER = 8192;
const MAX_SLIDES = 2000;
const MAX_SLIDE_TIME_SEC = 1e6;

export type HostRequest =
  | { type: 'hello'; id: string }
  | { type: 'download.start'; id: string; request: NativeDownloadRequest }
  | {
      type: 'download.pause' | 'download.resume' | 'download.cancel' | 'download.remove' | 'download.stop';
      id: string;
      taskId: string;
    }
  | { type: 'file.open' | 'file.reveal'; id: string; path: string }
  | { type: 'config'; id: string; maxSimultaneous: number }
  | { type: 'diagnostics'; id: string }
  | { type: 'tasks.list'; id: string }
  | { type: 'cache.info'; id: string }
  | { type: 'cache.clear'; id: string };

export interface CacheInfoData {
  bytes: number;
  dirCount: number;
}

export interface CacheClearData {
  removed: number;
  freedBytes: number;
}

export type HostMessage =
  | { type: 'reply'; id: string; ok: true; data?: unknown }
  | { type: 'reply'; id: string; ok: false; error: string; code?: string }
  | { type: 'task.update'; task: TaskInfo };

export interface HelloData {
  protocol: number;
  version: string;
  platform: string;
  node?: string;
  ffmpeg?: string;
  ffprobe?: string;
  defaultOutputDir: string;
}

const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_URL = 8192;

function fail(msg: string): never {
  throw new Error(`Invalid request: ${msg}`);
}

function str(v: unknown, name: string, max = 1000): string {
  if (typeof v !== 'string') fail(`${name} must be a string`);
  if (v.length > max) fail(`${name} too long`);
  return v;
}

function url(v: unknown, name: string): string {
  const s = str(v, name, MAX_URL);
  if (!isHttpUrl(s)) fail(`${name} must be an http(s) URL`);
  return s;
}

function int(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
    fail(`${name} must be an integer ${min}..${max}`);
  return v;
}

function originKey(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return fail(`${name} must be an http(s) origin`);
  }
  if (!isHttpUrl(value)) fail(`${name} must be an http(s) origin`);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail(`${name} must not include credentials, query, or fragment`);
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    fail(`${name} must be an origin only`);
  }
  return parsed.origin;
}

function validateCookies(v: unknown): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) fail('headers.cookies must be an object');
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > MAX_COOKIE_ORIGINS) fail('headers.cookies has too many origins');
  const out: Record<string, string> = {};
  for (const [rawOrigin, rawCookie] of entries) {
    const origin = originKey(rawOrigin, 'headers.cookies key');
    const cookie = str(rawCookie, `headers.cookies[${origin}]`, MAX_COOKIE_HEADER);
    if (!isSafeHeaderValue(cookie)) fail(`headers.cookies[${origin}] contains illegal characters`);
    out[origin] = cookie;
  }
  return out;
}

function validateHeaders(h: unknown): RequestHeaders {
  if (h === undefined || h === null) return {};
  if (typeof h !== 'object') fail('headers must be an object');
  const o = h as Record<string, unknown>;
  const out: RequestHeaders = {};
  for (const key of ['cookie', 'referer', 'userAgent'] as const) {
    const v = o[key];
    if (v === undefined) continue;
    const s = str(v, `headers.${key}`, 16384);
    if (!isSafeHeaderValue(s)) fail(`headers.${key} contains illegal characters`);
    out[key] = s;
  }
  const cookies = validateCookies(o.cookies);
  if (cookies) out.cookies = cookies;
  return out;
}

function bool(v: unknown, name: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') fail(`${name} must be a boolean`);
  return v;
}

function validateSlides(v: unknown, name: string, minCount: number): NativeSlide[] {
  if (!Array.isArray(v)) fail(`${name} must be an array`);
  if (v.length < minCount || v.length > MAX_SLIDES) {
    fail(`${name} must have ${minCount}..${MAX_SLIDES} entries`);
  }
  return v.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`${name}[${i}] invalid`);
    }
    const o = entry as Record<string, unknown>;
    const slideUrl = url(o.url, `${name}[${i}].url`);
    if (
      typeof o.timeSec !== 'number' ||
      !Number.isFinite(o.timeSec) ||
      o.timeSec < 0 ||
      o.timeSec > MAX_SLIDE_TIME_SEC
    ) {
      fail(`${name}[${i}].timeSec must be a finite number 0..${MAX_SLIDE_TIME_SEC}`);
    }
    const title = o.title === undefined ? undefined : str(o.title, `${name}[${i}].title`, 200);
    return { url: slideUrl, timeSec: o.timeSec, ...(title !== undefined ? { title } : {}) };
  });
}

function validateTrack(t: unknown, i: number): NativeTrack {
  if (!t || typeof t !== 'object') fail(`tracks[${i}] invalid`);
  const o = t as Record<string, unknown>;
  const label = o.label === undefined ? undefined : str(o.label, 'label', 200);
  switch (o.type) {
    case 'hls':
      return {
        type: 'hls',
        url: url(o.url, 'track.url'),
        variantUrl: o.variantUrl === undefined ? undefined : url(o.variantUrl, 'track.variantUrl'),
        audioUrl: o.audioUrl === undefined ? undefined : url(o.audioUrl, 'track.audioUrl'),
        label,
        audioOnly: bool(o.audioOnly, 'track.audioOnly'),
      };
    case 'dash':
      return {
        type: 'dash',
        url: url(o.url, 'track.url'),
        videoRepId: o.videoRepId === undefined ? undefined : str(o.videoRepId, 'videoRepId', 200),
        audioRepId: o.audioRepId === undefined ? undefined : str(o.audioRepId, 'audioRepId', 200),
        label,
        audioOnly: bool(o.audioOnly, 'track.audioOnly'),
      };
    case 'direct':
      return { type: 'direct', url: url(o.url, 'track.url'), label, audioOnly: bool(o.audioOnly, 'track.audioOnly') };
    case 'slides':
      return {
        type: 'slides',
        ...(o.url !== undefined ? { url: url(o.url, 'track.url') } : {}),
        slides: validateSlides(o.slides, `tracks[${i}].slides`, 1),
        label,
        audioOnly: bool(o.audioOnly, 'track.audioOnly'),
      };
    default:
      return fail(`tracks[${i}].type unsupported`);
  }
}

export function validateDownloadRequest(input: unknown): NativeDownloadRequest {
  if (!input || typeof input !== 'object') fail('request must be an object');
  const r = input as Record<string, unknown>;
  const taskId = str(r.taskId, 'taskId', 64);
  if (!TASK_ID.test(taskId)) fail('taskId has illegal characters');
  const container = r.container as Container;
  if (!['auto', 'mp4', 'mkv', 'webm'].includes(container)) fail('container unsupported');
  if (!Array.isArray(r.tracks) || r.tracks.length < 1 || r.tracks.length > 8) fail('tracks must have 1..8 entries');
  const subs: unknown[] = Array.isArray(r.subtitles) ? r.subtitles : [];
  if (subs.length > 32) fail('too many subtitles');
  const subtitles: NativeSubtitle[] = subs.map((s, i) => {
    if (!s || typeof s !== 'object') fail(`subtitles[${i}] invalid`);
    const o = s as Record<string, unknown>;
    return {
      url: url(o.url, 'subtitle.url'),
      language: o.language === undefined ? undefined : str(o.language, 'language', 35),
      label: o.label === undefined ? undefined : str(o.label, 'label', 200),
    };
  });
  const subtitleMode = (r.subtitleMode ?? 'none') as NativeDownloadRequest['subtitleMode'];
  if (!['none', 'separate', 'embed'].includes(subtitleMode)) fail('subtitleMode unsupported');
  const o = (r.options ?? {}) as Record<string, unknown>;
  let segmentToleranceRate = 0.02;
  if (o.segmentToleranceRate !== undefined) {
    if (
      typeof o.segmentToleranceRate !== 'number' ||
      !Number.isFinite(o.segmentToleranceRate) ||
      o.segmentToleranceRate < 0 ||
      o.segmentToleranceRate > 1
    ) {
      fail('segmentToleranceRate must be a number between 0 and 1');
    }
    segmentToleranceRate = o.segmentToleranceRate;
  }
  let liveMode: LiveMode | undefined;
  if (o.liveMode !== undefined) {
    if (!['dvr', 'duration', 'until_stopped'].includes(String(o.liveMode))) fail('invalid liveMode');
    liveMode = o.liveMode as LiveMode;
  }
  let liveDurationSeconds: number | undefined;
  if (o.liveDurationSeconds !== undefined) {
    liveDurationSeconds = int(o.liveDurationSeconds, 'liveDurationSeconds', 1, 86400 * 7);
  }
  const options: DownloadOptions = {
    segmentConcurrency: int(o.segmentConcurrency ?? 6, 'segmentConcurrency', 1, 32),
    maxRetries: int(o.maxRetries ?? 5, 'maxRetries', 0, 20),
    retryBaseMs: int(o.retryBaseMs ?? 1000, 'retryBaseMs', 0, 60_000),
    segmentToleranceRate,
    liveMode,
    liveDurationSeconds,
  };
  let expectedDurationSec: number | undefined;
  if (r.expectedDurationSec !== undefined) {
    if (typeof r.expectedDurationSec !== 'number' || !(r.expectedDurationSec >= 0) || r.expectedDurationSec > 1e6)
      fail('expectedDurationSec invalid');
    expectedDurationSec = r.expectedDurationSec;
  }
  const VALID_LAYOUTS = new Set(['separate', 'side-by-side', 'pip', 'multi-track']);
  let layout: DualStreamLayout | undefined;
  if (r.layout !== undefined && r.layout !== null) {
    if (typeof r.layout !== 'string' || !VALID_LAYOUTS.has(r.layout)) {
      fail('layout unsupported');
    }
    layout = r.layout as DualStreamLayout;
  }
  let runId: string | undefined;
  if (r.runId !== undefined) {
    runId = str(r.runId, 'runId', 64);
    if (!TASK_ID.test(runId)) fail('runId has illegal characters');
  }
  let slides: NativeSlide[] | undefined;
  if (r.slides !== undefined) {
    const validated = validateSlides(r.slides, 'slides', 0);
    if (validated.length > 0) slides = validated;
  }
  return {
    taskId,
    runId,
    title: str(r.title ?? '', 'title', 500),
    fileName: str(r.fileName, 'fileName', 500),
    outputDir: r.outputDir === undefined || r.outputDir === '' ? undefined : str(r.outputDir, 'outputDir', 1024),
    container,
    tracks: r.tracks.map(validateTrack),
    subtitles,
    subtitleMode,
    headers: validateHeaders(r.headers),
    options,
    expectedDurationSec,
    layout,
    ...(slides ? { slides } : {}),
  };
}

export function isHostRequest(m: unknown): m is HostRequest {
  return (
    !!m &&
    typeof m === 'object' &&
    typeof (m as { type?: unknown }).type === 'string' &&
    typeof (m as { id?: unknown }).id === 'string'
  );
}
