import fs from 'node:fs';
import path from 'node:path';
import type { NativeSlide } from '@viddock/shared';
import { probe, runFfmpeg } from './ffmpeg.ts';
import type { FfmpegResult } from './ffmpeg.ts';
import { AbortedError, HttpClient } from './http.ts';
import { pad, UserFacingError } from './plans.ts';

/** Per-image download cap (10 MiB) to bound memory and disk usage on slide decks. */
export const MAX_SLIDE_IMAGE_BYTES = 10 * 1024 * 1024;
/** Bounded concurrency for slide image fetches. */
export const MAX_SLIDE_DOWNLOAD_CONCURRENCY = 6;
/** Default canvas dimensions when slide image dimensions cannot be probed. */
export const DEFAULT_SLIDE_WIDTH = 1280;
export const DEFAULT_SLIDE_HEIGHT = 720;
/** Output frame rate for synthesized slide video tracks. */
export const SLIDE_VIDEO_FPS = 10;
/** Default duration (seconds) for the final slide when companion duration is unknown. */
export const DEFAULT_FINAL_SLIDE_DURATION_SEC = 5;
/** Minimum positive slide duration (seconds) for FFmpeg concat demuxer entries. */
const MIN_SLIDE_DURATION_SEC = 0.04;

export interface DownloadedSlide {
  file: string;
  timeSec: number;
  title?: string;
}

export interface TimedSlideEntry extends DownloadedSlide {
  durationSec: number;
}

export interface SlideDownloadResult {
  downloaded: DownloadedSlide[];
  failedCount: number;
  warnings: string[];
}

export interface SynthesizeSlideTrackOptions {
  slides: NativeSlide[];
  workDir: string;
  client: HttpClient;
  ffmpeg: string;
  ffprobe: string;
  signal: AbortSignal;
  companionDurationSec?: number;
  codec?: 'h264' | 'vp9';
  concurrency?: number;
  maxImageBytes?: number;
  onBytes?: (n: number) => void;
  runFfmpeg?: (
    bin: string,
    args: string[],
    signal: AbortSignal,
    onProgress?: (outTimeSec: number) => void,
  ) => Promise<FfmpegResult>;
}

export interface SynthesizedSlideTrack {
  file: string;
  manifestPath: string;
  entries: TimedSlideEntry[];
  totalDurationSec: number;
  width: number;
  height: number;
  warnings: string[];
}

/** Detect image file extension from magic bytes, falling back to URL extension or jpg. */
export function detectImageExt(buf: Buffer, url: string): string {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif';
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';
  try {
    const ext = path.extname(new URL(url).pathname).replace(/^\./, '').toLowerCase();
    if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'].includes(ext)) {
      return ext === 'jpeg' ? 'jpg' : ext;
    }
  } catch {
    // ignore
  }
  return 'jpg';
}

/** Escape a file path for FFmpeg's concat demuxer `file '...'` directive. */
export function escapeConcatPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
}

/**
 * Compute timed slide durations from consecutive `timeSec` deltas:
 * - Sorts slides chronologically and drops zero-duration duplicates at identical timestamps.
 * - Aligns the first slide's effective start timestamp to `0` so the synthesized track starts at 0s.
 * - Clamps the final slide duration to `companionDurationSec` when available.
 */
export function computeSlideDurations(slides: DownloadedSlide[], companionDurationSec?: number): TimedSlideEntry[] {
  if (slides.length === 0) return [];

  const sorted = slides
    .map((s, idx) => ({ slide: s, idx }))
    .sort((a, b) => a.slide.timeSec - b.slide.timeSec || a.idx - b.idx)
    .map((entry) => entry.slide);

  // Deduplicate slides sharing the exact same timestamp (keep the latest slide at that timestamp).
  const deduped: DownloadedSlide[] = [];
  for (const s of sorted) {
    const t = Number.isFinite(s.timeSec) && s.timeSec >= 0 ? s.timeSec : 0;
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(prev.timeSec - t) < 0.001) {
      deduped[deduped.length - 1] = { ...s, timeSec: t };
    } else {
      deduped.push({ ...s, timeSec: t });
    }
  }

  const hasCompanionDuration =
    typeof companionDurationSec === 'number' && Number.isFinite(companionDurationSec) && companionDurationSec > 0;

  let active = deduped;
  if (hasCompanionDuration) {
    const withinDuration = deduped.filter((s) => s.timeSec < companionDurationSec);
    active = withinDuration.length > 0 ? withinDuration : [deduped[0]!];
  }

  const entries: TimedSlideEntry[] = [];
  for (let i = 0; i < active.length; i++) {
    const current = active[i]!;
    const effectiveStart = i === 0 ? 0 : current.timeSec;
    const next = active[i + 1];

    let durationSec: number;
    if (next) {
      durationSec = Math.max(MIN_SLIDE_DURATION_SEC, next.timeSec - effectiveStart);
    } else if (hasCompanionDuration) {
      durationSec = Math.max(MIN_SLIDE_DURATION_SEC, companionDurationSec - effectiveStart);
    } else {
      durationSec = DEFAULT_FINAL_SLIDE_DURATION_SEC;
    }

    entries.push({
      file: current.file,
      timeSec: effectiveStart,
      durationSec: Number(durationSec.toFixed(3)),
      ...(current.title ? { title: current.title } : {}),
    });
  }

  return entries;
}

/**
 * Generate an FFmpeg concat demuxer manifest (`ffconcat version 1.0`).
 * Repeats the final `file` directive as required by FFmpeg's concat demuxer so the last slide
 * is held for its full `duration`.
 */
export function generateConcatManifest(entries: TimedSlideEntry[]): string {
  if (entries.length === 0) return 'ffconcat version 1.0\n';
  const lines = ['ffconcat version 1.0'];
  for (const entry of entries) {
    lines.push(`file '${escapeConcatPath(entry.file)}'`);
    lines.push(`duration ${entry.durationSec.toFixed(3)}`);
  }
  const last = entries[entries.length - 1]!;
  lines.push(`file '${escapeConcatPath(last.file)}'`);
  return `${lines.join('\n')}\n`;
}

/** Download timed slide images with bounded concurrency, per-image size limits, and graceful fallback. */
export async function downloadSlideImages(
  slides: NativeSlide[],
  slidesDir: string,
  client: HttpClient,
  signal: AbortSignal,
  opts: {
    concurrency?: number;
    maxImageBytes?: number;
    onBytes?: (n: number) => void;
  } = {},
): Promise<SlideDownloadResult> {
  await fs.promises.mkdir(slidesDir, { recursive: true });
  const maxBytes = opts.maxImageBytes ?? MAX_SLIDE_IMAGE_BYTES;
  const workerCount = Math.min(
    Math.max(1, Math.min(opts.concurrency ?? 4, MAX_SLIDE_DOWNLOAD_CONCURRENCY)),
    Math.max(1, slides.length),
  );

  const results: (DownloadedSlide | undefined)[] = new Array(slides.length);
  let failedCount = 0;
  let nextIdx = 0;

  const worker = async () => {
    for (;;) {
      if (signal.aborted) throw new AbortedError(String(signal.reason ?? 'aborted'));
      const i = nextIdx++;
      if (i >= slides.length) return;
      const slide = slides[i]!;
      try {
        const buf = await client.getBuffer({ url: slide.url }, signal, opts.onBytes, maxBytes);
        if (buf.length === 0) {
          failedCount++;
          continue;
        }
        const ext = detectImageExt(buf, slide.url);
        const file = path.join(slidesDir, `slide_${pad(i)}.${ext}`);
        await fs.promises.writeFile(file, buf);
        results[i] = {
          file,
          timeSec: slide.timeSec,
          ...(slide.title ? { title: slide.title } : {}),
        };
      } catch (e) {
        if (e instanceof AbortedError || signal.aborted) throw e;
        failedCount++;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const downloaded = results.filter((r): r is DownloadedSlide => r !== undefined);
  const warnings: string[] = [];
  if (failedCount > 0) {
    warnings.push(`Skipped ${failedCount} of ${slides.length} slide image(s) that could not be downloaded.`);
  }
  return { downloaded, failedCount, warnings };
}

function toEvenDimension(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 2) return fallback;
  return Math.max(2, Math.floor(value / 2) * 2);
}

async function normalizeMixedSlideFormats(
  entries: TimedSlideEntry[],
  ffmpeg: string,
  signal: AbortSignal,
  execFfmpeg: NonNullable<SynthesizeSlideTrackOptions['runFfmpeg']>,
): Promise<TimedSlideEntry[]> {
  const exts = new Set(entries.map((e) => path.extname(e.file).toLowerCase()));
  if (exts.size <= 1) return entries;

  const targetExt = path.extname(entries[0]!.file).toLowerCase() === '.png' ? '.png' : '.jpg';
  const normalized: TimedSlideEntry[] = [];
  for (const entry of entries) {
    const ext = path.extname(entry.file).toLowerCase();
    if (ext === targetExt) {
      normalized.push(entry);
      continue;
    }
    const convertedFile = `${entry.file.slice(0, entry.file.length - ext.length)}_norm${targetExt}`;
    const args = [
      '-hide_banner',
      '-nostdin',
      '-y',
      '-loglevel',
      'error',
      '-i',
      entry.file,
      '-frames:v',
      '1',
      ...(targetExt === '.jpg' ? ['-q:v', '2'] : []),
      convertedFile,
    ];
    const res = await execFfmpeg(ffmpeg, args, signal);
    if (res.code === 0) {
      normalized.push({ ...entry, file: convertedFile });
    } else {
      normalized.push(entry);
    }
  }
  return normalized;
}

/**
 * Download timed slide images, build an FFmpeg concat demuxer manifest, and synthesize a
 * normalized H.264 or VP9 video track with even dimensions and `yuv420p` pixel format.
 */
export async function synthesizeSlideTrack(
  opts: SynthesizeSlideTrackOptions,
): Promise<SynthesizedSlideTrack | undefined> {
  const slidesDir = path.join(opts.workDir, 'slides');
  const { downloaded, warnings } = await downloadSlideImages(opts.slides, slidesDir, opts.client, opts.signal, {
    concurrency: opts.concurrency,
    maxImageBytes: opts.maxImageBytes,
    onBytes: opts.onBytes,
  });

  if (downloaded.length === 0) {
    return undefined;
  }

  const rawEntries = computeSlideDurations(downloaded, opts.companionDurationSec);
  if (rawEntries.length === 0) {
    return undefined;
  }

  const execFfmpeg = opts.runFfmpeg ?? runFfmpeg;
  const entries = await normalizeMixedSlideFormats(rawEntries, opts.ffmpeg, opts.signal, execFfmpeg);

  // Probe the first slide image to establish an even-dimension target canvas.
  let targetWidth = DEFAULT_SLIDE_WIDTH;
  let targetHeight = DEFAULT_SLIDE_HEIGHT;
  try {
    const firstProbe = await probe(opts.ffprobe, entries[0]!.file, opts.signal);
    const vStream = firstProbe.streams.find((s) => s.codec_type === 'video' && s.width && s.height);
    if (vStream?.width && vStream?.height) {
      targetWidth = toEvenDimension(vStream.width, DEFAULT_SLIDE_WIDTH);
      targetHeight = toEvenDimension(vStream.height, DEFAULT_SLIDE_HEIGHT);
    }
  } catch (e) {
    if (opts.signal.aborted) throw e;
  }

  const manifestPath = path.join(slidesDir, 'slides.ffconcat');
  const manifestText = generateConcatManifest(entries);
  await fs.promises.writeFile(manifestPath, manifestText, 'utf8');

  const totalDurationSec = Number(entries.reduce((sum, e) => sum + e.durationSec, 0).toFixed(3));
  const useVp9 = opts.codec === 'vp9';
  const outputPath = path.join(slidesDir, useVp9 ? 'slides_track.webm' : 'slides_track.mp4');

  const vf = `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p`;
  const args = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-loglevel',
    'error',
    '-fflags',
    '+genpts',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    manifestPath,
    '-vf',
    vf,
    '-r',
    String(SLIDE_VIDEO_FPS),
    '-fps_mode',
    'cfr',
    '-t',
    totalDurationSec.toFixed(3),
    ...(useVp9
      ? ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '32', '-deadline', 'realtime', '-cpu-used', '4']
      : ['-c:v', 'libx264', '-preset', 'fast', '-crf', '23', '-tune', 'stillimage']),
    '-pix_fmt',
    'yuv420p',
    '-an',
    '-avoid_negative_ts',
    'make_zero',
    ...(useVp9 ? [] : ['-movflags', '+faststart']),
    outputPath,
  ];

  const result = await execFfmpeg(opts.ffmpeg, args, opts.signal);
  if (result.code !== 0) {
    const errLine = result.stderr.trim().split('\n').filter(Boolean).pop() ?? 'unknown error';
    throw new UserFacingError(`Slide track synthesis failed (exit ${result.code}): ${errLine}`, 'FFMPEG_FAILED');
  }

  return {
    file: outputPath,
    manifestPath,
    entries,
    totalDurationSec,
    width: targetWidth,
    height: targetHeight,
    warnings,
  };
}
