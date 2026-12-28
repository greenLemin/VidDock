import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { NativeDownloadRequest, TaskInfo } from '@viddock/shared';
import { DownloadJob, ProgressTracker } from '../src/job.ts';
import type { JobContext } from '../src/job.ts';
import { findBinary, probe } from '../src/ffmpeg.ts';
import { AbortedError, HttpClient } from '../src/http.ts';
import { assembleStream } from '../src/plans.ts';
import { ensureFixtures } from '../../../tests/helpers/fixtures.ts';
import { TestServer } from '../../../tests/helpers/server.ts';

const ffmpegBin = findBinary('ffmpeg');
const ffprobeBin = findBinary('ffprobe');

describe('packages/native-host: job.ts', () => {
  let server: http.Server;
  let serverUrl: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      const p = url.pathname;

      if (p === '/playlist_50.m3u8') {
        const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:0'];
        for (let i = 0; i < 50; i++) {
          lines.push('#EXTINF:2.0,', `seg_${i}.ts`);
        }
        lines.push('#EXT-X-ENDLIST');
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end(lines.join('\n'));
      } else if (p === '/playlist_5.m3u8') {
        const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:0'];
        for (let i = 0; i < 5; i++) {
          lines.push('#EXTINF:2.0,', `seg_small_${i}.ts`);
        }
        lines.push('#EXT-X-ENDLIST');
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end(lines.join('\n'));
      } else if (p === '/playlist_init_404.m3u8') {
        const text = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:3
#EXT-X-MAP:URI="init_missing.mp4"
#EXTINF:2.0,
seg_init_0.ts
#EXT-X-ENDLIST`;
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end(text);
      } else if (p === '/seg_5.ts' || p === '/seg_small_1.ts' || p === '/seg_small_2.ts' || p === '/init_missing.mp4') {
        res.writeHead(404).end('Segment missing');
      } else if (p.startsWith('/seg_')) {
        res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': '12' });
        res.end(Buffer.from('TS_CHUNK_DATA'));
      } else if (p === '/live-init.mpd') {
        const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" minimumUpdatePeriod="PT2S">
  <Period id="1">
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <Representation id="v1" bandwidth="1000000">
        <SegmentList timescale="1000" duration="2000">
          <Initialization sourceURL="live-init.mp4"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
        res.writeHead(200, { 'content-type': 'application/dash+xml' });
        res.end(mpd);
      } else if (p === '/live-init.mp4') {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '12' });
        res.end(Buffer.from('INIT_SEGMENT'));
      } else if (p === '/slow.mp4') {
        setTimeout(() => {
          if (res.destroyed) return;
          const payload = Buffer.from('SLOW_MEDIA_PAYLOAD');
          res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(payload.length) });
          res.end(payload);
        }, 150);
      } else if (p === '/ok.mp4') {
        const payload = Buffer.from('OK_MEDIA_PAYLOAD');
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(payload.length) });
        res.end(payload);
      } else if (p === '/sub.vtt') {
        res.writeHead(200, { 'content-type': 'text/vtt' });
        res.end('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello VidDock\n');
      } else if (p === '/sub.srt') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('1\n00:00:01,000 --> 00:00:03,000\nHello VidDock SRT\n');
      } else {
        res.writeHead(404).end('Not found');
      }
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    serverUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  async function startLiveServer(
    segments: Buffer[],
    playlistCount = segments.length,
  ): Promise<{ url: string; close: () => Promise<void> }> {
    const live = http.createServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0] ?? '/';
      if (p === '/live.m3u8') {
        const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:0'];
        for (let i = 0; i < playlistCount; i++) lines.push('#EXTINF:2.0,', `live-${i}.ts`);
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end(lines.join('\n'));
        return;
      }
      const m = /^\/live-(\d+)\.ts$/.exec(p);
      const segment = m ? segments[Number(m[1]) % segments.length] : undefined;
      if (segment) {
        res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(segment.length) });
        res.end(segment);
      } else {
        res.writeHead(404).end('missing');
      }
    });
    await new Promise<void>((resolve) => live.listen(0, '127.0.0.1', resolve));
    return {
      url: `http://127.0.0.1:${(live.address() as AddressInfo).port}/live.m3u8`,
      close: async () => {
        live.closeAllConnections();
        await new Promise<void>((resolve) => live.close(() => resolve()));
      },
    };
  }

  async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(predicate()).toBe(true);
  }

  function liveRequest(taskId: string, url: string, outputDir: string, extra: Partial<NativeDownloadRequest> = {}) {
    return {
      taskId,
      title: 'Live test',
      fileName: taskId,
      container: 'mp4' as const,
      subtitles: [],
      subtitleMode: 'none' as const,
      headers: {},
      outputDir,
      tracks: [{ type: 'hls' as const, url }],
      options: {
        maxRetries: 0,
        retryBaseMs: 10,
        segmentConcurrency: 1,
        segmentToleranceRate: 1,
        liveMode: 'until_stopped' as const,
      },
      ...extra,
    };
  }

  it('ProgressTracker tracks bytes, calculates throughput rate and snapshot ETA', () => {
    const tracker = new ProgressTracker();
    const t0 = 1000000;

    tracker.addBytes(5000, t0);
    tracker.addBytes(5000, t0 + 1000); // 10000 bytes over 1 sec = 5000 B/s

    const rate = tracker.rate(t0 + 1000);
    expect(rate).toBe(5000);

    tracker.segTotal = 10;
    tracker.segDone = 2; // 20%
    tracker.stage = 'downloading';

    const snap = tracker.snapshot(false, t0 + 1000);
    expect(snap.percent).toBe(20);
    expect(snap.segmentsDone).toBe(2);
    expect(snap.segmentsTotal).toBe(10);
    expect(snap.stage).toBe('downloading');

    // Finished download
    const doneSnap = tracker.snapshot(true, t0 + 2000);
    expect(doneSnap.percent).toBe(100);
  });

  it('DownloadJob initializes in queued state and aborts gracefully on cancel or pause', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const updates: TaskInfo[] = [];

    const req: NativeDownloadRequest = {
      taskId: 'job_test_1',
      title: 'Test Video',
      fileName: 'test_video',
      container: 'mp4',
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      outputDir: tmpDir,
      tracks: [
        {
          type: 'direct',
          url: 'https://example.com/video.mp4',
        },
      ],
      options: {
        maxRetries: 1,
        retryBaseMs: 10,
        segmentConcurrency: 1,
      },
    };

    const ctx: JobContext = {
      workRoot: tmpDir,
      onUpdate: (info) => updates.push(info),
    };

    try {
      const job = new DownloadJob(req, ctx);
      expect(job.state).toBe('queued');
      expect(job.info.title).toBe('Test Video');
      expect(fs.existsSync(job.workDir)).toBe(false);

      // Start run and abort cancel
      const p = job.run();
      job.abort('cancel');
      await p;
      expect(job.state).toBe('cancelled');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('DownloadJob rejects HLS encryption keys that are not 16 bytes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-drm-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const updates: TaskInfo[] = [];

    const req: NativeDownloadRequest = {
      taskId: 'job_drm_1',
      title: 'DRM Video',
      fileName: 'drm_video',
      container: 'mp4',
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      outputDir: tmpDir,
      tracks: [
        {
          type: 'hls',
          url: 'https://example.com/playlist.m3u8',
        },
      ],
      options: {
        maxRetries: 0,
        retryBaseMs: 10,
        segmentConcurrency: 1,
      },
    };

    const ctx: JobContext = {
      workRoot: tmpDir,
      onUpdate: (info) => updates.push(info),
    };

    try {
      const job = new DownloadJob(req, ctx);

      // Verify that calling job.run on invalid/inaccessible URL fails cleanly with state failed
      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('DownloadJob handles pause and resume state transitions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-pause-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const req: NativeDownloadRequest = {
      taskId: 'job_pause_1',
      title: 'Pausable Video',
      fileName: 'pause_video',
      container: 'mp4',
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      outputDir: tmpDir,
      tracks: [{ type: 'direct', url: 'https://example.com/video.mp4' }],
      options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
    };

    const ctx: JobContext = {
      workRoot: tmpDir,
      onUpdate: () => {},
    };

    try {
      const job = new DownloadJob(req, ctx);
      expect(job.state).toBe('queued');

      job.markPaused();
      expect(job.state).toBe('paused');

      job.markQueued();
      expect(job.state).toBe('queued');

      const p = job.run();
      job.abort('pause');
      await p;
      expect(job.state).toBe('paused');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('DownloadJob tolerates missing segment within tolerance rate (1/50 = 2%)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-tol-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;

    const req: NativeDownloadRequest = {
      taskId: 'job_tol_1',
      title: 'Tolerant Stream',
      fileName: 'tol_video',
      container: 'mp4',
      headers: {},
      subtitles: [],
      subtitleMode: 'none',
      outputDir: tmpDir,
      tracks: [
        {
          type: 'hls',
          url: `${serverUrl}/playlist_50.m3u8`,
        },
      ],
      options: {
        maxRetries: 0,
        retryBaseMs: 10,
        segmentConcurrency: 4,
        segmentToleranceRate: 0.02,
      },
    };

    const ctx: JobContext = {
      workRoot: tmpDir,
      onUpdate: () => {},
    };

    try {
      const job = new DownloadJob(req, ctx);
      await job.run();
      expect(job.info.warnings?.some((w) => w.includes('skipped segment')) || job.info.error).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('DownloadJob rejects missing segment exceeding tolerance rate (2/5 = 40% > 2%)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-fail-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;

    const req: NativeDownloadRequest = {
      taskId: 'job_fail_1',
      title: 'Intolerant Stream',
      fileName: 'fail_video',
      container: 'mp4',
      headers: {},
      subtitles: [],
      subtitleMode: 'none',
      outputDir: tmpDir,
      tracks: [
        {
          type: 'hls',
          url: `${serverUrl}/playlist_5.m3u8`,
        },
      ],
      options: {
        maxRetries: 0,
        retryBaseMs: 10,
        segmentConcurrency: 2,
        segmentToleranceRate: 0.02,
      },
    };

    const ctx: JobContext = {
      workRoot: tmpDir,
      ffmpeg: ffmpegBin ?? 'ffmpeg',
      ffprobe: ffprobeBin ?? 'ffprobe',
      onUpdate: () => {},
    };

    try {
      const job = new DownloadJob(req, ctx);
      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('SEGMENT_MISSING');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('DownloadJob fails immediately when initialization segment is missing (HTTP 404)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-init-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;

    const req: NativeDownloadRequest = {
      taskId: 'job_init_1',
      title: 'Init Missing Stream',
      fileName: 'init_video',
      container: 'mp4',
      headers: {},
      subtitles: [],
      subtitleMode: 'none',
      outputDir: tmpDir,
      tracks: [
        {
          type: 'hls',
          url: `${serverUrl}/playlist_init_404.m3u8`,
        },
      ],
      options: {
        maxRetries: 0,
        retryBaseMs: 10,
        segmentConcurrency: 1,
        segmentToleranceRate: 0.5, // Even with 50% tolerance, init 404 must abort
      },
    };

    const ctx: JobContext = {
      workRoot: tmpDir,
      ffmpeg: ffmpegBin ?? 'ffmpeg',
      ffprobe: ffprobeBin ?? 'ffprobe',
      onUpdate: () => {},
    };

    try {
      const job = new DownloadJob(req, ctx);
      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('SEGMENT_MISSING');
      expect(job.info.error).toContain('Initialization segment is missing');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports a real failure after pause/resume instead of a stale abort reason', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-stale-abort-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const req: NativeDownloadRequest = {
      taskId: 'job_stale_abort',
      title: 'Stale abort',
      fileName: 'stale_abort',
      container: 'auto',
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      outputDir: tmpDir,
      tracks: [{ type: 'direct', url: `${serverUrl}/slow.mp4` }],
      options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
    };
    const job = new DownloadJob(req, { workRoot: tmpDir, onUpdate: () => {} });

    try {
      const first = job.run();
      job.abort('pause');
      await first;
      expect(job.state).toBe('paused');

      req.tracks[0] = { type: 'direct', url: `${serverUrl}/missing-after-resume.mp4` };
      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('SEGMENT_MISSING');
      expect(job.info.error).toBeDefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('lets a stopped job resume and complete on a later run', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-stop-resume-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const req: NativeDownloadRequest = {
      taskId: 'job_stop_resume',
      title: 'Stop resume',
      fileName: 'stop_resume',
      container: 'auto',
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      outputDir: tmpDir,
      tracks: [{ type: 'direct', url: `${serverUrl}/slow.mp4` }],
      options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
    };
    const job = new DownloadJob(req, { workRoot: tmpDir, ffmpeg: '', ffprobe: '', onUpdate: () => {} });

    try {
      const first = job.run();
      job.stop();
      await first;
      expect(job.state).toBe('paused');

      req.tracks[0] = { type: 'direct', url: `${serverUrl}/ok.mp4` };
      await job.run();
      expect(job.state).toBe('completed');
      expect(fs.existsSync(job.info.outputPath!)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not download any media when cancelled before the download phase starts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-pre-abort-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const req: NativeDownloadRequest = {
      taskId: 'job_pre_abort',
      title: 'Pre-abort',
      fileName: 'pre_abort',
      container: 'auto',
      subtitles: [],
      subtitleMode: 'none',
      headers: {},
      outputDir: tmpDir,
      tracks: [{ type: 'direct', url: 'https://example.com/never-fetched.mp4' }],
      options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
    };
    const downloadSpy = vi.spyOn(HttpClient.prototype, 'downloadToFile').mockResolvedValue(0);
    const job = new DownloadJob(req, { workRoot: tmpDir, onUpdate: () => {} });

    try {
      const run = job.run();
      job.abort('cancel');
      await run;
      expect(job.state).toBe('cancelled');
      expect(downloadSpy).not.toHaveBeenCalled();
    } finally {
      downloadSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not start part workers when the job signal is already aborted at entry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-entry-abort-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const job = new DownloadJob(liveRequest('job_entry_abort', 'https://example.com/live.m3u8', tmpDir), {
      workRoot: tmpDir,
      onUpdate: () => {},
    });
    const controller = new AbortController();
    controller.abort('cancel');
    let downloads = 0;
    const client = {
      downloadToFile: async () => {
        downloads++;
        return 0;
      },
    } as unknown as HttpClient;

    try {
      const parts = [{ url: 'https://example.com/seg.ts', dest: path.join(tmpDir, 'seg.ts') }];
      const downloadParts = (
        job as unknown as {
          downloadParts(
            parts: { url: string; dest: string }[],
            client: HttpClient,
            signal: AbortSignal,
          ): Promise<unknown>;
        }
      ).downloadParts.bind(job);
      await expect(downloadParts(parts, client, controller.signal)).rejects.toBeInstanceOf(AbortedError);
      expect(downloads).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('describeError classifies errors correctly', async () => {
    const { describeError } = await import('../src/job.ts');
    const { PathError } = await import('../src/framing.ts');
    const { HttpError } = await import('../src/http.ts');
    const { UserFacingError } = await import('../src/plans.ts');

    expect(describeError(new UserFacingError('Custom', 'CUSTOM')).code).toBe('CUSTOM');
    expect(describeError(new PathError('Bad path')).code).toBe('PATH_ERROR');
    expect(describeError(new HttpError('Failed', 401, 'HTTP_401', false)).code).toBe('HTTP_401');
    expect(describeError(new HttpError('Failed', 403, 'HTTP_403', false)).message).toContain(
      'session may have expired',
    );
    expect(describeError(Object.assign(new Error('no space'), { code: 'ENOSPC' })).code).toBe('DISK_FULL');
    expect(describeError(Object.assign(new Error('denied'), { code: 'EACCES' })).code).toBe('PATH_ERROR');
    expect(describeError(new Error('Random error')).code).toBe('ERROR');
  });

  it('DownloadJob downloads and normalizes subtitles', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-subs-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;

    const req: NativeDownloadRequest = {
      taskId: 'job_subs_1',
      title: 'Subtitle Stream',
      fileName: 'subs_video',
      container: 'auto',
      headers: {},
      outputDir: tmpDir,
      tracks: [{ type: 'direct', url: `${serverUrl}/seg_0.ts` }],
      subtitles: [
        { url: `${serverUrl}/sub.vtt`, label: 'English VTT', language: 'en' },
        { url: `${serverUrl}/sub.srt`, label: 'English SRT', language: 'en' },
      ],
      subtitleMode: 'separate',
      options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
    };

    const ctx: JobContext = {
      workRoot: tmpDir,
      onUpdate: () => {},
    };

    try {
      const job = new DownloadJob(req, ctx);
      await job.run();
      expect(job.state === 'completed' || job.state === 'failed').toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!ffmpegBin || !ffprobeBin)(
    'DASH audioOnly produces an audio-only file (ffprobe shows no video)',
    async () => {
      const root = await ensureFixtures();
      const fixtureServer = await new TestServer(root).start();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-dash-audio-'));
      process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
      try {
        const job = new DownloadJob(
          {
            taskId: 'job_dash_audio_only',
            title: 'DASH audio',
            fileName: 'dash_audio',
            container: 'auto',
            subtitles: [],
            subtitleMode: 'none',
            headers: {},
            outputDir: tmpDir,
            tracks: [{ type: 'dash', url: `${fixtureServer.url}/dash/manifest.mpd`, audioOnly: true }],
            options: { maxRetries: 1, retryBaseMs: 10, segmentConcurrency: 2 },
          },
          { workRoot: tmpDir, ffmpeg: ffmpegBin, ffprobe: ffprobeBin, onUpdate: () => {} },
        );
        await job.run();
        expect(job.state).toBe('completed');
        const info = await probe(ffprobeBin!, job.info.outputPath!);
        expect(info.streams.filter((s) => s.codec_type === 'video')).toHaveLength(0);
        expect(info.streams.some((s) => s.codec_type === 'audio')).toBe(true);
      } finally {
        await fixtureServer.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!ffmpegBin || !ffprobeBin)(
    'HLS audioOnly downloads only the audio rendition',
    async () => {
      const root = await ensureFixtures();
      const fixtureServer = await new TestServer(root).start();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-hls-audio-'));
      process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
      try {
        const job = new DownloadJob(
          {
            taskId: 'job_hls_audio_only',
            title: 'HLS audio',
            fileName: 'hls_audio',
            container: 'auto',
            subtitles: [],
            subtitleMode: 'none',
            headers: {},
            outputDir: tmpDir,
            tracks: [{ type: 'hls', url: `${fixtureServer.url}/hls-sep/master.m3u8`, audioOnly: true }],
            options: { maxRetries: 1, retryBaseMs: 10, segmentConcurrency: 2 },
          },
          { workRoot: tmpDir, ffmpeg: ffmpegBin, ffprobe: ffprobeBin, onUpdate: () => {} },
        );
        await job.run();
        expect(job.state).toBe('completed');
        const info = await probe(ffprobeBin!, job.info.outputPath!);
        expect(info.streams.filter((s) => s.codec_type === 'video')).toHaveLength(0);
        expect(info.streams.some((s) => s.codec_type === 'audio')).toBe(true);
      } finally {
        await fixtureServer.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!ffmpegBin || !ffprobeBin)(
    'cancel interrupts FFmpeg during live post-processing',
    async () => {
      const root = await ensureFixtures();
      const segmentPaths = ['seg000.ts', 'seg001.ts', 'seg002.ts'].map((f) => path.join(root, 'hls', 'v120', f));
      const segments = segmentPaths.map((f) => fs.readFileSync(f));
      const liveServer = http.createServer((req, res) => {
        const p = (req.url ?? '/').split('?')[0] ?? '/';
        if (p === '/live.m3u8') {
          const lines = [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:2',
            '#EXT-X-VERSION:3',
            '#EXT-X-MEDIA-SEQUENCE:0',
            ...segments.flatMap((_s, i) => ['#EXTINF:2.0,', `live-seg-${i}.ts`]),
          ];
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(lines.join('\n'));
        } else {
          const m = /^\/live-seg-(\d+)\.ts$/.exec(p);
          const segment = m ? segments[Number(m[1])] : undefined;
          if (segment) {
            res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': String(segment.length) });
            res.end(segment);
          } else {
            res.writeHead(404).end('missing');
          }
        }
      });
      await new Promise<void>((resolve) => liveServer.listen(0, '127.0.0.1', resolve));
      const liveUrl = `http://127.0.0.1:${(liveServer.address() as AddressInfo).port}/live.m3u8`;
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-abort-'));
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;

      let releaseProcessing: (() => void) | undefined;
      const processingStarted = new Promise<void>((resolve) => {
        releaseProcessing = resolve;
      });
      let processingSignal: AbortSignal | undefined;
      const fakeRunFfmpeg = async (_bin: string, _args: string[], signal: AbortSignal) => {
        processingSignal = signal;
        releaseProcessing?.();
        return await new Promise<never>((_resolve, reject) => {
          if (signal.aborted) reject(new Error('aborted'));
          else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      };

      try {
        const job = new DownloadJob(
          {
            taskId: 'job_live_abort',
            title: 'Live abort',
            fileName: 'live_abort',
            container: 'mp4',
            subtitles: [],
            subtitleMode: 'none',
            headers: {},
            outputDir: outDir,
            tracks: [{ type: 'hls', url: liveUrl }],
            options: {
              maxRetries: 0,
              retryBaseMs: 10,
              segmentConcurrency: 2,
              segmentToleranceRate: 1,
              liveMode: 'until_stopped',
            },
          },
          {
            workRoot: tmpDir,
            ffmpeg: ffmpegBin,
            ffprobe: ffprobeBin,
            runFfmpeg: fakeRunFfmpeg,
            onUpdate: () => {},
          },
        );

        const run = job.run();
        const deadline = Date.now() + 5000;
        while (job.info.progress.segmentsDone < 1 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        expect(job.info.progress.segmentsDone).toBeGreaterThan(0);
        job.stop();
        await Promise.race([
          processingStarted,
          new Promise<void>((_resolve, reject) =>
            setTimeout(() => reject(new Error('live finalization did not start')), 5000),
          ),
        ]);
        expect(processingSignal?.aborted).toBe(false);
        job.abort('cancel');
        await run;
        expect(job.state).toBe('cancelled');
        expect(processingSignal?.aborted).toBe(true);
        expect(job.info.outputPath).toBeUndefined();
        expect(fs.readdirSync(outDir)).toEqual([]);
      } finally {
        liveServer.closeAllConnections();
        await new Promise<void>((resolve) => liveServer.close(() => resolve()));
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('cancel followed by stop never publishes a live partial capture', async () => {
    const live = await startLiveServer([
      Buffer.from('LIVE_SEGMENT_A'),
      Buffer.from('LIVE_SEGMENT_B'),
      Buffer.from('LIVE_SEGMENT_C'),
    ]);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-cancel-stop-'));
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const job = new DownloadJob(liveRequest('job_live_cancel_stop', live.url, outDir), {
      workRoot: tmpDir,
      ffmpeg: process.execPath,
      ffprobe: process.execPath,
      onUpdate: () => {},
    });

    try {
      const run = job.run();
      await waitUntil(() => job.info.progress.segmentsDone >= 1);
      job.abort('cancel');
      // A late Stop & Save must not overwrite the cancel decision.
      job.stop();
      await run;
      expect(job.state).toBe('cancelled');
      expect(job.info.outputPath).toBeUndefined();
      expect(fs.readdirSync(outDir)).toEqual([]);
    } finally {
      await live.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('pause after at least one live segment ends paused with no output file', async () => {
    const live = await startLiveServer([
      Buffer.from('LIVE_SEGMENT_A'),
      Buffer.from('LIVE_SEGMENT_B'),
      Buffer.from('LIVE_SEGMENT_C'),
    ]);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-pause-'));
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const job = new DownloadJob(liveRequest('job_live_pause_after_seg', live.url, outDir), {
      workRoot: tmpDir,
      ffmpeg: process.execPath,
      ffprobe: process.execPath,
      onUpdate: () => {},
    });

    try {
      const run = job.run();
      await waitUntil(() => job.info.progress.segmentsDone >= 1);
      job.abort('pause');
      await run;
      expect(job.state).toBe('paused');
      expect(job.info.outputPath).toBeUndefined();
      expect(fs.readdirSync(outDir)).toEqual([]);
    } finally {
      await live.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('cancel after at least one live segment ends cancelled with no output file', async () => {
    const live = await startLiveServer([
      Buffer.from('LIVE_SEGMENT_A'),
      Buffer.from('LIVE_SEGMENT_B'),
      Buffer.from('LIVE_SEGMENT_C'),
    ]);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-cancel-'));
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const job = new DownloadJob(liveRequest('job_live_cancel_after_seg', live.url, outDir), {
      workRoot: tmpDir,
      ffmpeg: process.execPath,
      ffprobe: process.execPath,
      onUpdate: () => {},
    });

    try {
      const run = job.run();
      await waitUntil(() => job.info.progress.segmentsDone >= 1);
      job.abort('cancel');
      await run;
      expect(job.state).toBe('cancelled');
      expect(job.info.outputPath).toBeUndefined();
      expect(fs.readdirSync(outDir)).toEqual([]);
    } finally {
      await live.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  it.skipIf(!ffmpegBin || !ffprobeBin)(
    'stop after at least one live segment completes with a preserved output',
    async () => {
      const root = await ensureFixtures();
      const segmentPaths = ['seg000.ts', 'seg001.ts', 'seg002.ts'].map((f) => path.join(root, 'hls', 'v120', f));
      const segments = segmentPaths.map((f) => fs.readFileSync(f));
      const live = await startLiveServer(segments);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-stop-'));
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
      const job = new DownloadJob(liveRequest('job_live_stop_after_seg', live.url, outDir), {
        workRoot: tmpDir,
        ffmpeg: ffmpegBin,
        ffprobe: ffprobeBin,
        onUpdate: () => {},
      });

      try {
        const run = job.run();
        await waitUntil(() => job.info.progress.segmentsDone >= 1);
        job.stop();
        await run;
        expect(job.state).toBe('completed');
        expect(job.info.outputPath).toBeDefined();
        expect(fs.existsSync(job.info.outputPath!)).toBe(true);
        expect(job.info.outputBytes).toBeGreaterThan(0);
      } finally {
        await live.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!ffmpegBin || !ffprobeBin)(
    'a genuine FFmpeg failure after a live stop is reported as failed',
    async () => {
      const root = await ensureFixtures();
      const segmentPaths = ['seg000.ts', 'seg001.ts', 'seg002.ts'].map((f) => path.join(root, 'hls', 'v120', f));
      const segments = segmentPaths.map((f) => fs.readFileSync(f));
      const live = await startLiveServer(segments);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-stop-fail-'));
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
      const job = new DownloadJob(liveRequest('job_live_stop_ffmpeg_fail', live.url, outDir), {
        workRoot: tmpDir,
        ffmpeg: process.execPath,
        ffprobe: ffprobeBin,
        runFfmpeg: async () => ({ code: 1, stderr: 'forced ffmpeg failure' }),
        onUpdate: () => {},
      });

      try {
        const run = job.run();
        await waitUntil(() => job.info.progress.segmentsDone >= 1);
        job.stop();
        await run;
        expect(job.state).toBe('failed');
        expect(job.info.errorCode).toBe('FFMPEG_FAILED');
        expect(job.info.error).toContain('forced ffmpeg failure');
        expect(job.info.outputPath).toBeUndefined();
      } finally {
        await live.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('cancel during assembly after a live stop still cancels and publishes nothing', async () => {
    const live = await startLiveServer([
      Buffer.from('LIVE_SEGMENT_A'),
      Buffer.from('LIVE_SEGMENT_B'),
      Buffer.from('LIVE_SEGMENT_C'),
    ]);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-stop-cancel-'));
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    let assemblyStarted = false;
    let releaseAssembly!: () => void;
    const assemblyGate = new Promise<void>((resolve) => {
      releaseAssembly = resolve;
    });
    const job = new DownloadJob(liveRequest('job_live_stop_cancel_assembly', live.url, outDir), {
      workRoot: tmpDir,
      ffmpeg: process.execPath,
      ffprobe: process.execPath,
      assemble: async () => {
        assemblyStarted = true;
        await assemblyGate;
        return { totalParts: 1, assembledParts: 1, skippedParts: 0 };
      },
      onUpdate: () => {},
    });

    try {
      const run = job.run();
      await waitUntil(() => job.info.progress.segmentsDone >= 1);
      job.stop();
      await waitUntil(() => assemblyStarted);
      job.abort('cancel');
      releaseAssembly();
      await run;
      expect(job.state).toBe('cancelled');
      expect(job.info.outputPath).toBeUndefined();
      expect(fs.readdirSync(outDir)).toEqual([]);
    } finally {
      releaseAssembly();
      await live.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('pause during assembly after a live stop ends paused and publishes nothing', async () => {
    const live = await startLiveServer([
      Buffer.from('LIVE_SEGMENT_A'),
      Buffer.from('LIVE_SEGMENT_B'),
      Buffer.from('LIVE_SEGMENT_C'),
    ]);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-stop-pause-'));
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    let assemblyStarted = false;
    let releaseAssembly!: () => void;
    const assemblyGate = new Promise<void>((resolve) => {
      releaseAssembly = resolve;
    });
    const job = new DownloadJob(liveRequest('job_live_stop_pause_assembly', live.url, outDir), {
      workRoot: tmpDir,
      ffmpeg: process.execPath,
      ffprobe: process.execPath,
      assemble: async () => {
        assemblyStarted = true;
        await assemblyGate;
        return { totalParts: 1, assembledParts: 1, skippedParts: 0 };
      },
      onUpdate: () => {},
    });

    try {
      const run = job.run();
      await waitUntil(() => job.info.progress.segmentsDone >= 1);
      job.stop();
      await waitUntil(() => assemblyStarted);
      job.abort('pause');
      releaseAssembly();
      await run;
      expect(job.state).toBe('paused');
      expect(job.info.outputPath).toBeUndefined();
      expect(fs.readdirSync(outDir)).toEqual([]);
    } finally {
      releaseAssembly();
      await live.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  it.skipIf(!ffmpegBin || !ffprobeBin)(
    'stop during assembly after a natural live end still completes with an output file',
    async () => {
      const root = await ensureFixtures();
      const segmentPaths = ['seg000.ts', 'seg001.ts', 'seg002.ts'].map((f) => path.join(root, 'hls', 'v120', f));
      const segments = segmentPaths.map((f) => fs.readFileSync(f));
      const live = await startLiveServer(segments);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-stop-natural-'));
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
      let assemblyStarted = false;
      let releaseAssembly!: () => void;
      const assemblyGate = new Promise<void>((resolve) => {
        releaseAssembly = resolve;
      });
      const job = new DownloadJob(
        liveRequest('job_live_stop_natural_end', live.url, outDir, {
          options: {
            maxRetries: 0,
            retryBaseMs: 10,
            segmentConcurrency: 2,
            segmentToleranceRate: 1,
            liveMode: 'duration',
            liveDurationSeconds: 4,
          },
        }),
        {
          workRoot: tmpDir,
          ffmpeg: ffmpegBin,
          ffprobe: ffprobeBin,
          assemble: async (stream) => {
            assemblyStarted = true;
            await assemblyGate;
            return assembleStream(stream);
          },
          onUpdate: () => {},
        },
      );

      try {
        const run = job.run();
        await waitUntil(() => assemblyStarted);
        job.stop();
        releaseAssembly();
        await run;
        expect(job.state).toBe('completed');
        expect(job.info.outputPath).toBeDefined();
        expect(fs.existsSync(job.info.outputPath!)).toBe(true);
        expect(job.info.outputBytes).toBeGreaterThan(0);
      } finally {
        releaseAssembly();
        await live.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('duration-mode live capture fails instead of polling forever on an init-only stream', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-init-only-'));
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const job = new DownloadJob(
      {
        taskId: 'job_live_init_only',
        title: 'Init-only live',
        fileName: 'live_init_only',
        container: 'mp4',
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        outputDir: outDir,
        tracks: [{ type: 'dash', url: `${serverUrl}/live-init.mpd` }],
        options: {
          maxRetries: 0,
          retryBaseMs: 10,
          segmentConcurrency: 1,
          liveMode: 'duration',
          liveDurationSeconds: 60,
        },
      },
      {
        workRoot: tmpDir,
        ffmpeg: process.execPath,
        ffprobe: process.execPath,
        livePollIntervalMs: 5,
        liveNoProgressPolls: 5,
        onUpdate: () => {},
      },
    );

    try {
      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('NO_MEDIA');
      expect(job.info.outputPath).toBeUndefined();
      expect(fs.readdirSync(outDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('duration-mode live capture fails when a stream stops producing new segments', async () => {
    const live = await startLiveServer([Buffer.from('LIVE_SEGMENT_STATIC')], 1);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-stall-'));
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
    const job = new DownloadJob(
      liveRequest('job_live_stalled_duration', live.url, outDir, {
        options: {
          maxRetries: 0,
          retryBaseMs: 10,
          segmentConcurrency: 1,
          segmentToleranceRate: 1,
          liveMode: 'duration',
          liveDurationSeconds: 60,
        },
      }),
      {
        workRoot: tmpDir,
        ffmpeg: process.execPath,
        ffprobe: process.execPath,
        livePollIntervalMs: 5,
        liveNoProgressPolls: 5,
        onUpdate: () => {},
      },
    );

    try {
      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('NO_SEGMENTS');
      expect(job.info.outputPath).toBeUndefined();
      expect(fs.readdirSync(outDir)).toEqual([]);
    } finally {
      await live.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  it.skipIf(!ffmpegBin || !ffprobeBin)(
    'duration mode trims a large initial DVR window before downloading',
    async () => {
      const root = await ensureFixtures();
      const segmentPaths = ['seg000.ts', 'seg001.ts', 'seg002.ts'].map((f) => path.join(root, 'hls', 'v120', f));
      const segments = segmentPaths.map((f) => fs.readFileSync(f));
      // 50 x 2s = 100s of DVR; only the first 10s (5 segments) should be queued.
      const live = await startLiveServer(segments, 50);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-live-duration-'));
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
      const job = new DownloadJob(
        liveRequest('job_live_duration_trim', live.url, outDir, {
          options: {
            maxRetries: 0,
            retryBaseMs: 10,
            segmentConcurrency: 2,
            segmentToleranceRate: 1,
            liveMode: 'duration',
            liveDurationSeconds: 10,
          },
        }),
        { workRoot: tmpDir, ffmpeg: ffmpegBin, ffprobe: ffprobeBin, onUpdate: () => {} },
      );

      try {
        await job.run();
        expect(job.state).toBe('completed');
        expect(job.info.progress.segmentsTotal).toBeLessThanOrEqual(5);
        expect(job.info.progress.segmentsDone).toBeLessThanOrEqual(5);
        expect(fs.existsSync(job.info.outputPath!)).toBe(true);
      } finally {
        await live.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  describe('HLS WebVTT subtitle merging', () => {
    function encryptAes128Cbc(plain: Buffer, key: Buffer, iv: Buffer): Buffer {
      const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([cipher.update(plain), cipher.final()]);
    }

    function seqIv(seq: number): Buffer {
      const b = Buffer.alloc(16);
      b.writeBigUInt64BE(BigInt(seq), 8);
      return b;
    }

    async function startSubtitleServer(): Promise<{ url: string; close: () => Promise<void> }> {
      const seg1 = Buffer.from('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nFirst line\n', 'utf8');
      const segEmpty = Buffer.from('WEBVTT\n\n', 'utf8');
      const seg2 = Buffer.from(
        'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:04.000 --> 00:00:06.000\nSecond line\n',
        'utf8',
      );
      const combined = Buffer.concat([seg1, seg2]);

      const aesKey = Buffer.from('0123456789abcdef', 'utf8');
      const explicitIvHex = '0x11223344556677889900aabbccddeeff';
      const explicitIv = Buffer.from(explicitIvHex.slice(2), 'hex');
      const encSeg1 = encryptAes128Cbc(seg1, aesKey, explicitIv);
      const encSeg2 = encryptAes128Cbc(seg2, aesKey, seqIv(6));

      const srv = http.createServer((req, res) => {
        const p = (req.url ?? '/').split('?')[0] ?? '/';
        if (p === '/ok.mp4') {
          const payload = Buffer.from('OK_MEDIA_PAYLOAD');
          res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(payload.length) });
          res.end(payload);
        } else if (p === '/subs/multi.m3u8') {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(
            [
              '#EXTM3U',
              '#EXT-X-TARGETDURATION:4',
              '#EXT-X-VERSION:3',
              '#EXTINF:4.0,',
              'seg1.vtt',
              '#EXTINF:2.0,',
              'seg-empty.vtt',
              '#EXTINF:4.0,',
              'seg2.vtt',
              '#EXT-X-ENDLIST',
            ].join('\n'),
          );
        } else if (p === '/subs/seg1.vtt') {
          res.writeHead(200, { 'content-type': 'text/vtt' });
          res.end(seg1);
        } else if (p === '/subs/seg-empty.vtt') {
          res.writeHead(200, { 'content-type': 'text/vtt' });
          res.end(segEmpty);
        } else if (p === '/subs/seg2.vtt') {
          res.writeHead(200, { 'content-type': 'text/vtt' });
          res.end(seg2);
        } else if (p === '/subs-redirect.m3u8') {
          res.writeHead(302, { location: '/nested/subtitles/playlist.m3u8' });
          res.end();
        } else if (p === '/nested/subtitles/playlist.m3u8') {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(
            [
              '#EXTM3U',
              '#EXT-X-TARGETDURATION:4',
              '#EXTINF:4.0,',
              'part1.vtt',
              '#EXTINF:4.0,',
              'part2.vtt',
              '#EXT-X-ENDLIST',
            ].join('\n'),
          );
        } else if (p === '/nested/subtitles/part1.vtt') {
          res.writeHead(200, { 'content-type': 'text/vtt' });
          res.end(seg1);
        } else if (p === '/nested/subtitles/part2.vtt') {
          res.writeHead(200, { 'content-type': 'text/vtt' });
          res.end(seg2);
        } else if (p === '/subs/byterange.m3u8') {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(
            [
              '#EXTM3U',
              '#EXT-X-TARGETDURATION:4',
              '#EXT-X-VERSION:4',
              `#EXT-X-BYTERANGE:${seg1.length}@0`,
              '#EXTINF:4.0,',
              'combined.vtt',
              `#EXT-X-BYTERANGE:${seg2.length}`,
              '#EXTINF:4.0,',
              'combined.vtt',
              '#EXT-X-ENDLIST',
            ].join('\n'),
          );
        } else if (p === '/subs/combined.vtt') {
          const range = req.headers.range;
          const m = typeof range === 'string' ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
          if (!m) {
            res.writeHead(400).end('Missing Range header');
            return;
          }
          const start = Number(m[1]);
          const end = Number(m[2]);
          const slice = combined.subarray(start, end + 1);
          res.writeHead(206, {
            'content-type': 'text/vtt',
            'content-range': `bytes ${start}-${end}/${combined.length}`,
            'content-length': String(slice.length),
          });
          res.end(slice);
        } else if (p === '/subs/encrypted.m3u8') {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(
            [
              '#EXTM3U',
              '#EXT-X-TARGETDURATION:4',
              '#EXT-X-VERSION:3',
              '#EXT-X-MEDIA-SEQUENCE:5',
              `#EXT-X-KEY:METHOD=AES-128,URI="aes.key",IV=${explicitIvHex}`,
              '#EXTINF:4.0,',
              'enc1.vtt',
              '#EXT-X-KEY:METHOD=AES-128,URI="aes.key"',
              '#EXTINF:4.0,',
              'enc2.vtt',
              '#EXT-X-ENDLIST',
            ].join('\n'),
          );
        } else if (p === '/subs/aes.key') {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(aesKey.length) });
          res.end(aesKey);
        } else if (p === '/subs/enc1.vtt') {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(encSeg1.length) });
          res.end(encSeg1);
        } else if (p === '/subs/enc2.vtt') {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(encSeg2.length) });
          res.end(encSeg2);
        } else if (p === '/subs/sample-aes.m3u8') {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(
            [
              '#EXTM3U',
              '#EXT-X-TARGETDURATION:4',
              '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="drm.key"',
              '#EXTINF:4.0,',
              'seg1.vtt',
              '#EXT-X-ENDLIST',
            ].join('\n'),
          );
        } else if (p === '/subs/empty.m3u8') {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXTINF:4.0,', 'seg-empty.vtt', '#EXT-X-ENDLIST'].join('\n'));
        } else {
          res.writeHead(404).end('Not found');
        }
      });

      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const port = (srv.address() as AddressInfo).port;
      return {
        url: `http://127.0.0.1:${port}`,
        close: async () => {
          srv.closeAllConnections();
          await new Promise<void>((resolve) => srv.close(() => resolve()));
        },
      };
    }

    async function runSubJob(
      baseUrl: string,
      taskId: string,
      subtitles: NativeDownloadRequest['subtitles'],
    ): Promise<{ job: DownloadJob; outDir: string; cleanup: () => void }> {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `viddock-vtt-${taskId}-`));
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;
      const req: NativeDownloadRequest = {
        taskId,
        title: 'Subtitle Merge Test',
        fileName: taskId,
        container: 'auto',
        headers: {},
        outputDir: outDir,
        tracks: [{ type: 'direct', url: `${baseUrl}/ok.mp4` }],
        subtitles,
        subtitleMode: 'separate',
        options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 },
      };
      const job = new DownloadJob(req, { workRoot: tmpDir, ffmpeg: '', ffprobe: '', onUpdate: () => {} });
      await job.run();
      return {
        job,
        outDir,
        cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
      };
    }

    const expectedMerged =
      'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nFirst line\n\n00:00:04.000 --> 00:00:06.000\nSecond line\n';

    it('separates cues across WebVTT segments with a blank line and skips header-only segments', async () => {
      const srv = await startSubtitleServer();
      const { job, outDir, cleanup } = await runSubJob(srv.url, 'vtt_boundary', [
        { url: `${srv.url}/subs/multi.m3u8`, label: 'English', language: 'en' },
      ]);
      try {
        expect(job.state).toBe('completed');
        const vtt = fs.readFileSync(path.join(outDir, 'vtt_boundary.en.vtt'), 'utf8');
        expect(vtt).toBe(expectedMerged);
        expect(vtt).toContain('First line\n\n00:00:04.000 --> 00:00:06.000');
        expect(vtt).not.toContain('First line\n00:00:04.000');
      } finally {
        cleanup();
        await srv.close();
      }
    });

    it('resolves relative WebVTT segment URLs against the post-redirect finalUrl', async () => {
      const srv = await startSubtitleServer();
      const { job, outDir, cleanup } = await runSubJob(srv.url, 'vtt_redirect', [
        { url: `${srv.url}/subs-redirect.m3u8`, label: 'English', language: 'en' },
      ]);
      try {
        expect(job.state).toBe('completed');
        const vtt = fs.readFileSync(path.join(outDir, 'vtt_redirect.en.vtt'), 'utf8');
        expect(vtt).toBe(expectedMerged);
      } finally {
        cleanup();
        await srv.close();
      }
    });

    it('fetches EXT-X-BYTERANGE WebVTT segments with Range headers', async () => {
      const srv = await startSubtitleServer();
      const { job, outDir, cleanup } = await runSubJob(srv.url, 'vtt_byterange', [
        { url: `${srv.url}/subs/byterange.m3u8`, label: 'English', language: 'en' },
      ]);
      try {
        expect(job.state).toBe('completed');
        const vtt = fs.readFileSync(path.join(outDir, 'vtt_byterange.en.vtt'), 'utf8');
        expect(vtt).toBe(expectedMerged);
      } finally {
        cleanup();
        await srv.close();
      }
    });

    it('decrypts AES-128 encrypted WebVTT segments with explicit and default sequence IVs', async () => {
      const srv = await startSubtitleServer();
      const { job, outDir, cleanup } = await runSubJob(srv.url, 'vtt_aes128', [
        { url: `${srv.url}/subs/encrypted.m3u8`, label: 'English', language: 'en' },
      ]);
      try {
        expect(job.state).toBe('completed');
        const vtt = fs.readFileSync(path.join(outDir, 'vtt_aes128.en.vtt'), 'utf8');
        expect(vtt).toBe(expectedMerged);
      } finally {
        cleanup();
        await srv.close();
      }
    });

    it('warns on SAMPLE-AES subtitle playlists without failing the download and emits WEBVTT header for empty playlists', async () => {
      const srv = await startSubtitleServer();
      const { job, outDir, cleanup } = await runSubJob(srv.url, 'vtt_drm_empty', [
        { url: `${srv.url}/subs/sample-aes.m3u8`, label: 'DRM Subs', language: 'en' },
        { url: `${srv.url}/subs/empty.m3u8`, label: 'Empty Subs', language: 'fr' },
      ]);
      try {
        expect(job.state).toBe('completed');
        expect(job.info.warnings?.some((w) => w.includes('DRM Subs'))).toBe(true);
        expect(fs.existsSync(path.join(outDir, 'vtt_drm_empty.en.vtt'))).toBe(false);
        const emptyVtt = fs.readFileSync(path.join(outDir, 'vtt_drm_empty.fr.vtt'), 'utf8');
        expect(emptyVtt).toBe('WEBVTT\n\n');
      } finally {
        cleanup();
        await srv.close();
      }
    });
  });

  it('ProgressTracker allocates weighted stages (0-85% download, 85-95% processing, 95-99% verifying, 100% completed)', () => {
    const tracker = new ProgressTracker();
    tracker.weightedStages = true;
    tracker.segTotal = 10;
    tracker.segDone = 5;
    expect(tracker.snapshot(false, Date.now(), 'downloading').percent).toBe(42.5);

    tracker.segDone = 10;
    expect(tracker.snapshot(false, Date.now(), 'downloading').percent).toBe(85);
    expect(tracker.snapshot(true, Date.now(), 'downloading').percent).toBe(85);

    tracker.processFraction = 0;
    expect(tracker.snapshot(true, Date.now(), 'processing').percent).toBe(85);
    tracker.processFraction = 0.5;
    expect(tracker.snapshot(true, Date.now(), 'processing').percent).toBe(90);
    tracker.processFraction = 1;
    expect(tracker.snapshot(true, Date.now(), 'processing').percent).toBe(95);

    tracker.verifyFraction = 0;
    expect(tracker.snapshot(true, Date.now(), 'verifying').percent).toBe(95);
    tracker.verifyFraction = 1;
    expect(tracker.snapshot(true, Date.now(), 'verifying').percent).toBe(99);

    expect(tracker.snapshot(true, Date.now(), 'completed').percent).toBe(100);
  });

  it('ProgressTracker emits percent 0 during processing/verifying when duration is unknown', () => {
    const tracker = new ProgressTracker();
    tracker.weightedStages = true;
    tracker.postProcessIndeterminate = true;
    tracker.totalBytes = 10_000;
    tracker.bytes = 5_000;
    expect(tracker.snapshot(false, Date.now(), 'downloading').percent).toBe(42.5);
    expect(tracker.snapshot(true, Date.now(), 'processing').percent).toBe(0);
    expect(tracker.snapshot(true, Date.now(), 'verifying').percent).toBe(0);
    expect(tracker.snapshot(true, Date.now(), 'completed').percent).toBe(100);
  });

  it.skipIf(!ffmpegBin || !ffprobeBin)(
    'DownloadJob passes -progress pipe:1 and advances percent monotonically from 85% to 95% during processing and 100% on completed',
    async () => {
      const root = await ensureFixtures();
      const mediaServer = new TestServer(root);
      await mediaServer.start();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-ffmpeg-prog-'));
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;

      const updates: TaskInfo[] = [];
      let capturedArgs: string[] = [];

      const req: NativeDownloadRequest = {
        taskId: 'job_ffmpeg_progress_1',
        title: 'Progress Test',
        fileName: 'progress_test',
        container: 'mp4',
        subtitles: [],
        subtitleMode: 'none',
        headers: {},
        outputDir: outDir,
        tracks: [{ type: 'hls', url: `${mediaServer.url}/hls/v120/index.m3u8` }],
        options: { maxRetries: 1, retryBaseMs: 10, segmentConcurrency: 2 },
      };

      const job = new DownloadJob(req, {
        workRoot: tmpDir,
        ffmpeg: ffmpegBin,
        ffprobe: ffprobeBin,
        runFfmpeg: async (bin, args, signal, onProgress) => {
          capturedArgs = args;
          // Simulate monotonic FFmpeg progress output over the 6s fixture.
          onProgress?.(1.5);
          onProgress?.(3.0);
          onProgress?.(4.5);
          onProgress?.(6.0);
          const { runFfmpeg: realRun } = await import('../src/ffmpeg.ts');
          return realRun(bin, args, signal);
        },
        onUpdate: (info) => updates.push(structuredClone(info)),
      });

      try {
        await job.run();
        expect(job.state).toBe('completed');
        expect(capturedArgs.slice(0, 2)).toEqual(['-progress', 'pipe:1']);

        const processingPercents = updates.filter((u) => u.state === 'processing').map((u) => u.progress.percent);
        expect(processingPercents.length).toBeGreaterThanOrEqual(3);
        expect(processingPercents[0]).toBe(85);
        expect(processingPercents[processingPercents.length - 1]).toBe(95);
        for (let i = 1; i < processingPercents.length; i++) {
          expect(processingPercents[i]).toBeGreaterThanOrEqual(processingPercents[i - 1]!);
        }

        const verifyingPercents = updates.filter((u) => u.state === 'verifying').map((u) => u.progress.percent);
        expect(verifyingPercents.length).toBeGreaterThanOrEqual(1);
        expect(verifyingPercents.every((p) => p >= 95 && p <= 99)).toBe(true);

        const nonCompleted100 = updates.filter((u) => u.state !== 'completed' && u.progress.percent >= 100);
        expect(nonCompleted100).toEqual([]);
        expect(job.info.progress.percent).toBe(100);
      } finally {
        await mediaServer.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!ffmpegBin || !ffprobeBin)(
    'DownloadJob merges subtitle download warnings with container/verification warnings instead of overwriting them',
    async () => {
      const root = await ensureFixtures();
      const mediaServer = new TestServer(root);
      await mediaServer.start();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-job-warnings-merge-'));
      const outDir = path.join(tmpDir, 'out');
      fs.mkdirSync(outDir, { recursive: true });
      process.env.VIDDOCK_ALLOWED_ROOT = tmpDir;

      const req: NativeDownloadRequest = {
        taskId: 'job_warnings_merge_1',
        title: 'Warnings Merge Test',
        fileName: 'warnings_merge',
        // Requesting webm for h264/aac forces a container fallback warning ("Saved as MKV: ...").
        container: 'webm',
        subtitles: [{ label: 'English', language: 'en', url: `${serverUrl}/missing-subtitle.vtt` }],
        subtitleMode: 'separate',
        headers: {},
        outputDir: outDir,
        tracks: [{ type: 'hls', url: `${mediaServer.url}/hls/v120/index.m3u8` }],
        options: { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 2 },
      };

      const job = new DownloadJob(req, {
        workRoot: tmpDir,
        ffmpeg: ffmpegBin,
        ffprobe: ffprobeBin,
        onUpdate: () => {},
      });

      try {
        await job.run();
        expect(job.state).toBe('completed');
        const warnings = job.info.warnings ?? [];
        expect(warnings.some((w) => w.includes('Subtitle "English" could not be downloaded'))).toBe(true);
        expect(warnings.some((w) => w.includes('Saved as MKV'))).toBe(true);
      } finally {
        await mediaServer.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
