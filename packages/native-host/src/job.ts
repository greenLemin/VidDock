import fs from 'node:fs';
import path from 'node:path';
import { emptyProgress, parseHls, parseMpd, sanitizeFilename } from '@viddock/shared';
import type { NativeDownloadRequest, TaskInfo, TaskProgress, TaskState } from '@viddock/shared';
import { findBinary, probe, runFfmpeg } from './ffmpeg.ts';
import type { FfmpegResult } from './ffmpeg.ts';
import { AbortedError, HttpClient, HttpError, sleep, verifiedDownloadedSize } from './http.ts';
import { buildMuxArgs, chooseContainer } from './mux.ts';
import type { MuxInput, MuxSubtitle } from './mux.ts';
import {
  assembleStream,
  decryptSegment,
  defaultIv,
  hexIv,
  initPartKey,
  pad,
  parseRange,
  planTrack,
  UserFacingError,
} from './plans.ts';
import type { AssembleResult, Part, StreamPlan, TrackPlan } from './plans.ts';
import { PathError, resolveOutputDir } from './framing.ts';
import { verifyOutput } from './verify.ts';

export interface JobContext {
  workRoot: string;
  ffmpeg?: string;
  ffprobe?: string;
  /** Injectable runner used by tests; defaults to ffmpeg.runFfmpeg. */
  runFfmpeg?: (
    bin: string,
    args: string[],
    signal: AbortSignal,
    onProgress?: (outTimeSec: number) => void,
  ) => Promise<FfmpegResult>;
  /** Injectable assembler used by tests; defaults to plans.assembleStream. */
  assemble?: (stream: StreamPlan) => Promise<AssembleResult>;
  /** Test override for live playlist poll cadence (production follows the target duration). */
  livePollIntervalMs?: number;
  /** Test override for the bounded duration-mode no-progress poll count. */
  liveNoProgressPolls?: number;
  /**
   * Work-directory ownership hook. When present, the job asks the owner (TaskManager) to release
   * its work dir instead of deleting it directly, so a superseded run cannot delete the work dir of
   * a replacement job that shares `workRoot/<taskId>`.
   */
  releaseWorkDir?: (taskId: string, job: DownloadJob) => Promise<void> | void;
  onUpdate: (info: TaskInfo) => void;
}

/** Duration-mode captures must not poll an init-only or stalled live stream forever. */
const DEFAULT_LIVE_NO_PROGRESS_POLLS = 30;

/** Rolling throughput / progress accounting. */
export class ProgressTracker {
  bytes = 0;
  totalBytes?: number;
  segDone = 0;
  segTotal = 0;
  stage = '';
  /** When true (FFmpeg runs), allocate 0..85% download, 85..95% processing, 95..99% verifying, 100% completed. */
  weightedStages = false;
  /** 0..1 progress within FFmpeg processing. */
  processFraction = 0;
  /** 0..1 progress within output verification. */
  verifyFraction = 0;
  /** True when processing/verifying duration is unknown (e.g. live capture or direct remux without duration). */
  postProcessIndeterminate = false;
  private samples: { t: number; b: number }[] = [];
  private startedAt = Date.now();

  addBytes(n: number, now = Date.now()): void {
    this.bytes = Math.max(0, this.bytes + n);
    this.samples.push({ t: now, b: this.bytes });
    const cutoff = now - 4000;
    while (this.samples.length > 2 && (this.samples[0] as { t: number }).t < cutoff) this.samples.shift();
  }

  rate(now = Date.now()): number {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (!first || !last || last.t === first.t) return 0;
    if (now - last.t > 3000) return 0;
    return Math.max(0, ((last.b - first.b) / (last.t - first.t)) * 1000);
  }

  snapshot(downloadDone: boolean, now = Date.now(), state?: TaskState): TaskProgress {
    const rate = this.rate(now);
    let total = this.totalBytes;
    if (this.segTotal > 1 && this.segDone > 0)
      total = Math.max(this.bytes, (this.bytes / this.segDone) * this.segTotal);
    let percent: number;
    if (this.weightedStages) {
      if (state === 'completed') {
        percent = 100;
      } else if (state === 'verifying') {
        percent = this.postProcessIndeterminate ? 0 : 95 + Math.min(1, Math.max(0, this.verifyFraction)) * 4;
      } else if (state === 'processing') {
        percent = this.postProcessIndeterminate ? 0 : 85 + Math.min(1, Math.max(0, this.processFraction)) * 10;
      } else if (downloadDone) {
        if (this.verifyFraction > 0 && !this.postProcessIndeterminate) {
          percent = 95 + Math.min(1, Math.max(0, this.verifyFraction)) * 4;
        } else if (this.processFraction > 0 && !this.postProcessIndeterminate) {
          percent = 85 + Math.min(1, Math.max(0, this.processFraction)) * 10;
        } else {
          percent = 85;
        }
      } else {
        let rawPercent: number;
        if (this.segTotal > 1) rawPercent = (this.segDone / this.segTotal) * 100;
        else if (total && total > 0) rawPercent = (this.bytes / total) * 100;
        else rawPercent = 0;
        percent = Math.min(100, Math.max(0, rawPercent)) * 0.85;
      }
    } else if (downloadDone) {
      percent = 100;
    } else if (this.segTotal > 1) {
      percent = (this.segDone / this.segTotal) * 100;
    } else if (total && total > 0) {
      percent = (this.bytes / total) * 100;
    } else {
      percent = 0;
    }
    percent = Math.min(100, Math.max(0, percent));
    const remaining = total ? Math.max(0, total - this.bytes) : undefined;
    return {
      bytesDownloaded: this.bytes,
      totalBytes: total ? Math.round(total) : undefined,
      bytesPerSec: Math.round(rate),
      segmentsDone: this.segDone,
      segmentsTotal: this.segTotal,
      percent: Math.round(percent * 10) / 10,
      stage: this.stage,
      elapsedMs: now - this.startedAt,
      etaMs: rate > 0 && remaining !== undefined && !downloadDone ? Math.round((remaining / rate) * 1000) : undefined,
    };
  }
}

async function reserveFile(dir: string, base: string, ext: string): Promise<string> {
  for (let i = 1; i < 10_000; i++) {
    const name = i === 1 ? `${base}.${ext}` : `${base} (${i}).${ext}`;
    const full = path.join(dir, name);
    try {
      const fh = await fs.promises.open(full, 'wx');
      await fh.close();
      return full;
    } catch (e) {
      if ((e as { code?: string }).code === 'EEXIST') continue;
      throw e;
    }
  }
  throw new UserFacingError('Could not find a free file name', 'PATH_ERROR');
}

export async function moveFile(src: string, dest: string): Promise<void> {
  try {
    await fs.promises.rename(src, dest);
  } catch (e) {
    if ((e as { code?: string }).code === 'EXDEV') {
      try {
        await fs.promises.copyFile(src, dest);
      } catch (copyErr) {
        await fs.promises.rm(dest, { force: true }).catch(() => {});
        throw copyErr;
      }
      await fs.promises.rm(src, { force: true });
    } else throw e;
  }
}

/**
 * Reserve a unique output name and move the finished file into it atomically.
 *
 * `reserveFile` creates a real 0-byte target with the `wx` flag; if publishing then fails (cancel
 * between reserve and move, EACCES/ENOSPC on cross-device copy, ...) the reservation must not leak
 * an empty file into the user's folder. A file that was successfully published is never removed.
 */
export async function publishReservedOutput(
  finalTmp: string,
  outDir: string,
  base: string,
  ext: string,
): Promise<string> {
  const finalPath = await reserveFile(outDir, base, ext);
  let published = false;
  try {
    await moveFile(finalTmp, finalPath);
    published = true;
    return finalPath;
  } finally {
    if (!published) {
      try {
        await fs.promises.rm(finalPath, { force: true });
      } catch {
        /* best-effort cleanup of the reservation */
      }
    }
  }
}

export class DownloadJob {
  info: TaskInfo;
  private controller = new AbortController();
  private tracker = new ProgressTracker();
  private downloadDone = false;
  private timer?: NodeJS.Timeout;
  private lastEmit = 0;
  private keyCache = new Map<string, Promise<Buffer>>();
  private isLive = false;
  private stopped = false;
  private processController?: AbortController;
  private abortReason?: 'pause' | 'cancel' | 'shutdown' | 'stop';
  /** Set once a live stop has been turned into a preserved capture; later failures are genuine. */
  private stopFinalized = false;
  readonly workDir: string;

  constructor(
    readonly req: NativeDownloadRequest,
    private readonly ctx: JobContext,
  ) {
    const now = Date.now();
    this.info = {
      id: req.taskId,
      runId: req.runId,
      title: req.title,
      state: 'queued',
      progress: emptyProgress(),
      createdAt: now,
      updatedAt: now,
    };
    this.workDir = path.join(ctx.workRoot, req.taskId);
  }

  get state(): TaskState {
    return this.info.state;
  }

  private setState(state: TaskState, patch: Partial<TaskInfo> = {}): void {
    this.info = { ...this.info, ...patch, state, updatedAt: Date.now() };
    this.emit(true);
  }

  private emit(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastEmit < 250) return;
    this.lastEmit = now;
    this.info = {
      ...this.info,
      progress: this.tracker.snapshot(this.downloadDone, now, this.info.state),
      updatedAt: now,
    };
    this.ctx.onUpdate(this.info);
  }

  markQueued(): void {
    this.setState('queued', { error: undefined, errorCode: undefined });
  }

  markPaused(): void {
    this.setState('paused');
  }

  stop(): void {
    this.stopped = true;
    this.abort('stop');
  }

  abort(reason: 'pause' | 'cancel' | 'shutdown' | 'stop'): void {
    const current = this.abortReason;
    // Cancel/shutdown are terminal decisions and must not be overwritten. A pending stop must not
    // turn a pause/cancel into a "save partial" action. Stop may still be cancelled/paused later.
    if (current === 'cancel' || current === 'shutdown') return;
    if (reason === 'stop' && current !== undefined && current !== 'stop') return;
    this.abortReason = reason;
    if (reason === 'stop') this.stopped = true;
    if (!this.controller.signal.aborted) this.controller.abort(reason);
    // Live post-processing uses its own controller so a "stop" can finalize the recording, while a
    // real cancel/pause/shutdown must still be able to interrupt FFmpeg.
    if (reason !== 'stop' && this.processController && !this.processController.signal.aborted) {
      this.processController.abort(reason);
    }
  }

  async cleanup(): Promise<void> {
    if (this.ctx.releaseWorkDir) {
      await this.ctx.releaseWorkDir(this.req.taskId, this);
      return;
    }
    try {
      await fs.promises.rm(this.workDir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }

  /** Pause/cancel/shutdown must propagate; only an explicit stop may finalize a partial live capture. */
  private isTerminalAbort(e: unknown): boolean {
    if (this.abortReason === 'pause' || this.abortReason === 'cancel' || this.abortReason === 'shutdown') return true;
    if (e instanceof AbortedError) {
      const r = e.reason;
      return r === 'paused' || r === 'pause' || r === 'cancel' || r === 'Cancelled' || r === 'shutdown';
    }
    return false;
  }

  /** A stop is a finalize request, so only cancel/pause/shutdown block processing and publishing. */
  private assertNotAborted(): void {
    if (this.abortReason === 'cancel') throw new AbortedError('Cancelled');
    if (this.abortReason === 'pause') throw new AbortedError('paused');
    if (this.abortReason === 'shutdown') throw new AbortedError('shutdown');
  }

  /** Runs the whole pipeline. Never rejects; outcome is reflected in `info.state`. */
  async run(): Promise<void> {
    // A queued job may run again after pause/stop; never carry stale lifecycle flags into a new run.
    this.abortReason = undefined;
    this.stopped = false;
    this.stopFinalized = false;
    this.processController = undefined;
    this.controller = new AbortController();
    this.tracker = new ProgressTracker();
    this.downloadDone = false;
    const signal = this.controller.signal;
    this.timer = setInterval(() => this.emit(), 500);
    try {
      this.setState('preparing', { error: undefined, errorCode: undefined, warnings: undefined });
      const outputPath = await this.pipeline(signal);
      const size = (await fs.promises.stat(outputPath)).size;
      this.tracker.stage = 'Done';
      this.downloadDone = true;
      this.setState('completed', { outputPath, outputBytes: size });
      await this.cleanup();
    } catch (e) {
      // A stop that produced a preserved capture no longer taints later post-processing failures:
      // the download signal stays aborted with reason "stop", but genuine FFmpeg/probe errors must be
      // reported as failures rather than being mislabeled as a pause.
      const signalReason = signal.aborted && !this.stopFinalized ? String(signal.reason) : undefined;
      const reason = this.abortReason ?? signalReason;
      const abortReason = e instanceof AbortedError ? e.reason : undefined;
      if (
        reason === 'cancel' ||
        abortReason === 'cancel' ||
        abortReason === 'Cancelled' ||
        (e instanceof AbortedError && e.message.includes('Cancelled'))
      ) {
        await this.cleanup();
        this.setState('cancelled');
      } else if (
        reason === 'pause' ||
        reason === 'shutdown' ||
        // A stop that produced no usable capture is a failure, not a paused recording.
        (reason === 'stop' && e instanceof AbortedError) ||
        (e instanceof AbortedError &&
          (abortReason === 'paused' || abortReason === 'pause' || abortReason === 'shutdown'))
      ) {
        this.setState('paused');
      } else if (e instanceof AbortedError) {
        this.setState('paused');
      } else {
        const { message, code } = describeError(e);
        this.setState('failed', { error: message, errorCode: code });
      }
    } finally {
      clearInterval(this.timer);
      this.processController = undefined;
    }
  }

  private async pipeline(signal: AbortSignal): Promise<string> {
    const req = this.req;
    const outDir = resolveOutputDir(req.outputDir);
    await fs.promises.mkdir(this.workDir, { recursive: true });

    const ffmpeg = this.ctx.ffmpeg ?? findBinary('ffmpeg');
    const ffprobe = this.ctx.ffprobe ?? findBinary('ffprobe');

    const client = new HttpClient(req.headers, req.options, {
      // The deprecated single cookie is scoped to the primary track origin only.
      legacyCookieOrigin: req.tracks[0]?.url,
      // SEC-D2: private/loopback targets are only allowed when the primary manifest is itself local.
      primaryUrl: req.tracks[0]?.url,
    });

    // ---- Plan ----
    this.tracker.stage = 'Reading manifests';
    this.emit(true);
    const plans: TrackPlan[] = [];
    for (let i = 0; i < req.tracks.length; i++) {
      plans.push(await planTrack(req.tracks[i]!, { client, workDir: this.workDir, signal, trackIndex: i }));
    }
    const streams = plans.flatMap((p) => p.streams.map((s) => ({ ...s, label: s.label || p.label })));
    const single = plans.length === 1 ? plans[0] : undefined;
    const singleStream = single?.streams.length === 1 ? single.streams[0] : undefined;
    const keepOriginal = !!(
      single?.originalExt &&
      singleStream &&
      req.container === 'auto' &&
      req.subtitleMode !== 'embed'
    );
    const needsFfmpeg =
      !(plans.length === 1 && plans[0]?.originalExt && req.container === 'auto' && req.subtitleMode !== 'embed') ||
      streams.some((s) => !s.direct);
    if (needsFfmpeg && (!ffmpeg || !ffprobe)) {
      throw new UserFacingError(
        'FFmpeg was not found. Install it (macOS: "brew install ffmpeg") and run the VidDock installer again.',
        'NO_FFMPEG',
      );
    }

    this.isLive = streams.some((s) => s.isLive);
    const liveMode = req.options.liveMode ?? (this.isLive ? 'dvr' : undefined);
    if (this.isLive) {
      this.info = { ...this.info, isLive: true, liveMode };
    }

    const allParts: Part[] = streams.flatMap((s) => s.parts);
    this.tracker.segTotal = allParts.length;
    const totalDur = Math.max(0, ...plans.map((p) => p.durationSec ?? 0));
    const expectedDuration = totalDur > 0 ? totalDur : req.expectedDurationSec;
    this.tracker.weightedStages = !keepOriginal;
    this.tracker.postProcessIndeterminate =
      this.isLive ||
      !(typeof expectedDuration === 'number' && Number.isFinite(expectedDuration) && expectedDuration > 0);

    // ---- Download ----
    this.setState('downloading');
    this.tracker.stage = 'Downloading';
    let totalSkipped = 0;
    let livePreserved = false;
    let warnings: string[] = [];

    if (this.isLive && (liveMode === 'duration' || liveMode === 'until_stopped')) {
      try {
        await this.downloadLiveStream(streams, client, signal);
      } catch (e) {
        if (this.isTerminalAbort(e)) throw e;
        if (this.isLive && (signal.aborted || this.stopped)) {
          livePreserved = true;
        } else {
          throw e;
        }
      }
    } else {
      try {
        const { skippedParts } = await this.downloadParts(allParts, client, signal);
        totalSkipped += skippedParts.size;
      } catch (e) {
        if (this.isTerminalAbort(e)) throw e;
        if (this.isLive && (signal.aborted || this.stopped)) {
          livePreserved = true;
        } else {
          throw e;
        }
      }
    }

    if (this.isLive && (signal.aborted || this.stopped || livePreserved)) {
      livePreserved = true;
      for (const s of streams) {
        const preserved: Part[] = [];
        for (const p of s.parts) {
          try {
            if ((await fs.promises.stat(p.dest)).size > 0) preserved.push(p);
          } catch {
            // part missing or unreadable
          }
        }
        s.parts = preserved;
        if (s.parts.length === 0) {
          if (this.abortReason === 'cancel' || signal.reason === 'cancel') {
            throw new AbortedError('Cancelled');
          }
          if (this.abortReason === 'pause' || signal.reason === 'pause') {
            throw new AbortedError('paused');
          }
          throw new UserFacingError('No media segments were downloaded before stopping', 'NO_SEGMENTS');
        }
      }
      warnings.push('Recording stopped; partial capture preserved.');
      // From this point the capture is safe. A stop must not keep coloring later failures as pauses.
      this.stopFinalized = true;
      if (this.abortReason === 'stop') this.abortReason = undefined;
    }

    // Live post-processing gets its own signal before assembly: a stop may arrive while the last
    // segments are being concatenated, and a later cancel/pause/shutdown must still prevent publish.
    const procSignal = this.isLive ? this.liveProcessingSignal() : signal;
    const assemble = this.ctx.assemble ?? assembleStream;

    let assembleSkipped = 0;
    for (const s of streams) {
      const res = await assemble(s);
      assembleSkipped += res.skippedParts;
    }
    this.downloadDone = true;

    // A stop can arrive after the preserve check (for example during assembly after a natural live
    // end). It still means "finalize what we have" and must not be treated as a pause.
    if (this.isLive && (this.abortReason === 'stop' || (this.stopped && this.abortReason === undefined))) {
      livePreserved = true;
      this.stopFinalized = true;
      this.abortReason = undefined;
    }
    this.assertNotAborted();

    const finalSkipped = Math.max(totalSkipped, assembleSkipped);
    if (finalSkipped > 0 && !livePreserved) {
      const percent = Math.round((finalSkipped / Math.max(1, allParts.length)) * 100);
      warnings.push(
        `Missing ${finalSkipped} of ${allParts.length} media segments (${percent}%). Captured output may contain playback stutters at missing segment boundaries.`,
      );
    }

    // ---- Subtitles ----
    const subs = await this.fetchSubtitles(client, procSignal);

    // ---- Process ----
    this.tracker.stage = 'Processing';
    this.tracker.processFraction = 0;
    this.setState('processing');
    const finalBase = sanitizeFilename(req.fileName || req.title || 'video');

    let finalTmp: string;
    let ext: string;
    let inputs: MuxInput[] = [];
    if (keepOriginal && single && singleStream) {
      finalTmp = singleStream.file;
      ext = single.originalExt as string;
    } else {
      inputs = await this.probeInputs(streams, ffprobe as string, procSignal);
      const embed = req.subtitleMode === 'embed' ? subs : [];
      const choice = chooseContainer(req.container, inputs, req.layout);
      if (choice.note) warnings.push(choice.note);
      ext = choice.ext;
      finalTmp = path.join(this.workDir, `output.${ext}`);
      const muxArgs = buildMuxArgs({
        inputs,
        subtitles: embed,
        choice,
        output: finalTmp,
        title: req.title,
        layout: req.layout,
      });
      const args = ['-progress', 'pipe:1', ...muxArgs];
      let lastEmittedFraction = 0;
      const onFfmpegProgress = (outTimeSec: number) => {
        if (this.tracker.postProcessIndeterminate || !expectedDuration || expectedDuration <= 0) return;
        const frac = Math.min(1, Math.max(0, outTimeSec / expectedDuration));
        if (frac > this.tracker.processFraction) {
          this.tracker.processFraction = frac;
          const force = frac - lastEmittedFraction >= 0.05;
          if (force) lastEmittedFraction = frac;
          this.emit(force);
        }
      };
      const r = await (this.ctx.runFfmpeg ?? runFfmpeg)(ffmpeg as string, args, procSignal, onFfmpegProgress);
      if (r.code !== 0) {
        throw new UserFacingError(`FFmpeg failed (exit ${r.code}): ${lastLine(r.stderr)}`, 'FFMPEG_FAILED');
      }
      if (!this.tracker.postProcessIndeterminate && this.tracker.processFraction < 1) {
        this.tracker.processFraction = 1;
        this.emit(true);
      }
    }

    // ---- Verify ----
    this.tracker.stage = 'Verifying';
    this.tracker.verifyFraction = 0;
    this.setState('verifying');
    if (ffmpeg && ffprobe) {
      const p = inputs.length > 0 ? inputs : await this.probeInputs(streams, ffprobe, procSignal);
      const expectVideo = p.some((i) => i.probe.streams.some((s) => s.codec_type === 'video'));
      const expectAudio = p.some((i) => i.probe.streams.some((s) => s.codec_type === 'audio'));
      const v = await verifyOutput(
        { ffmpeg, ffprobe },
        finalTmp,
        {
          video: expectVideo,
          audio: expectAudio,
          durationSec: this.isLive ? undefined : expectedDuration,
          skippedSegments: finalSkipped,
        },
        procSignal,
      );
      warnings = [...warnings, ...v.warnings];
    } else {
      warnings.push('FFmpeg not available: output was not verified');
    }
    if (!this.tracker.postProcessIndeterminate) {
      this.tracker.verifyFraction = 1;
      this.emit(true);
    }

    // ---- Publish ----
    // Processing/verification can finish just before a cancel/pause lands; never publish in that case.
    this.assertNotAborted();
    const finalPath = await publishReservedOutput(finalTmp, outDir, finalBase, ext);
    if (req.subtitleMode === 'separate') {
      for (const s of subs) {
        const lang = sanitizeFilename(s.language || s.label || 'sub', 20);
        const target = await reserveFile(outDir, `${path.basename(finalPath, `.${ext}`)}.${lang}`, 'vtt');
        try {
          await moveFile(s.file, target);
        } catch (e) {
          try {
            await fs.promises.rm(target, { force: true });
          } catch {
            /* best-effort cleanup of the reservation */
          }
          throw e;
        }
      }
    }
    const mergedWarnings = Array.from(new Set([...(this.info.warnings ?? []), ...warnings]));
    if (mergedWarnings.length) this.info = { ...this.info, warnings: mergedWarnings };
    return finalPath;
  }

  private async probeInputs(streams: StreamPlan[], ffprobe: string, signal: AbortSignal): Promise<MuxInput[]> {
    const out: MuxInput[] = [];
    for (const s of streams) {
      let pr;
      try {
        pr = await probe(ffprobe, s.file, signal);
      } catch (e) {
        if (signal.aborted) throw e;
        throw new UserFacingError(`Downloaded ${s.kind} stream is not valid media (ffprobe failed)`, 'BAD_MEDIA');
      }
      out.push({ file: s.file, kind: s.kind, probe: pr, label: s.label });
    }
    return out;
  }

  private async fetchSubtitles(client: HttpClient, signal: AbortSignal): Promise<MuxSubtitle[]> {
    const out: MuxSubtitle[] = [];
    if (this.req.subtitleMode === 'none') return out;
    const dir = path.join(this.workDir, 'subs');
    await fs.promises.mkdir(dir, { recursive: true });
    if (this.req.subtitles.length === 0) return out;
    if (signal.aborted) throw new AbortedError(String(signal.reason ?? 'aborted'));

    const limiter = new ConcurrencyLimiter(Math.max(1, this.req.options.segmentConcurrency));
    const results: (MuxSubtitle | undefined)[] = new Array(this.req.subtitles.length);
    const trackWarnings: (string | undefined)[] = new Array(this.req.subtitles.length);
    let outerAbortError: AbortedError | undefined;

    await Promise.all(
      this.req.subtitles.map(async (sub, index) => {
        const file = path.join(dir, `${index}.vtt`);
        const trackController = new AbortController();
        const onOuterAbort = () => {
          if (!trackController.signal.aborted) trackController.abort(signal.reason);
        };
        if (signal.aborted) {
          onOuterAbort();
        } else {
          signal.addEventListener('abort', onOuterAbort, { once: true });
        }

        try {
          const { text } = await limiter.run(
            () => client.getText(sub.url, trackController.signal),
            trackController.signal,
          );
          const vtt = /^\s*#EXTM3U/.test(text)
            ? await this.mergeVttPlaylist(text, sub.url, client, trackController.signal, limiter)
            : normalizeVtt(text);
          if (trackController.signal.aborted) {
            throw new AbortedError(String(trackController.signal.reason ?? 'aborted'));
          }
          await fs.promises.writeFile(file, vtt);
          results[index] = { file, language: sub.language, label: sub.label };
        } catch (e) {
          if (!trackController.signal.aborted) trackController.abort('track-error');
          if (signal.aborted || e instanceof AbortedError) {
            outerAbortError ??= e instanceof AbortedError ? e : new AbortedError(String(signal.reason ?? 'aborted'));
            return;
          }
          trackWarnings[index] = `Subtitle "${sub.label ?? sub.language ?? index + 1}" could not be downloaded`;
        } finally {
          signal.removeEventListener('abort', onOuterAbort);
        }
      }),
    );

    if (signal.aborted || outerAbortError) {
      throw outerAbortError ?? new AbortedError(String(signal.reason ?? 'aborted'));
    }

    const newWarnings = trackWarnings.filter((w): w is string => w !== undefined);
    if (newWarnings.length > 0) {
      const w = this.info.warnings ?? [];
      this.info = {
        ...this.info,
        warnings: [...w, ...newWarnings],
      };
    }

    for (const item of results) {
      if (item) out.push(item);
    }
    return out;
  }

  private async mergeVttPlaylist(
    text: string,
    url: string,
    client: HttpClient,
    signal: AbortSignal,
    limiter?: ConcurrencyLimiter,
  ): Promise<string> {
    if (signal.aborted) throw new AbortedError(String(signal.reason ?? 'aborted'));
    const pl = parseHls(text, url);
    if (pl.type !== 'media') throw new Error('subtitle playlist is not a media playlist');
    if (pl.segments.length === 0) return 'WEBVTT\n\n';

    const pool = limiter ?? new ConcurrencyLimiter(Math.max(1, this.req.options.segmentConcurrency));
    const segController = new AbortController();
    const onAbort = () => {
      if (!segController.signal.aborted) segController.abort(signal.reason);
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const bodies: string[] = new Array(pl.segments.length);
    let firstError: unknown;

    try {
      await Promise.all(
        pl.segments.map(async (seg, index) => {
          try {
            const buf = await pool.run(
              () => client.getBuffer({ url: seg.url }, segController.signal),
              segController.signal,
            );
            bodies[index] = stripVttHeader(buf.toString('utf8')) + '\n';
          } catch (e) {
            if (firstError === undefined && (!segController.signal.aborted || !(e instanceof AbortedError))) {
              firstError = e;
            }
            if (!segController.signal.aborted) segController.abort('segment-error');
          }
        }),
      );
    } finally {
      signal.removeEventListener('abort', onAbort);
    }

    if (signal.aborted) throw new AbortedError(String(signal.reason ?? 'aborted'));
    if (firstError !== undefined) throw firstError;
    return 'WEBVTT\n\n' + bodies.join('');
  }

  private liveProcessingSignal(): AbortSignal {
    // A fresh controller decouples post-processing from the already-aborted download signal (a live
    // stop/cancel must still finalize the preserved capture). It remains abortable: a later
    // cancel/pause/shutdown is forwarded to it by abort(), and any non-stop reason that arrived
    // while the download was still unwinding is applied immediately.
    const controller = new AbortController();
    this.processController = controller;
    if (this.abortReason && this.abortReason !== 'stop') controller.abort(this.abortReason);
    return controller.signal;
  }

  private async getKey(url: string, client: HttpClient, signal: AbortSignal): Promise<Buffer> {
    let p = this.keyCache.get(url);
    if (!p) {
      p = client.getBuffer({ url }, signal).then((b) => {
        if (b.length !== 16)
          throw new UserFacingError('HLS encryption key is not 16 bytes (unsupported key delivery)', 'DRM');
        return b;
      });
      this.keyCache.set(url, p);
      p.catch(() => this.keyCache.delete(url));
    }
    return p;
  }

  private async downloadLiveStream(streams: StreamPlan[], client: HttpClient, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new AbortedError(String(signal.reason ?? 'aborted'));
    const conc = this.req.options.segmentConcurrency;
    const toleranceRate = this.req.options.segmentToleranceRate ?? 0.02;
    const targetDurationSec = Math.max(0.2, streams[0]?.targetDuration ?? 2);
    const pollIntervalMs = Math.max(1, this.ctx.livePollIntervalMs ?? Math.min(targetDurationSec * 1000, 2000));
    const noProgressPollLimit = Math.max(1, Math.floor(this.ctx.liveNoProgressPolls ?? DEFAULT_LIVE_NO_PROGRESS_POLLS));
    const liveMode = this.req.options.liveMode ?? 'dvr';
    const liveDurationLimit = this.req.options.liveDurationSeconds;

    const seenUrls = new Set<string>();
    const queue: { p: Part; i: number; s: StreamPlan }[] = [];
    const skippedParts = new Set<number>();
    const latestPlaylistUrls = new Map<StreamPlan, Set<string>>();
    const streamDurations = new Map<StreamPlan, number>();
    let partIndex = 0;
    let pollingEnded = false;
    let currentPollCycle = 0;
    let noMediaPolls = 0;
    let noProgressPolls = 0;
    let pollFailure: unknown;
    const failureCounts = new Map<number, number>();
    const retryQueue: { item: { p: Part; i: number; s: StreamPlan }; pollCycle: number }[] = [];
    const durationLimitReached = () =>
      liveMode === 'duration' &&
      !!liveDurationLimit &&
      streams.every((s) => (streamDurations.get(s) ?? 0) >= liveDurationLimit);

    for (const s of streams) {
      // Part durations are not carried individually by the planner; use the playlist's average
      // segment duration to trim the initial DVR window before anything is enqueued.
      const mediaParts = s.parts.filter((p) => !p.isInit);
      const perPartDuration = mediaParts.length > 0 ? Math.max(0, s.durationSec ?? 0) / mediaParts.length : 0;
      const kept: Part[] = [];
      let duration = 0;
      let limitHit = false;
      for (const p of s.parts) {
        if (limitHit) break;
        kept.push(p);
        seenUrls.add(p.url);
        queue.push({ p, i: partIndex++, s });
        if (!p.isInit) {
          duration += perPartDuration;
          if (liveMode === 'duration' && liveDurationLimit && duration >= liveDurationLimit) limitHit = true;
        }
      }
      // Keep the plan in sync with the trimmed queue so assembly/verification never expects the
      // parts that were intentionally discarded from the initial DVR window.
      s.parts = kept;
      streamDurations.set(s, duration);
      latestPlaylistUrls.set(s, new Set(s.parts.map((p) => p.url)));
    }
    this.tracker.segTotal = queue.length;

    const pollController = new AbortController();
    const onSignalAbort = () => {
      if (!pollController.signal.aborted) pollController.abort(signal.reason);
    };
    if (signal.aborted) onSignalAbort();
    else signal.addEventListener('abort', onSignalAbort, { once: true });

    const waitingWorkers = new Set<() => void>();
    const notifyWorkers = () => {
      for (const cb of waitingWorkers) {
        cb();
      }
      waitingWorkers.clear();
    };
    pollController.signal.addEventListener('abort', notifyWorkers, { once: true });

    const poller = async () => {
      while (!pollController.signal.aborted && !this.stopped && !pollingEnded) {
        if (durationLimitReached()) {
          pollingEnded = true;
          break;
        }

        try {
          await sleep(pollIntervalMs, pollController.signal);
        } catch {
          break;
        }

        if (pollController.signal.aborted || this.stopped) break;

        let pollSucceeded = false;
        let addedThisCycle = false;
        for (const s of streams) {
          if (!s.pollUrl) continue;
          if (liveMode === 'duration' && liveDurationLimit && (streamDurations.get(s) ?? 0) >= liveDurationLimit) {
            continue;
          }
          try {
            const { text, finalUrl } = await client.getText(s.pollUrl, pollController.signal);
            pollSucceeded = true;
            if (s.type === 'hls') {
              const pl = parseHls(text, finalUrl);
              if (pl.type === 'media') {
                latestPlaylistUrls.set(s, new Set(pl.segments.map((seg) => seg.url)));
                for (const seg of pl.segments) {
                  if (!seenUrls.has(seg.url)) {
                    seenUrls.add(seg.url);
                    const partDir = path.dirname(s.parts[0]?.dest ?? s.file);
                    // A live playlist can rotate its EXT-X-MAP (new init section). Insert and decrypt
                    // it before the segment that references it, exactly like the planner does.
                    if (seg.map) {
                      const mapKey = `${seg.map.url}|${seg.map.byteRange?.offset ?? ''}`;
                      if (mapKey !== s.lastMapKey) {
                        // Same rule as the planner: only decrypt the init map when the key was
                        // already active when the MAP was declared (a MAP before EXT-X-KEY is
                        // plaintext). Falling back to seg.key would corrupt clear init sections.
                        const initKey = seg.map.key;
                        const initPart: Part = {
                          url: seg.map.url,
                          range: seg.map.byteRange,
                          dest: path.join(partDir, `${pad(s.parts.length)}.seg`),
                          isInit: true,
                          key: initPartKey(initKey, seg.seq),
                        };
                        s.parts.push(initPart);
                        queue.push({ p: initPart, i: partIndex++, s });
                        this.tracker.segTotal++;
                        s.lastMapKey = mapKey;
                        notifyWorkers();
                      }
                    }
                    const dest = path.join(partDir, `${pad(s.parts.length)}.seg`);
                    const encrypted = seg.key && seg.key.method === 'AES-128' && seg.key.url;
                    const newPart: Part = {
                      url: seg.url,
                      range: seg.byteRange,
                      dest,
                      key: encrypted
                        ? { url: seg.key?.url as string, iv: hexIv(seg.key?.iv), seq: seg.seq }
                        : undefined,
                    };
                    s.parts.push(newPart);
                    queue.push({ p: newPart, i: partIndex++, s });
                    addedThisCycle = true;
                    this.tracker.segTotal++;
                    streamDurations.set(s, (streamDurations.get(s) ?? 0) + seg.duration);
                    notifyWorkers();
                    if (durationLimitReached()) {
                      pollingEnded = true;
                      break;
                    }
                    if (
                      liveMode === 'duration' &&
                      liveDurationLimit &&
                      (streamDurations.get(s) ?? 0) >= liveDurationLimit
                    )
                      break;
                  }
                }
                if (pl.endList) pollingEnded = true;
              }
            } else if (s.type === 'dash') {
              const mpd = parseMpd(text, finalUrl);
              const period = mpd.periods[0];
              const reps = period?.adaptations.flatMap((a) => a.representations) ?? [];
              const matched = (s.dashRepId ? reps.find((r) => r.id === s.dashRepId) : reps[0]) ?? reps[0];
              if (matched) {
                latestPlaylistUrls.set(s, new Set(matched.segments.map((seg) => seg.url)));
                for (const seg of matched.segments) {
                  if (!seenUrls.has(seg.url)) {
                    seenUrls.add(seg.url);
                    const dest = path.join(path.dirname(s.parts[0]?.dest ?? s.file), `${pad(s.parts.length)}.seg`);
                    const newPart: Part = {
                      url: seg.url,
                      range: parseRange(seg.range),
                      dest,
                    };
                    s.parts.push(newPart);
                    queue.push({ p: newPart, i: partIndex++, s });
                    addedThisCycle = true;
                    this.tracker.segTotal++;
                    streamDurations.set(s, (streamDurations.get(s) ?? 0) + seg.duration);
                    notifyWorkers();
                    if (durationLimitReached()) {
                      pollingEnded = true;
                      break;
                    }
                    if (
                      liveMode === 'duration' &&
                      liveDurationLimit &&
                      (streamDurations.get(s) ?? 0) >= liveDurationLimit
                    )
                      break;
                  }
                }
              }
              if (!mpd.isLive) pollingEnded = true;
            }
          } catch (e) {
            // A malformed/unsupported playlist is a real failure, not a transient poll error.
            if (e instanceof UserFacingError) throw e;
            // Ignore transient playlist poll errors
          }
        }

        if (liveMode === 'duration' && pollSucceeded) {
          const mediaQueued = queue.some((item) => !item.p.isInit);
          if (!mediaQueued) {
            noMediaPolls++;
            if (noMediaPolls >= noProgressPollLimit) {
              pollFailure = new UserFacingError(
                'The live stream did not provide any media segments before the capture timed out',
                'NO_MEDIA',
              );
              pollingEnded = true;
              pollController.abort();
              notifyWorkers();
              return;
            }
          } else {
            noMediaPolls = 0;
            if (addedThisCycle) {
              noProgressPolls = 0;
            } else if (++noProgressPolls >= noProgressPollLimit) {
              pollFailure = new UserFacingError(
                'The live stream stopped producing new segments before the duration limit was reached',
                'NO_SEGMENTS',
              );
              pollingEnded = true;
              pollController.abort();
              notifyWorkers();
              return;
            }
          }
        }
        currentPollCycle++;
        notifyWorkers();
      }
      pollingEnded = true;
      notifyWorkers();
    };

    let nextQueueIdx = 0;
    let workerFailure: unknown;

    const worker = async () => {
      while (!signal.aborted && !this.stopped && workerFailure === undefined) {
        let item: { p: Part; i: number; s: StreamPlan } | undefined;

        const retryIdx = retryQueue.findIndex(
          (r) => currentPollCycle > r.pollCycle || pollingEnded || pollController.signal.aborted,
        );
        if (retryIdx >= 0) {
          const { item: rItem } = retryQueue.splice(retryIdx, 1)[0]!;
          const playlistUrls = latestPlaylistUrls.get(rItem.s);
          const hasAdvancedPast = playlistUrls && !playlistUrls.has(rItem.p.url);
          if (hasAdvancedPast) {
            const wouldSkip = skippedParts.size + 1;
            if (wouldSkip / Math.max(1, queue.length) <= toleranceRate + 1e-9) {
              skippedParts.add(rItem.i);
              const partialFile = `${rItem.p.dest}.part`;
              await fs.promises.rm(partialFile, { force: true });
              this.tracker.segDone += 1;
              this.emit();
              continue;
            }
            if (workerFailure === undefined) {
              const reason = rItem.p.isInit
                ? 'Initialization segment is missing (HTTP 404)'
                : `Segment ${rItem.i + 1} of ${queue.length} is missing (HTTP 404). Missing segments exceed tolerance (${Math.round(toleranceRate * 100)}%)`;
              workerFailure = new UserFacingError(reason, 'SEGMENT_MISSING');
            }
            pollController.abort();
            notifyWorkers();
            return;
          }
          item = rItem;
        } else if (nextQueueIdx < queue.length) {
          item = queue[nextQueueIdx++];
        }

        if (item) {
          const { p, i, s } = item;
          try {
            const cached = await verifiedDownloadedSize(p.dest, p.url);
            if (cached !== undefined) {
              this.tracker.addBytes(cached);
            } else {
              await fs.promises.rm(p.dest, { force: true });
              let transform: ((b: Buffer) => Buffer) | undefined;
              if (p.key) {
                const key = await this.getKey(p.key.url, client, signal);
                const iv = p.key.iv ?? defaultIv(p.key.seq);
                transform = (b) => decryptSegment(b, key, iv);
              }
              await client.downloadToFile({ url: p.url, range: p.range }, p.dest, signal, {
                resume: p.resume,
                transform,
                onBytes: (n) => this.tracker.addBytes(n),
              });
            }
            this.tracker.segDone += 1;
            this.emit();
          } catch (e) {
            if (signal.aborted || this.stopped || e instanceof AbortedError) return;
            const is404 = e instanceof HttpError && e.status === 404;
            if (is404 && !p.isInit) {
              const isHead = s.parts.length > 0 && s.parts[s.parts.length - 1] === p;
              const fails = (failureCounts.get(i) ?? 0) + 1;
              failureCounts.set(i, fails);

              if (isHead && fails === 1 && !pollingEnded && !pollController.signal.aborted) {
                retryQueue.push({ item, pollCycle: currentPollCycle });
                continue;
              }

              const wouldSkip = skippedParts.size + 1;
              if (wouldSkip / Math.max(1, queue.length) <= toleranceRate + 1e-9) {
                skippedParts.add(i);
                const partialFile = `${p.dest}.part`;
                await fs.promises.rm(partialFile, { force: true });
                this.tracker.segDone += 1;
                this.emit();
                continue;
              }
            }
            if (workerFailure === undefined) {
              if (is404) {
                const reason = p.isInit
                  ? 'Initialization segment is missing (HTTP 404)'
                  : `Segment ${i + 1} of ${queue.length} is missing (HTTP 404). Missing segments exceed tolerance (${Math.round(toleranceRate * 100)}%)`;
                workerFailure = new UserFacingError(reason, 'SEGMENT_MISSING');
              } else {
                workerFailure = e;
              }
            }
            pollController.abort();
            notifyWorkers();
            return;
          }
        } else if (pollingEnded || pollController.signal.aborted) {
          if (retryQueue.length > 0) {
            continue;
          }
          return;
        } else {
          await new Promise<void>((res) => {
            waitingWorkers.add(res);
            if (
              pollingEnded ||
              pollController.signal.aborted ||
              nextQueueIdx < queue.length ||
              retryQueue.some((r) => currentPollCycle > r.pollCycle) ||
              signal.aborted ||
              this.stopped ||
              workerFailure !== undefined
            ) {
              waitingWorkers.delete(res);
              res();
            }
          });
        }
      }
    };

    const pollerPromise = poller();
    const workers = Promise.all(Array.from({ length: Math.max(1, conc || 1) }, worker));

    try {
      await Promise.race([workers, pollerPromise.then(() => workers)]);
    } finally {
      pollController.abort();
      signal.removeEventListener('abort', onSignalAbort);
      notifyWorkers();
      await Promise.allSettled([pollerPromise, workers]);
    }

    // Pause/cancel are user actions that always win over whatever had already downloaded. STOP is
    // the only action that returns normally and lets the pipeline finalize the preserved capture.
    if (this.abortReason === 'pause') throw new AbortedError('paused');
    if (this.abortReason === 'cancel') throw new AbortedError('Cancelled');
    if (this.abortReason === 'shutdown') throw new AbortedError('shutdown');

    if (pollFailure !== undefined && this.abortReason !== 'stop' && !signal.aborted) {
      throw pollFailure;
    }
    if (workerFailure !== undefined && this.abortReason !== 'stop' && !signal.aborted) {
      throw workerFailure;
    }
  }

  private async downloadParts(
    parts: Part[],
    client: HttpClient,
    signal: AbortSignal,
  ): Promise<{ skippedParts: Set<number> }> {
    // A cancel that lands between planning and the first request must not still start the workers.
    if (signal.aborted) throw new AbortedError(String(signal.reason ?? 'aborted'));
    const conc = this.req.options.segmentConcurrency;
    const toleranceRate = this.req.options.segmentToleranceRate ?? 0.02;
    const inner = new AbortController();
    const onAbort = () => {
      if (!inner.signal.aborted) inner.abort(signal.reason);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    if (inner.signal.aborted) throw new AbortedError(String(signal.reason ?? 'aborted'));
    let next = 0;
    let failure: unknown;
    const queue = parts.map((p, i) => ({ p, i }));
    const total = parts.length;
    const skippedParts = new Set<number>();

    const worker = async () => {
      while (!inner.signal.aborted) {
        const item = queue[next++];
        if (!item) return;
        const { p, i } = item;
        try {
          const cached = await verifiedDownloadedSize(p.dest, p.url);
          if (cached !== undefined) {
            this.tracker.addBytes(cached);
          } else {
            await fs.promises.rm(p.dest, { force: true });
            let transform: ((b: Buffer) => Buffer) | undefined;
            if (p.key) {
              const key = await this.getKey(p.key.url, client, inner.signal);
              const iv = p.key.iv ?? defaultIv(p.key.seq);
              transform = (b) => decryptSegment(b, key, iv);
            }
            await client.downloadToFile({ url: p.url, range: p.range }, p.dest, inner.signal, {
              resume: p.resume,
              transform,
              onBytes: (n) => this.tracker.addBytes(n),
              onTotal: total === 1 ? (t) => (this.tracker.totalBytes = t) : undefined,
            });
          }
          this.tracker.segDone += 1;
          this.emit();
        } catch (e) {
          if (e instanceof AbortedError) return;
          const is404 = e instanceof HttpError && e.status === 404;
          if (is404 && !p.isInit) {
            const wouldSkip = skippedParts.size + 1;
            if (wouldSkip / total <= toleranceRate + 1e-9) {
              skippedParts.add(i);
              const partialFile = `${p.dest}.part`;
              await fs.promises.rm(partialFile, { force: true });
              this.tracker.segDone += 1;
              this.emit();
              continue;
            }
          }
          if (failure === undefined) {
            if (is404) {
              const reason = p.isInit
                ? 'Initialization segment is missing (HTTP 404)'
                : `Segment ${i + 1} of ${total} is missing (HTTP 404). Missing segments exceed tolerance (${Math.round(toleranceRate * 100)}%)`;
              failure = new UserFacingError(reason, 'SEGMENT_MISSING');
            } else {
              failure = e;
            }
            inner.abort('failure');
          }
          return;
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(conc, Math.max(1, parts.length)) }, worker));
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    if (failure !== undefined) throw failure;
    if (signal.aborted) throw new AbortedError(String(signal.reason));
    return { skippedParts };
  }
}

/** Bounded FIFO concurrency pool that honors AbortSignal while waiting for a slot. */
class ConcurrencyLimiter {
  private readonly limit: number;
  private active = 0;
  private readonly waiters = new Set<() => void>();

  constructor(limit: number) {
    this.limit = Math.max(1, Math.floor(limit) || 1);
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new AbortedError(String(signal.reason ?? 'aborted'));
    await this.acquire(signal);
    try {
      if (signal?.aborted) throw new AbortedError(String(signal.reason ?? 'aborted'));
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new AbortedError(String(signal.reason ?? 'aborted')));
        return;
      }
      const onAbort = () => {
        this.waiters.delete(grant);
        reject(new AbortedError(String(signal?.reason ?? 'aborted')));
      };
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.add(grant);
    });
  }

  private release(): void {
    const next = this.waiters.values().next();
    if (!next.done) {
      this.waiters.delete(next.value);
      next.value();
    } else {
      this.active--;
    }
  }
}

function lastLine(s: string): string {
  const lines = s.trim().split('\n');
  return lines[lines.length - 1] ?? '';
}

function stripVttHeader(s: string): string {
  const idx = s.search(/\r?\n\r?\n/);
  const head = idx >= 0 ? s.slice(0, idx) : s;
  return /^\uFEFF?WEBVTT/.test(head) ? s.slice(idx >= 0 ? idx : s.length).trim() : s.trim();
}

function normalizeVtt(s: string): string {
  const t = s.replace(/^\uFEFF/, '');
  if (/^WEBVTT/.test(t)) return t;
  // SRT -> VTT
  return 'WEBVTT\n\n' + t.replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2');
}

export function describeError(e: unknown): { message: string; code: string } {
  if (e instanceof UserFacingError) return { message: e.message, code: e.code };
  if (e instanceof PathError) return { message: e.message, code: e.code };
  if (e instanceof HttpError) {
    const hint =
      e.status === 401 || e.status === 403
        ? ' Your session may have expired: reopen the video page and try again.'
        : '';
    return { message: `${e.message}.${hint}`.replace(/\.\./g, '.'), code: e.code };
  }
  const code = (e as { code?: string }).code;
  if (code === 'ENOSPC') return { message: 'The disk is full.', code: 'DISK_FULL' };
  if (code === 'EACCES' || code === 'EPERM')
    return { message: 'Permission denied writing to the output folder.', code: 'PATH_ERROR' };
  return { message: (e as Error)?.message ?? String(e), code: 'ERROR' };
}
