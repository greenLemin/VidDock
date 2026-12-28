/**
 * Third-pass hardening regression tests (IMPL-CORE-B, native host).
 *
 * Maps to RECON-B-1 (AES-128 EXT-X-MAP decryption), SEC-D4 (framing fail-closed + compact reply),
 * REL-D5 (reserved output file leak), S1 (replacement workdir ownership guard).
 *
 * Run: npx vitest run packages/native-host/tests/host_hardening_third_pass.test.ts
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { DownloadJob, publishReservedOutput } from '../src/job.ts';
import { planTrack } from '../src/plans.ts';
import { MAX_INCOMING, MessageDecoder, encodeMessage } from '../src/framing.ts';
import { TaskManager } from '../src/manager.ts';
import { HostServer } from '../src/server.ts';
import { HttpClient } from '../src/http.ts';
import * as ffmpegModule from '../src/ffmpeg.ts';

// Keepalive memoization must be observable without touching real child processes.
vi.mock('../src/ffmpeg.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ffmpeg.ts')>();
  return { ...actual, findBinary: vi.fn(actual.findBinary), binaryVersion: vi.fn(actual.binaryVersion) };
});

const ROOT = path.join(os.tmpdir(), `viddock-third-pass-${process.pid}-${Date.now()}`);
fs.mkdirSync(ROOT, { recursive: true });

function tempDir(prefix: string): string {
  const dir = path.join(ROOT, `${prefix}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function decodeFrames(buffer: Buffer): unknown[] {
  const frames: unknown[] = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const length = buffer.readUInt32LE(offset);
    const body = buffer.subarray(offset + 4, offset + 4 + length);
    if (body.length !== length) break;
    frames.push(JSON.parse(body.toString('utf8')));
    offset += 4 + length;
  }
  return frames;
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

/* ------------------------------------------------------------------------------------------------
 * Fixture: a real fragmented MP4 produced by ffmpeg, split into init + fragments and encrypted with
 * AES-128-CBC exactly like an HLS `EXT-X-MAP` + `EXT-X-KEY` stream.
 * ---------------------------------------------------------------------------------------------- */

interface Box {
  type: string;
  bytes: Buffer;
}
function splitTopLevelBoxes(buf: Buffer): Box[] {
  const boxes: Box[] = [];
  let offset = 0;
  while (offset + 8 <= buf.length) {
    let size = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    let header = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(offset + 8));
      header = 16;
    }
    if (size < header || offset + size > buf.length) throw new Error(`bad box ${type} at ${offset} size ${size}`);
    boxes.push({ type, bytes: buf.subarray(offset, offset + size) });
    offset += size;
  }
  return boxes;
}

const KEY = crypto.randomBytes(16);
function encrypt(plain: Buffer, iv: Buffer): Buffer {
  const c = crypto.createCipheriv('aes-128-cbc', KEY, iv);
  return Buffer.concat([c.update(plain), c.final()]);
}

interface EncryptedHlsFixture {
  dir: string;
  playlistPath: string;
  playlistText: string;
  plainFmp4: Buffer;
  iv: Buffer;
}

const ffmpegBin = ffmpegModule.findBinary('ffmpeg');
const ffprobeBin = ffmpegModule.findBinary('ffprobe');

function createEncryptedFmp4Fixture(ffmpegPath: string): EncryptedHlsFixture {
  const dir = tempDir('aes-map');
  const fragPath = path.join(dir, 'frag.mp4');
  execFileSync(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=160x120:rate=10',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof',
      '-f',
      'mp4',
      fragPath,
    ],
    { stdio: 'pipe' },
  );
  const plainFmp4 = fs.readFileSync(fragPath);
  const boxes = splitTopLevelBoxes(plainFmp4);

  const firstMoof = boxes.findIndex((b) => b.type === 'moof');
  if (firstMoof <= 0) throw new Error('fixture has no fragmented moof boxes');
  const initPlain = Buffer.concat(boxes.slice(0, firstMoof).map((b) => b.bytes));
  const segmentsPlain: Buffer[] = [];
  let current: Buffer[] = [];
  for (const box of boxes.slice(firstMoof)) {
    if (box.type === 'moof' && current.length > 0) {
      segmentsPlain.push(Buffer.concat(current));
      current = [];
    }
    current.push(box.bytes);
  }
  if (current.length > 0) segmentsPlain.push(Buffer.concat(current));

  // RFC 8216 §4.3.2.4: an encrypted Media Initialization Section requires an explicit IV.
  const iv = crypto.randomBytes(16);
  fs.writeFileSync(path.join(dir, 'init.mp4'), encrypt(initPlain, iv));
  fs.writeFileSync(path.join(dir, 'key.bin'), KEY);
  segmentsPlain.forEach((plain, index) => fs.writeFileSync(path.join(dir, `seg${index}.m4s`), encrypt(plain, iv)));

  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:0',
    `#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${iv.toString('hex')}`,
    '#EXT-X-MAP:URI="init.mp4"',
    ...segmentsPlain.map((_p, index) => `#EXTINF:${(2 / segmentsPlain.length).toFixed(4)},\nseg${index}.m4s`),
    '#EXT-X-ENDLIST',
    '',
  ];
  const playlistText = lines.join('\n');
  const playlistPath = path.join(dir, 'index.m3u8');
  fs.writeFileSync(playlistPath, playlistText);
  return { dir, playlistPath, playlistText, plainFmp4, iv };
}

describe('RECON-B-1: AES-128 HLS EXT-X-MAP decryption', () => {
  const sampleIv = crypto.randomBytes(16);
  const samplePlaylistText = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:0',
    `#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${sampleIv.toString('hex')}`,
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:1.0000,',
    'seg0.m4s',
    '#EXTINF:1.0000,',
    'seg1.m4s',
    '#EXT-X-ENDLIST',
    '',
  ].join('\n');

  it('planner attaches the active key/sequence context to the EXT-X-MAP init part', async () => {
    const base = 'https://cdn.example.com/vod/index.m3u8';
    const client = {
      getText: async () => ({ text: samplePlaylistText, finalUrl: base }),
    } as unknown as HttpClient;
    const plan = await planTrack(
      { type: 'hls', url: base },
      {
        client,
        workDir: tempDir('plan'),
        signal: new AbortController().signal,
        trackIndex: 0,
      },
    );
    const parts = plan.streams[0]!.parts;
    expect(parts[0]!.isInit).toBe(true);
    // Before the fix this was undefined, so job.ts downloaded the init map as ciphertext.
    expect(parts[0]!.key?.url).toBe('https://cdn.example.com/vod/key.bin');
    expect(parts[0]!.key?.seq).toBe(0);
    // Explicit EXT-X-KEY IV is honored byte-for-byte (not the sequence-number default IV).
    expect(parts[0]!.key?.iv?.equals(sampleIv)).toBe(true);
    expect(parts.slice(1).every((part) => part.key?.url === 'https://cdn.example.com/vod/key.bin')).toBe(true);
  });

  it('rejects an AES-128 encrypted EXT-X-MAP whose key omits the required IV attribute', async () => {
    const base = 'https://cdn.example.com/vod/index.m3u8';
    const playlistText = samplePlaylistText.replace(/,IV=0x[0-9a-f]+/i, '');
    const client = {
      getText: async () => ({ text: playlistText, finalUrl: base }),
    } as unknown as HttpClient;
    await expect(
      planTrack(
        { type: 'hls', url: base },
        {
          client,
          workDir: tempDir('plan-no-iv'),
          signal: new AbortController().signal,
          trackIndex: 0,
        },
      ),
    ).rejects.toMatchObject({ code: 'BAD_PLAYLIST' });
  });

  it('does not decrypt an EXT-X-MAP declared before the first EXT-X-KEY (unencrypted init)', async () => {
    const base = 'https://cdn.example.com/vod/map-before-key.m3u8';
    const iv = '000102030405060708090a0b0c0d0e0f';
    const playlistText = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${iv}
#EXTINF:2,
seg0.m4s
#EXT-X-ENDLIST
`;
    const client = {
      getText: async () => ({ text: playlistText, finalUrl: base }),
    } as unknown as HttpClient;
    const plan = await planTrack(
      { type: 'hls', url: base },
      {
        client,
        workDir: tempDir('plan-map-before-key'),
        signal: new AbortController().signal,
        trackIndex: 0,
      },
    );
    const parts = plan.streams[0]!.parts;
    // The MAP appears before any key, so the init section is plaintext; decrypting it would corrupt
    // the output. The following media segment still carries the key.
    expect(parts[0]!.isInit).toBe(true);
    expect(parts[0]!.key).toBeUndefined();
    expect(parts[1]!.key?.url).toBe('https://cdn.example.com/vod/key.bin');
  });

  it('rotates decryption context when a live-style playlist changes key and EXT-X-MAP mid-stream', async () => {
    const base = 'https://cdn.example.com/vod/rotating.m3u8';
    const ivA = '000102030405060708090a0b0c0d0e0f';
    const ivB = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
    const playlist = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-KEY:METHOD=AES-128,URI="key-a.bin",IV=0x${ivA}
#EXT-X-MAP:URI="init-a.mp4"
#EXTINF:1,
seg-a0.m4s
#EXT-X-KEY:METHOD=AES-128,URI="key-b.bin",IV=0x${ivB}
#EXT-X-MAP:URI="init-b.mp4"
#EXTINF:1,
seg-b0.m4s
#EXT-X-ENDLIST
`;
    const client = {
      getText: async () => ({ text: playlist, finalUrl: base }),
    } as unknown as HttpClient;
    const plan = await planTrack(
      { type: 'hls', url: base },
      { client, workDir: tempDir('plan-rotate'), signal: new AbortController().signal, trackIndex: 0 },
    );
    const parts = plan.streams[0]!.parts;
    // init A (key A, seq 0), segment A0, init B (key B, seq 1), segment B0.
    expect(parts.map((part) => part.isInit === true)).toEqual([true, false, true, false]);
    expect(parts[0]!.key?.url).toBe('https://cdn.example.com/vod/key-a.bin');
    expect(parts[0]!.key?.iv?.toString('hex')).toBe(ivA);
    expect(parts[2]!.key?.url).toBe('https://cdn.example.com/vod/key-b.bin');
    expect(parts[2]!.key?.iv?.toString('hex')).toBe(ivB);
    expect(parts[2]!.key?.seq).toBe(1);
    expect(plan.streams[0]!.lastMapKey).toContain('init-b.mp4');
  });

  it.skipIf(!ffmpegBin || !ffprobeBin)(
    'DownloadJob downloads, decrypts and assembles a byte-identical valid fMP4 (real ffprobe/ffmpeg)',
    async () => {
      const fixture = createEncryptedFmp4Fixture(ffmpegBin!);
      const server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        const file = path.join(fixture.dir, pathname.replace(/^\//, ''));
        if (!fs.existsSync(file)) {
          res.writeHead(404).end();
          return;
        }
        const body = fs.readFileSync(file);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
        res.end(body);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

      const outDir = tempDir('out');
      const workRoot = tempDir('work');
      const previousAllowed = process.env.VIDDOCK_ALLOWED_ROOT;
      process.env.VIDDOCK_ALLOWED_ROOT = outDir;

      const updates: string[] = [];
      const job = new DownloadJob(
        {
          taskId: 'aes_map_job',
          runId: 'run_a',
          title: 'AES map fixture',
          fileName: 'aes map fixture',
          outputDir: outDir,
          container: 'auto',
          tracks: [{ type: 'hls', url: `${origin}/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: { segmentConcurrency: 1, maxRetries: 0, retryBaseMs: 0, segmentToleranceRate: 0 },
          expectedDurationSec: 2,
          layout: 'multi-track',
        },
        {
          workRoot,
          ffmpeg: ffmpegBin!,
          ffprobe: ffprobeBin!,
          // Only the final remux is stubbed: the assembled stream is already a valid fMP4.
          runFfmpeg: async (_bin, args) => {
            const inputIndex = args.indexOf('-i');
            fs.copyFileSync(args[inputIndex + 1]!, args[args.length - 1]!);
            return { code: 0, stderr: '' };
          },
          onUpdate: (info) => updates.push(info.state),
        },
      );

      try {
        await job.run();
        expect(job.info.state).toBe('completed');
        expect(job.info.error).toBeUndefined();
        const outputPath = job.info.outputPath!;
        expect(fs.existsSync(outputPath)).toBe(true);
        // Byte-level proof: decrypted init + decrypted segments equal the original fMP4 exactly.
        expect(fs.readFileSync(outputPath).equals(fixture.plainFmp4)).toBe(true);
        // Real ffprobe/ffmpeg verification already ran inside the pipeline (state reaches completed).
        expect(updates).toContain('completed');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (previousAllowed === undefined) delete process.env.VIDDOCK_ALLOWED_ROOT;
        else process.env.VIDDOCK_ALLOWED_ROOT = previousAllowed;
      }
    },
  );
});

describe('SEC-D4: framing fails closed and oversized replies are surfaced', () => {
  it('an oversized frame length is fatal and remaining bytes are never parsed as frames', () => {
    const messages: unknown[] = [];
    const errors: Error[] = [];
    const decoder = new MessageDecoder(
      (msg) => messages.push(msg),
      (err) => errors.push(err),
    );
    const oversized = Buffer.alloc(4);
    oversized.writeUInt32LE(MAX_INCOMING + 1, 0);
    decoder.push(Buffer.concat([oversized, Buffer.from('trailing-bytes-must-not-be-parsed')]));
    expect(decoder.isFatal()).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('exceeds');

    // A well-formed frame delivered afterwards must be ignored (stream state is unrecoverable).
    decoder.push(encodeMessage({ type: 'hello', id: 'x' }));
    expect(messages).toHaveLength(0);
  });

  it('HostServer stops reading and reports a fatal protocol error on desync', async () => {
    const home = tempDir('home');
    const input = new PassThrough();
    const output = new PassThrough();
    const received: Buffer[] = [];
    output.on('data', (chunk: Buffer) => received.push(chunk));
    const server = new HostServer(input, output, {
      home,
      shutdownGraceMs: 10,
      shutdownAbortWaitMs: 10,
      flushTimeoutMs: 50,
    });
    const started = server.start();
    const oversized = Buffer.alloc(4);
    oversized.writeUInt32LE(MAX_INCOMING + 1, 0);
    input.push(Buffer.concat([oversized, Buffer.from('garbage')]));
    await started;
    expect(server.isFatal).toBe(true);
    expect(server.fatalError?.message).toContain('exceeds');
    expect(received).toHaveLength(0);
    input.destroy();
    output.destroy();
  });

  it('replies larger than the 1 MiB native-messaging limit produce a compact error reply', async () => {
    const home = tempDir('home2');
    const output = new PassThrough();
    const server = new HostServer(new PassThrough(), output, { home, flushTimeoutMs: 50 });
    const received: Buffer[] = [];
    output.on('data', (chunk: Buffer) => received.push(chunk));
    const reply = (server as unknown as { reply: (id: string, data?: unknown) => void }).reply.bind(server);
    reply('req_big', { blob: 'x'.repeat(2 * 1024 * 1024) });
    const frames = decodeFrames(Buffer.concat(received)) as {
      id: string;
      ok: boolean;
      code?: string;
    }[];
    expect(frames).toHaveLength(1);
    expect(frames[0]!.id).toBe('req_big');
    expect(frames[0]!.ok).toBe(false);
    expect(frames[0]!.code).toBe('REPLY_TOO_LARGE');
    await server.close();
    output.destroy();
  });
});

describe('REL-D5: reserved output file is removed when publishing fails', () => {
  it('a failed publish never leaves a 0-byte reserved file in the output folder', async () => {
    const outDir = tempDir('publish-fail');
    const missingSource = path.join(outDir, 'does-not-exist.mp4');
    await expect(publishReservedOutput(missingSource, outDir, 'Lecture', 'mp4')).rejects.toThrow();
    expect(fs.readdirSync(outDir)).toHaveLength(0);
  });

  it('a successful publish keeps the file', async () => {
    const outDir = tempDir('publish-ok');
    const source = path.join(outDir, 'source.bin');
    fs.writeFileSync(source, 'payload');
    const published = await publishReservedOutput(source, outDir, 'Lecture', 'mp4');
    expect(fs.readFileSync(published, 'utf8')).toBe('payload');
    expect(fs.readdirSync(outDir).sort()).toEqual(['Lecture.mp4']);
  });
});

describe('S1: superseded run cannot delete the replacement work dir', () => {
  it('late cleanup of the cancelled run is ignored while the replacement owns the work dir', async () => {
    let server: http.Server | undefined;
    let hangingUrl = '';
    try {
      server = http.createServer(() => {
        /* intentionally never responds: keeps the run in the download stage */
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      hangingUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/video.mp4`;

      const workRoot = tempDir('race-work');
      const updates: string[] = [];
      const manager = new TaskManager({
        workRoot,
        onUpdate: (info) => updates.push(`${info.id}:${info.state}:${info.runId ?? ''}`),
        shutdownGraceMs: 10,
        shutdownAbortWaitMs: 10,
      });
      const request = (runId: string) => ({
        taskId: 'race_task',
        runId,
        title: 'race',
        fileName: 'race',
        container: 'auto' as const,
        tracks: [{ type: 'direct' as const, url: hangingUrl }],
        subtitles: [],
        subtitleMode: 'none' as const,
        headers: {},
        options: { segmentConcurrency: 1, maxRetries: 0, retryBaseMs: 0, segmentToleranceRate: 0 },
      });

      const createdJobs: DownloadJob[] = [];
      const origMarkQueued = DownloadJob.prototype.markQueued;
      const markQueuedSpy = vi.spyOn(DownloadJob.prototype, 'markQueued').mockImplementation(function (
        this: DownloadJob,
      ) {
        createdJobs.push(this);
        return origMarkQueued.call(this);
      });
      try {
        manager.submit(request('run_a'));
        const jobA = createdJobs[0]!;
        const workDir = path.join(workRoot, 'race_task');
        await waitFor(() => fs.existsSync(workDir), 5000);

        // Retry generation: TaskManager cancels the active run, then creates a replacement that will
        // reuse the same workDir once the old run unwinds.
        manager.submit(request('run_b'));
        const jobB = createdJobs[1]!;
        expect(jobB).not.toBe(jobA);
        await waitFor(
          () =>
            updates.some(
              (update) =>
                update.includes('run_b') && (update.includes(':preparing:') || update.includes(':downloading:')),
            ),
          5000,
        );
        expect(fs.existsSync(workDir)).toBe(true);

        // Simulate a late cleanup tail from the superseded run: must not delete the replacement's dir.
        await jobA.cleanup();
        expect(fs.existsSync(workDir)).toBe(true);

        // The registered owner still releases the directory normally.
        manager.remove('race_task');
        await manager.shutdown();
        expect(fs.existsSync(workDir)).toBe(false);
      } finally {
        markQueuedSpy.mockRestore();
      }
    } finally {
      if (server) {
        (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
    }
  });
});

describe('SEC-D2: HttpClient denies private/loopback targets for public manifests', () => {
  const options = { segmentConcurrency: 1, maxRetries: 0, retryBaseMs: 0, segmentToleranceRate: 0 };
  const signal = () => new AbortController().signal;

  it('rejects private and localhost child URLs when the primary manifest is public', async () => {
    const client = new HttpClient({}, options, {
      primaryUrl: 'https://public.example/manifest.m3u8',
      requestTimeoutMs: 2000,
    });
    await expect(client.getText('http://127.0.0.1:9100/child.m3u8', signal())).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
    await expect(client.getText('https://localhost/child.m3u8', signal())).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
    await expect(client.getText('https://[::1]/child.m3u8', signal())).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
    await expect(client.getText('http://10.0.0.7/child.m3u8', signal())).rejects.toMatchObject({
      code: 'PRIVATE_ADDRESS_BLOCKED',
    });
  });

  it('allows private child URLs when the primary manifest itself is local (self-hosted/E2E)', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/manifest.m3u8') {
        res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXT-X-ENDLIST\n');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const client = new HttpClient({}, options, {
        primaryUrl: `${origin}/manifest.m3u8`,
        requestTimeoutMs: 5000,
      });
      const result = await client.getText(`${origin}/child.m3u8`, signal());
      expect(result.text).toContain('#EXTM3U');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects a redirect from a public URL into a private/loopback target', async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9100/private' } }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      const client = new HttpClient({}, options, {
        primaryUrl: 'https://public.example/manifest.m3u8',
        requestTimeoutMs: 2000,
      });
      await expect(client.getText('https://public.example/redirect', signal())).rejects.toMatchObject({
        code: 'PRIVATE_ADDRESS_BLOCKED',
      });
      // Only the initial public hop was fetched; the redirect target was never requested.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('Keepalive: hello memoization avoids child-process probes', () => {
  it('runs binary discovery once across repeated hello calls', async () => {
    const findBinary = vi.mocked(ffmpegModule.findBinary);
    const binaryVersion = vi.mocked(ffmpegModule.binaryVersion);
    findBinary.mockClear();
    binaryVersion.mockClear();

    const home = tempDir('hello-home');
    const output = new PassThrough();
    output.resume();
    const server = new HostServer(new PassThrough(), output, { home, flushTimeoutMs: 50 });
    await server.handle({ type: 'hello', id: 'hello_1' });
    expect(findBinary).toHaveBeenCalledTimes(2); // ffmpeg + ffprobe
    expect(binaryVersion).toHaveBeenCalledTimes(2);

    await server.handle({ type: 'hello', id: 'hello_2' });
    // Cached: no additional ffmpeg/ffprobe discovery or version child processes.
    expect(findBinary).toHaveBeenCalledTimes(2);
    expect(binaryVersion).toHaveBeenCalledTimes(2);

    await server.close();
    output.destroy();
  });
});
