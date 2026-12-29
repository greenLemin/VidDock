import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeDownloadRequest, TaskInfo } from '@viddock/shared';
import { DownloadJob } from '../src/job.ts';
import { TaskManager } from '../src/manager.ts';

describe('TaskManager Deep Lifecycle, Queueing & Concurrency Tests', () => {
  let tempRoot: string;
  let workRoot: string;
  let outputDir: string;
  let server: http.Server;
  let serverUrl: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      if (url.pathname === '/direct-ok.mp4') {
        const payload = Buffer.from('FAKE_MP4_BINARY_PAYLOAD_DATA_1234567890');
        res.writeHead(200, {
          'content-type': 'video/mp4',
          'content-length': String(payload.byteLength),
        });
        res.end(payload);
      } else if (url.pathname === '/direct-fail.mp4') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not Found');
      } else {
        res.writeHead(500);
        res.end('Server Error');
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    serverUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-mgr-test-'));
    workRoot = path.join(tempRoot, 'work');
    outputDir = path.join(tempRoot, 'out');
    fs.mkdirSync(workRoot, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
    process.env.VIDDOCK_ALLOWED_ROOT = tempRoot;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  });

  function makeRequest(taskId: string, urlPath = '/direct-ok.mp4', runId?: string): NativeDownloadRequest {
    return {
      taskId,
      runId,
      title: `Title ${taskId}`,
      fileName: `file_${taskId}`,
      outputDir,
      container: 'auto',
      tracks: [{ type: 'direct', url: `${serverUrl}${urlPath}` }],
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      options: {
        segmentConcurrency: 1,
        maxRetries: 0,
        retryBaseMs: 10,
      },
    };
  }

  it('exposes workRoot and clamps setMaxSimultaneous between 1 and 16', () => {
    const manager = new TaskManager({
      workRoot,
      onUpdate: () => {},
    });

    expect(manager.workRoot).toBe(workRoot);
    expect(manager.maxSimultaneous).toBe(3);

    manager.setMaxSimultaneous(0);
    expect(manager.maxSimultaneous).toBe(1);

    manager.setMaxSimultaneous(-5);
    expect(manager.maxSimultaneous).toBe(1);

    manager.setMaxSimultaneous(4.9);
    expect(manager.maxSimultaneous).toBe(4);

    manager.setMaxSimultaneous(99);
    expect(manager.maxSimultaneous).toBe(16);
  });

  it('enforces concurrent job limits, queues excess jobs, and advances queue on completion', async () => {
    const resolvers = new Map<string, () => void>();
    const startedOrder: string[] = [];

    vi.spyOn(DownloadJob.prototype, 'run').mockImplementation(async function (this: DownloadJob) {
      const id = this.req.taskId;
      startedOrder.push(id);
      this.info = { ...this.info, state: 'downloading', updatedAt: Date.now() };
      await new Promise<void>((resolve) => {
        resolvers.set(id, resolve);
      });
      this.info = { ...this.info, state: 'completed', updatedAt: Date.now() };
    });

    const updates: TaskInfo[] = [];
    const manager = new TaskManager({
      workRoot,
      onUpdate: (info) => updates.push({ ...info }),
    });
    manager.setMaxSimultaneous(2);

    manager.submit(makeRequest('job_1'));
    manager.submit(makeRequest('job_2'));
    manager.submit(makeRequest('job_3'));
    manager.submit(makeRequest('job_4'));

    expect(startedOrder).toEqual(['job_1', 'job_2']);
    expect(manager.get('job_1')?.state).toBe('downloading');
    expect(manager.get('job_2')?.state).toBe('downloading');
    expect(manager.get('job_3')?.state).toBe('queued');
    expect(manager.get('job_4')?.state).toBe('queued');

    // Raising maxSimultaneous to 3 immediately schedules job_3
    manager.setMaxSimultaneous(3);
    expect(startedOrder).toEqual(['job_1', 'job_2', 'job_3']);
    expect(manager.get('job_3')?.state).toBe('downloading');
    expect(manager.get('job_4')?.state).toBe('queued');

    // Completing job_1 frees a slot and automatically starts job_4
    resolvers.get('job_1')?.();
    await new Promise((r) => setTimeout(r, 20));

    expect(manager.get('job_1')?.state).toBe('completed');
    expect(startedOrder).toEqual(['job_1', 'job_2', 'job_3', 'job_4']);
    expect(manager.get('job_4')?.state).toBe('downloading');

    // Finish remaining jobs
    resolvers.get('job_2')?.();
    resolvers.get('job_3')?.();
    resolvers.get('job_4')?.();
    await new Promise((r) => setTimeout(r, 20));

    expect(manager.list().every((t) => t.state === 'completed')).toBe(true);
    expect(updates.some((u) => u.id === 'job_1' && u.state === 'queued')).toBe(true);
  });

  it('completes a real direct download end-to-end, emits progress updates, and cleans workDir', async () => {
    const updates: TaskInfo[] = [];
    const manager = new TaskManager({
      workRoot,
      ffmpeg: '',
      ffprobe: '',
      onUpdate: (info) => updates.push({ ...info, progress: { ...info.progress } }),
    });

    const req = makeRequest('real_direct_1', '/direct-ok.mp4');
    manager.submit(req);

    const deadline = Date.now() + 4000;
    while (manager.get('real_direct_1')?.state !== 'completed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const finalJob = manager.get('real_direct_1');
    expect(finalJob?.state).toBe('completed');
    expect(finalJob?.info.outputPath).toBeDefined();
    expect(fs.existsSync(finalJob!.info.outputPath!)).toBe(true);
    expect(finalJob?.info.outputBytes).toBe(39);
    while (fs.existsSync(path.join(workRoot, 'real_direct_1')) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(fs.existsSync(path.join(workRoot, 'real_direct_1'))).toBe(false);

    const statesSeen = updates.filter((u) => u.id === 'real_direct_1').map((u) => u.state);
    expect(statesSeen).toContain('queued');
    expect(statesSeen).toContain('preparing');
    expect(statesSeen).toContain('completed');
  });

  it('echoes the request runId on every task update', async () => {
    const updates: TaskInfo[] = [];
    const manager = new TaskManager({
      workRoot,
      ffmpeg: '',
      ffprobe: '',
      onUpdate: (info) => updates.push({ ...info }),
    });

    manager.submit(makeRequest('run_echo', '/direct-ok.mp4', 'run_1'));
    const deadline = Date.now() + 4000;
    while (manager.get('run_echo')?.state !== 'completed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(manager.get('run_echo')?.state).toBe('completed');
    expect(manager.get('run_echo')?.info.runId).toBe('run_1');
    const own = updates.filter((u) => u.id === 'run_echo');
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((u) => u.runId === 'run_1')).toBe(true);
  });

  it('replaces an active task when the same taskId arrives with a new runId', async () => {
    const started: string[] = [];
    const oldJobs: DownloadJob[] = [];
    vi.spyOn(DownloadJob.prototype, 'run').mockImplementation(async function (this: DownloadJob) {
      const runId = this.req.runId ?? 'none';
      started.push(runId);
      this.info = { ...this.info, state: 'downloading', updatedAt: Date.now() };
      if (runId === 'run_old') {
        oldJobs.push(this);
        await new Promise<void>((resolve) => {
          const originalAbort = this.abort.bind(this);
          this.abort = (reason) => {
            originalAbort(reason);
            this.info = { ...this.info, state: 'cancelled', updatedAt: Date.now() };
            resolve();
          };
        });
        this.info = { ...this.info, state: 'cancelled', updatedAt: Date.now() };
      } else {
        this.info = { ...this.info, state: 'completed', updatedAt: Date.now() };
      }
    });

    const manager = new TaskManager({ workRoot, onUpdate: () => {} });
    manager.submit(makeRequest('run_replace', '/direct-ok.mp4', 'run_old'));
    const firstDeadline = Date.now() + 2000;
    while (started.length < 1 && Date.now() < firstDeadline) await new Promise((r) => setTimeout(r, 10));

    manager.submit(makeRequest('run_replace', '/direct-ok.mp4', 'run_new'));
    const deadline = Date.now() + 3000;
    while (manager.get('run_replace')?.state !== 'completed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(started).toEqual(['run_old', 'run_new']);
    expect(oldJobs[0]?.state).toBe('cancelled');
    expect(manager.get('run_replace')?.req.runId).toBe('run_new');
    expect(manager.get('run_replace')?.state).toBe('completed');
  });

  it('deduplicates a duplicate start while the same runId is still active', async () => {
    let starts = 0;
    let finish: (() => void) | undefined;
    vi.spyOn(DownloadJob.prototype, 'run').mockImplementation(async function (this: DownloadJob) {
      starts++;
      this.info = { ...this.info, state: 'downloading', updatedAt: Date.now() };
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      this.info = { ...this.info, state: 'completed', updatedAt: Date.now() };
    });

    const manager = new TaskManager({ workRoot, onUpdate: () => {} });
    manager.submit(makeRequest('run_dedupe', '/direct-ok.mp4', 'run_same'));
    const startedDeadline = Date.now() + 2000;
    while (manager.get('run_dedupe')?.state !== 'downloading' && Date.now() < startedDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const first = manager.get('run_dedupe');
    const duplicate = manager.submit(makeRequest('run_dedupe', '/direct-ok.mp4', 'run_same'));
    expect(manager.get('run_dedupe')).toBe(first);
    expect(duplicate.id).toBe('run_dedupe');
    expect(starts).toBe(1);

    finish?.();
    const doneDeadline = Date.now() + 2000;
    while (manager.get('run_dedupe')?.state !== 'completed' && Date.now() < doneDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(manager.get('run_dedupe')?.state).toBe('completed');
  });

  it('handles job failure on HTTP 404 and allows re-submitting a failed taskId', async () => {
    const updates: TaskInfo[] = [];
    const manager = new TaskManager({
      workRoot,
      ffmpeg: '',
      ffprobe: '',
      onUpdate: (info) => updates.push({ ...info }),
    });

    manager.submit(makeRequest('fail_then_retry', '/direct-fail.mp4'));

    const deadline = Date.now() + 5000;
    while (manager.get('fail_then_retry')?.state !== 'failed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const failedJob = manager.get('fail_then_retry');
    expect(failedJob?.state).toBe('failed');
    expect(failedJob?.info.error).toContain('404');

    // Re-submit the same taskId pointing to valid URL
    manager.submit(makeRequest('fail_then_retry', '/direct-ok.mp4'));

    const retryDeadline = Date.now() + 5000;
    while (manager.get('fail_then_retry')?.state !== 'completed' && Date.now() < retryDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(manager.get('fail_then_retry')?.state).toBe('completed');
  });

  it('supports pause, resume, stop, cancel, and remove on active jobs and throws on unknown taskIds', async () => {
    const abortCalls: { id: string; reason: string }[] = [];
    let stopCalled = false;

    vi.spyOn(DownloadJob.prototype, 'run').mockImplementation(async function (this: DownloadJob) {
      this.info = { ...this.info, state: 'downloading', updatedAt: Date.now() };
      await new Promise<void>((resolve) => {
        const origAbort = this.abort.bind(this);
        this.abort = (reason) => {
          abortCalls.push({ id: this.req.taskId, reason });
          origAbort(reason);
          if (reason === 'cancel') {
            this.info = { ...this.info, state: 'cancelled', updatedAt: Date.now() };
          } else {
            this.info = { ...this.info, state: 'paused', updatedAt: Date.now() };
          }
          resolve();
        };
        const origStop = this.stop.bind(this);
        this.stop = () => {
          stopCalled = true;
          origStop();
        };
      });
    });

    const updates: TaskInfo[] = [];
    const manager = new TaskManager({
      workRoot,
      onUpdate: (info) => updates.push({ ...info }),
    });

    expect(() => manager.pause('nonexistent')).toThrow('Unknown task nonexistent');
    expect(() => manager.resume('nonexistent')).toThrow('Unknown task nonexistent');
    expect(() => manager.cancel('nonexistent')).toThrow('Unknown task nonexistent');
    expect(() => manager.stop('nonexistent')).toThrow('Unknown task nonexistent');
    expect(() => manager.remove('nonexistent')).not.toThrow();

    // Start job_a
    manager.submit(makeRequest('job_a'));
    expect(manager.get('job_a')?.state).toBe('downloading');

    // Re-submitting an active job returns existing info without creating a new job
    const resubmitInfo = manager.submit(makeRequest('job_a'));
    expect(resubmitInfo.id).toBe('job_a');
    expect(resubmitInfo.state).toBe('downloading');

    // Stop active job
    manager.stop('job_a');
    expect(stopCalled).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(manager.get('job_a')?.state).toBe('paused');

    // Cancel a paused job transitions it to cancelled and notifies onUpdate
    const cancelledFromPaused = manager.cancel('job_a');
    expect(cancelledFromPaused.state).toBe('cancelled');
    expect(updates.some((u) => u.id === 'job_a' && u.state === 'cancelled')).toBe(true);

    // Start job_b and remove while active (triggers cancel + cleanup + delete)
    manager.submit(makeRequest('job_b'));
    expect(manager.get('job_b')?.state).toBe('downloading');
    const jobBDir = path.join(workRoot, 'job_b');
    fs.mkdirSync(jobBDir, { recursive: true });

    manager.remove('job_b');
    expect(manager.get('job_b')).toBeUndefined();
    expect(abortCalls.some((c) => c.id === 'job_b' && c.reason === 'cancel')).toBe(true);
    await manager.shutdown();
    expect(fs.existsSync(jobBDir)).toBe(false);
  });

  it('rejects live pause with a clear message while VOD pause still works', async () => {
    vi.spyOn(DownloadJob.prototype, 'run').mockImplementation(async function (this: DownloadJob) {
      this.info = { ...this.info, state: 'downloading', updatedAt: Date.now() };
      if (this.req.taskId === 'live_pause') this.info = { ...this.info, isLive: true };
      await new Promise<void>((resolve) => {
        const origAbort = this.abort.bind(this);
        this.abort = (reason) => {
          origAbort(reason);
          this.info = {
            ...this.info,
            state: reason === 'cancel' ? 'cancelled' : 'paused',
            updatedAt: Date.now(),
          };
          resolve();
        };
      });
    });

    const manager = new TaskManager({ workRoot, onUpdate: () => {} });
    manager.submit(makeRequest('live_pause', '/direct-ok.mp4'));
    const liveDeadline = Date.now() + 2000;
    while (!manager.get('live_pause')?.info.isLive && Date.now() < liveDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(manager.get('live_pause')?.info.isLive).toBe(true);
    expect(() => manager.pause('live_pause')).toThrow('Live recordings cannot be paused; use Stop & Save.');
    expect(manager.get('live_pause')?.state).toBe('downloading');
    const liveJob = manager.get('live_pause');
    if (liveJob) liveJob.info.state = 'paused';
    expect(() => manager.resume('live_pause')).toThrow('Live recordings cannot be resumed');
    expect(manager.get('live_pause')?.state).toBe('paused');
    manager.cancel('live_pause');

    manager.submit(makeRequest('vod_pause', '/direct-ok.mp4'));
    const vodDeadline = Date.now() + 2000;
    while (manager.get('vod_pause')?.state !== 'downloading' && Date.now() < vodDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(manager.pause('vod_pause').state).toBe('paused');
    expect(manager.get('vod_pause')?.state).toBe('paused');
  });

  it('cancel serializes async work dir cleanup so an immediate retry keeps its files', async () => {
    let runs = 0;
    let firstStarted!: () => void;
    const firstRunStarted = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    vi.spyOn(DownloadJob.prototype, 'run').mockImplementation(async function (this: DownloadJob) {
      runs++;
      fs.mkdirSync(this.workDir, { recursive: true });
      fs.writeFileSync(path.join(this.workDir, `run-${runs}`), 'marker');
      this.info = { ...this.info, state: 'downloading', updatedAt: Date.now() };
      if (runs === 1) {
        firstStarted();
        await new Promise<void>((resolve) => {
          const origAbort = this.abort.bind(this);
          this.abort = (reason) => {
            origAbort(reason);
            this.info = { ...this.info, state: 'cancelled', updatedAt: Date.now() };
            resolve();
          };
        });
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
      this.info = { ...this.info, state: 'completed', updatedAt: Date.now() };
    });

    const rmSpy = vi.spyOn(fs.promises, 'rm');
    const manager = new TaskManager({ workRoot, onUpdate: () => {} });
    manager.submit(makeRequest('cancel_retry', '/direct-ok.mp4', 'run_1'));
    await firstRunStarted;
    const dir = path.join(workRoot, 'cancel_retry');
    expect(fs.existsSync(path.join(dir, 'run-1'))).toBe(true);

    manager.cancel('cancel_retry');

    manager.submit(makeRequest('cancel_retry', '/direct-ok.mp4', 'run_2'));
    const deadline = Date.now() + 3000;
    while (manager.get('cancel_retry')?.state !== 'completed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(manager.get('cancel_retry')?.state).toBe('completed');
    expect(runs).toBe(2);
    expect(fs.existsSync(path.join(dir, 'run-2'))).toBe(true);
    expect(rmSpy).toHaveBeenCalled();
    await manager.shutdown();
  });

  it('aborts active jobs with shutdown reason during manager.shutdown()', async () => {
    const shutdownAborts: string[] = [];

    vi.spyOn(DownloadJob.prototype, 'run').mockImplementation(async function (this: DownloadJob) {
      this.info = { ...this.info, state: 'downloading', updatedAt: Date.now() };
      await new Promise<void>((resolve) => {
        this.abort = (reason) => {
          shutdownAborts.push(`${this.req.taskId}:${reason}`);
          this.info = { ...this.info, state: 'paused', updatedAt: Date.now() };
          resolve();
        };
      });
    });

    const manager = new TaskManager({
      workRoot,
      onUpdate: () => {},
      shutdownGraceMs: 0,
    });

    manager.submit(makeRequest('active_on_shutdown'));
    expect(manager.get('active_on_shutdown')?.state).toBe('downloading');

    await manager.shutdown();
    expect(shutdownAborts).toEqual(['active_on_shutdown:shutdown']);
    expect(manager.get('active_on_shutdown')?.state).toBe('paused');
  });

  it('shutdown waits for a running job to complete before aborting it', async () => {
    const abortSpy = vi.spyOn(DownloadJob.prototype, 'abort');
    vi.spyOn(DownloadJob.prototype, 'run').mockImplementation(async function (this: DownloadJob) {
      this.info = { ...this.info, state: 'downloading', updatedAt: Date.now() };
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
      this.info = { ...this.info, state: 'completed', updatedAt: Date.now() };
    });
    const manager = new TaskManager({
      workRoot,
      onUpdate: () => {},
      shutdownGraceMs: 500,
      shutdownAbortWaitMs: 100,
    });

    manager.submit(makeRequest('graceful_shutdown'));
    const started = Date.now();
    await manager.shutdown();

    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(manager.get('graceful_shutdown')?.state).toBe('completed');
    expect(abortSpy).not.toHaveBeenCalled();
  });

  it('bounds abandonment when a running job ignores abort and refuses new work', async () => {
    vi.spyOn(DownloadJob.prototype, 'run').mockImplementation(async function (this: DownloadJob) {
      this.info = { ...this.info, state: 'downloading', updatedAt: Date.now() };
      await new Promise<void>(() => {});
    });
    const abortSpy = vi.spyOn(DownloadJob.prototype, 'abort');
    const manager = new TaskManager({
      workRoot,
      onUpdate: () => {},
      shutdownGraceMs: 20,
      shutdownAbortWaitMs: 20,
    });

    manager.submit(makeRequest('stuck_shutdown'));
    const started = Date.now();
    await manager.shutdown();

    expect(Date.now() - started).toBeLessThan(1000);
    expect(abortSpy).toHaveBeenCalledWith('shutdown');
    expect(() => manager.submit(makeRequest('too_late'))).toThrow('shutting down');
  });

  describe('deferred job start behind pending work-dir cleanup', () => {
    function holdFirstWorkDirCleanup(taskId: string) {
      const targetDir = path.join(workRoot, taskId);
      const origRm = fs.promises.rm.bind(fs.promises);
      let blockedOnce = false;
      let releaseFn: (() => void) | undefined;
      let onBlocked!: () => void;
      const blocked = new Promise<void>((resolve) => {
        onBlocked = resolve;
      });

      vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
        if (String(target) === targetDir && !blockedOnce) {
          blockedOnce = true;
          await new Promise<void>((resolve) => {
            releaseFn = resolve;
            onBlocked();
          });
        }
        return origRm(target, options);
      });

      return {
        blocked,
        release: () => releaseFn?.(),
      };
    }

    async function enqueueBehindPendingCleanup(manager: TaskManager, taskId: string) {
      const cleanup = holdFirstWorkDirCleanup(taskId);
      manager.submit(makeRequest(taskId, '/direct-fail.mp4', 'run_1'));
      const deadline = Date.now() + 3000;
      while (manager.get(taskId)?.state !== 'failed' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(manager.get(taskId)?.state).toBe('failed');
      // Let run_1's finally block clear its running slot before triggering cleanup.
      await new Promise((r) => setTimeout(r, 15));

      manager.cancel(taskId);
      await cleanup.blocked;

      manager.submit(makeRequest(taskId, '/direct-ok.mp4', 'run_2'));
      expect(manager.get(taskId)?.state).toBe('queued');
      expect(manager.get(taskId)?.req.runId).toBe('run_2');
      return cleanup;
    }

    it('does not start a job cancelled while waiting for pending cleanup', async () => {
      const updates: TaskInfo[] = [];
      const manager = new TaskManager({
        workRoot,
        ffmpeg: '',
        ffprobe: '',
        onUpdate: (info) => updates.push({ ...info }),
      });

      const cleanup = await enqueueBehindPendingCleanup(manager, 'deferred_cancel');
      manager.cancel('deferred_cancel');
      expect(manager.get('deferred_cancel')?.state).toBe('cancelled');

      cleanup.release();
      await new Promise((r) => setTimeout(r, 60));

      expect(manager.get('deferred_cancel')?.state).toBe('cancelled');
      expect(fs.readdirSync(outputDir)).toEqual([]);
      expect(updates.filter((u) => u.runId === 'run_2').map((u) => u.state)).toEqual(['queued', 'cancelled']);
      await manager.shutdown();
    });

    it('does not start a job paused while waiting for pending cleanup', async () => {
      const updates: TaskInfo[] = [];
      const manager = new TaskManager({
        workRoot,
        ffmpeg: '',
        ffprobe: '',
        onUpdate: (info) => updates.push({ ...info }),
      });

      const cleanup = await enqueueBehindPendingCleanup(manager, 'deferred_pause');
      manager.pause('deferred_pause');
      expect(manager.get('deferred_pause')?.state).toBe('paused');

      cleanup.release();
      await new Promise((r) => setTimeout(r, 60));

      expect(manager.get('deferred_pause')?.state).toBe('paused');
      expect(fs.readdirSync(outputDir)).toEqual([]);
      expect(updates.filter((u) => u.runId === 'run_2').map((u) => u.state)).toEqual(['queued', 'paused']);
      await manager.shutdown();
    });

    it('starts a job that is paused and resumed before pending cleanup settles', async () => {
      const manager = new TaskManager({
        workRoot,
        ffmpeg: '',
        ffprobe: '',
        onUpdate: () => {},
      });

      const cleanup = await enqueueBehindPendingCleanup(manager, 'deferred_pause_resume');
      manager.pause('deferred_pause_resume');
      expect(manager.get('deferred_pause_resume')?.state).toBe('paused');
      manager.resume('deferred_pause_resume');
      expect(manager.get('deferred_pause_resume')?.state).toBe('queued');

      cleanup.release();
      const deadline = Date.now() + 3000;
      while (manager.get('deferred_pause_resume')?.state !== 'completed' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(manager.get('deferred_pause_resume')?.state).toBe('completed');
      expect(fs.readdirSync(outputDir)).toHaveLength(1);
      await manager.shutdown();
    });

    it('does not start a job removed while waiting for pending cleanup', async () => {
      const manager = new TaskManager({
        workRoot,
        ffmpeg: '',
        ffprobe: '',
        onUpdate: () => {},
      });

      const cleanup = await enqueueBehindPendingCleanup(manager, 'deferred_remove');
      const removedJob = manager.get('deferred_remove')!;
      manager.remove('deferred_remove');
      expect(manager.get('deferred_remove')).toBeUndefined();
      expect(removedJob.state).toBe('cancelled');

      cleanup.release();
      await new Promise((r) => setTimeout(r, 60));

      expect(manager.get('deferred_remove')).toBeUndefined();
      expect(removedJob.state).toBe('cancelled');
      expect(fs.readdirSync(outputDir)).toEqual([]);
      await manager.shutdown();
    });

    it('does not start a queued job when shutdown begins during pending cleanup', async () => {
      const manager = new TaskManager({
        workRoot,
        ffmpeg: '',
        ffprobe: '',
        onUpdate: () => {},
        shutdownGraceMs: 500,
        shutdownAbortWaitMs: 500,
      });

      const cleanup = await enqueueBehindPendingCleanup(manager, 'deferred_shutdown');
      const shutdownPromise = manager.shutdown();
      expect(manager.get('deferred_shutdown')?.state).toBe('paused');

      cleanup.release();
      await shutdownPromise;
      await new Promise((r) => setTimeout(r, 60));

      expect(manager.get('deferred_shutdown')?.state).toBe('paused');
      expect(fs.readdirSync(outputDir)).toEqual([]);
    });

    it('skips a superseded job and runs only the replacement after pending cleanup', async () => {
      const updates: TaskInfo[] = [];
      const manager = new TaskManager({
        workRoot,
        ffmpeg: '',
        ffprobe: '',
        onUpdate: (info) => updates.push({ ...info }),
      });

      const cleanup = await enqueueBehindPendingCleanup(manager, 'deferred_supersede');
      const supersededJob = manager.get('deferred_supersede')!;
      manager.submit(makeRequest('deferred_supersede', '/direct-ok.mp4', 'run_3'));
      expect(supersededJob.state).toBe('cancelled');
      expect(manager.get('deferred_supersede')?.req.runId).toBe('run_3');

      cleanup.release();
      const deadline = Date.now() + 3000;
      while (manager.get('deferred_supersede')?.state !== 'completed' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(supersededJob.state).toBe('cancelled');
      expect(manager.get('deferred_supersede')?.req.runId).toBe('run_3');
      expect(manager.get('deferred_supersede')?.state).toBe('completed');
      expect(updates.filter((u) => u.runId === 'run_2').map((u) => u.state)).toEqual(['queued', 'cancelled']);
      expect(fs.readdirSync(outputDir)).toHaveLength(1);
      await manager.shutdown();
    });
  });
});
