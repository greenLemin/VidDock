import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findBinary, probe, runFfmpeg } from '../src/ffmpeg.ts';
import { DownloadJob } from '../src/job.ts';
import { UserFacingError } from '../src/plans.ts';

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

describe('native-host security: FFmpeg protocol whitelist and format allowlist', () => {
  const ffmpeg = findBinary('ffmpeg');
  const ffprobe = findBinary('ffprobe');

  it('rejects crafted HLS and concat payloads disguised as .mp4 with BAD_MEDIA and zero network calls', async () => {
    if (!ffmpeg || !ffprobe) return;

    const exfilHits: string[] = [];
    let payloadUrl = '';
    const trapServer = http.createServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0] ?? '/';
      if (p.startsWith('/exfil/')) {
        exfilHits.push(p);
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end('should-never-be-fetched');
        return;
      }
      if (p === '/disguised-hls.mp4') {
        const body = [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-TARGETDURATION:2',
          '#EXTINF:2.0,',
          `${payloadUrl}/exfil/hls-segment.ts`,
          '#EXT-X-ENDLIST',
          '',
        ].join('\n');
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(Buffer.byteLength(body)) });
        res.end(body);
        return;
      }
      if (p === '/disguised-concat.mp4') {
        const body = `ffconcat version 1.0\nfile '${payloadUrl}/exfil/concat-segment.mp4'\n`;
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(Buffer.byteLength(body)) });
        res.end(body);
        return;
      }
      res.writeHead(404).end('not found');
    });

    await new Promise<void>((r) => trapServer.listen(0, '127.0.0.1', r));
    payloadUrl = `http://127.0.0.1:${(trapServer.address() as AddressInfo).port}`;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-ffmpeg-sec-'));
    const prevAllowedRoot = process.env.VIDDOCK_ALLOWED_ROOT;
    process.env.VIDDOCK_ALLOWED_ROOT = tmpRoot;

    try {
      for (const [taskId, route] of [
        ['disguised_hls', '/disguised-hls.mp4'],
        ['disguised_concat', '/disguised-concat.mp4'],
      ] as const) {
        const outDir = path.join(tmpRoot, taskId);
        fs.mkdirSync(outDir, { recursive: true });
        const job = new DownloadJob(
          {
            taskId,
            title: taskId,
            fileName: taskId,
            container: 'auto',
            subtitles: [],
            subtitleMode: 'none',
            headers: {},
            outputDir: outDir,
            tracks: [{ type: 'direct', url: `${payloadUrl}${route}` }],
            options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
          },
          {
            workRoot: tmpRoot,
            ffmpeg,
            ffprobe,
            onUpdate: () => {},
          },
        );

        await job.run();
        expect(job.state).toBe('failed');
        expect(job.info.errorCode).toBe('BAD_MEDIA');
        expect(exfilHits).toEqual([]);
      }

      // Also verify a purely local concat playlist referencing a real local media file is rejected by the post-probe allowlist.
      const realMp4 = path.join(tmpRoot, 'tiny.mp4');
      const gen = await runFfmpeg(
        ffmpeg,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:duration=1',
          '-c:a',
          'aac',
          '-y',
          realMp4,
        ],
        new AbortController().signal,
      );
      expect(gen.code).toBe(0);
      const localConcat = path.join(tmpRoot, 'local-concat.mp4');
      fs.writeFileSync(localConcat, `ffconcat version 1.0\nfile 'tiny.mp4'\n`);
      const err = await probe(ffprobe, localConcat).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserFacingError);
      expect((err as UserFacingError).code).toBe('BAD_MEDIA');
      expect(exfilHits).toEqual([]);
    } finally {
      if (prevAllowedRoot === undefined) delete process.env.VIDDOCK_ALLOWED_ROOT;
      else process.env.VIDDOCK_ALLOWED_ROOT = prevAllowedRoot;
      trapServer.closeAllConnections();
      await new Promise<void>((r) => trapServer.close(() => r()));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
