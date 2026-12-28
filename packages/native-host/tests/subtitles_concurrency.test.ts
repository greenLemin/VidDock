import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NativeDownloadRequest, NativeSubtitle } from '@viddock/shared';
import { DownloadJob } from '../src/job.ts';
import type { JobContext } from '../src/job.ts';
import { AbortedError, HttpClient } from '../src/http.ts';
import type { MuxSubtitle } from '../src/mux.ts';

type FetchSubtitlesFn = (client: HttpClient, signal: AbortSignal) => Promise<MuxSubtitle[]>;

function invokeFetchSubtitles(job: DownloadJob, client: HttpClient, signal: AbortSignal): Promise<MuxSubtitle[]> {
  return (job as unknown as { fetchSubtitles: FetchSubtitlesFn }).fetchSubtitles(client, signal);
}

function makeJob(
  tmpDir: string,
  subtitles: NativeSubtitle[],
  segmentConcurrency: number,
  subtitleMode: NativeDownloadRequest['subtitleMode'] = 'embed',
): { job: DownloadJob; client: HttpClient } {
  const req: NativeDownloadRequest = {
    taskId: `sub_test_${Math.random().toString(36).slice(2, 8)}`,
    title: 'Subtitle Concurrency Test',
    fileName: 'sub_test',
    container: 'mp4',
    subtitles,
    subtitleMode,
    headers: {},
    outputDir: tmpDir,
    tracks: [{ type: 'direct', url: subtitles[0]?.url ?? 'http://127.0.0.1/video.mp4' }],
    options: {
      maxRetries: 0,
      retryBaseMs: 10,
      segmentConcurrency,
    },
  };
  const ctx: JobContext = {
    workRoot: tmpDir,
    onUpdate: () => {},
  };
  const job = new DownloadJob(req, ctx);
  fs.mkdirSync(job.workDir, { recursive: true });
  const client = new HttpClient(req.headers, req.options, { primaryUrl: req.tracks[0]?.url });
  return { job, client };
}

function buildVttPlaylist(trackId: string, segCount: number): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:0'];
  for (let i = 0; i < segCount; i++) {
    lines.push('#EXTINF:4.0,', `/tracks/${trackId}/seg_${i}.vtt`);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

function buildVttSegment(trackId: string, segIdx: number): string {
  const startSec = segIdx * 4;
  const endSec = startSec + 3;
  const fmt = (s: number) => `00:00:${String(s).padStart(2, '0')}.000`;
  return `WEBVTT\n\n${fmt(startSec)} --> ${fmt(endSec)}\nTrack ${trackId} cue ${segIdx}\n`;
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('packages/native-host: parallel subtitle fetches', () => {
  it('benchmarks multi-track HLS VTT downloads and stays within segmentConcurrency', async () => {
    const delayMs = 35;
    const trackCount = 3;
    const segCount = 4;
    let inFlight = 0;
    let peakInFlight = 0;
    let totalRequests = 0;

    const srv = await startServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0] ?? '/';
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      totalRequests++;

      const done = () => {
        inFlight--;
      };
      res.on('close', done);

      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        const plMatch = /^\/tracks\/([^/]+)\/playlist\.m3u8$/.exec(p);
        if (plMatch) {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(buildVttPlaylist(plMatch[1]!, segCount));
          return;
        }
        const segMatch = /^\/tracks\/([^/]+)\/seg_(\d+)\.vtt$/.exec(p);
        if (segMatch) {
          res.writeHead(200, { 'content-type': 'text/vtt' });
          res.end(buildVttSegment(segMatch[1]!, Number(segMatch[2]!)));
          return;
        }
        res.writeHead(404).end('not found');
      }, delayMs);
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-sub-bench-'));
    try {
      const subtitles: NativeSubtitle[] = Array.from({ length: trackCount }, (_, i) => ({
        url: `${srv.url}/tracks/t${i}/playlist.m3u8`,
        language: `l${i}`,
        label: `Lang ${i}`,
      }));

      // Baseline: segmentConcurrency = 1 (sequential)
      inFlight = 0;
      peakInFlight = 0;
      totalRequests = 0;
      const seq = makeJob(tmpDir, subtitles, 1);
      const seqStart = performance.now();
      const seqSubs = await invokeFetchSubtitles(seq.job, seq.client, new AbortController().signal);
      const seqDurationMs = performance.now() - seqStart;
      const seqPeak = peakInFlight;
      const seqOutputs = seqSubs.map((s) => fs.readFileSync(s.file, 'utf8'));

      expect(seqSubs).toHaveLength(trackCount);
      expect(seqPeak).toBe(1);
      expect(totalRequests).toBe(trackCount * (1 + segCount));

      // Concurrent: segmentConcurrency = 4
      const targetConc = 4;
      inFlight = 0;
      peakInFlight = 0;
      totalRequests = 0;
      const par = makeJob(tmpDir, subtitles, targetConc);
      const parStart = performance.now();
      const parSubs = await invokeFetchSubtitles(par.job, par.client, new AbortController().signal);
      const parDurationMs = performance.now() - parStart;
      const parPeak = peakInFlight;
      const parOutputs = parSubs.map((s) => fs.readFileSync(s.file, 'utf8'));

      expect(parSubs).toHaveLength(trackCount);
      expect(totalRequests).toBe(trackCount * (1 + segCount));
      // Peak concurrent requests must respect the shared pool bound and actually run in parallel
      expect(parPeak).toBeLessThanOrEqual(targetConc);
      expect(parPeak).toBeGreaterThan(1);
      // Concurrent run must be significantly faster than sequential baseline (fails if sequential)
      expect(parDurationMs).toBeLessThan(seqDurationMs * 0.55);
      // Byte-for-byte identical output
      expect(parOutputs).toEqual(seqOutputs);
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('produces byte-for-byte identical merged VTT and preserves track order when responses arrive out of order', async () => {
    const segCount = 5;
    // Reverse delays: earlier tracks & earlier segments finish MUCH later than later ones
    const srv = await startServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0] ?? '/';
      let delay = 5;
      if (p === '/tracks/en/playlist.m3u8') delay = 60;
      else if (p === '/tracks/fr/playlist.m3u8') delay = 10;
      else if (p === '/direct.srt') delay = 5;
      else if (p === '/direct.vtt') delay = 30;
      else {
        const segMatch = /^\/tracks\/([^/]+)\/seg_(\d+)\.vtt$/.exec(p);
        if (segMatch) {
          const idx = Number(segMatch[2]!);
          delay = (segCount - idx) * 20;
        }
      }

      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        const plMatch = /^\/tracks\/([^/]+)\/playlist\.m3u8$/.exec(p);
        if (plMatch) {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(buildVttPlaylist(plMatch[1]!, segCount));
          return;
        }
        const segMatch = /^\/tracks\/([^/]+)\/seg_(\d+)\.vtt$/.exec(p);
        if (segMatch) {
          res.writeHead(200, { 'content-type': 'text/vtt' });
          res.end(buildVttSegment(segMatch[1]!, Number(segMatch[2]!)));
          return;
        }
        if (p === '/direct.srt') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('1\n00:00:01,000 --> 00:00:02,500\nDirect SRT cue\n');
          return;
        }
        if (p === '/direct.vtt') {
          res.writeHead(200, { 'content-type': 'text/vtt' });
          res.end('\uFEFFWEBVTT\n\n00:00:01.000 --> 00:00:02.000\nDirect VTT cue\n');
          return;
        }
        res.writeHead(404).end('not found');
      }, delay);
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-sub-order-'));
    try {
      const subtitles: NativeSubtitle[] = [
        { url: `${srv.url}/tracks/en/playlist.m3u8`, language: 'en', label: 'English' },
        { url: `${srv.url}/direct.vtt`, language: 'de', label: 'German' },
        { url: `${srv.url}/tracks/fr/playlist.m3u8`, language: 'fr', label: 'French' },
        { url: `${srv.url}/direct.srt`, language: 'es', label: 'Spanish' },
      ];

      const seq = makeJob(tmpDir, subtitles, 1);
      const seqSubs = await invokeFetchSubtitles(seq.job, seq.client, new AbortController().signal);
      const seqContents = seqSubs.map((s) => fs.readFileSync(s.file, 'utf8'));

      const par = makeJob(tmpDir, subtitles, 6);
      const parSubs = await invokeFetchSubtitles(par.job, par.client, new AbortController().signal);
      const parContents = parSubs.map((s) => fs.readFileSync(s.file, 'utf8'));

      // Preserve exact input order and ${index}.vtt filenames
      expect(parSubs.map((s) => ({ language: s.language, label: s.label, base: path.basename(s.file) }))).toEqual([
        { language: 'en', label: 'English', base: '0.vtt' },
        { language: 'de', label: 'German', base: '1.vtt' },
        { language: 'fr', label: 'French', base: '2.vtt' },
        { language: 'es', label: 'Spanish', base: '3.vtt' },
      ]);
      // Byte-for-byte identical contents to sequential execution
      expect(parContents).toEqual(seqContents);
      // Verify SRT -> VTT normalization and BOM stripping preserved
      expect(parContents[1]).toBe('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nDirect VTT cue\n');
      expect(parContents[3]).toBe('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\nDirect SRT cue\n');
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts sibling segments on a failing track, isolates healthy tracks, and preserves warning order', async () => {
    const requestedUrls: string[] = [];
    let siblingAborted = false;

    const srv = await startServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0] ?? '/';
      requestedUrls.push(p);

      // Track 0: fails slower (after 80ms) to verify warning ordering vs Track 2 (fails fast at 5ms)
      if (p === '/tracks/fail-slow/playlist.m3u8') {
        setTimeout(() => {
          if (!res.destroyed) res.writeHead(404).end('missing');
        }, 80);
        return;
      }

      // Track 1: healthy HLS track
      if (p === '/tracks/good/playlist.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end(buildVttPlaylist('good', 2));
        return;
      }
      const goodSeg = /^\/tracks\/good\/seg_(\d+)\.vtt$/.exec(p);
      if (goodSeg) {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { 'content-type': 'text/vtt' });
            res.end(buildVttSegment('good', Number(goodSeg[1]!)));
          }
        }, 25);
        return;
      }

      // Track 2: HLS playlist where seg_0 fails fast with 404, seg_1 hangs until aborted, seg_2..5 queued
      if (p === '/tracks/fail-seg/playlist.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end(buildVttPlaylist('fail-seg', 6));
        return;
      }
      if (p === '/tracks/fail-seg/seg_0.vtt') {
        setTimeout(() => {
          if (!res.destroyed) res.writeHead(404).end('segment missing');
        }, 15);
        return;
      }
      if (p === '/tracks/fail-seg/seg_1.vtt') {
        req.on('close', () => {
          if (!res.writableEnded) siblingAborted = true;
        });
        // Never finishes on its own — must be aborted by sibling failure
        setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'content-type': 'text/vtt' });
            res.end(buildVttSegment('fail-seg', 1));
          }
        }, 10_000);
        return;
      }
      if (p.startsWith('/tracks/fail-seg/seg_')) {
        setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'content-type': 'text/vtt' });
            res.end(buildVttSegment('fail-seg', 2));
          }
        }, 50);
        return;
      }

      // Track 3: healthy direct VTT
      if (p === '/ok.vtt') {
        res.writeHead(200, { 'content-type': 'text/vtt' });
        res.end('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nOK\n');
        return;
      }

      res.writeHead(404).end('not found');
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-sub-fault-'));
    try {
      const subtitles: NativeSubtitle[] = [
        { url: `${srv.url}/tracks/fail-slow/playlist.m3u8`, language: 'fr', label: 'French' },
        { url: `${srv.url}/tracks/good/playlist.m3u8`, language: 'en', label: 'English' },
        { url: `${srv.url}/tracks/fail-seg/playlist.m3u8` }, // No label/language -> falls back to 1-based index 3
        { url: `${srv.url}/ok.vtt`, language: 'de', label: 'German' },
      ];

      const { job, client } = makeJob(tmpDir, subtitles, 3);
      const start = performance.now();
      const subs = await invokeFetchSubtitles(job, client, new AbortController().signal);
      const elapsed = performance.now() - start;

      // Completed quickly without waiting for the 10s hanging sibling segment
      expect(elapsed).toBeLessThan(2000);
      expect(siblingAborted).toBe(true);
      // Queued segments beyond initial concurrency should not all have been started
      expect(requestedUrls).not.toContain('/tracks/fail-seg/seg_5.vtt');

      // Healthy tracks preserved in exact input order with their original indices
      expect(subs.map((s) => ({ language: s.language, label: s.label, base: path.basename(s.file) }))).toEqual([
        { language: 'en', label: 'English', base: '1.vtt' },
        { language: 'de', label: 'German', base: '3.vtt' },
      ]);

      // Warnings preserved in deterministic track order (Track 0 before Track 2)
      expect(job.info.warnings).toEqual([
        'Subtitle "French" could not be downloaded',
        'Subtitle "3" could not be downloaded',
      ]);
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts all active subtitle requests immediately on outer AbortSignal without emitting warnings', async () => {
    let activeRequests = 0;
    let abortedRequests = 0;

    const srv = await startServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0] ?? '/';
      if (p.endsWith('/playlist.m3u8')) {
        const trackId = p.split('/')[2]!;
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
        res.end(buildVttPlaylist(trackId, 4));
        return;
      }

      activeRequests++;
      req.on('close', () => {
        activeRequests--;
        if (!res.writableEnded) abortedRequests++;
      });
      // Slow segment that would take 10s if not aborted
      setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/vtt' });
          res.end(buildVttSegment('slow', 0));
        }
      }, 10_000);
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-sub-abort-'));
    try {
      const subtitles: NativeSubtitle[] = [
        { url: `${srv.url}/tracks/a/playlist.m3u8`, language: 'en', label: 'English' },
        { url: `${srv.url}/tracks/b/playlist.m3u8`, language: 'es', label: 'Spanish' },
      ];

      const { job, client } = makeJob(tmpDir, subtitles, 3);
      const outer = new AbortController();

      const start = performance.now();
      const promise = invokeFetchSubtitles(job, client, outer.signal);

      // Wait until requests are actively in flight, then abort
      const deadline = Date.now() + 2000;
      while (activeRequests < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(activeRequests).toBeGreaterThanOrEqual(2);

      outer.abort('cancel');
      await expect(promise).rejects.toBeInstanceOf(AbortedError);
      const elapsed = performance.now() - start;

      expect(elapsed).toBeLessThan(2000);
      // Give the local HTTP server a tick to observe socket close
      await new Promise((r) => setTimeout(r, 30));
      expect(abortedRequests).toBeGreaterThanOrEqual(2);
      // No false track warnings on outer abort
      expect(job.info.warnings).toBeUndefined();
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('clamps segmentConcurrency <= 0 to 1 without deadlocking', async () => {
    let inFlight = 0;
    let peak = 0;

    const srv = await startServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0] ?? '/';
      inFlight++;
      peak = Math.max(peak, inFlight);
      res.on('close', () => {
        inFlight--;
      });
      setTimeout(() => {
        if (p === '/tracks/en/playlist.m3u8') {
          res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
          res.end(buildVttPlaylist('en', 2));
        } else {
          res.writeHead(200, { 'content-type': 'text/vtt' });
          res.end(buildVttSegment('en', 0));
        }
      }, 10);
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-sub-clamp-'));
    try {
      const subtitles: NativeSubtitle[] = [{ url: `${srv.url}/tracks/en/playlist.m3u8`, language: 'en' }];
      const { job, client } = makeJob(tmpDir, subtitles, 0);
      const subs = await invokeFetchSubtitles(job, client, new AbortController().signal);
      expect(subs).toHaveLength(1);
      expect(peak).toBe(1);
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
