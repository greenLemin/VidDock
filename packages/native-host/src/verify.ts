import fs from 'node:fs';
import { runFfmpeg, probe } from './ffmpeg.ts';
import type { ProbeResult } from './ffmpeg.ts';
import { UserFacingError } from './plans.ts';

export interface VerifyExpectations {
  video: boolean;
  audio: boolean;
  durationSec?: number;
  skippedSegments?: number;
}

export function mediaDuration(p: ProbeResult): number | undefined {
  const f = Number(p.format.duration);
  if (Number.isFinite(f) && f > 0) return f;
  const ds = p.streams.map((s) => Number(s.duration)).filter((n) => Number.isFinite(n) && n > 0);
  return ds.length ? Math.max(...ds) : undefined;
}

export function durationTolerance(expected: number): number {
  return Math.max(2, expected * 0.03);
}

/** Pure analysis of a probe result against expectations; returns failures and warnings. */
export function analyzeProbe(p: ProbeResult, expect: VerifyExpectations): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const videos = p.streams.filter((s) => s.codec_type === 'video');
  const audios = p.streams.filter((s) => s.codec_type === 'audio');
  if (expect.video && videos.length === 0) errors.push('Output has no video stream');
  if (expect.audio && audios.length === 0) errors.push('Output has no audio stream');
  const dur = mediaDuration(p);
  if (dur === undefined) errors.push('Output has no readable duration');
  else if (expect.durationSec && expect.durationSec > 0) {
    const diff = Math.abs(dur - expect.durationSec);
    if (diff > durationTolerance(expect.durationSec)) {
      if (expect.skippedSegments && expect.skippedSegments > 0) {
        warnings.push(
          `Duration mismatch: expected about ${expect.durationSec.toFixed(1)}s but file is ${dur.toFixed(1)}s (${expect.skippedSegments} skipped segment(s))`,
        );
      } else {
        errors.push(
          `Duration mismatch: expected about ${expect.durationSec.toFixed(1)}s but file is ${dur.toFixed(1)}s`,
        );
      }
    }
  }
  const v0 = videos[0];
  const a0 = audios[0];
  let avStartDiff: number | undefined;
  let avDurDiff: number | undefined;
  if (v0 && a0) {
    const vs = Number(v0.start_time ?? 0);
    const as = Number(a0.start_time ?? 0);
    if (Number.isFinite(vs) && Number.isFinite(as)) {
      avStartDiff = Math.abs(vs - as);
      if (avStartDiff > 0.5) {
        warnings.push(`Audio/video start offset is ${avStartDiff.toFixed(2)}s`);
      }
    }
    const vd = Number(v0.duration);
    const ad = Number(a0.duration);
    if (Number.isFinite(vd) && Number.isFinite(ad)) {
      avDurDiff = Math.abs(vd - ad);
      if (avDurDiff > 2) {
        warnings.push(`Audio and video lengths differ by ${avDurDiff.toFixed(1)}s`);
      }
    }
  }

  const mediaStreams = [...videos, ...audios];
  if (mediaStreams.length >= 2) {
    const starts = mediaStreams.map((s) => Number(s.start_time ?? 0)).filter((n) => Number.isFinite(n));
    if (starts.length >= 2) {
      const startSpread = Math.max(...starts) - Math.min(...starts);
      const alreadyReported =
        avStartDiff !== undefined && avStartDiff > 0.5 && Math.abs(startSpread - avStartDiff) < 0.001;
      if (startSpread > 0.5 && !alreadyReported) {
        warnings.push(`Stream start times differ by ${startSpread.toFixed(2)}s`);
      }
    }

    const durations = mediaStreams.map((s) => Number(s.duration)).filter((n) => Number.isFinite(n) && n > 0);
    if (durations.length >= 2) {
      const durSpread = Math.max(...durations) - Math.min(...durations);
      const alreadyReported = avDurDiff !== undefined && avDurDiff > 2 && Math.abs(durSpread - avDurDiff) < 0.001;
      if (durSpread > 2 && !alreadyReported) {
        warnings.push(`Stream durations differ by ${durSpread.toFixed(1)}s`);
      }
    }
  }
  return { errors, warnings };
}

/** Compute representative 3-second decode windows covering start, midpoint, and near-end. */
export function computeVerifySeeks(durationSec: number): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 3) return [0];
  const candidates =
    durationSec > 8
      ? [0, Math.max(0, durationSec / 2 - 1), Math.max(0, durationSec - 3)]
      : [0, Math.max(0, durationSec - 3)];
  const seeks: number[] = [];
  for (const ss of candidates) {
    if (!seeks.some((prev) => Math.abs(prev - ss) < 0.01)) {
      seeks.push(ss);
    }
  }
  return seeks;
}

export async function verifyOutput(
  bins: { ffmpeg: string; ffprobe: string },
  file: string,
  expect: VerifyExpectations,
  signal: AbortSignal,
  deps?: { probe?: typeof probe; runFfmpeg?: typeof runFfmpeg },
): Promise<{ warnings: string[]; probe: ProbeResult }> {
  const probeFn = deps?.probe ?? probe;
  const runFfmpegFn = deps?.runFfmpeg ?? runFfmpeg;
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    throw new UserFacingError('Output file is missing', 'VERIFY_FAILED');
  }
  if (size === 0) throw new UserFacingError('Output file is empty', 'VERIFY_FAILED');
  let p: ProbeResult;
  try {
    p = await probeFn(bins.ffprobe, file, signal);
  } catch (e) {
    if (signal.aborted) throw e;
    throw new UserFacingError('Output is not a valid media file (ffprobe failed)', 'VERIFY_FAILED');
  }
  const { errors, warnings } = analyzeProbe(p, expect);
  if (errors.length > 0) throw new UserFacingError(`Verification failed: ${errors.join('; ')}`, 'VERIFY_FAILED');

  // Representative decode: start, midpoint, and near-end windows must decode without errors.
  const dur = mediaDuration(p) ?? 0;
  const seeks = computeVerifySeeks(dur);
  for (const ss of seeks) {
    const r = await runFfmpegFn(
      bins.ffmpeg,
      ['-hide_banner', '-nostdin', '-v', 'error', '-ss', String(ss), '-t', '3', '-i', file, '-f', 'null', '-'],
      signal,
    );
    if (r.code !== 0 || r.stderr.trim().length > 0) {
      throw new UserFacingError(
        `Decode test failed at ${ss.toFixed(0)}s: ${r.stderr.trim().split('\n')[0] ?? 'unknown error'}`,
        'VERIFY_FAILED',
      );
    }
  }
  return { warnings, probe: p };
}
