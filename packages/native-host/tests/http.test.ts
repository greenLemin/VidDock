import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AbortedError,
  HttpClient,
  HttpError,
  createPinnedLookup,
  formatReferer,
  parseContentRange,
  sleep,
} from '../src/http.ts';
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
  const seen: { host: string; path: string; cookie?: string; referer?: string; range?: string; ifRange?: string }[] =
    [];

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
        referer: req.headers.referer,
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
      } else if (pathname === '/referer-check') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`REFERER:${req.headers.referer ?? 'none'}`);
      } else if (pathname === '/redirect-to-alt-referer') {
        res.writeHead(302, { location: `${altUrl}/referer-check` }).end();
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

  it('rejects non-http URLs on hop 0 across getText, getBuffer, and downloadToFile without calling fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const client = new HttpClient({}, { maxRetries: 2, retryBaseMs: 10, segmentConcurrency: 1 });
    const signal = new AbortController().signal;
    const dest = path.join(tmpDir, 'bad-scheme.bin');

    try {
      for (const badUrl of [
        'data:text/plain;base64,SGVsbG8=',
        'file:///etc/passwd',
        'ftp://example.com/video.mp4',
        'javascript:alert(1)',
      ]) {
        await expect(client.getText(badUrl, signal)).rejects.toMatchObject({
          code: 'BAD_URL',
          retryable: false,
        });
        await expect(client.getBuffer({ url: badUrl }, signal)).rejects.toMatchObject({
          code: 'BAD_URL',
          retryable: false,
        });
        await expect(client.downloadToFile({ url: badUrl }, dest, signal)).rejects.toMatchObject({
          code: 'BAD_URL',
          retryable: false,
        });
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      await client.close();
    }
  });

  it('applies strict-origin-when-cross-origin Referer policy on hop 0 and redirect hops', async () => {
    expect(
      formatReferer('https://user:pass@site.example/watch/42?token=secret#frag', 'https://site.example/video.m3u8'),
    ).toBe('https://site.example/watch/42?token=secret');
    expect(
      formatReferer('https://user:pass@site.example/watch/42?token=secret#frag', 'https://cdn.other.example/seg.ts'),
    ).toBe('https://site.example/');
    expect(formatReferer('https://site.example/watch/42', 'http://cdn.other.example/seg.ts')).toBeUndefined();
    expect(formatReferer('https://site.example/watch/42', 'http://site.example/seg.ts')).toBeUndefined();
    expect(formatReferer('http://site.example/watch/42?x=1#top', 'http://cdn.other.example/seg.ts')).toBe(
      'http://site.example/',
    );
    expect(formatReferer('http://site.example/watch/42?x=1#top', 'https://cdn.other.example/seg.ts')).toBe(
      'http://site.example/',
    );

    const signal = new AbortController().signal;
    const sameOriginRef = `${serverUrl.replace('http://', 'http://user:pass@')}/watch/1?q=secret#section`;
    const client = new HttpClient({ referer: sameOriginRef }, { ...defaultOptions });

    // Same-origin: full URL with credentials and fragment stripped.
    await expect(client.getText(`${serverUrl}/referer-check`, signal)).resolves.toMatchObject({
      text: `REFERER:${serverUrl}/watch/1?q=secret`,
    });

    // Cross-origin (HTTP -> HTTP): trimmed to origin only.
    await expect(client.getText(`${altUrl}/referer-check`, signal)).resolves.toMatchObject({
      text: `REFERER:${serverUrl}/`,
    });

    // Cross-origin redirect: hop 0 gets full same-origin referer, hop 1 gets origin only.
    const before = seen.length;
    await expect(client.getText(`${serverUrl}/redirect-to-alt-referer`, signal)).resolves.toMatchObject({
      text: `REFERER:${serverUrl}/`,
    });
    const hop0 = seen.slice(before).find((r) => r.path === '/redirect-to-alt-referer');
    const hop1 = seen.slice(before).find((r) => r.host === 'alt' && r.path === '/referer-check');
    expect(hop0?.referer).toBe(`${serverUrl}/watch/1?q=secret`);
    expect(hop1?.referer).toBe(`${serverUrl}/`);

    // HTTPS -> HTTP downgrade: Referer header must be omitted entirely.
    const httpsRefClient = new HttpClient(
      { referer: 'https://private.example/watch/99?token=abc' },
      { ...defaultOptions },
    );
    await expect(httpsRefClient.getText(`${serverUrl}/referer-check`, signal)).resolves.toMatchObject({
      text: 'REFERER:none',
    });
  });

  it('blocks DNS lookups resolving to private, loopback, link-local, CGNAT, NAT64, multicast, or reserved IPs without opening a socket', async () => {
    const port = (server.address() as AddressInfo).port;
    const blockedCases: { address: string; family: 4 | 6 }[] = [
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
      { address: '10.0.0.5', family: 4 },
      { address: '192.168.1.10', family: 4 },
      { address: '169.254.169.254', family: 4 },
      { address: 'fe80::1', family: 6 },
      { address: '100.64.0.1', family: 4 },
      { address: '64:ff9b::c0a8:101', family: 6 },
      { address: '64:ff9b:1::1', family: 6 },
      { address: '224.0.0.1', family: 4 },
      { address: '240.0.0.1', family: 4 },
      { address: '255.255.255.255', family: 4 },
      { address: 'ff02::1', family: 6 },
    ];

    const beforeSeen = seen.length;
    for (const record of blockedCases) {
      const dnsLookup = vi.fn(async () => [record]);
      const client = new HttpClient(
        {},
        { maxRetries: 2, retryBaseMs: 10, segmentConcurrency: 1 },
        {
          primaryUrl: 'https://public.example/manifest.m3u8',
          requestTimeoutMs: 2000,
          dnsLookup,
        },
      );
      try {
        await expect(
          client.getText(`http://rebind.example:${port}/text`, new AbortController().signal),
        ).rejects.toMatchObject({
          code: 'PRIVATE_ADDRESS_BLOCKED',
          retryable: false,
        });
        // Non-retryable: must not burn retries on a blocked DNS answer.
        expect(dnsLookup).toHaveBeenCalledTimes(1);
      } finally {
        await client.close();
      }
    }

    // Mixed public + private DNS records must also be rejected.
    const mixedLookup = vi.fn(async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);
    const mixedClient = new HttpClient(
      {},
      { maxRetries: 1, retryBaseMs: 10, segmentConcurrency: 1 },
      { primaryUrl: 'https://public.example/manifest.m3u8', requestTimeoutMs: 2000, dnsLookup: mixedLookup },
    );
    try {
      await expect(
        mixedClient.getText(`http://dual.example:${port}/text`, new AbortController().signal),
      ).rejects.toMatchObject({
        code: 'PRIVATE_ADDRESS_BLOCKED',
        retryable: false,
      });
    } finally {
      await mixedClient.close();
    }

    // Zero connections reached the local server listening on 127.0.0.1.
    expect(seen.length).toBe(beforeSeen);
  });

  it('pins the exact IP validated in connect.lookup so DNS cannot rebind between check and connect', async () => {
    const port = (server.address() as AddressInfo).port;
    let calls = 0;
    const dnsLookup = vi.fn(async () => {
      calls++;
      // If a second DNS lookup were issued by the socket layer, it would return a different IP.
      if (calls === 1) return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '10.255.255.1', family: 4 }];
    });

    // Use a custom isBlocked predicate that permits 127.0.0.1 only for this socket-pinning test
    // while still blocking 10.255.255.1, proving the socket dials the exact pinned IP once.
    const dispatcher = new Agent({
      connect: {
        lookup: createPinnedLookup(dnsLookup, (h) => h === '10.255.255.1') as never,
      },
    });
    try {
      const res = await fetch(`http://rebind.example:${port}/text`, { dispatcher } as RequestInit);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('Hello VidDock!');
      expect(dnsLookup).toHaveBeenCalledTimes(1);
    } finally {
      await dispatcher.close();
    }
  });
});
