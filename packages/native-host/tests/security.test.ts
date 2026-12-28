import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PathError, redactLocalPaths, resolveOutputDir } from '../src/framing.ts';
import { HttpClient } from '../src/http.ts';
import { describeError, DownloadJob } from '../src/job.ts';
import { assembleStream, planTrack, UserFacingError } from '../src/plans.ts';
import { HostServer } from '../src/server.ts';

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

describe('native-host security: scratch permissions', () => {
  const isPosix = process.platform !== 'win32';

  it.skipIf(!isPosix)('tightens pre-existing work-v2 root to 0o700 on HostServer startup', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-perm-root-'));
    try {
      const workRoot = path.join(tmpHome, 'work-v2');
      fs.mkdirSync(workRoot, { recursive: true, mode: 0o755 });
      fs.chmodSync(workRoot, 0o755);
      expect(fs.statSync(workRoot).mode & 0o777).toBe(0o755);

      const server = new HostServer(new PassThrough(), new PassThrough(), { home: tmpHome });
      expect(fs.statSync(workRoot).mode & 0o777).toBe(0o700);
      await server.close();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it.skipIf(!isPosix)(
    'creates scratch directories with 0o700 and temporary media/assembled/subtitle files with 0o600',
    async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-perm-files-'));
      const server = http.createServer((req, res) => {
        const p = (req.url ?? '/').split('?')[0];
        if (p === '/media.m3u8') {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts\n#EXT-X-ENDLIST\n');
        } else if (p === '/seg0.ts') {
          const payload = Buffer.alloc(188, 0x47);
          res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(payload.length) });
          res.end(payload);
        } else if (p === '/sub.vtt') {
          const vtt = 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n';
          res.writeHead(200, { 'content-type': 'text/vtt', 'content-length': String(Buffer.byteLength(vtt)) });
          res.end(vtt);
        } else {
          res.writeHead(404).end('not found');
        }
      });

      const prevAllowed = process.env.VIDDOCK_ALLOWED_ROOT;
      try {
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

        // 1. Direct HttpClient download + transform + assembleStream
        const workDir = path.join(tmpRoot, 'plan-work');
        fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
        const client = new HttpClient(
          {},
          { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
          { primaryUrl: `${baseUrl}/media.m3u8` },
        );
        const signal = new AbortController().signal;

        const hlsPlan = await planTrack(
          { type: 'hls', url: `${baseUrl}/media.m3u8` },
          { client, workDir, signal, trackIndex: 0 },
        );
        const hlsDir = path.dirname(hlsPlan.streams[0]!.file);
        expect(fs.statSync(hlsDir).mode & 0o777).toBe(0o700);

        const directPlan = await planTrack(
          { type: 'direct', url: `${baseUrl}/seg0.ts` },
          { client, workDir, signal, trackIndex: 1 },
        );
        expect(fs.statSync(path.dirname(directPlan.streams[0]!.file)).mode & 0o777).toBe(0o700);

        const segDest = hlsPlan.streams[0]!.parts[0]!.dest;
        await client.downloadToFile({ url: `${baseUrl}/seg0.ts` }, segDest, signal);
        expect(fs.statSync(segDest).mode & 0o777).toBe(0o600);
        expect(fs.statSync(`${segDest}.meta`).mode & 0o777).toBe(0o600);

        const transformedDest = path.join(hlsDir, 'transformed.seg');
        await client.downloadToFile({ url: `${baseUrl}/seg0.ts` }, transformedDest, signal, {
          transform: (buf) => Buffer.from(buf),
        });
        expect(fs.statSync(transformedDest).mode & 0o777).toBe(0o600);

        await assembleStream(hlsPlan.streams[0]!);
        expect(fs.statSync(hlsPlan.streams[0]!.file).mode & 0o777).toBe(0o600);

        // 2. DownloadJob workDir, subs dir, and .vtt file permissions
        const jobWorkRoot = path.join(tmpRoot, 'work-v2');
        const outDir = path.join(tmpRoot, 'out');
        fs.mkdirSync(outDir, { recursive: true });
        process.env.VIDDOCK_ALLOWED_ROOT = tmpRoot;

        const fakeProbe = path.join(tmpRoot, 'fake-ffprobe.sh');
        fs.writeFileSync(
          fakeProbe,
          '#!/bin/sh\necho \'{"format":{"duration":"2.0","size":"188"},"streams":[{"index":0,"codec_type":"video","codec_name":"h264","duration":"2.0"}]}\'\n',
          { mode: 0o755 },
        );

        let inspectedWorkDirMode: number | undefined;
        let inspectedSubsDirMode: number | undefined;
        let inspectedSubFileMode: number | undefined;

        const job = new DownloadJob(
          {
            taskId: 'perm_job',
            title: 'Perm Job',
            fileName: 'perm_job',
            container: 'mp4',
            subtitles: [{ url: `${baseUrl}/sub.vtt`, language: 'en', label: 'English' }],
            subtitleMode: 'embed',
            headers: {},
            outputDir: outDir,
            tracks: [{ type: 'hls', url: `${baseUrl}/media.m3u8` }],
            options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
          },
          {
            workRoot: jobWorkRoot,
            ffmpeg: process.execPath,
            ffprobe: fakeProbe,
            runFfmpeg: async () => {
              const taskWorkDir = path.join(jobWorkRoot, 'perm_job');
              const subsDir = path.join(taskWorkDir, 'subs');
              const subFile = path.join(subsDir, '0.vtt');
              inspectedWorkDirMode = fs.statSync(taskWorkDir).mode & 0o777;
              inspectedSubsDirMode = fs.statSync(subsDir).mode & 0o777;
              inspectedSubFileMode = fs.statSync(subFile).mode & 0o777;
              return {
                code: 1,
                stdout: '',
                stderr: `Error muxing ${path.join(taskWorkDir, 'output.mp4')} for ${os.homedir()}/Downloads/out.mp4`,
              };
            },
            onUpdate: () => {},
          },
        );

        await job.run();
        expect(inspectedWorkDirMode).toBe(0o700);
        expect(inspectedSubsDirMode).toBe(0o700);
        expect(inspectedSubFileMode).toBe(0o600);
        expect(job.state).toBe('failed');
        expect(job.info.errorCode).toBe('FFMPEG_FAILED');
        expect(job.info.error).toContain('<work>');
        expect(job.info.error).toContain('<home>');
        expect(job.info.error).not.toContain(jobWorkRoot);
        expect(job.info.error).not.toContain(os.homedir());
      } finally {
        if (prevAllowed === undefined) delete process.env.VIDDOCK_ALLOWED_ROOT;
        else process.env.VIDDOCK_ALLOWED_ROOT = prevAllowed;
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );
});

describe('native-host security: error path redaction', () => {
  it('redacts workRoot, os.homedir(), symlinked realpaths, and OS user prefixes while preserving URLs', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-redact-'));
    try {
      const realWork = path.join(tmpRoot, 'real-work');
      fs.mkdirSync(realWork, { recursive: true });
      const linkWork = path.join(tmpRoot, 'link-work');
      if (process.platform !== 'win32') {
        fs.symlinkSync(realWork, linkWork);
      }

      const workRoot = process.platform !== 'win32' ? linkWork : realWork;
      const realResolved = fs.realpathSync(workRoot);
      const home = os.homedir();

      const raw = [
        `work=${path.join(workRoot, 't0', 'seg.ts')}`,
        `real=${path.join(realResolved, 't0', 'out.mp4')}`,
        `home=${path.join(home, 'Downloads', 'video.mp4')}`,
        'mac=/Users/alice/Movies/clip.mp4',
        'macPrivate=/private/Users/alice/Movies/clip.mp4',
        'linux=/home/bob/Videos/clip.mp4',
        'win=C:\\Users\\carol\\Downloads\\clip.mp4',
        'winFwd=C:/Users/carol/Downloads/clip.mp4',
        'url=https://example.com/home/watch/123',
      ].join(' ');

      const redacted = redactLocalPaths(raw, { workRoot });
      expect(redacted).not.toContain(workRoot);
      expect(redacted).not.toContain(realResolved);
      expect(redacted).not.toContain(home);
      expect(redacted).not.toContain('alice');
      expect(redacted).not.toContain('bob');
      expect(redacted).not.toContain('carol');
      expect(redacted).toContain('work=<work>');
      expect(redacted).toContain('real=<work>');
      expect(redacted).toContain('home=<home>');
      expect(redacted).toContain('mac=<home>/Movies/clip.mp4');
      expect(redacted).toContain('macPrivate=<home>/Movies/clip.mp4');
      expect(redacted).toContain('linux=<home>/Videos/clip.mp4');
      expect(redacted).toContain('win=<home>\\Downloads\\clip.mp4');
      expect(redacted).toContain('winFwd=<home>/Downloads/clip.mp4');
      expect(redacted).toContain('url=https://example.com/home/watch/123');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('redacts local paths in PathError thrown by resolveOutputDir while preserving PATH_ERROR', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-patherr-'));
    const prevAllowed = process.env.VIDDOCK_ALLOWED_ROOT;
    const prevHome = process.env.VIDDOCK_HOME;
    try {
      // Create a regular file inside the allowed root and try to create a subdirectory under it
      // so mkdirSync fails with EEXIST/ENOTDIR containing the local path.
      const blocker = path.join(tmpRoot, 'not-a-dir');
      fs.writeFileSync(blocker, 'x');
      process.env.VIDDOCK_ALLOWED_ROOT = tmpRoot;
      process.env.VIDDOCK_HOME = tmpRoot;

      let caught: unknown;
      try {
        resolveOutputDir(path.join(blocker, 'child'));
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(PathError);
      expect((caught as PathError).code).toBe('PATH_ERROR');
      const msg = (caught as PathError).message;
      expect(msg).toContain('<work>');
      expect(msg).not.toContain(tmpRoot);
      expect(msg).not.toContain(os.homedir());
    } finally {
      if (prevAllowed === undefined) delete process.env.VIDDOCK_ALLOWED_ROOT;
      else process.env.VIDDOCK_ALLOWED_ROOT = prevAllowed;
      if (prevHome === undefined) delete process.env.VIDDOCK_HOME;
      else process.env.VIDDOCK_HOME = prevHome;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('redacts paths in describeError while preserving error codes', () => {
    const workRoot = path.join(os.tmpdir(), 'viddock-desc-work');
    const ufe = describeError(
      new UserFacingError(`FFmpeg failed on ${path.join(workRoot, 'output.mp4')}`, 'FFMPEG_FAILED'),
      workRoot,
    );
    expect(ufe.code).toBe('FFMPEG_FAILED');
    expect(ufe.message).toContain('<work>');
    expect(ufe.message).not.toContain(workRoot);

    const fallback = describeError(new Error(`ENOENT: open '${os.homedir()}/secret/file.ts'`), workRoot);
    expect(fallback.code).toBe('ERROR');
    expect(fallback.message).toContain('<home>');
    expect(fallback.message).not.toContain(os.homedir());
  });
});
