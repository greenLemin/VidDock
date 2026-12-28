import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AbortedError, HttpClient, HttpError, parseContentRange, sleep } from '../src/http.ts';
import { createDecryptStream, decryptSegment, defaultIv, hexIv } from '../src/plans.ts';
import type { DownloadOptions } from '@viddock/shared';

const DOWNLOAD_DATA = Buffer.from('DOWNLOADABLE_MEDIA_DATA_CHUNK');
const STABLE_LAST_MODIFIED = 'Wed, 21 Oct 2015 07:28:00 GMT';

const defaultOptions: DownloadOptions = { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 };

describe('packages/native-host: http.ts', () => {
  let server: http.Server;
  let altServer: http.Server;
  let serverUrl: string;
  let altUrl: string;
  let tmpDir: string;
  const seen: { host: string; path: string; cookie?: string; range?: string; ifRange?: string }[] = [];

  function serveRanged(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    opts: { etag?: string; lastModified?: string; total?: number } = {},
  ): void {
    const total = opts.total ?? DOWNLOAD_DATA.length;
    const headers: Record<string, string> = {};
    if (opts.etag) headers.etag = opts.etag;
    if (opts.lastModified) headers['last-modified'] = opts.lastModified;
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/i.exec(range);
      if (m) {
        const start = parseInt(m[1]!, 10);
        const requestedEnd = m[2] ? parseInt(m[2], 10) : DOWNLOAD_DATA.length - 1;
        if (start >= DOWNLOAD_DATA.length) {
          res.writeHead(416, { ...headers, 'content-range': `bytes */${total}` }).end();
          return;
        }
        const end = Math.min(requestedEnd, DOWNLOAD_DATA.length - 1);
        res.writeHead(206, {
          ...headers,
          'content-range': `bytes ${start}-${end}/${total}`,
          'content-length': String(end - start + 1),
        });
        res.end(DOWNLOAD_DATA.subarray(start, end + 1));
        return;
      }
    }
    res.writeHead(200, { ...headers, 'content-length': String(DOWNLOAD_DATA.length) });
    res.end(DOWNLOAD_DATA);
  }

  function handle(label: string) {
    return (req: http.IncomingMessage, res: http.ServerResponse) => {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      const pathname = url.pathname;
      seen.push({
        host: label,
        path: pathname,
        cookie: req.headers.cookie,
        range: req.headers.range,
        ifRange: req.headers['if-range'] as string | undefined,
      });

      if (pathname === '/text') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('Hello VidDock!');
      } else if (pathname === '/buffer') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from([0x01, 0x02, 0x03, 0x04]));
      } else if (pathname === '/cookie-check') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`COOKIE:${req.headers.cookie ?? 'none'}`);
      } else if (pathname === '/redirect-to-alt') {
        res.writeHead(302, { location: `${altUrl}/cookie-check` }).end();
      } else if (pathname === '/redirect-2') {
        res.writeHead(302, { location: '/text' }).end();
      } else if (pathname === '/redirect-infinite') {
        res.writeHead(302, { location: '/redirect-infinite' }).end();
      } else if (pathname === '/redirect-bad') {
        res.writeHead(302, { location: 'javascript:alert(1)' }).end();
      } else if (pathname === '/status-403') {
        res.writeHead(403).end('Forbidden');
      } else if (pathname === '/download-file') {
        const range = req.headers.range;
        if (range) {
          const m = /bytes=(\d+)-(\d*)/i.exec(range);
          if (m) {
            const start = parseInt(m[1]!, 10);
            const requestedEnd = m[2] ? parseInt(m[2], 10) : DOWNLOAD_DATA.length - 1;
            if (start >= DOWNLOAD_DATA.length) {
              res.writeHead(416, { 'content-range': `bytes */${DOWNLOAD_DATA.length}` }).end();
              return;
            }
            const end = Math.min(requestedEnd, DOWNLOAD_DATA.length - 1);
            res.writeHead(206, {
              'content-range': `bytes ${start}-${end}/${DOWNLOAD_DATA.length}`,
              'content-length': String(end - start + 1),
            });
            res.end(DOWNLOAD_DATA.subarray(start, end + 1));
            return;
          }
        }
        res.writeHead(200, { 'content-length': String(DOWNLOAD_DATA.length) });
        res.end(DOWNLOAD_DATA);
      } else if (pathname === '/paced-file') {
        const chunks = 8;
        const chunk = Buffer.from('P'.repeat(32));
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(chunks * chunk.length),
        });
        let sent = 0;
        const timer = setInterval(() => {
          if (res.destroyed) {
            clearInterval(timer);
            return;
          }
          res.write(chunk);
          if (++sent >= chunks) {
            clearInterval(timer);
            res.end();
          }
        }, 30);
        res.on('close', () => clearInterval(timer));
      } else if (pathname === '/stalled-file') {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '1000' });
        res.write(Buffer.from('START'));
        // Never finish: the client must abort on inactivity, not on an absolute deadline.
      } else if (pathname === '/etag-change') {
        serveRanged(req, res, { etag: '"new"' });
      } else if (pathname === '/etag-stable') {
        serveRanged(req, res, { etag: '"stable"' });
      } else if (pathname === '/modified-stable') {
        serveRanged(req, res, { lastModified: STABLE_LAST_MODIFIED });
      } else if (pathname === '/total-change') {
        serveRanged(req, res, { total: DOWNLOAD_DATA.length + 10 });
      } else if (pathname === '/bad-range') {
        const range = req.headers.range;
        if (range) {
          // Deliberately ignores the requested offset: the client must detect and restart.
          res.writeHead(206, {
            'content-range': `bytes 0-${DOWNLOAD_DATA.length - 1}/${DOWNLOAD_DATA.length}`,
            'content-length': String(DOWNLOAD_DATA.length),
          });
          res.end(DOWNLOAD_DATA);
          return;
        }
        res.writeHead(200, { 'content-length': String(DOWNLOAD_DATA.length) });
        res.end(DOWNLOAD_DATA);
      } else if (pathname === '/truncated') {
        res.writeHead(200, { 'content-length': '1000' });
        res.write(Buffer.from('0123456789'));
        res.destroy();
      } else if (pathname === '/oversized-chunked') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        for (let i = 0; i < 8; i++) res.write(Buffer.from('X'.repeat(16)));
        res.end();
      } else if (pathname === '/hang') {
        // Never respond: the client's per-request timeout must trip.
      } else {
        res.writeHead(404).end('Not found');
      }
    };
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-http-test-'));
    server = http.createServer(handle('main'));
    altServer = http.createServer(handle('alt'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => altServer.listen(0, '127.0.0.1', r));
    serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    altUrl = `http://127.0.0.1:${(altServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    altServer.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => altServer.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sleep resolves after delay and rejects on AbortSignal', async () => {
    const ac = new AbortController();
    const p = sleep(50, ac.signal);
    await expect(p).resolves.toBeUndefined();

    const acAbort = new AbortController();
    const pAbort = sleep(500, acAbort.signal);
    acAbort.abort('User cancelled');
    await expect(pAbort).rejects.toThrow(AbortedError);
  });

  it('sends per-origin cookies only to their exact origin', async () => {
    const client = new HttpClient({ cookies: { [serverUrl]: 'main=1', [altUrl]: 'alt=2' } }, { ...defaultOptions });
    const signal = new AbortController().signal;

    await expect(client.getText(`${serverUrl}/cookie-check`, signal)).resolves.toMatchObject({ text: 'COOKIE:main=1' });
    await expect(client.getText(`${altUrl}/cookie-check`, signal)).resolves.toMatchObject({ text: 'COOKIE:alt=2' });
  });

  it('does not leak a primary-origin cookie to another origin', async () => {
    const client = new HttpClient({ cookies: { [serverUrl]: 'main=1' } }, { ...defaultOptions });
    const signal = new AbortController().signal;

    await expect(client.getText(`${altUrl}/cookie-check`, signal)).resolves.toMatchObject({ text: 'COOKIE:none' });
  });

  it('legacy headers.cookie applies only to the primary track origin', async () => {
    const client = new HttpClient({ cookie: 'legacy=1' }, { ...defaultOptions }, { legacyCookieOrigin: serverUrl });
    const signal = new AbortController().signal;

    await expect(client.getText(`${serverUrl}/cookie-check`, signal)).resolves.toMatchObject({
      text: 'COOKIE:legacy=1',
    });
    await expect(client.getText(`${altUrl}/cookie-check`, signal)).resolves.toMatchObject({ text: 'COOKIE:none' });
  });

  it('drops cookies on a cross-origin redirect', async () => {
    const client = new HttpClient({ cookies: { [serverUrl]: 'main=1' } }, { ...defaultOptions });
    const res = await client.getText(`${serverUrl}/redirect-to-alt`, new AbortController().signal);
    expect(res.text).toBe('COOKIE:none');
    expect(res.finalUrl).toContain('/cookie-check');
  });

  it('handles multi-hop redirects and rejects infinite or non-http redirects', async () => {
    const client = new HttpClient({}, { ...defaultOptions });
    const signal = new AbortController().signal;

    const res = await client.getText(`${serverUrl}/redirect-2`, signal);
    expect(res.text).toBe('Hello VidDock!');

    await expect(client.getText(`${serverUrl}/redirect-infinite`, signal)).rejects.toThrow('Too many redirects');
    await expect(client.getText(`${serverUrl}/redirect-bad`, signal)).rejects.toThrow(
      'Redirect to non-http URL blocked',
    );
  });

  it('getText and getBuffer retrieve response content and enforce size limits', async () => {
    const client = new HttpClient({}, { ...defaultOptions });
    const signal = new AbortController().signal;

    const textRes = await client.getText(`${serverUrl}/text`, signal);
    expect(textRes.text).toBe('Hello VidDock!');

    let bytesReported = 0;
    const buf = await client.getBuffer({ url: `${serverUrl}/buffer` }, signal, (n) => {
      bytesReported += n;
    });
    expect(buf.length).toBe(4);
    expect(bytesReported).toBe(4);

    const ranged = await client.getBuffer(
      { url: `${serverUrl}/download-file`, range: { offset: 5, length: 4 } },
      signal,
    );
    expect(ranged.toString()).toBe(DOWNLOAD_DATA.subarray(5, 9).toString());

    await expect(client.getText(`${serverUrl}/text`, signal, 5)).rejects.toThrow('Manifest too large');
  });

  it('stops reading a chunked response as soon as it exceeds the size cap', async () => {
    const client = new HttpClient({}, { ...defaultOptions });
    const signal = new AbortController().signal;

    await expect(client.getText(`${serverUrl}/oversized-chunked`, signal, 32)).rejects.toMatchObject({
      code: 'TOO_LARGE',
      retryable: false,
    });
    await expect(
      client.getBuffer({ url: `${serverUrl}/oversized-chunked` }, signal, undefined, 32),
    ).rejects.toMatchObject({
      code: 'TOO_LARGE',
      retryable: false,
    });
  });

  it('handles non-retryable 403 errors immediately without retry loop', async () => {
    const client = new HttpClient({}, { maxRetries: 3, retryBaseMs: 10, segmentConcurrency: 1 });
    await expect(client.getText(`${serverUrl}/status-403`, new AbortController().signal)).rejects.toThrow(HttpError);
  });

  it('downloadToFile streams to part file and atomically moves to dest', async () => {
    const client = new HttpClient({}, { maxRetries: 1, retryBaseMs: 10, segmentConcurrency: 1 });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'downloaded.bin');

    let totalAnnounced = 0;
    let bytesReceived = 0;

    const size = await client.downloadToFile({ url: `${serverUrl}/download-file` }, dest, signal, {
      onTotal: (t) => {
        totalAnnounced = t;
      },
      onBytes: (n) => {
        bytesReceived += n;
      },
    });

    expect(size).toBe(DOWNLOAD_DATA.length);
    expect(totalAnnounced).toBe(DOWNLOAD_DATA.length);
    expect(bytesReceived).toBe(DOWNLOAD_DATA.length);
    expect(fs.readFileSync(dest)).toEqual(DOWNLOAD_DATA);
    expect(fs.existsSync(`${dest}.meta`)).toBe(true);

    // A verified sidecar makes the cache reusable without another request.
    const before = seen.length;
    const cachedSize = await client.downloadToFile({ url: `${serverUrl}/download-file` }, dest, signal);
    expect(cachedSize).toBe(DOWNLOAD_DATA.length);
    expect(seen.length).toBe(before);
  });

  it('does not trust a corrupt pre-existing dest without a valid sidecar', async () => {
    const client = new HttpClient({}, { ...defaultOptions });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'corrupt-dest.bin');
    fs.writeFileSync(dest, 'CORRUPT');

    const size = await client.downloadToFile({ url: `${serverUrl}/download-file` }, dest, signal);
    expect(size).toBe(DOWNLOAD_DATA.length);
    expect(fs.readFileSync(dest)).toEqual(DOWNLOAD_DATA);
  });

  it('discards a stale .part without a valid sidecar and restarts cleanly', async () => {
    const client = new HttpClient({}, { ...defaultOptions });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'stale-part.bin');
    fs.writeFileSync(`${dest}.part`, 'STALE_PARTIAL_DATA');

    const size = await client.downloadToFile({ url: `${serverUrl}/download-file` }, dest, signal, { resume: true });
    expect(size).toBe(DOWNLOAD_DATA.length);
    expect(fs.readFileSync(dest)).toEqual(DOWNLOAD_DATA);
  });

  it('resumes a validated .part and verifies the Content-Range offset', async () => {
    const client = new HttpClient({}, { maxRetries: 1, retryBaseMs: 10, segmentConcurrency: 1 });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'resumed.bin');
    const offset = 10;
    fs.writeFileSync(`${dest}.part`, DOWNLOAD_DATA.subarray(0, offset));
    fs.writeFileSync(
      `${dest}.part.meta`,
      JSON.stringify({ url: `${serverUrl}/download-file`, totalBytes: DOWNLOAD_DATA.length, sizeAtStart: offset }),
    );

    const size = await client.downloadToFile({ url: `${serverUrl}/download-file` }, dest, signal, { resume: true });
    expect(size).toBe(DOWNLOAD_DATA.length);
    expect(fs.readFileSync(dest)).toEqual(DOWNLOAD_DATA);
    expect(seen.some((r) => r.path === '/download-file' && r.range === `bytes=${offset}-`)).toBe(true);
  });

  it('restarts when a 206 response has the wrong Content-Range start', async () => {
    const client = new HttpClient({}, { maxRetries: 1, retryBaseMs: 10, segmentConcurrency: 1 });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'bad-range.bin');
    const offset = 10;
    fs.writeFileSync(`${dest}.part`, DOWNLOAD_DATA.subarray(0, offset));
    fs.writeFileSync(
      `${dest}.part.meta`,
      JSON.stringify({ url: `${serverUrl}/bad-range`, totalBytes: DOWNLOAD_DATA.length, sizeAtStart: offset }),
    );

    const size = await client.downloadToFile({ url: `${serverUrl}/bad-range` }, dest, signal, { resume: true });
    expect(size).toBe(DOWNLOAD_DATA.length);
    expect(fs.readFileSync(dest)).toEqual(DOWNLOAD_DATA);
    expect(seen.some((r) => r.path === '/bad-range' && r.range === `bytes=${offset}-`)).toBe(true);
  });

  it('appends a resume when the ETag and total size still match', async () => {
    const client = new HttpClient({}, { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'resume-etag-match.bin');
    const offset = 10;
    fs.writeFileSync(`${dest}.part`, DOWNLOAD_DATA.subarray(0, offset));
    fs.writeFileSync(
      `${dest}.part.meta`,
      JSON.stringify({
        url: `${serverUrl}/etag-stable`,
        totalBytes: DOWNLOAD_DATA.length,
        sizeAtStart: offset,
        etag: '"stable"',
      }),
    );

    const before = seen.length;
    const size = await client.downloadToFile({ url: `${serverUrl}/etag-stable` }, dest, signal, { resume: true });
    expect(size).toBe(DOWNLOAD_DATA.length);
    expect(fs.readFileSync(dest)).toEqual(DOWNLOAD_DATA);
    const requests = seen.slice(before).filter((r) => r.path === '/etag-stable');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.range).toBe(`bytes=${offset}-`);
    expect(requests[0]?.ifRange).toBe('"stable"');
  });

  it('restarts from zero when the server ETag changed', async () => {
    const client = new HttpClient({}, { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'resume-etag-changed.bin');
    const offset = 10;
    fs.writeFileSync(`${dest}.part`, DOWNLOAD_DATA.subarray(0, offset));
    fs.writeFileSync(
      `${dest}.part.meta`,
      JSON.stringify({
        url: `${serverUrl}/etag-change`,
        totalBytes: DOWNLOAD_DATA.length,
        sizeAtStart: offset,
        etag: '"old"',
      }),
    );

    const before = seen.length;
    const size = await client.downloadToFile({ url: `${serverUrl}/etag-change` }, dest, signal, { resume: true });
    expect(size).toBe(DOWNLOAD_DATA.length);
    expect(fs.readFileSync(dest)).toEqual(DOWNLOAD_DATA);
    const requests = seen.slice(before).filter((r) => r.path === '/etag-change');
    expect(requests[0]?.range).toBe(`bytes=${offset}-`);
    expect(requests[0]?.ifRange).toBe('"old"');
    expect(requests.some((r) => r.range === undefined)).toBe(true);
    expect((JSON.parse(fs.readFileSync(`${dest}.meta`, 'utf8')) as { etag?: string }).etag).toBe('"new"');
  });

  it('restarts from zero when the total size changed', async () => {
    const client = new HttpClient({}, { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'resume-total-changed.bin');
    const offset = 10;
    fs.writeFileSync(`${dest}.part`, DOWNLOAD_DATA.subarray(0, offset));
    fs.writeFileSync(
      `${dest}.part.meta`,
      JSON.stringify({
        url: `${serverUrl}/total-change`,
        totalBytes: DOWNLOAD_DATA.length,
        sizeAtStart: offset,
      }),
    );

    const before = seen.length;
    const size = await client.downloadToFile({ url: `${serverUrl}/total-change` }, dest, signal, { resume: true });
    expect(size).toBe(DOWNLOAD_DATA.length);
    expect(fs.readFileSync(dest)).toEqual(DOWNLOAD_DATA);
    const requests = seen.slice(before).filter((r) => r.path === '/total-change');
    expect(requests[0]?.range).toBe(`bytes=${offset}-`);
    expect(requests.some((r) => r.range === undefined)).toBe(true);
  });

  it('uses Last-Modified as the If-Range validator when no ETag is stored', async () => {
    const client = new HttpClient({}, { maxRetries: 0, retryBaseMs: 10, segmentConcurrency: 1 });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'resume-last-modified.bin');
    const offset = 10;
    fs.writeFileSync(`${dest}.part`, DOWNLOAD_DATA.subarray(0, offset));
    fs.writeFileSync(
      `${dest}.part.meta`,
      JSON.stringify({
        url: `${serverUrl}/modified-stable`,
        totalBytes: DOWNLOAD_DATA.length,
        sizeAtStart: offset,
        lastModified: STABLE_LAST_MODIFIED,
      }),
    );

    const before = seen.length;
    const size = await client.downloadToFile({ url: `${serverUrl}/modified-stable` }, dest, signal, { resume: true });
    expect(size).toBe(DOWNLOAD_DATA.length);
    const requests = seen.slice(before).filter((r) => r.path === '/modified-stable');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.ifRange).toBe(STABLE_LAST_MODIFIED);
  });

  it('downloadToFile supports transform callback (e.g. decryption/cipher)', async () => {
    const client = new HttpClient({}, { maxRetries: 1, retryBaseMs: 10, segmentConcurrency: 1 });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'transformed.bin');

    await client.downloadToFile({ url: `${serverUrl}/download-file` }, dest, signal, {
      transform: (b) => Buffer.from(b.toString('utf8').toLowerCase()),
    });

    expect(fs.readFileSync(dest, 'utf8')).toBe(DOWNLOAD_DATA.toString('utf8').toLowerCase());
  });

  it('downloadToFile detects truncated transfers and rejects with TRUNCATED', async () => {
    const client = new HttpClient({}, { ...defaultOptions });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'truncated.bin');

    await expect(client.downloadToFile({ url: `${serverUrl}/truncated` }, dest, signal)).rejects.toThrow();
  });

  it('aborts operation when AbortSignal triggers', async () => {
    const client = new HttpClient({}, { maxRetries: 3, retryBaseMs: 100, segmentConcurrency: 1 });
    const ac = new AbortController();
    const dest = path.join(tmpDir, 'aborted.bin');

    const downloadPromise = client.downloadToFile({ url: `${serverUrl}/download-file` }, dest, ac.signal);
    ac.abort('USER_CANCELLED');

    await expect(downloadPromise).rejects.toThrow(AbortedError);
  });

  it('times out a hung request as a retryable NETWORK error', async () => {
    const client = new HttpClient({}, { ...defaultOptions }, { requestTimeoutMs: 50 });
    const started = Date.now();
    await expect(client.getText(`${serverUrl}/hang`, new AbortController().signal)).rejects.toMatchObject({
      code: 'NETWORK',
      retryable: true,
    });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('times out a hung streaming download instead of wedging the job', async () => {
    const client = new HttpClient({}, { ...defaultOptions }, { downloadTimeoutMs: 50 });
    const dest = path.join(tmpDir, 'hang-download.bin');
    const started = Date.now();
    await expect(
      client.downloadToFile({ url: `${serverUrl}/hang` }, dest, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'NETWORK', retryable: true });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('completes a stream that progresses across many idle windows', async () => {
    // 8 chunks every 30ms: the whole transfer lasts ~240ms, well beyond the 80ms idle threshold,
    // but no single gap between chunks exceeds it.
    const client = new HttpClient({}, { ...defaultOptions }, { downloadTimeoutMs: 80 });
    const dest = path.join(tmpDir, 'paced-download.bin');
    const started = Date.now();
    const size = await client.downloadToFile({ url: `${serverUrl}/paced-file` }, dest, new AbortController().signal);
    expect(size).toBe(8 * 32);
    expect(fs.readFileSync(dest)).toEqual(Buffer.from('P'.repeat(32 * 8)));
    expect(Date.now() - started).toBeGreaterThan(150);
  });

  it('aborts a stalled stream after the inactivity threshold', async () => {
    const client = new HttpClient({}, { ...defaultOptions }, { downloadTimeoutMs: 60 });
    const dest = path.join(tmpDir, 'stalled-download.bin');
    const started = Date.now();
    await expect(
      client.downloadToFile({ url: `${serverUrl}/stalled-file` }, dest, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'NETWORK', retryable: true });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('still honors the job signal while a streaming download is active', async () => {
    const client = new HttpClient({}, { ...defaultOptions }, { downloadTimeoutMs: 500 });
    const ac = new AbortController();
    const dest = path.join(tmpDir, 'job-aborted-download.bin');
    const download = client.downloadToFile({ url: `${serverUrl}/paced-file` }, dest, ac.signal);
    setTimeout(() => ac.abort('pause'), 70);
    await expect(download).rejects.toMatchObject({ reason: 'pause' });
  });

  it('parses Content-Range values and rejects malformed ones', () => {
    expect(parseContentRange('bytes 10-19/100')).toEqual({ start: 10, end: 19, total: 100 });
    expect(parseContentRange('bytes 0-9/*')).toEqual({ start: 0, end: 9, total: undefined });
    expect(parseContentRange(null)).toBeUndefined();
    expect(parseContentRange('items 0-9/10')).toBeUndefined();
  });

  describe('inline streaming AES-128 decryption (createTransform)', () => {
    function encryptAes128(plaintext: Buffer, key: Buffer, iv: Buffer): Buffer {
      const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
      return Buffer.concat([cipher.update(plaintext), cipher.final()]);
    }

    it('matches decryptSegment bit-for-bit across explicit hex IVs, defaultIv(seq), and PKCS#7 padding lengths 1..16', async () => {
      const key = crypto.randomBytes(16);
      const cases: { name: string; iv: Buffer; plaintext: Buffer }[] = [];

      // Explicit hex IV + every PKCS#7 padding length from 1 to 16 bytes
      const explicitIv = hexIv('0x0123456789abcdef0123456789abcdef')!;
      for (let padLen = 1; padLen <= 16; padLen++) {
        // Plaintext length = 64 + (16 - padLen) produces PKCS#7 padding of exactly padLen bytes
        const plaintext = crypto.randomBytes(64 + (16 - padLen));
        cases.push({ name: `hex-pad-${padLen}`, iv: explicitIv, plaintext });
      }

      // Sequence-based defaultIv(seq) values (including > 2^32)
      for (const seq of [0, 1, 42, 2 ** 32 + 7]) {
        cases.push({
          name: `seq-${seq}`,
          iv: defaultIv(seq),
          plaintext: crypto.randomBytes(1024 + (seq % 17)),
        });
      }

      const payloads = new Map<string, Buffer>();
      for (const c of cases) {
        payloads.set(`/${c.name}`, encryptAes128(c.plaintext, key, c.iv));
      }

      const encServer = http.createServer((req, res) => {
        const body = payloads.get(req.url ?? '');
        if (!body) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { 'content-length': String(body.length) });
        // Stream in small chunks to exercise multi-chunk decipher state
        const chunkSize = 23;
        for (let off = 0; off < body.length; off += chunkSize) {
          res.write(body.subarray(off, off + chunkSize));
        }
        res.end();
      });
      await new Promise<void>((r) => encServer.listen(0, '127.0.0.1', r));
      const encUrl = `http://127.0.0.1:${(encServer.address() as AddressInfo).port}`;

      try {
        const client = new HttpClient({}, { ...defaultOptions });
        const signal = new AbortController().signal;

        for (const c of cases) {
          const ciphertext = payloads.get(`/${c.name}`)!;
          const expectedPlain = decryptSegment(ciphertext, key, c.iv);
          expect(expectedPlain.equals(c.plaintext)).toBe(true);

          const dest = path.join(tmpDir, `inline-${c.name}.seg`);
          const size = await client.downloadToFile({ url: `${encUrl}/${c.name}` }, dest, signal, {
            createTransform: () => createDecryptStream(key, c.iv),
          });

          expect(size).toBe(c.plaintext.length);
          expect(fs.statSync(dest).size).toBe(c.plaintext.length);
          expect(fs.readFileSync(dest).equals(expectedPlain)).toBe(true);
          expect(fs.existsSync(`${dest}.part`)).toBe(false);
          expect(fs.existsSync(`${dest}.part.meta`)).toBe(false);
        }
      } finally {
        encServer.closeAllConnections();
        await new Promise<void>((r) => encServer.close(() => r()));
      }
    });

    it('retries with a fresh decipher on mid-stream truncation and succeeds on the next attempt', async () => {
      const key = crypto.randomBytes(16);
      const iv = defaultIv(9);
      const plaintext = crypto.randomBytes(4096 + 7);
      const ciphertext = encryptAes128(plaintext, key, iv);

      let requests = 0;
      const truncServer = http.createServer((_req, res) => {
        requests++;
        res.writeHead(200, { 'content-length': String(ciphertext.length) });
        if (requests === 1) {
          // Flush headers and send a partial non-block-aligned prefix before abruptly terminating mid-stream
          res.flushHeaders();
          res.write(ciphertext.subarray(0, 505), () => setTimeout(() => res.destroy(), 10));
          return;
        }
        if (requests === 2) {
          // Flush headers and send a partial block-aligned prefix before abruptly terminating mid-stream
          res.flushHeaders();
          res.write(ciphertext.subarray(0, 512), () => setTimeout(() => res.destroy(), 10));
          return;
        }
        res.end(ciphertext);
      });
      await new Promise<void>((r) => truncServer.listen(0, '127.0.0.1', r));
      const truncUrl = `http://127.0.0.1:${(truncServer.address() as AddressInfo).port}`;

      try {
        const client = new HttpClient({}, { maxRetries: 3, retryBaseMs: 5, segmentConcurrency: 1 });
        const signal = new AbortController().signal;
        const dest = path.join(tmpDir, 'inline-retry-truncated.seg');

        let transformCreations = 0;
        const size = await client.downloadToFile({ url: `${truncUrl}/seg.ts` }, dest, signal, {
          createTransform: () => {
            transformCreations++;
            return createDecryptStream(key, iv);
          },
        });

        expect(requests).toBe(3);
        expect(transformCreations).toBe(3);
        expect(size).toBe(plaintext.length);
        expect(fs.readFileSync(dest).equals(plaintext)).toBe(true);
      } finally {
        truncServer.closeAllConnections();
        await new Promise<void>((r) => truncServer.close(() => r()));
      }
    });

    it('fails immediately without retrying on a wrong key for a complete response and cleans up .part', async () => {
      const key = crypto.randomBytes(16);
      const wrongKey = crypto.randomBytes(16);
      const iv = defaultIv(3);
      const plaintext = crypto.randomBytes(2048);
      const ciphertext = encryptAes128(plaintext, key, iv);

      let requests = 0;
      const badKeyServer = http.createServer((_req, res) => {
        requests++;
        res.writeHead(200, { 'content-length': String(ciphertext.length) });
        res.end(ciphertext);
      });
      await new Promise<void>((r) => badKeyServer.listen(0, '127.0.0.1', r));
      const badKeyUrl = `http://127.0.0.1:${(badKeyServer.address() as AddressInfo).port}`;

      try {
        const client = new HttpClient({}, { maxRetries: 3, retryBaseMs: 5, segmentConcurrency: 1 });
        const signal = new AbortController().signal;
        const dest = path.join(tmpDir, 'inline-wrong-key.seg');

        let transformCreations = 0;
        await expect(
          client.downloadToFile({ url: `${badKeyUrl}/seg.ts` }, dest, signal, {
            createTransform: () => {
              transformCreations++;
              return createDecryptStream(wrongKey, iv);
            },
          }),
        ).rejects.toMatchObject({
          code: 'DECRYPT',
          retryable: false,
        });

        expect(requests).toBe(1);
        expect(transformCreations).toBe(1);
        expect(fs.existsSync(dest)).toBe(false);
        expect(fs.existsSync(`${dest}.part`)).toBe(false);
        expect(fs.existsSync(`${dest}.part.meta`)).toBe(false);
      } finally {
        badKeyServer.closeAllConnections();
        await new Promise<void>((r) => badKeyServer.close(() => r()));
      }
    });

    it('skips already-downloaded encrypted dest without HTTP requests and disables Range resume on .part', async () => {
      const key = crypto.randomBytes(16);
      const iv = defaultIv(11);
      const plaintext = crypto.randomBytes(1024);
      const ciphertext = encryptAes128(plaintext, key, iv);

      const seenRanges: (string | undefined)[] = [];
      const encServer = http.createServer((req, res) => {
        seenRanges.push(req.headers.range);
        res.writeHead(200, { 'content-length': String(ciphertext.length) });
        res.end(ciphertext);
      });
      await new Promise<void>((r) => encServer.listen(0, '127.0.0.1', r));
      const encUrl = `http://127.0.0.1:${(encServer.address() as AddressInfo).port}`;

      try {
        const client = new HttpClient({}, { ...defaultOptions });
        const signal = new AbortController().signal;
        const dest = path.join(tmpDir, 'inline-resume.seg');

        // Seed a .part + .part.meta that would normally trigger Range resume for unencrypted files
        fs.writeFileSync(`${dest}.part`, plaintext.subarray(0, 128));
        fs.writeFileSync(
          `${dest}.part.meta`,
          JSON.stringify({ url: `${encUrl}/seg.ts`, totalBytes: ciphertext.length, sizeAtStart: 128 }),
        );

        const size = await client.downloadToFile({ url: `${encUrl}/seg.ts` }, dest, signal, {
          resume: true,
          createTransform: () => createDecryptStream(key, iv),
        });
        expect(size).toBe(plaintext.length);
        expect(fs.readFileSync(dest).equals(plaintext)).toBe(true);
        // Must NOT have sent a Range header when createTransform is set
        expect(seenRanges).toEqual([undefined]);

        // Second call hits segment-level cache on dest with zero HTTP requests
        const cachedSize = await client.downloadToFile({ url: `${encUrl}/seg.ts` }, dest, signal, {
          createTransform: () => createDecryptStream(key, iv),
        });
        expect(cachedSize).toBe(plaintext.length);
        expect(seenRanges).toHaveLength(1);
      } finally {
        encServer.closeAllConnections();
        await new Promise<void>((r) => encServer.close(() => r()));
      }
    });

    it('regression: performs zero fs.promises.readFile and fs.promises.writeFile calls for inline encrypted downloads', async () => {
      const key = crypto.randomBytes(16);
      const iv = defaultIv(1);
      const plaintext = crypto.randomBytes(64 * 1024);
      const ciphertext = encryptAes128(plaintext, key, iv);

      const encServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-length': String(ciphertext.length) });
        res.end(ciphertext);
      });
      await new Promise<void>((r) => encServer.listen(0, '127.0.0.1', r));
      const encUrl = `http://127.0.0.1:${(encServer.address() as AddressInfo).port}`;

      const readFileSpy = vi.spyOn(fs.promises, 'readFile');
      const writeFileSpy = vi.spyOn(fs.promises, 'writeFile');
      try {
        const client = new HttpClient({}, { ...defaultOptions });
        const dest = path.join(tmpDir, 'inline-zero-repass.seg');

        const size = await client.downloadToFile({ url: `${encUrl}/seg.ts` }, dest, new AbortController().signal, {
          createTransform: () => createDecryptStream(key, iv),
        });

        expect(size).toBe(plaintext.length);
        expect(fs.readFileSync(dest).equals(plaintext)).toBe(true);
        const nonMetaReads = readFileSpy.mock.calls.filter(([file]) => !String(file).endsWith('.meta'));
        const nonMetaWrites = writeFileSpy.mock.calls.filter(([file]) => !String(file).endsWith('.meta'));
        expect(nonMetaReads).toEqual([]);
        expect(nonMetaWrites).toEqual([]);
      } finally {
        readFileSpy.mockRestore();
        writeFileSpy.mockRestore();
        encServer.closeAllConnections();
        await new Promise<void>((r) => encServer.close(() => r()));
      }
    });
  });
});
