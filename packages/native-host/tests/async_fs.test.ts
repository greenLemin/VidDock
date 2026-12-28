import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeMessage, MessageDecoder } from '../src/framing.ts';
import { HttpClient } from '../src/http.ts';
import { describeError, moveFile, publishReservedOutput } from '../src/job.ts';
import { assembleStream } from '../src/plans.ts';
import { HostServer } from '../src/server.ts';

describe('Async fs.promises migration: regressions, EXDEV fallback, and event-loop responsiveness', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-async-fs-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  it('has zero synchronous fs.*Sync calls in http.ts, plans.ts, job.ts, and manager.ts', () => {
    const srcDir = path.resolve(import.meta.dirname, '../src');
    const files = ['http.ts', 'plans.ts', 'job.ts', 'manager.ts'];
    for (const file of files) {
      const content = fs.readFileSync(path.join(srcDir, file), 'utf8');
      const matches = content.match(/\bfs\.[A-Za-z0-9_]*Sync\s*\(/g) ?? [];
      expect(matches, `${file} should not contain synchronous fs.*Sync calls`).toEqual([]);
    }
  });

  it('moveFile falls back to fs.promises.copyFile + rm on EXDEV and publishes intact bytes', async () => {
    const src = path.join(tmpRoot, 'src.mp4');
    const dest = path.join(tmpRoot, 'dest.mp4');
    const payload = Buffer.from('cross-device-video-payload-12345');
    fs.writeFileSync(src, payload);

    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async () => {
      const err = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException;
      err.code = 'EXDEV';
      throw err;
    });
    const copySpy = vi.spyOn(fs.promises, 'copyFile');

    await moveFile(src, dest);

    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(copySpy).toHaveBeenCalledWith(src, dest);
    expect(fs.existsSync(src)).toBe(false);
    expect(fs.readFileSync(dest)).toEqual(payload);
  });

  it('moveFile keeps src intact, removes incomplete dest, and preserves ENOSPC -> DISK_FULL mapping when EXDEV copyFile fails', async () => {
    const outDir = path.join(tmpRoot, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const src = path.join(tmpRoot, 'src.mp4');
    const payload = Buffer.from('important-finished-video');
    fs.writeFileSync(src, payload);

    vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async () => {
      const err = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException;
      err.code = 'EXDEV';
      throw err;
    });
    vi.spyOn(fs.promises, 'copyFile').mockImplementationOnce(async (_s, d) => {
      // Simulate partial write before running out of disk space
      fs.writeFileSync(String(d), Buffer.from('partial'));
      const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
      err.code = 'ENOSPC';
      throw err;
    });

    let caught: unknown;
    try {
      await publishReservedOutput(src, outDir, 'Lecture', 'mp4');
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeDefined();
    expect(describeError(caught)).toEqual({ message: 'The disk is full.', code: 'DISK_FULL' });
    // Source must remain intact
    expect(fs.existsSync(src)).toBe(true);
    expect(fs.readFileSync(src)).toEqual(payload);
    // Incomplete destination / reservation must be cleaned up
    expect(fs.readdirSync(outDir)).toEqual([]);
  });

  it('HostServer defers startup pruneWorkDirs to start() and settles cleanly on close()', async () => {
    const homeDir = path.join(tmpRoot, 'home');
    const workRoot = path.join(homeDir, 'work-v2');
    const staleDir = path.join(workRoot, 'stale_startup_task');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'seg.ts'), Buffer.alloc(512));
    const oldSec = (Date.now() - 48 * 3600 * 1000) / 1000;
    fs.utimesSync(staleDir, oldSec, oldSec);

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const server = new HostServer(stdin, stdout, { home: homeDir });

    // Constructor must NOT prune synchronously
    expect(fs.existsSync(staleDir)).toBe(true);

    const startPromise = server.start();
    stdin.end();
    await startPromise;

    // After start() + close(), background startup prune has settled and removed staleDir
    expect(fs.existsSync(staleDir)).toBe(false);
  });

  it('keeps concurrent config RPCs unblocked and event-loop delay low under heavy concurrent fs load', async () => {
    const homeDir = path.join(tmpRoot, 'bench-home');
    const workRoot = path.join(homeDir, 'work-v2');
    const dlDir = path.join(tmpRoot, 'bench-dl');
    const asmDir = path.join(tmpRoot, 'bench-asm');
    const outDir = path.join(tmpRoot, 'bench-out');
    fs.mkdirSync(workRoot, { recursive: true });
    fs.mkdirSync(dlDir, { recursive: true });
    fs.mkdirSync(asmDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    // Seed 600 segment files in workRoot across 6 inactive task directories
    const segBuf = Buffer.alloc(4096, 0xab);
    for (let d = 0; d < 6; d++) {
      const dir = path.join(workRoot, `stale_task_${d}`, 't0', 'main');
      fs.mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 100; i++) {
        fs.writeFileSync(path.join(dir, `${String(i).padStart(6, '0')}.seg`), segBuf);
      }
    }

    // Seed 500 segment files for assembleStream
    const asmParts = [];
    for (let i = 0; i < 500; i++) {
      const dest = path.join(asmDir, `${String(i).padStart(6, '0')}.seg`);
      fs.writeFileSync(dest, segBuf);
      asmParts.push({ url: `http://127.0.0.1/seg/${i}`, dest });
    }

    // Seed a 16 MB file for simulated EXDEV moveFile
    const bigSrc = path.join(tmpRoot, 'big_video.mp4');
    fs.writeFileSync(bigSrc, Buffer.alloc(16 * 1024 * 1024, 0xcd));

    // Local HTTP server for concurrent downloadToFile
    const payload = Buffer.alloc(16 * 1024, 0xef);
    const httpServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as AddressInfo).port;

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const host = new HostServer(stdin, stdout, { home: homeDir });
    const pending = new Map<string, { resolve: (r: { latencyMs: number; ok?: boolean }) => void; sentAt: number }>();
    const decoder = new MessageDecoder(
      (msg) => {
        const m = msg as { type?: string; id?: string; ok?: boolean };
        if (m.type === 'reply' && m.id && pending.has(m.id)) {
          const entry = pending.get(m.id)!;
          pending.delete(m.id);
          entry.resolve({ latencyMs: performance.now() - entry.sentAt, ok: m.ok });
        }
      },
      (err) => {
        throw err;
      },
    );
    stdout.on('data', (c) => decoder.push(c));
    const startPromise = host.start();

    let rpcSeq = 0;
    const sendRpcPair = (firstType: string, secondMsg: Record<string, unknown>) => {
      const id1 = `rpc_${++rpcSeq}`;
      const id2 = `rpc_${++rpcSeq}`;
      const sentAt = performance.now();
      const p1 = new Promise<{ latencyMs: number; ok?: boolean }>((resolve) => pending.set(id1, { resolve, sentAt }));
      const p2 = new Promise<{ latencyMs: number; ok?: boolean }>((resolve) => pending.set(id2, { resolve, sentAt }));
      stdin.write(
        Buffer.concat([encodeMessage({ id: id1, type: firstType }), encodeMessage({ id: id2, ...secondMsg })]),
      );
      return Promise.all([p1, p2]);
    };

    const origRename = fs.promises.rename.bind(fs.promises);
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (src, dest) => {
      if (String(src) === bigSrc) {
        const err = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException;
        err.code = 'EXDEV';
        throw err;
      }
      return origRename(src, dest);
    });

    const h = monitorEventLoopDelay({ resolution: 10 });
    h.enable();

    try {
      const client = new HttpClient({}, { segmentConcurrency: 4, maxRetries: 0, retryBaseMs: 10 });
      const ac = new AbortController();
      const configLatencies: number[] = [];

      const dlWork = Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          client.downloadToFile(
            { url: `http://127.0.0.1:${port}/seg/${i}` },
            path.join(dlDir, `s_${i}.seg`),
            ac.signal,
          ),
        ),
      );
      const asmWork = assembleStream({
        id: 'main',
        kind: 'muxed',
        file: path.join(asmDir, 'stream.ts'),
        parts: asmParts,
      });
      const cacheAndRpcWork = (async () => {
        for (let i = 0; i < 3; i++) {
          const [, cfgRes] = await sendRpcPair('cache.info', { type: 'config', maxSimultaneous: 3 });
          expect(cfgRes.ok).toBe(true);
          configLatencies.push(cfgRes.latencyMs);
        }
        await publishReservedOutput(bigSrc, outDir, 'big_out', 'mp4');
        const [, cfgRes] = await sendRpcPair('cache.clear', { type: 'config', maxSimultaneous: 3 });
        expect(cfgRes.ok).toBe(true);
        configLatencies.push(cfgRes.latencyMs);
      })();

      await Promise.all([dlWork, asmWork, cacheAndRpcWork]);
      await new Promise((r) => setTimeout(r, 20));
      h.disable();

      expect(fs.existsSync(path.join(asmDir, 'stream.ts'))).toBe(true);
      expect(fs.existsSync(path.join(outDir, 'big_out.mp4'))).toBe(true);
      expect(fs.existsSync(bigSrc)).toBe(false);
      // Concurrent config replies must not be blocked behind cache.info / cache.clear
      const maxConfigMs = Math.max(...configLatencies);
      expect(maxConfigMs).toBeLessThan(25);
    } finally {
      h.disable();
      stdin.end();
      await startPromise;
      (httpServer as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
