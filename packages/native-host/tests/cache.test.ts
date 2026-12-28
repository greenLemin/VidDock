import fs from 'node:fs';
import http from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeMessage, MessageDecoder } from '../src/framing.ts';
import {
  clearInactiveWorkDirs,
  DEFAULT_WORK_DIR_MAX_AGE_MS,
  getWorkDirCacheBytes,
  getWorkDirCacheInfo,
  pruneWorkDirs,
  TaskManager,
} from '../src/manager.ts';
import { HostServer } from '../src/server.ts';

describe('TASK-P2-02: Work Directory Cache Management & 24h Pruning', () => {
  let tempRoot: string;
  let workRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-cache-test-'));
    workRoot = path.join(tempRoot, 'work');
    fs.mkdirSync(workRoot, { recursive: true });
  });

  afterEach(() => {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
  });

  it('defines DEFAULT_WORK_DIR_MAX_AGE_MS as exactly 24 hours', () => {
    expect(DEFAULT_WORK_DIR_MAX_AGE_MS).toBe(24 * 3600 * 1000);
  });

  it('pruneWorkDirs removes directories older than 24 hours while preserving active and recent ones', async () => {
    const staleDir = path.join(workRoot, 'task_stale');
    const recentDir = path.join(workRoot, 'task_recent');
    const keptDir = path.join(workRoot, 'task_kept');

    fs.mkdirSync(staleDir);
    fs.mkdirSync(recentDir);
    fs.mkdirSync(keptDir);

    const now = Date.now();
    const twentyFiveHoursAgo = (now - 25 * 3600 * 1000) / 1000;
    const twoHoursAgo = (now - 2 * 3600 * 1000) / 1000;
    const fortyEightHoursAgo = (now - 48 * 3600 * 1000) / 1000;

    fs.utimesSync(staleDir, twentyFiveHoursAgo, twentyFiveHoursAgo);
    fs.utimesSync(recentDir, twoHoursAgo, twoHoursAgo);
    fs.utimesSync(keptDir, fortyEightHoursAgo, fortyEightHoursAgo);

    const removed = await pruneWorkDirs(workRoot, new Set(['task_kept']));

    expect(removed).toBe(1);
    expect(fs.existsSync(staleDir)).toBe(false);
    expect(fs.existsSync(recentDir)).toBe(true);
    expect(fs.existsSync(keptDir)).toBe(true);
  });

  it('getWorkDirCacheInfo and getWorkDirCacheBytes accurately measure total directory size', async () => {
    const taskDir1 = path.join(workRoot, 'task_1');
    const taskDir2 = path.join(workRoot, 'task_2');
    fs.mkdirSync(taskDir1);
    fs.mkdirSync(taskDir2);

    fs.writeFileSync(path.join(taskDir1, 'part_001.ts'), Buffer.alloc(1024));
    fs.writeFileSync(path.join(taskDir1, 'part_002.ts'), Buffer.alloc(2048));
    fs.writeFileSync(path.join(taskDir2, 'audio.aac'), Buffer.alloc(4096));

    const totalBytes = await getWorkDirCacheBytes(workRoot);
    expect(totalBytes).toBe(1024 + 2048 + 4096);

    const info = await getWorkDirCacheInfo(workRoot);
    expect(info.bytes).toBe(7168);
    expect(info.dirCount).toBe(2);
  });

  it('clearInactiveWorkDirs purges only inactive task directories and calculates freed bytes', async () => {
    const activeDir = path.join(workRoot, 'active_task');
    const staleDir = path.join(workRoot, 'dead_task');
    fs.mkdirSync(activeDir);
    fs.mkdirSync(staleDir);

    fs.writeFileSync(path.join(activeDir, 'active.ts'), Buffer.alloc(3000));
    fs.writeFileSync(path.join(staleDir, 'dead.ts'), Buffer.alloc(5000));

    const result = await clearInactiveWorkDirs(workRoot, new Set(['active_task']));

    expect(result.removed).toBe(1);
    expect(result.freedBytes).toBe(5000);
    expect(fs.existsSync(staleDir)).toBe(false);
    expect(fs.existsSync(activeDir)).toBe(true);
  });

  it('TaskManager getCacheInfo and clearCache preserve in-flight jobs', async () => {
    const sockets = new Set<Socket>();
    const server = http.createServer((_req, _res) => {
      // Intentionally keep the response open so job_running stays in-flight across async cache calls.
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };

    const manager = new TaskManager({
      ffmpeg: 'ffmpeg',
      ffprobe: 'ffprobe',
      workRoot,
      shutdownGraceMs: 0,
      onUpdate: () => {},
    });

    const activeFolder = path.join(workRoot, 'job_running');
    const completedFolder = path.join(workRoot, 'job_terminal');
    fs.mkdirSync(activeFolder);
    fs.mkdirSync(completedFolder);
    fs.writeFileSync(path.join(activeFolder, 'seg.ts'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(completedFolder, 'old.ts'), Buffer.alloc(2000));

    try {
      // Submit a job that remains non-terminal while awaiting async cache operations
      manager.submit({
        taskId: 'job_running',
        title: 'Active Job',
        fileName: 'active',
        container: 'mp4',
        tracks: [{ type: 'direct', url: `http://127.0.0.1:${port}/v.mp4` }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: { segmentConcurrency: 2, maxRetries: 2, retryBaseMs: 500 },
      });

      const info = await manager.getCacheInfo();
      expect(info.bytes).toBe(3000);
      expect(info.dirCount).toBe(2);

      const cleared = await manager.clearCache();
      expect(cleared.removed).toBe(1);
      expect(cleared.freedBytes).toBe(2000);
      expect(fs.existsSync(completedFolder)).toBe(false);
      expect(fs.existsSync(activeFolder)).toBe(true);
    } finally {
      await manager.shutdown();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('HostServer replies to cache.info and cache.clear RPC requests via stdio framing', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const server = new HostServer(stdin, stdout, { home: tempRoot });
    void server.start();

    // Populate a test file in server's (versioned) workRoot
    const testTaskDir = path.join(tempRoot, 'work-v2', 'test_rpc_task');
    fs.mkdirSync(testTaskDir, { recursive: true });
    fs.writeFileSync(path.join(testTaskDir, 'test.chunk'), Buffer.alloc(4096));

    const responses: unknown[] = [];
    const decoder = new MessageDecoder(
      (msg) => {
        responses.push(msg);
      },
      (err) => {
        throw err;
      },
    );
    stdout.on('data', (chunk) => decoder.push(chunk));

    // Send cache.info
    stdin.write(encodeMessage({ id: 'rpc_1', type: 'cache.info' }));
    await new Promise((r) => setTimeout(r, 50));

    expect(responses.length).toBe(1);
    const infoReply = responses[0] as { id: string; ok: boolean; data: { bytes: number; dirCount: number } };
    expect(infoReply.id).toBe('rpc_1');
    expect(infoReply.ok).toBe(true);
    expect(infoReply.data.bytes).toBe(4096);
    expect(infoReply.data.dirCount).toBe(1);

    // Send cache.clear
    stdin.write(encodeMessage({ id: 'rpc_2', type: 'cache.clear' }));
    await new Promise((r) => setTimeout(r, 50));

    expect(responses.length).toBe(2);
    const clearReply = responses[1] as { id: string; ok: boolean; data: { removed: number; freedBytes: number } };
    expect(clearReply.id).toBe('rpc_2');
    expect(clearReply.ok).toBe(true);
    expect(clearReply.data.removed).toBe(1);
    expect(clearReply.data.freedBytes).toBe(4096);

    stdin.end();
  });

  it('handles edge cases in cache directory calculation and pruning', async () => {
    // Non-existent directory
    const missingRoot = path.join(tempRoot, 'missing-dir-1234');
    expect(await getWorkDirCacheInfo(missingRoot)).toEqual({ bytes: 0, dirCount: 0 });
    expect(await clearInactiveWorkDirs(missingRoot, new Set())).toEqual({ removed: 0, freedBytes: 0 });
    expect(await pruneWorkDirs(missingRoot, new Set())).toBe(0);

    // Loose file in workRoot
    fs.writeFileSync(path.join(workRoot, 'loose_file.tmp'), Buffer.alloc(1024));
    const info = await getWorkDirCacheInfo(workRoot);
    expect(info.bytes).toBe(1024);
    expect(info.dirCount).toBe(0);

    const clearRes = await clearInactiveWorkDirs(workRoot, new Set());
    expect(clearRes.removed).toBe(1);
    expect(clearRes.freedBytes).toBe(1024);
  });

  it('TaskManager shutdowns gracefully with queued jobs', async () => {
    const mgr = new TaskManager({
      ffmpeg: 'ffmpeg',
      workRoot,
      onUpdate: () => {},
    });

    // Submit a dummy task (it will be queued)
    mgr.submit({
      taskId: 'task_shutdown_test',
      title: 'Shutdown Test',
      fileName: 'video.mp4',
      container: 'mp4',
      outputDir: tempRoot,
      tracks: [{ type: 'hls', url: 'https://example.com/stream.m3u8' }],
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
    });

    await mgr.shutdown();
    const tasks = mgr.list();
    expect(tasks.length).toBe(1);
    expect(tasks[0]?.state).toBe('paused');
  });

  it('TaskManager handles re-submit, pause queued, resume paused, and cancel queued', () => {
    const mgr = new TaskManager({
      ffmpeg: 'ffmpeg',
      workRoot,
      onUpdate: () => {},
    });
    mgr.setMaxSimultaneous(0);

    // 1. Submit task 1 (it starts running)
    mgr.submit({
      taskId: 'task_running_1',
      title: 'Running 1',
      fileName: 'video1.mp4',
      container: 'mp4',
      outputDir: tempRoot,
      tracks: [{ type: 'hls', url: 'https://example.com/stream1.m3u8' }],
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
    });

    const reqQueued = {
      taskId: 'task_queued_2',
      title: 'Queued 2',
      fileName: 'video2.mp4',
      container: 'mp4' as const,
      outputDir: tempRoot,
      tracks: [{ type: 'hls' as const, url: 'https://example.com/stream2.m3u8' }],
      subtitles: [],
      subtitleMode: 'none' as const,
      headers: {},
      options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
    };

    // 2. Submit task 2 (queued because maxSimultaneous is 1)
    const info1 = mgr.submit(reqQueued);
    expect(info1.state).toBe('queued');

    // 3. Re-submit returns existing queued task
    const info2 = mgr.submit(reqQueued);
    expect(info2.state).toBe('queued');

    // 4. Pause queued task
    const paused = mgr.pause('task_queued_2');
    expect(paused.state).toBe('paused');

    // 5. Resume paused task
    const resumed = mgr.resume('task_queued_2');
    expect(resumed.state).toBe('queued');

    // 6. Cancel queued task
    const cancelled = mgr.cancel('task_queued_2');
    expect(cancelled.state).toBe('cancelled');
  });

  it('HostServer runs pruneWorkDirs periodically, skips active non-terminal jobs, and clears timer on close', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const server = new HostServer(stdin, stdout, {
      home: tempRoot,
      workDirPruneIntervalMs: 30,
      workDirMaxAgeMs: 1000,
    });
    const serverWorkRoot = path.join(tempRoot, 'work-v2');
    server.manager.setMaxSimultaneous(1);

    try {
      // Submit a paused/queued non-terminal job whose directory must survive periodic pruning.
      server.manager.submit({
        taskId: 'active_kept_task',
        title: 'Active Kept',
        fileName: 'active_kept',
        container: 'mp4',
        outputDir: tempRoot,
        tracks: [{ type: 'hls', url: 'https://example.com/stream.m3u8' }],
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
      });
      server.manager.pause('active_kept_task');

      const staleOrphanDir = path.join(serverWorkRoot, 'stale_orphan_task');
      const activeJobDir = path.join(serverWorkRoot, 'active_kept_task');
      fs.mkdirSync(staleOrphanDir, { recursive: true });
      fs.mkdirSync(activeJobDir, { recursive: true });
      const oldSec = (Date.now() - 60_000) / 1000;
      fs.utimesSync(staleOrphanDir, oldSec, oldSec);
      fs.utimesSync(activeJobDir, oldSec, oldSec);

      // Wait for at least one periodic prune sweep to run.
      await new Promise((r) => setTimeout(r, 90));

      expect(fs.existsSync(staleOrphanDir)).toBe(false);
      expect(fs.existsSync(activeJobDir)).toBe(true);

      // Close the server; its periodic timer must be cleared so subsequent stale dirs are untouched.
      await server.close();
      const postCloseStaleDir = path.join(serverWorkRoot, 'post_close_stale_task');
      fs.mkdirSync(postCloseStaleDir, { recursive: true });
      fs.utimesSync(postCloseStaleDir, oldSec, oldSec);

      await new Promise((r) => setTimeout(r, 90));
      expect(fs.existsSync(postCloseStaleDir)).toBe(true);
    } finally {
      await server.close();
    }
  });
});
