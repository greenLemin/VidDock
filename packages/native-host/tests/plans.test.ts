import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assembleStream,
  assertDownloadableHls,
  decryptSegment,
  defaultIv,
  hexIv,
  parseRange,
  planTrack,
  UserFacingError,
} from '../src/plans.ts';
import type { PlanContext, StreamPlan } from '../src/plans.ts';
import { HttpClient } from '../src/http.ts';

describe('packages/native-host: plans.ts', () => {
  it('hexIv validates and pads IV representations', () => {
    expect(hexIv(undefined)).toBeUndefined();
    expect(hexIv('')).toBeUndefined();

    const iv32 = '0123456789abcdef0123456789abcdef';
    const res = hexIv(iv32);
    expect(res).toBeDefined();
    expect(res?.toString('hex')).toBe(iv32);

    // Leading 0x
    const resPrefixed = hexIv(`0x${iv32}`);
    expect(resPrefixed?.toString('hex')).toBe(iv32);

    // Padding if shorter
    const short = '0x1a2b';
    const resShort = hexIv(short);
    expect(resShort?.toString('hex')).toBe('00000000000000000000000000001a2b');

    // Invalid hex
    expect(() => hexIv('0xZZZZ')).toThrow(UserFacingError);
    try {
      hexIv('0xZZZZ');
    } catch (e) {
      expect((e as UserFacingError).code).toBe('BAD_PLAYLIST');
    }
  });

  it('defaultIv encodes sequence numbers in big-endian format', () => {
    const iv0 = defaultIv(0);
    expect(iv0.length).toBe(16);
    expect(iv0.every((b) => b === 0)).toBe(true);

    const iv1 = defaultIv(1);
    expect(iv1.readUInt32BE(12)).toBe(1);

    const ivBig = defaultIv(2 ** 32 + 5);
    expect(ivBig.readUInt32BE(8)).toBe(1);
    expect(ivBig.readUInt32BE(12)).toBe(5);
  });

  it('parseRange extracts byte offset and length', () => {
    expect(parseRange(undefined)).toBeUndefined();
    expect(parseRange('')).toBeUndefined();
    expect(parseRange('invalid')).toBeUndefined();

    expect(parseRange('bytes=0-499')).toEqual({ offset: 0, length: 500 });
    expect(parseRange('500-999')).toEqual({ offset: 500, length: 500 });
    expect(parseRange('bytes=100-200')).toEqual({ offset: 100, length: 101 });
  });

  it('decryptSegment decrypts AES-128-CBC ciphertext and handles decryption errors', () => {
    const key = crypto.randomBytes(16);
    const iv = crypto.randomBytes(16);
    const plaintext = Buffer.from('VidDock HLS media chunk data payload with padding');

    const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

    const decrypted = decryptSegment(ciphertext, key, iv);
    expect(decrypted.toString()).toBe(plaintext.toString());

    // Corrupted ciphertext/key
    const badKey = crypto.randomBytes(16);
    expect(() => decryptSegment(ciphertext, badKey, iv)).toThrow();
  });

  it('assertDownloadableHls checks DRM and empty segments', () => {
    expect(() =>
      assertDownloadableHls({
        type: 'media',
        targetDuration: 2,
        totalDuration: 10,
        isLive: false,
        endList: true,
        segments: [],
        drm: 'Widevine DRM detected',
      }),
    ).toThrow(UserFacingError);

    expect(() =>
      assertDownloadableHls({
        type: 'media',
        targetDuration: 2,
        totalDuration: 10,
        isLive: false,
        endList: true,
        segments: [],
      }),
    ).toThrow('Playlist contains no segments');
  });

  it('assembleStream concatenates part files, skips missing, and handles errors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-assemble-'));
    try {
      const part1 = path.join(tmpDir, '000.seg');
      const part2 = path.join(tmpDir, '001.seg');
      const part3 = path.join(tmpDir, '002.seg'); // Missing

      fs.writeFileSync(part1, Buffer.from('PART1_CONTENT_'));
      fs.writeFileSync(part2, Buffer.from('PART2_CONTENT'));

      const stream: StreamPlan = {
        id: 'main',
        kind: 'video',
        file: path.join(tmpDir, 'assembled.ts'),
        parts: [
          { url: 'http://example.com/1.ts', dest: part1 },
          { url: 'http://example.com/2.ts', dest: part2 },
          { url: 'http://example.com/3.ts', dest: part3 },
        ],
      };

      const res = await assembleStream(stream);
      expect(res.totalParts).toBe(3);
      expect(res.assembledParts).toBe(2);
      expect(res.skippedParts).toBe(1);

      expect(fs.existsSync(stream.file)).toBe(true);
      expect(fs.readFileSync(stream.file, 'utf8')).toBe('PART1_CONTENT_PART2_CONTENT');

      // Direct stream should return without assembly
      const directStream: StreamPlan = {
        id: 'direct',
        kind: 'video',
        file: part1,
        direct: true,
        parts: [{ url: 'http://example.com/direct.mp4', dest: part1 }],
      };
      const directRes = await assembleStream(directStream);
      expect(directRes.assembledParts).toBe(1);

      // All missing parts throws BAD_MEDIA
      const allMissingStream: StreamPlan = {
        id: 'missing',
        kind: 'video',
        file: path.join(tmpDir, 'missing.ts'),
        parts: [{ url: 'http://example.com/none.ts', dest: path.join(tmpDir, 'nonexistent.seg') }],
      };
      await expect(assembleStream(allMissingStream)).rejects.toThrow('No stream segments could be assembled');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('planTrack plans direct audio and video URLs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-direct-'));
    const dummyClient = new HttpClient(
      { userAgent: 'test' },
      {
        maxRetries: 1,
        retryBaseMs: 10,
        segmentConcurrency: 1,
      },
    );
    const ctx: PlanContext = {
      client: dummyClient,
      workDir: tmpDir,
      signal: new AbortController().signal,
      trackIndex: 0,
    };

    try {
      // 1. Direct MP4 video
      const videoPlan = await planTrack(
        { type: 'direct', url: 'https://example.com/video.mp4', label: 'Main Video' },
        ctx,
      );
      expect(videoPlan.originalExt).toBe('mp4');
      expect(videoPlan.streams.length).toBe(1);
      expect(videoPlan.streams[0]!.kind).toBe('muxed');
      expect(videoPlan.streams[0]!.direct).toBe(true);

      // 2. Direct MP3 audio
      const audioPlan = await planTrack(
        { type: 'direct', url: 'https://example.com/audio.mp3', label: 'Microphone' },
        ctx,
      );
      expect(audioPlan.originalExt).toBe('mp3');
      expect(audioPlan.streams[0]!.kind).toBe('audio');

      // 3. Fallback for unknown extension
      const fallbackPlan = await planTrack(
        { type: 'direct', url: 'https://example.com/stream?query=1', label: 'Stream' },
        ctx,
      );
      expect(fallbackPlan.originalExt).toBe('mp4');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('planTrack plans HLS media and master playlists', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-hls-'));
    const controller = new AbortController();

    const mediaPlaylist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:3
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key.bin",IV=0x0123456789abcdef0123456789abcdef
#EXTINF:6.0,
seg0.ts
#EXTINF:4.0,
seg1.ts
#EXT-X-ENDLIST`;

    const masterPlaylist = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-aac",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="audio-aac"
video_720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="audio-aac"
video_1080p.m3u8`;

    const mockClient = {
      getText: async (url: string) => {
        if (url.includes('master.m3u8')) return { text: masterPlaylist, finalUrl: url };
        return { text: mediaPlaylist, finalUrl: url };
      },
    } as unknown as HttpClient;

    const ctx: PlanContext = {
      client: mockClient,
      workDir: tmpDir,
      signal: controller.signal,
      trackIndex: 0,
    };

    try {
      // 1. Single media playlist
      const mediaPlan = await planTrack(
        { type: 'hls', url: 'https://example.com/video.m3u8', label: 'Single Media' },
        ctx,
      );
      expect(mediaPlan.streams.length).toBe(1);
      expect(mediaPlan.streams[0]!.parts.length).toBe(2);
      expect(mediaPlan.streams[0]!.parts[0]!.key?.url).toBe('https://example.com/key.bin');

      // 2. Master playlist with variant and audio group
      const masterPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/master.m3u8',
          variantUrl: 'https://example.com/video_1080p.m3u8',
          label: 'Master Video',
        },
        ctx,
      );
      expect(masterPlan.streams.length).toBe(2); // Video + Audio
      expect(masterPlan.streams[0]!.kind).toBe('video');
      expect(masterPlan.streams[1]!.kind).toBe('audio');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('planTrack plans DASH manifest', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-dash-'));
    const mpdContent = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" minBufferTime="PT1.5S" type="static" mediaPresentationDuration="PT30S">
  <Period id="0">
    <AdaptationSet contentType="video" mimeType="video/mp4" codecs="avc1.64001f">
      <Representation id="video_1080" bandwidth="3000000" width="1920" height="1080">
        <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.mp4" media="chunk-$RepresentationID$-$Number$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="10000" r="2" />
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" codecs="mp4a.40.2">
      <Representation id="audio_en" bandwidth="128000">
        <SegmentTemplate timescale="1000" initialization="init-audio.mp4" media="chunk-audio-$Number$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="10000" r="2" />
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const mockClient = {
      getText: async (url: string) => ({ text: mpdContent, finalUrl: url }),
    } as unknown as HttpClient;

    const ctx: PlanContext = {
      client: mockClient,
      workDir: tmpDir,
      signal: new AbortController().signal,
      trackIndex: 0,
    };

    try {
      const dashPlan = await planTrack(
        {
          type: 'dash',
          url: 'https://example.com/manifest.mpd',
          videoRepId: 'video_1080',
          audioRepId: 'audio_en',
          label: 'DASH Stream',
        },
        ctx,
      );
      expect(dashPlan.streams.length).toBe(2);
      expect(dashPlan.streams[0]!.kind).toBe('video');
      expect(dashPlan.streams[1]!.kind).toBe('audio');
      // 1 init segment + 3 media segments = 4 parts per stream
      expect(dashPlan.streams[0]!.parts.length).toBe(4);
      expect(dashPlan.streams[0]!.parts[0]!.isInit).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('planTrack handles single-file DASH and rejects multi-period codec incompatibilities', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-dash-incompat-'));
    // Multi-period with incompatible codecs: Period 1 is avc1, Period 2 is vp09
    const multiPeriodMpd = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" minBufferTime="PT1.5S" type="static" mediaPresentationDuration="PT30S">
  <Period id="p1">
    <AdaptationSet contentType="video" mimeType="video/mp4" codecs="avc1.64001f">
      <Representation id="v1" bandwidth="2000000">
        <BaseURL>video1.mp4</BaseURL>
        <SegmentBase indexRange="0-500">
          <Initialization range="0-200" />
        </SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
  <Period id="p2">
    <AdaptationSet contentType="video" mimeType="video/webm" codecs="vp09.00.10.08">
      <Representation id="v2" bandwidth="2000000">
        <BaseURL>video2.webm</BaseURL>
        <SegmentBase indexRange="0-500">
          <Initialization range="0-200" />
        </SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const mockClient = {
      getText: async (url: string) => ({ text: multiPeriodMpd, finalUrl: url }),
    } as unknown as HttpClient;

    const ctx: PlanContext = {
      client: mockClient,
      workDir: tmpDir,
      signal: new AbortController().signal,
      trackIndex: 0,
    };

    try {
      await expect(
        planTrack(
          {
            type: 'dash',
            url: 'https://example.com/multi.mpd',
            videoRepId: 'v1',
            label: 'Incompatible DASH',
          },
          ctx,
        ),
      ).rejects.toMatchObject({ code: 'UNSUPPORTED_MULTIPERIOD' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('assembleStream catches ENOSPC and throws DISK_FULL', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-assemble-enospc-'));
    const partFile = path.join(tmpDir, '000.seg');
    fs.writeFileSync(partFile, 'segment data');

    const stream: StreamPlan = {
      id: 'main',
      kind: 'video',
      file: path.join(tmpDir, 'out.ts'),
      parts: [{ url: 'https://example.com/1.ts', dest: partFile }],
    };

    const origOpen = fs.promises.open;
    // Simulate ENOSPC on write
    fs.promises.open = async () => {
      const err = Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      throw err;
    };

    try {
      await expect(assembleStream(stream)).rejects.toThrow('Disk is full while assembling the download');
    } finally {
      fs.promises.open = origOpen;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('planTrack handles number-based SegmentTemplate without SegmentTimeline', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-dash-number-'));
    const numberBasedMpd = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" minBufferTime="PT1.5S" type="static" mediaPresentationDuration="PT10S">
  <Period id="0">
    <AdaptationSet contentType="video" mimeType="video/mp4" codecs="avc1.64001f">
      <SegmentTemplate timescale="1000" duration="2000" initialization="init.mp4" media="chunk-$Number$.m4s" startNumber="1" />
      <Representation id="v1" bandwidth="1500000" width="1280" height="720" />
    </AdaptationSet>
  </Period>
</MPD>`;

    const mockClient = {
      getText: async (url: string) => ({ text: numberBasedMpd, finalUrl: url }),
    } as unknown as HttpClient;

    const ctx: PlanContext = {
      client: mockClient,
      workDir: tmpDir,
      signal: new AbortController().signal,
      trackIndex: 0,
    };

    try {
      const plan = await planTrack({ type: 'dash', url: 'https://example.com/number.mpd', label: 'DASH Number' }, ctx);
      expect(plan.streams.length).toBe(1);
      // duration 10s with 2s segments = 5 segments + 1 init = 6 parts
      expect(plan.streams[0]!.parts.length).toBe(6);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('planTrack honors audioOnly for HLS media and master playlists', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-hls-audio-only-'));
    const controller = new AbortController();
    const mediaPlaylist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:3
#EXTINF:6.0,
audio-seg0.aac
#EXT-X-ENDLIST`;
    const masterPlaylist = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-aac",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="audio-aac"
video_720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="audio-aac"
video_1080p.m3u8`;
    const requested: string[] = [];
    const mockClient = {
      getText: async (url: string) => {
        requested.push(url);
        if (url.includes('master.m3u8')) return { text: masterPlaylist, finalUrl: url };
        return { text: mediaPlaylist, finalUrl: url };
      },
    } as unknown as HttpClient;
    const ctx: PlanContext = { client: mockClient, workDir: tmpDir, signal: controller.signal, trackIndex: 0 };

    try {
      const mediaPlan = await planTrack({ type: 'hls', url: 'https://example.com/audio.m3u8', audioOnly: true }, ctx);
      expect(mediaPlan.streams).toHaveLength(1);
      expect(mediaPlan.streams[0]!.kind).toBe('audio');

      const masterPlan = await planTrack(
        { type: 'hls', url: 'https://example.com/master.m3u8', audioOnly: true, label: 'Audio only' },
        ctx,
      );
      expect(masterPlan.streams).toHaveLength(1);
      expect(masterPlan.streams[0]!.kind).toBe('audio');
      expect(requested).toContain('https://example.com/audio.m3u8');
      expect(requested.some((u) => u.includes('video_'))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('treats variantUrl equal to the playlist URL as auto-select', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-hls-auto-'));
    const mediaPlaylist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXTINF:6.0,
seg0.ts
#EXT-X-ENDLIST`;
    const masterPlaylist = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720
video_720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080
video_1080p.m3u8`;
    const mockClient = {
      getText: async (url: string) => ({
        text: url.includes('master.m3u8') ? masterPlaylist : mediaPlaylist,
        finalUrl: url,
      }),
    } as unknown as HttpClient;
    const ctx: PlanContext = {
      client: mockClient,
      workDir: tmpDir,
      signal: new AbortController().signal,
      trackIndex: 0,
    };

    try {
      const plan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/master.m3u8',
          variantUrl: 'https://example.com/master.m3u8',
        },
        ctx,
      );
      expect(plan.streams).toHaveLength(1);
      expect(plan.streams[0]!.kind).toBe('muxed');
      // Best variant is selected instead of trying to parse the master as a media playlist.
      expect(plan.streams[0]!.parts[0]!.url).toBe('https://example.com/seg0.ts');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('planTrack honors audioOnly for DASH and never selects a video representation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-dash-audio-only-'));
    const mpdContent = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S">
  <Period id="0">
    <AdaptationSet contentType="video" mimeType="video/mp4" codecs="avc1.64001f">
      <Representation id="video_1080" bandwidth="3000000" width="1920" height="1080">
        <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.mp4" media="v-$Number$.m4s">
          <SegmentTimeline><S t="0" d="2000" r="4" /></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" codecs="mp4a.40.2">
      <Representation id="audio_en" bandwidth="128000">
        <SegmentTemplate timescale="1000" initialization="init-$RepresentationID$.mp4" media="a-$Number$.m4s">
          <SegmentTimeline><S t="0" d="2000" r="4" /></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const mockClient = {
      getText: async (url: string) => ({ text: mpdContent, finalUrl: url }),
    } as unknown as HttpClient;
    const ctx: PlanContext = {
      client: mockClient,
      workDir: tmpDir,
      signal: new AbortController().signal,
      trackIndex: 0,
    };

    try {
      const plan = await planTrack(
        { type: 'dash', url: 'https://example.com/manifest.mpd', audioOnly: true, videoRepId: 'video_1080' },
        ctx,
      );
      expect(plan.streams).toHaveLength(1);
      expect(plan.streams[0]!.kind).toBe('audio');
      expect(plan.streams[0]!.parts.some((p) => p.url.includes('v-'))).toBe(false);
      expect(plan.streams[0]!.parts.some((p) => p.url.includes('a-'))).toBe(true);

      const normalPlan = await planTrack(
        { type: 'dash', url: 'https://example.com/manifest.mpd', videoRepId: 'video_1080' },
        ctx,
      );
      expect(normalPlan.streams.map((s) => s.kind)).toEqual(['video', 'audio']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('scopes HLS audio rendition selection to the selected variant AUDIO group', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-hls-audio-group-'));
    const mediaPlaylist = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-VERSION:3
#EXTINF:6.0,
seg0.ts
#EXT-X-ENDLIST`;

    // Master with:
    // - "muxed-group": EXT-X-MEDIA without URI (audio muxed into variant per RFC 8216)
    // - "external-group": EXT-X-MEDIA with external URI
    // - "mixed-group": DEFAULT=YES muxed entry (no URI) alongside alternate-language external URI
    // - a variant with no AUDIO attribute at all (muxed)
    const mixedMaster = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="muxed-group",NAME="Muxed",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="external-group",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio_ext.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="mixed-group",NAME="Default Muxed",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="mixed-group",NAME="Spanish Alt",DEFAULT=NO,AUTOSELECT=YES,URI="audio_es.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="muxed-group"
video_muxed_group.m3u8?token=new1
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=960x540
video_no_audio_attr.m3u8?token=new2
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="mixed-group"
video_mixed_group.m3u8?token=new3
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="external-group"
video_demuxed.m3u8?token=new4`;

    const allDemuxedMaster = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="external-group",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio_ext.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="external-group"
video_720p.m3u8?token=new1
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="external-group"
video_1080p.m3u8?token=new2`;

    const requested: string[] = [];
    const mockClient = {
      getText: async (url: string) => {
        requested.push(url);
        if (url.includes('mixed-master.m3u8')) return { text: mixedMaster, finalUrl: url };
        if (url.includes('demuxed-master.m3u8')) return { text: allDemuxedMaster, finalUrl: url };
        return { text: mediaPlaylist, finalUrl: url };
      },
    } as unknown as HttpClient;

    const ctx: PlanContext = {
      client: mockClient,
      workDir: tmpDir,
      signal: new AbortController().signal,
      trackIndex: 0,
    };

    try {
      // 1. Muxed variant referencing an AUDIO group without URI alongside an unrelated external group
      const muxedGroupPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/mixed-master.m3u8',
          variantUrl: 'https://example.com/video_muxed_group.m3u8?token=new1',
        },
        ctx,
      );
      expect(muxedGroupPlan.streams).toHaveLength(1);
      expect(muxedGroupPlan.streams[0]!.kind).toBe('muxed');
      expect(requested.some((u) => u.includes('audio_ext.m3u8'))).toBe(false);

      // 2. Muxed variant with no AUDIO attribute alongside an external audio group
      const noAudioAttrPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/mixed-master.m3u8',
          variantUrl: 'https://example.com/video_no_audio_attr.m3u8?token=new2',
        },
        ctx,
      );
      expect(noAudioAttrPlan.streams).toHaveLength(1);
      expect(noAudioAttrPlan.streams[0]!.kind).toBe('muxed');

      // 3. Mixed AUDIO group with DEFAULT=YES muxed entry and alternate-language external URI
      const mixedGroupPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/mixed-master.m3u8',
          variantUrl: 'https://example.com/video_mixed_group.m3u8?token=new3',
        },
        ctx,
      );
      expect(mixedGroupPlan.streams).toHaveLength(1);
      expect(mixedGroupPlan.streams[0]!.kind).toBe('muxed');

      // 4. Demuxed variant referencing an AUDIO group with URI
      const demuxedPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/mixed-master.m3u8',
          variantUrl: 'https://example.com/video_demuxed.m3u8?token=new4',
        },
        ctx,
      );
      expect(demuxedPlan.streams.map((s) => s.kind)).toEqual(['video', 'audio']);
      expect(demuxedPlan.streams[1]!.pollUrl).toBe('https://example.com/audio_ext.m3u8');

      // 5. Unmatched tokenized variantUrl matching a muxed variant via dedupeKey -> stays muxed
      const rotatedMuxedPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/mixed-master.m3u8',
          variantUrl: 'https://example.com/video_muxed_group.m3u8?token=old1',
        },
        ctx,
      );
      expect(rotatedMuxedPlan.streams).toHaveLength(1);
      expect(rotatedMuxedPlan.streams[0]!.kind).toBe('muxed');

      // 6. Unmatched tokenized variantUrl matching a demuxed variant via dedupeKey -> attaches group audio
      const rotatedDemuxedPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/mixed-master.m3u8',
          variantUrl: 'https://example.com/video_demuxed.m3u8?token=old4',
        },
        ctx,
      );
      expect(rotatedDemuxedPlan.streams.map((s) => s.kind)).toEqual(['video', 'audio']);
      expect(rotatedDemuxedPlan.streams[1]!.pollUrl).toBe('https://example.com/audio_ext.m3u8');

      // 7. Completely unmatched variantUrl on a mixed master -> stays muxed
      const unknownOnMixedPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/mixed-master.m3u8',
          variantUrl: 'https://example.com/video_other.m3u8?token=abc',
        },
        ctx,
      );
      expect(unknownOnMixedPlan.streams).toHaveLength(1);
      expect(unknownOnMixedPlan.streams[0]!.kind).toBe('muxed');

      // 8. Completely unmatched variantUrl on an all-demuxed master -> attaches fallback external audio
      const unknownOnAllDemuxedPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/demuxed-master.m3u8',
          variantUrl: 'https://example.com/video_other.m3u8?token=abc',
        },
        ctx,
      );
      expect(unknownOnAllDemuxedPlan.streams.map((s) => s.kind)).toEqual(['video', 'audio']);
      expect(unknownOnAllDemuxedPlan.streams[1]!.pollUrl).toBe('https://example.com/audio_ext.m3u8');

      // 9. Explicit track.audioUrl is still honored on a muxed variant
      const explicitAudioPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/mixed-master.m3u8',
          variantUrl: 'https://example.com/video_muxed_group.m3u8?token=new1',
          audioUrl: 'https://example.com/audio_es.m3u8',
        },
        ctx,
      );
      expect(explicitAudioPlan.streams.map((s) => s.kind)).toEqual(['video', 'audio']);
      expect(explicitAudioPlan.streams[1]!.pollUrl).toBe('https://example.com/audio_es.m3u8');

      // 10. audioOnly: true without a variant still falls back to an external audio rendition
      const audioOnlyPlan = await planTrack(
        {
          type: 'hls',
          url: 'https://example.com/mixed-master.m3u8',
          audioOnly: true,
        },
        ctx,
      );
      expect(audioOnlyPlan.streams).toHaveLength(1);
      expect(audioOnlyPlan.streams[0]!.kind).toBe('audio');
      expect(audioOnlyPlan.streams[0]!.pollUrl).toBe('https://example.com/audio_ext.m3u8');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
