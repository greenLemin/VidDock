import fs from 'node:fs';
import path from 'node:path';
import { isActive, isTerminal } from '@viddock/shared';
import type { NativeDownloadRequest, TaskInfo } from '@viddock/shared';
import { DownloadJob } from './job.ts';
import type { JobContext } from './job.ts';

export interface TaskManagerOptions extends Omit<JobContext, 'onUpdate'> {
  onUpdate: (t: TaskInfo) => void;
  /** Time to let in-flight work finish before it is aborted during shutdown. */
  shutdownGraceMs?: number;
  /** Time to wait after aborting before shutdown returns (children are killed by the abort). */
  shutdownAbortWaitMs?: number;
}

const DEFAULT_SHUTDOWN_GRACE_MS = 1500;
const DEFAULT_SHUTDOWN_ABORT_WAIT_MS = 2000;

export class TaskManager {
  private jobs = new Map<string, DownloadJob>();
  /** Live run promises, keyed by task id, so shutdown can drain real work. */
  private running = new Map<string, Promise<void>>();
  private shuttingDown = false;
  private shutdownPromise?: Promise<void>;
  private readonly shutdownGraceMs: number;
  private readonly shutdownAbortWaitMs: number;
  /** Context handed to jobs: work-dir releases go through TaskManager so ownership is checked. */
  private readonly jobContext: JobContext;
  maxSimultaneous = 3;

  constructor(private readonly ctx: TaskManagerOptions) {
    this.shutdownGraceMs = Math.max(0, ctx.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS);
    this.shutdownAbortWaitMs = Math.max(0, ctx.shutdownAbortWaitMs ?? DEFAULT_SHUTDOWN_ABORT_WAIT_MS);
    this.jobContext = {
      ...ctx,
      releaseWorkDir: (taskId, job) => this.releaseWorkDir(taskId, job),
    };
  }

  /**
   * A cancelled run may still be unwinding when a replacement for the same taskId starts (retry
   * with a new runId reuses `workRoot/<taskId>`). Only delete the directory when this job is still
   * the registered owner; otherwise the replacement's work dir must survive.
   */
  private releaseWorkDir(taskId: string, job: DownloadJob): void {
    const current = this.jobs.get(taskId);
    if (current && current !== job) return;
    try {
      fs.rmSync(path.join(this.ctx.workRoot, taskId), { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  get workRoot(): string {
    return this.ctx.workRoot;
  }

  list(): TaskInfo[] {
    return [...this.jobs.values()].map((j) => j.info);
  }

  get(taskId: string): DownloadJob | undefined {
    return this.jobs.get(taskId);
  }

  setMaxSimultaneous(n: number): void {
    this.maxSimultaneous = Math.min(16, Math.max(1, Math.floor(n)));
    this.schedule();
  }

  /** Enqueue (or re-enqueue after failure/cancel/restart) a download. */
  submit(req: NativeDownloadRequest): TaskInfo {
    if (this.shuttingDown) throw new Error('Host is shutting down; cannot start a new download');
    const existing = this.jobs.get(req.taskId);
    if (existing) {
      const active = isActive(existing.state) || existing.state === 'queued';
      // Same task id + same run id is a duplicate start (e.g. a retried RPC); keep the live job.
      if (active && existing.req.runId === req.runId) {
        this.schedule();
        return existing.info;
      }
      // A different run id is a retry generation: the old run must stop emitting or writing before
      // its replacement starts. Terminal/paused jobs are simply replaced.
      if (active) {
        if (existing.state === 'queued') {
          existing.cleanup();
          existing.info = { ...existing.info, state: 'cancelled', updatedAt: Date.now() };
          this.ctx.onUpdate(existing.info);
        } else {
          existing.abort('cancel');
        }
      }
      this.jobs.delete(req.taskId);
    }
    const job = new DownloadJob(req, this.jobContext);
    this.jobs.set(req.taskId, job);
    job.markQueued();
    this.schedule();
    return job.info;
  }

  pause(taskId: string): TaskInfo {
    const job = this.require(taskId);
    // Live pause is unsafe: segments produced while paused are not in the DVR window on resume.
    if (job.info.isLive) throw new Error('Live recordings cannot be paused; use Stop & Save.');
    if (job.state === 'queued') job.markPaused();
    else if (isActive(job.state)) job.abort('pause');
    return job.info;
  }

  resume(taskId: string): TaskInfo {
    const job = this.require(taskId);
    if (job.info.isLive) {
      // A live DVR window advances while paused; resuming would silently drop captured continuity.
      throw new Error('Live recordings cannot be resumed; use Stop & Save or start a new capture.');
    }
    if (job.state === 'paused') {
      if (this.shuttingDown) throw new Error('Host is shutting down; cannot resume a download');
      job.markQueued();
      this.schedule();
    }
    return job.info;
  }

  /** Explicitly start a queued download immediately, bypassing maxSimultaneous for user-initiated clicks. */
  forceStart(taskId: string): TaskInfo {
    if (this.shuttingDown) throw new Error('Host is shutting down; cannot start a download');
    const job = this.require(taskId);
    if (isActive(job.state) || this.running.has(taskId)) {
      return job.info;
    }
    if (job.state === 'queued') {
      this.startJob(job);
      return job.info;
    }
    throw new Error(`Task ${taskId} is ${job.state} and cannot be force-started`);
  }

  cancel(id: string): TaskInfo {
    const job = this.require(id);
    if (isActive(job.state)) job.abort('cancel');
    else if (job.state === 'queued' || job.state === 'paused') {
      job.info = { ...job.info, state: 'cancelled', updatedAt: Date.now() };
      this.ctx.onUpdate(job.info);
    }
    // Synchronous cleanup: an async rm could outlive a fast retry and delete the replacement job's
    // freshly created work directory.
    job.cleanup();
    return job.info;
  }

  stop(taskId: string): TaskInfo {
    const job = this.require(taskId);
    if (isActive(job.state)) job.stop();
    return job.info;
  }

  remove(taskId: string): void {
    const job = this.jobs.get(taskId);
    if (!job) return;
    if (!isTerminal(job.state)) this.cancel(taskId);
    this.jobs.delete(taskId);
    job.cleanup();
  }

  /** Pause everything (used when the browser disconnects); segment caches are kept for resume. */
  shutdown(): Promise<void> {
    if (!this.shutdownPromise) {
      this.shuttingDown = true;
      this.shutdownPromise = this.drainAndAbort();
    }
    return this.shutdownPromise;
  }

  private async drainAndAbort(): Promise<void> {
    // Stop accepting new work immediately. Jobs that have not done real work yet are aborted
    // right away; active transfers get the bounded grace period.
    for (const job of this.jobs.values()) {
      if (job.state === 'queued') job.markPaused();
      else if (job.state === 'preparing' && job.info.progress.bytesDownloaded === 0) job.abort('shutdown');
    }
    await this.waitForRunning(this.shutdownGraceMs);
    // Anything still active is aborted (this kills spawned FFmpeg children via their signals).
    for (const job of this.jobs.values()) {
      if (isActive(job.state)) job.abort('shutdown');
    }
    await this.waitForRunning(this.shutdownAbortWaitMs);
  }

  private async waitForRunning(timeoutMs: number): Promise<void> {
    const pending = [...this.running.values()];
    if (pending.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([Promise.allSettled(pending), timeout]);
    if (timer) clearTimeout(timer);
  }

  private require(taskId: string): DownloadJob {
    const job = this.jobs.get(taskId);
    if (!job) throw new Error(`Unknown task ${taskId}`);
    return job;
  }

  private startJob(job: DownloadJob): void {
    const id = job.req.taskId;
    if (this.running.has(id)) return;
    const run = job.run().finally(() => {
      this.running.delete(id);
      this.schedule();
    });
    // DownloadJob.run never rejects by contract; keep an unexpected rejection from becoming unhandled.
    void run.catch(() => {});
    this.running.set(id, run);
  }

  private schedule(): void {
    if (this.shuttingDown) return;
    for (const job of this.jobs.values()) {
      if (this.running.size >= this.maxSimultaneous) return;
      const id = job.req.taskId;
      if (job.state !== 'queued' || this.running.has(id)) continue;
      this.startJob(job);
    }
  }
  getCacheInfo(): WorkDirCacheInfo {
    return getWorkDirCacheInfo(this.ctx.workRoot);
  }

  clearCache(): ClearCacheResult {
    const keep = new Set<string>();
    for (const [id, job] of this.jobs) {
      if (!isTerminal(job.state)) {
        keep.add(id);
      }
    }
    return clearInactiveWorkDirs(this.ctx.workRoot, keep);
  }
}

export const DEFAULT_WORK_DIR_MAX_AGE_MS = 24 * 3600 * 1000; // 24 hours

export interface WorkDirCacheInfo {
  bytes: number;
  dirCount: number;
}

export interface ClearCacheResult {
  removed: number;
  freedBytes: number;
}

function getDirSizeBytes(dirPath: string): number {
  let total = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      try {
        if (entry.isDirectory()) {
          total += getDirSizeBytes(full);
        } else if (entry.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {}
    }
  } catch {}
  return total;
}

export function getWorkDirCacheBytes(workRoot: string): number {
  return getWorkDirCacheInfo(workRoot).bytes;
}

export function getWorkDirCacheInfo(workRoot: string): WorkDirCacheInfo {
  let bytes = 0;
  let dirCount = 0;
  if (!fs.existsSync(workRoot)) return { bytes: 0, dirCount: 0 };
  try {
    const entries = fs.readdirSync(workRoot, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(workRoot, entry.name);
      try {
        if (entry.isDirectory()) {
          dirCount++;
          bytes += getDirSizeBytes(full);
        } else if (entry.isFile()) {
          bytes += fs.statSync(full).size;
        }
      } catch {}
    }
  } catch {}
  return { bytes, dirCount };
}

export function clearInactiveWorkDirs(workRoot: string, activeTaskIds: Set<string>): ClearCacheResult {
  let removed = 0;
  let freedBytes = 0;
  if (!fs.existsSync(workRoot)) return { removed: 0, freedBytes: 0 };
  for (const name of fs.readdirSync(workRoot)) {
    if (activeTaskIds.has(name)) continue;
    const full = path.join(workRoot, name);
    try {
      const st = fs.statSync(full);
      const size = st.isDirectory() ? getDirSizeBytes(full) : st.size;
      fs.rmSync(full, { recursive: true, force: true });
      removed++;
      freedBytes += size;
    } catch {}
  }
  return { removed, freedBytes };
}

/** Remove stale work directories (older than `maxAgeMs`) that no task refers to. */
export function pruneWorkDirs(workRoot: string, keep: Set<string>, maxAgeMs = DEFAULT_WORK_DIR_MAX_AGE_MS): number {
  let removed = 0;
  if (!fs.existsSync(workRoot)) return 0;
  for (const name of fs.readdirSync(workRoot)) {
    if (keep.has(name)) continue;
    const full = path.join(workRoot, name);
    try {
      const st = fs.statSync(full);
      if (Date.now() - st.mtimeMs > maxAgeMs) {
        fs.rmSync(full, { recursive: true, force: true });
        removed++;
      }
    } catch {
      /* ignore */
    }
  }
  return removed;
}
