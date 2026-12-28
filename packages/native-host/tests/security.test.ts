import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DownloadJob } from '../src/job.ts';

describe('native-host security: cookie scoping for HLS keys', () => {
  let mediaServer: http.Server;
  let keyServer: http.Server;
  let mediaUrl: string;
  let keyUrl: string;
  let tmpRoot: string;
  const keyRequests: (string | undefined)[] = [];
  const key = crypto.randomBytes(16);

  beforeAll(async () => {
    mediaServer = http.createServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0];
      if (p === '/playlist.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end(
          [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:2',
            '#EXT-X-VERSION:3',
            `#EXT-X-KEY:METHOD=AES-128,URI="${keyUrl}/key.bin"`,
            '#EXTINF:2.0,',
            'seg.ts',
            '#EXT-X-ENDLIST',
          ].join('\n'),
        );
      } else if (p === '/seg.ts') {
        const payload = Buffer.alloc(188, 0x47);
        res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(payload.length) });
        res.end(payload);
      } else {
        res.writeHead(404).end('not found');
      }
    });
    keyServer = http.createServer((req, res) => {
      keyRequests.push(req.headers.cookie);
      if ((req.url ?? '').split('?')[0] !== '/key.bin') {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(key.length) });
      res.end(key);
    });
    await new Promise<void>((r) => mediaServer.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => keyServer.listen(0, '127.0.0.1', r));
    mediaUrl = `http://127.0.0.1:${(mediaServer.address() as AddressInfo).port}`;
    keyUrl = `http://127.0.0.1:${(keyServer.address() as AddressInfo).port}`;
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-security-'));
  });

  afterAll(async () => {
    mediaServer.closeAllConnections();
    keyServer.closeAllConnections();
    await new Promise<void>((r) => mediaServer.close(() => r()));
    await new Promise<void>((r) => keyServer.close(() => r()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function request(taskId: string, headers: Record<string, unknown>) {
    const outDir = path.join(tmpRoot, taskId);
    fs.mkdirSync(outDir, { recursive: true });
    process.env.VIDDOCK_ALLOWED_ROOT = tmpRoot;
    return {
      taskId,
      title: 'Cookie scoping',
      fileName: taskId,
      container: 'mp4' as const,
      subtitles: [],
      subtitleMode: 'none' as const,
      headers,
      outputDir: outDir,
      tracks: [{ type: 'hls' as const, url: `${mediaUrl}/playlist.m3u8` }],
      options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
    };
  }

  it('never sends a primary/legacy cookie to an HLS key on a sibling origin', async () => {
    keyRequests.length = 0;
    const job = new DownloadJob(request('legacy_key_scope', { cookie: 'session=secret' }), {
      workRoot: tmpRoot,
      // Dummy real executable so planning gets past the NO_FFMPEG check; the key request fails first.
      ffmpeg: process.execPath,
      ffprobe: process.execPath,
      onUpdate: () => {},
    });

    await job.run();
    expect(job.state).toBe('failed');
    expect(keyRequests.length).toBeGreaterThan(0);
    expect(keyRequests.every((c) => c === undefined)).toBe(true);
  });

  it('sends a cookie to an HLS key only when that exact origin was supplied explicitly', async () => {
    keyRequests.length = 0;
    const job = new DownloadJob(
      request('explicit_key_scope', {
        cookies: {
          [mediaUrl]: 'media=1',
          [keyUrl]: 'key=2',
        },
      }),
      {
        workRoot: tmpRoot,
        ffmpeg: process.execPath,
        ffprobe: process.execPath,
        onUpdate: () => {},
      },
    );

    await job.run();
    expect(keyRequests.length).toBeGreaterThan(0);
    expect(keyRequests.every((c) => c === 'key=2')).toBe(true);
  });
});
