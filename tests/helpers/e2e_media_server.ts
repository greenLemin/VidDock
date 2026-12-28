import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

export interface E2ERule {
  match: RegExp;
  failCount?: number;
  status?: number;
  headers?: Record<string, string>;
  requireCookie?: string;
  requireAuthBearer?: string;
  bytesPerSec?: number;
  truncateAfter?: number;
  delayMs?: number;
  customBody?: Buffer | string;
  redirectTo?: string;
  ignoreRange?: boolean;
  _hits?: number;
}

export interface E2ELoggedRequest {
  url: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  status: number;
  timestamp: number;
}

export class E2EMediaServer {
  rules: E2ERule[] = [];
  log: E2ELoggedRequest[] = [];
  private server: http.Server;
  private fixtureRoot: string;
  port = 0;

  constructor(fixtureRoot: string) {
    this.fixtureRoot = path.resolve(fixtureRoot);
    this.server = http.createServer((req, res) => void this.handle(req, res));
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  reset(): void {
    this.rules = [];
    this.log = [];
  }

  count(re: RegExp): number {
    return this.log.filter((l) => re.test(l.url)).length;
  }

  private record(req: http.IncomingMessage, status: number): void {
    this.log.push({
      url: req.url ?? '',
      method: req.method ?? 'GET',
      headers: req.headers,
      status,
      timestamp: Date.now(),
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/';
    const parsedUrl = new URL(rawUrl, `http://127.0.0.1:${this.port}`);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    // 1. Dynamic Rule Matching
    const rule = this.rules.find((r) => r.match.test(pathname));
    if (rule) {
      rule._hits = (rule._hits ?? 0) + 1;

      if (rule.delayMs) {
        await new Promise((r) => setTimeout(r, rule.delayMs));
      }

      if (rule.requireCookie !== undefined && req.headers.cookie !== rule.requireCookie) {
        this.record(req, 401);
        res.writeHead(401, { 'content-type': 'text/plain' }).end('Unauthorized: Cookie Required');
        return;
      }

      if (rule.requireAuthBearer !== undefined) {
        const auth = req.headers.authorization ?? '';
        if (auth !== `Bearer ${rule.requireAuthBearer}`) {
          this.record(req, 401);
          res.writeHead(401, { 'content-type': 'text/plain' }).end('Unauthorized: Bearer Token Required');
          return;
        }
      }

      if (rule.redirectTo) {
        this.record(req, 302);
        res.writeHead(302, { location: rule.redirectTo }).end();
        return;
      }

      if (rule.failCount !== undefined && rule._hits <= rule.failCount) {
        const status = rule.status ?? 503;
        this.record(req, status);
        res.writeHead(status, rule.headers ?? { 'content-type': 'text/plain' }).end('Injected transient failure');
        return;
      }

      if (rule.failCount === undefined && rule.status !== undefined) {
        this.record(req, rule.status);
        res.writeHead(rule.status, rule.headers ?? { 'content-type': 'text/plain' }).end('Injected static failure');
        return;
      }

      if (rule.customBody !== undefined) {
        this.record(req, 200);
        res.writeHead(200, rule.headers ?? { 'content-type': 'application/octet-stream' }).end(rule.customBody);
        return;
      }
    }

    // 2. Specialized Dynamic Mock Routes

    // DRM Manifests
    if (pathname === '/drm/widevine.mpd') {
      const body = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" minBufferTime="PT1.5S" type="static" mediaPresentationDuration="PT6.0S" profiles="urn:mpeg:dash:profile:isoff-live:2011">
  <Period id="0" duration="PT6.0S">
    <AdaptationSet id="0" contentType="video" mimeType="video/mp4" codecs="avc1.42c00d">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed">
        <!-- Widevine CENC system ID -->
      </ContentProtection>
      <Representation id="1" bandwidth="400000" width="320" height="240">
        <SegmentTemplate timescale="1000" initialization="init.mp4" media="seg_$Number$.m4s" startNumber="1">
          <SegmentTimeline><S t="0" d="2000" r="2"/></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'application/dash+xml' }).end(body);
      return;
    }

    if (pathname === '/drm/playready.mpd') {
      const body = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" minBufferTime="PT1.5S" type="static" mediaPresentationDuration="PT6.0S" profiles="urn:mpeg:dash:profile:isoff-live:2011">
  <Period id="0" duration="PT6.0S">
    <AdaptationSet id="0" contentType="video" mimeType="video/mp4" codecs="avc1.42c00d">
      <ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95">
        <!-- PlayReady system ID -->
      </ContentProtection>
      <Representation id="1" bandwidth="400000" width="320" height="240">
        <SegmentTemplate timescale="1000" initialization="init.mp4" media="seg_$Number$.m4s" startNumber="1">
          <SegmentTimeline><S t="0" d="2000" r="2"/></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'application/dash+xml' }).end(body);
      return;
    }

    if (pathname === '/drm/sample-aes.m3u8') {
      const body = `#EXTM3U
#EXT-X-VERSION:5
#EXT-X-TARGETDURATION:2
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://drm.example.com/key"
#EXTINF:2.0,
segment0.ts
#EXT-X-ENDLIST`;
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(body);
      return;
    }

    if (pathname === '/drm/fairplay.m3u8') {
      const body = `#EXTM3U
#EXT-X-VERSION:5
#EXT-X-TARGETDURATION:2
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay.apple.com/key",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"
#EXTINF:2.0,
segment0.ts
#EXT-X-ENDLIST`;
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(body);
      return;
    }

    if (pathname === '/drm/custom-drm.m3u8') {
      const body = `#EXTM3U
#EXT-X-VERSION:5
#EXT-X-TARGETDURATION:2
#EXT-X-KEY:METHOD=AES-128,URI="https://drm.example.com/license",KEYFORMAT="urn:uuid:custom-key-system"
#EXTINF:2.0,
segment0.ts
#EXT-X-ENDLIST`;
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(body);
      return;
    }

    // Auth & Error Endpoints
    if (pathname === '/errors/401-cookie.mp4') {
      if (req.headers.cookie !== 'auth_session=allowed_user_123') {
        this.record(req, 401);
        res.writeHead(401, { 'content-type': 'text/plain' }).end('Authentication Required: Invalid or missing cookie');
        return;
      }
      const sampleFile = path.join(this.fixtureRoot, 'sample.mp4');
      const sampleBuf = fs.readFileSync(sampleFile);
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(sampleBuf.length) }).end(sampleBuf);
      return;
    }

    if (pathname === '/errors/403-forbidden.mp4') {
      this.record(req, 403);
      res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden: Insufficient privileges');
      return;
    }

    if (pathname === '/errors/500-server-error.mpd') {
      this.record(req, 500);
      res.writeHead(500, { 'content-type': 'text/plain' }).end('Internal Server Error');
      return;
    }

    if (pathname === '/errors/zero-byte.mp4') {
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '0' }).end();
      return;
    }

    if (pathname === '/errors/zero-byte.m3u8') {
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'content-length': '0' }).end();
      return;
    }

    if (pathname === '/errors/zero-byte.mpd') {
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'application/dash+xml', 'content-length': '0' }).end();
      return;
    }

    if (pathname === '/errors/malformed.m3u8') {
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end('NOT AN M3U8 FILE - MISSING HEADER');
      return;
    }

    if (pathname === '/errors/malformed.mpd') {
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'application/dash+xml' }).end('<<<UNPARSABLE_BROKEN_XML>>>');
      return;
    }

    if (pathname === '/errors/disconnect.mp4') {
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.write(Buffer.alloc(512, 0x41));
      setTimeout(() => {
        res.destroy();
      }, 50);
      return;
    }

    // Mediasite JSON Endpoints
    if (pathname === '/PlayerService.svc/json/GetPlayerOptions' || pathname === '/api/v1/player/options') {
      // parsePlayerOptions enforces public HTTP(S) URLs (rejecting loopback 127.0.0.1),
      // so the mock presentation advertises a public test origin while preserving paths.
      const mediaOrigin = 'https://mediasite.e2e.test';
      const options = {
        d: {
          Presentation: {
            Title: 'Advanced Systems Lecture 2026',
            Duration: 6000,
            Id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
            Presenters: [{ FirstName: 'Dr. Alan', LastName: 'Turing', DisplayName: 'Dr. Alan Turing' }],
            Streams: [
              {
                StreamType: 0,
                VideoUrls: [
                  {
                    Location: `${mediaOrigin}/mediasite/camera.mp4`,
                    MimeType: 'video/mp4',
                  },
                ],
              },
              {
                StreamType: 1,
                VideoUrls: [
                  {
                    Location: `${mediaOrigin}/mediasite/screen.mp4`,
                    MimeType: 'video/mp4',
                  },
                ],
              },
            ],
            Slides: [
              { Index: 0, TimeMs: 0, Title: 'Introduction', ThumbnailUrl: `${mediaOrigin}/sample.mp4` },
              { Index: 1, TimeMs: 3000, Title: 'Architecture', ThumbnailUrl: `${mediaOrigin}/sample.mp4` },
            ],
            Transcripts: [
              {
                Language: 'eng',
                Location: `${mediaOrigin}/subtitles.srt`,
              },
            ],
          },
        },
      };
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(options));
      return;
    }

    // Subtitles fixture
    if (pathname === '/subtitles.srt') {
      const srt = `1\n00:00:00,000 --> 00:00:03,000\nWelcome to VidDock E2E Testing.\n\n2\n00:00:03,000 --> 00:00:06,000\nLossless capture and playback.\n\n`;
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'text/plain' }).end(srt);
      return;
    }

    if (pathname === '/subtitles.vtt') {
      const vtt = `WEBVTT\n\n00:00.000 --> 00:03.000\nWelcome to VidDock E2E Testing.\n\n00:03.000 --> 00:06.000\nLossless capture and playback.\n`;
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'text/vtt' }).end(vtt);
      return;
    }

    // Static Web Pages for Real-World Scenarios
    if (pathname === '/pages/direct_video.html') {
      const html = `<!DOCTYPE html>
<html>
<head><title>Direct Media Test Page</title></head>
<body>
  <h1>Sample Web Video</h1>
  <video id="player" controls width="640" poster="${this.url}/poster.jpg" src="${this.url}/sample.mp4">
    <source src="${this.url}/sample.mp4" type="video/mp4">
  </video>
</body>
</html>`;
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      return;
    }

    if (pathname === '/pages/mediasite_page.html') {
      const html = `<!DOCTYPE html>
<html>
<head><title>Mediasite Lecture Test Page</title></head>
<body>
  <h1>Mediasite Lecture Stream</h1>
  <div id="mediasite-embed" data-options-url="${this.url}/PlayerService.svc/json/GetPlayerOptions">
    <iframe src="${this.url}/mediasite/player_frame.html"></iframe>
  </div>
</body>
</html>`;
      this.record(req, 200);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      return;
    }

    // 3. Static Fixture Resolution (Cross-Platform Safe)
    const normalizedRoot = path.resolve(this.fixtureRoot);
    // Remove leading slash to resolve inside normalizedRoot
    const cleanPath = pathname.replace(/^\/+/, '');
    const candidateFile = path.resolve(normalizedRoot, cleanPath);

    // Cross-platform sandbox containment check
    const rel = path.relative(normalizedRoot, candidateFile);
    const isInside = !rel.startsWith('..') && !path.isAbsolute(rel);

    // Also support internationalized / unicode paths redirecting to sample.mp4
    let targetFile = candidateFile;
    let customDispositionFilename: string | undefined;

    if (pathname.includes('/hls-fmp4/init.mp4') && !fs.existsSync(candidateFile)) {
      const rootInit = path.resolve(this.fixtureRoot, '../../init.mp4');
      if (fs.existsSync(rootInit)) {
        targetFile = rootInit;
      }
    } else if (!fs.existsSync(candidateFile) || !isInside) {
      if (pathname.includes('/unicode/')) {
        targetFile = path.join(normalizedRoot, 'sample.mp4');
        const fname = path.basename(pathname);
        customDispositionFilename = fname;
      } else {
        this.record(req, 404);
        res.writeHead(404, { 'content-type': 'text/plain' }).end('404 Not Found');
        return;
      }
    }

    if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
      this.record(req, 404);
      res.writeHead(404, { 'content-type': 'text/plain' }).end('404 Not Found');
      return;
    }

    const size = fs.statSync(targetFile).size;
    const ext = path.extname(targetFile).slice(1).toLowerCase();
    const mimeTypes: Record<string, string> = {
      mp4: 'video/mp4',
      webm: 'video/webm',
      m3u8: 'application/vnd.apple.mpegurl',
      mpd: 'application/dash+xml',
      ts: 'video/mp2t',
      m4s: 'video/iso.segment',
      vtt: 'text/vtt',
      srt: 'text/plain',
      json: 'application/json',
      html: 'text/html',
      jpg: 'image/jpeg',
      png: 'image/png',
    };

    const headers: Record<string, string | number> = {
      'content-type': mimeTypes[ext] ?? 'application/octet-stream',
      'accept-ranges': 'bytes',
    };

    if (customDispositionFilename) {
      // RFC 5987 UTF-8 encoded Content-Disposition
      headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(customDispositionFilename)}`;
    }

    let start = 0;
    let end = size - 1;
    let status = 200;

    const rangeHeader = req.headers.range;
    const rangeMatch = /bytes=(\d*)-(\d*)/.exec(String(rangeHeader ?? ''));

    if (rangeMatch && !rule?.ignoreRange) {
      start = rangeMatch[1] ? Number(rangeMatch[1]) : 0;
      end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), size - 1) : size - 1;

      if (start >= size || start > end) {
        this.record(req, 416);
        res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
        return;
      }

      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${size}`;
    }

    headers['content-length'] = end - start + 1;
    this.record(req, status);
    res.writeHead(status, headers);

    const bps = rule?.bytesPerSec;
    const shouldFail = rule?.failCount === undefined || (rule?._hits ?? 0) <= (rule?.failCount ?? 0);
    const truncate = shouldFail ? rule?.truncateAfter : undefined;

    if (!bps && truncate === undefined) {
      fs.createReadStream(targetFile, { start, end }).pipe(res);
      return;
    }

    const fileBuf = fs.readFileSync(targetFile).subarray(start, end + 1);
    const chunk = bps ? Math.max(1024, Math.floor(bps / 10)) : 64 * 1024;
    let sent = 0;
    const limit = truncate !== undefined ? Math.min(truncate, fileBuf.length) : fileBuf.length;

    const pump = () => {
      if (res.destroyed) return;
      if (sent >= limit) {
        if (truncate !== undefined && truncate < fileBuf.length) {
          res.destroy();
        } else {
          res.end();
        }
        return;
      }
      const slice = fileBuf.subarray(sent, Math.min(sent + chunk, limit));
      sent += slice.length;
      res.write(slice);
      setTimeout(pump, bps ? 100 : 0);
    };
    pump();
  }
}
