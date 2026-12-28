import { describe, expect, it, vi } from 'vitest';
import { parseAttributes, isMasterPlaylist, parseHls } from '../src/hls.ts';
import { describeHls, describeDash } from '../src/describe.ts';
import { DASH_LIMITS, expandRepresentationSegments, formatTemplate, parseMpd } from '../src/dash.ts';
import * as urlModule from '../src/url.ts';
import { qualityLabel, sortQualities, dedupeQualities, pickQuality } from '../src/quality.ts';
import {
  isRetryableStatus,
  backoffDelay,
  parseRetryAfter,
  formatBytes,
  formatDuration,
  formatRate,
} from '../src/util.ts';
import {
  isHttpUrl,
  parseUrl,
  resolveUrl,
  getExtension,
  isAdOrTracker,
  isLikelySegment,
  classifyUrl,
  extFromMime,
  dedupeKey,
  routeKey,
  redactUrl,
  isSafeHeaderValue,
  isPrivateOrLocalHostname,
} from '../src/url.ts';

describe('HLS parser (packages/shared/src/hls.ts)', () => {
  it('parseAttributes parses various attributes', () => {
    const raw = 'BANDWIDTH=800000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="audio-group"';
    const attrs = parseAttributes(raw);
    expect(attrs.BANDWIDTH).toBe('800000');
    expect(attrs.RESOLUTION).toBe('1280x720');
    expect(attrs.CODECS).toBe('avc1.4d401f,mp4a.40.2');
    expect(attrs.AUDIO).toBe('audio-group');
  });

  it('throws on non-M3U8 content', () => {
    expect(() => parseHls('invalid playlist', 'https://example.com/')).toThrow(/Not an M3U8 playlist/);
  });

  it('isMasterPlaylist identifies master playlist', () => {
    expect(isMasterPlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500\nvideo.m3u8')).toBe(true);
    expect(isMasterPlaylist('#EXTM3U\n#EXTINF:10,\nsegment1.ts')).toBe(false);
  });

  it('parses master playlist with variants, audio, subtitles, and session drm key', () => {
    const m3u8 = `#EXTM3U
#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-aac",NAME="English",DEFAULT=YES,AUTOSELECT=YES,LANGUAGE="en",URI="audio/en.m3u8",CHANNELS="2"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English Subs",DEFAULT=NO,AUTOSELECT=YES,LANGUAGE="en",URI="subs/en.vtt"
#EXT-X-STREAM-INF:BANDWIDTH=1500000,AVERAGE-BANDWIDTH=1400000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.64002a,mp4a.40.2",AUDIO="audio-aac",SUBTITLES="subs"
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,CODECS="avc1.4d401f"
720p/index.m3u8
`;
    const res = parseHls(m3u8, 'https://example.com/live/master.m3u8');
    expect(res.type).toBe('master');
    if (res.type === 'master') {
      expect(res.variants).toHaveLength(2);
      expect(res.variants[0]!.width).toBe(1920);
      expect(res.variants[0]!.height).toBe(1080);
      expect(res.variants[0]!.frameRate).toBe(60);
      expect(res.variants[0]!.avgBandwidth).toBe(1400000);
      expect(res.variants[0]!.url).toBe('https://example.com/live/1080p/index.m3u8');
      expect(res.audio).toHaveLength(1);
      expect(res.audio[0]!.isDefault).toBe(true);
      expect(res.audio[0]!.autoselect).toBe(true);
      expect(res.subtitles).toHaveLength(1);
      expect(res.drm).toContain('SAMPLE-AES');
    }
  });

  it('parses media playlist with byteranges, encryption keys, maps, and live status', () => {
    const mediaM3u8 = `#EXTM3U
#EXT-X-VERSION:4
#EXT-X-TARGETDURATION:10
#EXT-X-MEDIA-SEQUENCE:42
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key.bin",IV=0x0000000000000000000000000000002A
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXT-X-DISCONTINUITY
#EXTINF:9.5,
#EXT-X-BYTERANGE:1024@0
segment1.ts
#EXTINF:10.0,
#EXT-X-BYTERANGE:2048
segment1.ts
#EXT-X-KEY:METHOD=NONE
#EXTINF:8.0,
segment2.ts
#EXT-X-ENDLIST
`;
    const res = parseHls(mediaM3u8, 'https://example.com/media/playlist.m3u8');
    expect(res.type).toBe('media');
    if (res.type === 'media') {
      expect(res.targetDuration).toBe(10);
      expect(res.endList).toBe(true);
      expect(res.isLive).toBe(false);
      expect(res.playlistType).toBe('VOD');
      expect(res.segments).toHaveLength(3);
      expect(res.segments[0]!.discontinuity).toBe(true);
      expect(res.segments[0]!.key?.method).toBe('AES-128');
      expect(res.segments[0]!.map?.url).toBe('https://example.com/media/init.mp4');
      expect(res.segments[0]!.byteRange).toEqual({ length: 1024, offset: 0 });
      expect(res.segments[1]!.byteRange).toEqual({ length: 2048, offset: 1024 });
      expect(res.segments[2]!.key).toBeUndefined();
      expect(res.totalDuration).toBe(27.5);
    }
  });

  it('detects DRM on AES-128 non-identity and live sliding windows', () => {
    const liveM3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-KEY:METHOD=AES-128,URI="skd://drm.key",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:6.0,
seg100.ts
#EXTINF:6.0,
seg101.ts
`;
    const res = parseHls(liveM3u8, 'https://example.com/live.m3u8');
    expect(res.type).toBe('media');
    if (res.type === 'media') {
      expect(res.isLive).toBe(true);
      expect(res.drm).toContain('requires a DRM license');
    }
  });
});

describe('Describe Media (packages/shared/src/describe.ts)', () => {
  it('describes HLS media playlist correctly', () => {
    const m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:5
#EXTINF:5.0,
video0.ts
#EXTINF:5.0,
video1.ts
#EXT-X-ENDLIST
`;
    const d = describeHls(m3u8, 'https://example.com/video.m3u8');
    expect(d.hasVideo).toBe(true);
    expect(d.hasAudio).toBe(true);
    expect(d.durationSec).toBe(10);
    expect(d.isLive).toBe(false);
  });

  it('describes audio-only HLS media playlist', () => {
    const m3u8 = `#EXTM3U
#EXT-X-TARGETDURATION:5
#EXTINF:5.0,
audio.aac
#EXT-X-ENDLIST
`;
    const d = describeHls(m3u8, 'https://example.com/audio.m3u8');
    expect(d.hasVideo).toBe(false);
    expect(d.hasAudio).toBe(true);
  });

  it('describes master playlist with audio-only variants', () => {
    const m3u8 = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"
audio.m3u8
`;
    const d = describeHls(m3u8, 'https://example.com/master.m3u8');
    expect(d.hasVideo).toBe(false);
    expect(d.hasAudio).toBe(true);
  });

  it('describes DASH manifests and handles edge cases', () => {
    const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" minBufferTime="PT1.5S" type="static" mediaPresentationDuration="PT30S">
  <Period id="1" duration="PT30S">
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <Representation id="v1" bandwidth="1000000" width="1280" height="720" frameRate="30">
        <BaseURL>video_720.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2" lang="en">
      <Representation id="a1" bandwidth="128000">
        <BaseURL>audio_en.mp4</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const d = describeDash(mpd, 'https://example.com/manifest.mpd');
    expect(d.hasVideo).toBe(true);
    expect(d.hasAudio).toBe(true);
    expect(d.qualities).toHaveLength(1);
    expect(d.audioTracks).toHaveLength(1);
    expect(d.durationSec).toBe(30);

    // Multi-period missing video
    const mpdMissingVideo = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period id="1"><AdaptationSet mimeType="video/mp4" codecs="avc1"><Representation id="v1" bandwidth="1000"><BaseURL>v1.mp4</BaseURL></Representation></AdaptationSet></Period>
  <Period id="2"><AdaptationSet mimeType="audio/mp4" codecs="mp4a"><Representation id="a1" bandwidth="100"><BaseURL>a1.mp4</BaseURL></Representation></AdaptationSet></Period>
</MPD>`;
    expect(describeDash(mpdMissingVideo, 'https://example.com/m.mpd').unsupportedReason).toContain(
      'missing video in period 2',
    );

    // Multi-period incompatible video
    const mpdIncompatVideo = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period id="1"><AdaptationSet mimeType="video/mp4" codecs="avc1"><Representation id="v1" bandwidth="1000"><BaseURL>v1.mp4</BaseURL></Representation></AdaptationSet></Period>
  <Period id="2"><AdaptationSet mimeType="video/webm" codecs="vp9"><Representation id="v2" bandwidth="1000"><BaseURL>v2.webm</BaseURL></Representation></AdaptationSet></Period>
</MPD>`;
    expect(describeDash(mpdIncompatVideo, 'https://example.com/m.mpd').unsupportedReason).toContain(
      'incompatible video codecs',
    );

    // Multi-period missing audio
    const mpdMissingAudio = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period id="1"><AdaptationSet mimeType="audio/mp4" codecs="mp4a"><Representation id="a1" bandwidth="100"><BaseURL>a1.mp4</BaseURL></Representation></AdaptationSet></Period>
  <Period id="2"><AdaptationSet mimeType="video/mp4" codecs="avc1"><Representation id="v1" bandwidth="1000"><BaseURL>v1.mp4</BaseURL></Representation></AdaptationSet></Period>
</MPD>`;
    expect(describeDash(mpdMissingAudio, 'https://example.com/m.mpd').unsupportedReason).toContain(
      'missing audio in period 2',
    );

    // Multi-period incompatible audio
    const mpdIncompatAudio = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period id="1"><AdaptationSet mimeType="audio/mp4" codecs="mp4a"><Representation id="a1" bandwidth="100"><BaseURL>a1.mp4</BaseURL></Representation></AdaptationSet></Period>
  <Period id="2"><AdaptationSet mimeType="audio/webm" codecs="opus"><Representation id="a2" bandwidth="100"><BaseURL>a2.webm</BaseURL></Representation></AdaptationSet></Period>
</MPD>`;
    expect(describeDash(mpdIncompatAudio, 'https://example.com/m.mpd').unsupportedReason).toContain(
      'incompatible audio codecs',
    );

    // Audio-only DASH manifest
    const mpdAudioOnly = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period id="1"><AdaptationSet mimeType="audio/mp4" codecs="mp4a"><Representation id="a1" bandwidth="128000"><BaseURL>a1.mp4</BaseURL></Representation></AdaptationSet></Period>
</MPD>`;
    const audioDesc = describeDash(mpdAudioOnly, 'https://example.com/audio.mpd');
    expect(audioDesc.hasVideo).toBe(false);
    expect(audioDesc.hasAudio).toBe(true);

    // Empty DASH manifest
    const mpdEmpty = `<?xml version="1.0" encoding="UTF-8"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"><Period id="1"></Period></MPD>`;
    expect(describeDash(mpdEmpty, 'https://example.com/empty.mpd').unsupportedReason).toContain(
      'no downloadable representations',
    );
  });

  it('detects empty variants in master and media playlists', () => {
    const emptyMaster = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n`;
    expect(describeHls(emptyMaster, 'https://example.com/master.m3u8').unsupportedReason).toBeDefined();

    const emptyMedia = `#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-ENDLIST\n`;
    expect(describeHls(emptyMedia, 'https://example.com/media.m3u8').unsupportedReason).toBe(
      'Playlist contains no segments',
    );
  });
});

describe('Quality helpers (packages/shared/src/quality.ts)', () => {
  it('formats quality labels with fps and bandwidth fallback', () => {
    expect(qualityLabel(1080, 5000000, 60)).toBe('1080p60');
    expect(qualityLabel(720, 2000000, 30)).toBe('720p');
    expect(qualityLabel(undefined, 256000)).toBe('256 kbps');
    expect(qualityLabel()).toBe('Original');
  });

  it('sorts and dedupes qualities', () => {
    const list = [
      { height: 720, bandwidth: 2000, codecs: 'avc1' },
      { height: 1080, bandwidth: 4000, codecs: 'avc1' },
      { height: 1080, bandwidth: 4000, codecs: 'avc1' },
      { height: 1080, bandwidth: 5000, codecs: 'avc1' },
    ];
    const sorted = sortQualities(list);
    expect(sorted[0]!.height).toBe(1080);
    expect(sorted[0]!.bandwidth).toBe(5000);

    const deduped = dedupeQualities(list);
    expect(deduped).toHaveLength(3);
  });

  it('picks appropriate quality based on preference', () => {
    const list = [
      { height: 1080, bandwidth: 4000 },
      { height: 720, bandwidth: 2000 },
      { height: 480, bandwidth: 1000 },
    ];
    expect(pickQuality([], 'best')).toBeUndefined();
    expect(pickQuality(list, 'best')?.height).toBe(1080);
    expect(pickQuality(list, 720)?.height).toBe(720);
    expect(pickQuality(list, 600)?.height).toBe(480);
    expect(pickQuality(list, 240)?.height).toBe(480);

    const bandwidthOnly = [{ bandwidth: 1000 }, { bandwidth: 500 }];
    expect(pickQuality(bandwidthOnly, 720)?.bandwidth).toBe(1000);
  });
});

describe('Utility functions (packages/shared/src/util.ts)', () => {
  it('isRetryableStatus checks retryable HTTP codes', () => {
    expect(isRetryableStatus(408)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(500)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(200)).toBe(false);
    expect(isRetryableStatus(404)).toBe(false);
    expect(isRetryableStatus(403)).toBe(false);
  });

  it('backoffDelay respects boundaries', () => {
    const d1 = backoffDelay(0, 1000, 30000, () => 0.5);
    expect(d1).toBe(750);
    const dMax = backoffDelay(10, 1000, 5000, () => 1);
    expect(dMax).toBe(5000);
  });

  it('parseRetryAfter parses seconds and HTTP dates', () => {
    expect(parseRetryAfter(undefined)).toBeUndefined();
    expect(parseRetryAfter('15')).toBe(15000);
    const future = new Date(Date.now() + 5000).toUTCString();
    const parsed = parseRetryAfter(future, Date.now());
    expect(parsed).toBeGreaterThanOrEqual(4000);
    expect(parsed).toBeLessThanOrEqual(6000);
    expect(parseRetryAfter('not-a-date')).toBeUndefined();
  });

  it('formatBytes formats file sizes correctly', () => {
    expect(formatBytes(undefined)).toBe('—');
    expect(formatBytes(500)).toBe('500 B');
    expect(formatBytes(2048)).toBe('2.00 KB');
    expect(formatBytes(15 * 1024 * 1024)).toBe('15.0 MB');
    expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GB');
  });

  it('formatDuration formats timestamps', () => {
    expect(formatDuration(undefined)).toBe('—');
    expect(formatDuration(-5)).toBe('—');
    expect(formatDuration(45)).toBe('0:45');
    expect(formatDuration(125)).toBe('2:05');
    expect(formatDuration(3665)).toBe('1:01:05');
  });

  it('formatRate formats transfer speeds', () => {
    expect(formatRate(undefined)).toBe('—');
    expect(formatRate(0)).toBe('—');
    expect(formatRate(1024 * 1024)).toBe('1.00 MB/s');
  });
});

describe('URL and Classification helpers (packages/shared/src/url.ts)', () => {
  it('isHttpUrl and parseUrl handle valid and invalid inputs', () => {
    expect(isHttpUrl('https://example.com/test')).toBe(true);
    expect(isHttpUrl('http://localhost:8080')).toBe(true);
    expect(isHttpUrl('ftp://ftp.example.com')).toBe(false);
    expect(isHttpUrl('invalid-url')).toBe(false);
    expect(parseUrl('https://example.com/a', 'https://example.com/b')).toBeDefined();
    expect(parseUrl('::invalid')).toBeUndefined();
  });

  it('resolveUrl and getExtension resolve paths and extensions', () => {
    expect(resolveUrl('seg1.ts', 'https://example.com/path/playlist.m3u8')).toBe('https://example.com/path/seg1.ts');
    expect(getExtension('https://example.com/video.mp4?token=123')).toBe('mp4');
    expect(getExtension('https://example.com/noext')).toBe('');
  });

  it('isAdOrTracker identifies advertising domains and paths', () => {
    expect(isAdOrTracker('https://securepubads.g.doubleclick.net/gampad/ads')).toBe(true);
    expect(isAdOrTracker('https://example.com/vast/adserver')).toBe(true);
    expect(isAdOrTracker('https://example.com/videos/lecture.mp4')).toBe(false);
  });

  it('isLikelySegment detects common segment heuristics', () => {
    expect(isLikelySegment('https://example.com/chunk_001.m4s')).toBe(true);
    expect(isLikelySegment('https://example.com/segment-12.ts')).toBe(true);
    expect(isLikelySegment('https://example.com/init.mp4')).toBe(true);
    expect(isLikelySegment('https://example.com/seg_10.aac')).toBe(true);
    expect(isLikelySegment('https://example.com/video.mp4?bytestart=0&byteend=100')).toBe(true);
    expect(isLikelySegment('https://example.com/video.mp4')).toBe(false);
  });

  it('classifyUrl identifies stream kinds from URL and contentType', () => {
    expect(classifyUrl('https://example.com/stream.m3u8').type).toBe('hls');
    expect(classifyUrl('https://example.com/stream', 'application/x-mpegURL').type).toBe('hls');
    expect(classifyUrl('https://example.com/manifest.mpd').type).toBe('dash');
    expect(classifyUrl('https://example.com/sub.vtt').type).toBe('subtitle');
    expect(classifyUrl('https://example.com/segment.m4s').type).toBe('segment');
    expect(classifyUrl('https://example.com/chunk.ts', 'video/mp2t').type).toBe('segment');
    expect(classifyUrl('https://example.com/chunk.iso', 'video/iso.segment').type).toBe('segment');
    expect(classifyUrl('https://example.com/chunk.ts', 'audio/mp2t').type).toBe('segment');
    expect(classifyUrl('https://example.com/plain.xyz', 'video/mp2t').type).toBe('segment');
    expect(classifyUrl('https://example.com/plain', 'video/webm')).toEqual({
      type: 'direct',
      audioOnly: false,
      ext: 'webm',
    });
    expect(classifyUrl('https://example.com/movie.mp4')).toEqual({
      type: 'direct',
      audioOnly: false,
      ext: 'mp4',
    });
    expect(classifyUrl('https://example.com/track.mp3')).toEqual({
      type: 'direct',
      audioOnly: true,
      ext: 'mp3',
    });
    expect(classifyUrl('https://example.com/audio', 'audio/ogg')).toEqual({
      type: 'direct',
      audioOnly: true,
      ext: 'ogg',
    });
    expect(classifyUrl('https://example.com/file.unknown', 'application/octet-stream')).toEqual({
      type: 'ignore',
    });
  });

  it('extFromMime maps common media mime types', () => {
    expect(extFromMime('video/mp4; codecs="avc1"')).toBe('mp4');
    expect(extFromMime('video/webm')).toBe('webm');
    expect(extFromMime('video/quicktime')).toBe('mov');
    expect(extFromMime('video/x-m4v')).toBe('m4v');
    expect(extFromMime('video/x-matroska')).toBe('mkv');
    expect(extFromMime('video/ogg')).toBe('ogv');
    expect(extFromMime('audio/mpeg')).toBe('mp3');
    expect(extFromMime('audio/mp4')).toBe('m4a');
    expect(extFromMime('audio/x-m4a')).toBe('m4a');
    expect(extFromMime('audio/aac')).toBe('aac');
    expect(extFromMime('audio/ogg')).toBe('ogg');
    expect(extFromMime('audio/opus')).toBe('opus');
    expect(extFromMime('audio/flac')).toBe('flac');
    expect(extFromMime('audio/wav')).toBe('wav');
    expect(extFromMime('audio/x-wav')).toBe('wav');
    expect(extFromMime('audio/webm')).toBe('webm');
    expect(extFromMime('unknown/mime')).toBe('');
  });

  it('dedupeKey strips volatile authentication and caching parameters', () => {
    const tokenA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const tokenB = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
    const u1 = `https://example.com/video.mp4?token=${tokenA}&expire=9999999999&keep=1`;
    const u2 = `https://example.com/video.mp4?keep=1&token=${tokenB}&expire=1999999999`;
    expect(dedupeKey(u1)).toBe(dedupeKey(u2));
    expect(dedupeKey(u1)).toBe('https://example.com/video.mp4?keep=1');
  });

  it('dedupeKey preserves short semantic values (t/e/episode ids)', () => {
    expect(dedupeKey('https://example.com/video.mp4?t=120')).not.toBe(dedupeKey('https://example.com/video.mp4?t=240'));
    expect(dedupeKey('https://example.com/video.mp4?e=1')).not.toBe(dedupeKey('https://example.com/video.mp4?e=2'));
    expect(dedupeKey('https://example.com/video.mp4?episode=42')).toContain('episode=42');
  });

  it('dedupeKey always strips short signed-URL expiry/signature values', () => {
    const u1 = 'https://cdn.example.com/lecture/master.m3u8?Expires=1999999999&Signature=abcdef';
    const u2 = 'https://cdn.example.com/lecture/master.m3u8?Expires=2000000500&Signature=xyz987';
    expect(dedupeKey(u1)).toBe(dedupeKey(u2));
    expect(dedupeKey(u1)).toBe('https://cdn.example.com/lecture/master.m3u8');
  });

  it('dedupeKey keeps ambiguous short params distinct and normalizes query order', () => {
    expect(dedupeKey('https://example.com/v.mp4?t=120&Expires=1&Signature=a')).not.toBe(
      dedupeKey('https://example.com/v.mp4?t=240&Expires=2&Signature=b'),
    );
    expect(dedupeKey('https://example.com/v.mp4?e=1&Signature=a')).not.toBe(
      dedupeKey('https://example.com/v.mp4?e=2&Signature=b'),
    );
    expect(dedupeKey('https://example.com/v.mp4?b=2&Expires=1999999999&Signature=abcdef&a=1')).toBe(
      dedupeKey('https://example.com/v.mp4?a=1&Signature=xyz987&b=2&Expires=2000000500'),
    );
  });

  it('dedupeKey collapses rotating 64-char tokens and new volatile auth names', () => {
    const token = '0123456789abcdef'.repeat(4);
    const rotated = 'fedcba9876543210'.repeat(4);
    expect(dedupeKey(`https://example.com/v.m3u8?access_token=${token}`)).toBe(
      dedupeKey(`https://example.com/v.m3u8?access_token=${rotated}`),
    );
    expect(dedupeKey(`https://example.com/v.m3u8?auth_key=${token}`)).toBe(
      dedupeKey(`https://example.com/v.m3u8?auth_key=${rotated}`),
    );
    expect(dedupeKey(`https://example.com/v.m3u8?jwt=${token}.${token}.${token}`)).toBe(
      dedupeKey(`https://example.com/v.m3u8?jwt=${rotated}.${rotated}.${rotated}`),
    );
    expect(dedupeKey(`https://example.com/v.m3u8?md5=${token}`)).toBe(
      dedupeKey(`https://example.com/v.m3u8?md5=${rotated}`),
    );
    expect(dedupeKey(`https://example.com/v.m3u8?hash=${token}`)).toBe(
      dedupeKey(`https://example.com/v.m3u8?hash=${rotated}`),
    );
  });

  it('dedupeKey strips hdnts and X-Amz-* signed-URL parameters', () => {
    const u1 =
      'https://cdn.example.com/lecture/master.m3u8?hdnts=exp=1999999999~acl=%2F*~hmac=0123456789abcdef' +
      '&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA%2F20260101%2Fus-east-1%2Fs3%2Faws4_request' +
      '&X-Amz-Date=20260101T000000Z&X-Amz-Expires=300&X-Amz-SignedHeaders=host&X-Amz-Signature=abcdef0123456789' +
      '&keep=1';
    const u2 =
      'https://cdn.example.com/lecture/master.m3u8?X-Amz-Signature=fedcba9876543210&X-Amz-Expires=600' +
      '&X-Amz-Date=20260202T000000Z&X-Amz-SignedHeaders=host&X-Amz-Credential=other' +
      '&X-Amz-Algorithm=AWS4-HMAC-SHA256&hdnts=exp=1888888888~acl=%2Fother~hmac=fedcba9876543210&keep=1';
    expect(dedupeKey(u1)).toBe(dedupeKey(u2));
    expect(dedupeKey(u1)).toBe('https://cdn.example.com/lecture/master.m3u8?keep=1');
  });

  it('dedupeKey always ignores tracking params and orders duplicate keys deterministically', () => {
    expect(dedupeKey('https://example.com/video.mp4?utm_source=a&fbclid=xyz&gclid=123&id=7')).toBe(
      'https://example.com/video.mp4?id=7',
    );
    expect(dedupeKey('https://example.com/video.mp4?b=2&a=2&a=1')).toBe(
      dedupeKey('https://example.com/video.mp4?a=1&b=2&a=2'),
    );
    expect(dedupeKey('https://example.com/video.mp4?b=2&a=2&a=1')).toBe('https://example.com/video.mp4?a=1&a=2&b=2');
  });

  it('routeKey normalizes query-only SPA mutations and ignores tracking params', () => {
    expect(routeKey('https://portal.edu/watch/video-new?t=10')).toBe(
      routeKey('https://portal.edu/watch/video-new?t=30'),
    );
    expect(routeKey('https://portal.edu/watch?utm_source=newsletter&id=7')).toBe(
      routeKey('https://portal.edu/watch?id=7&utm_medium=email'),
    );
    expect(routeKey('https://portal.edu/watch?b=2&a=1')).toBe(routeKey('https://portal.edu/watch?a=1&b=2'));
  });

  it('routeKey preserves meaningful query params and distinguishes hash-routed SPA pages', () => {
    expect(routeKey('https://portal.edu/watch?video=A')).not.toBe(routeKey('https://portal.edu/watch?video=B'));
    // Anchor/timestamp navigation inside the same document is not a route change (RECON-B-4).
    expect(routeKey('https://portal.edu/watch#chapter-1')).toBe(routeKey('https://portal.edu/watch#chapter-2'));
    expect(routeKey('https://portal.edu/watch#t=90')).toBe(routeKey('https://portal.edu/watch'));
    // Hash-routed SPAs do change the document route: stale media must be pruned.
    expect(routeKey('https://portal.edu/#/watch/video-1')).not.toBe(routeKey('https://portal.edu/#/watch/video-2'));
    expect(routeKey('https://portal.edu/#!/watch/video-1')).not.toBe(routeKey('https://portal.edu/#!/watch/video-2'));
    expect(routeKey('https://portal.edu/#/watch/video-1')).toBe(routeKey('https://portal.edu/#/watch/video-1'));
  });

  it('redactUrl hides credentials and queries safely', () => {
    expect(redactUrl('https://user:pass@example.com/secret?key=123#frag')).toBe('https://example.com/secret?%E2%80%A6');
    expect(redactUrl('not-a-url')).toBe('[invalid-url]');
  });

  it('isSafeHeaderValue rejects control characters and excessive length', () => {
    expect(isSafeHeaderValue('Bearer token123')).toBe(true);
    expect(isSafeHeaderValue('Bearer bad\r\nHeader: value')).toBe(false);
    expect(isSafeHeaderValue('x'.repeat(20000))).toBe(false);
  });

  it('isPrivateOrLocalHostname catches private hosts incl. IPv4-mapped IPv6 forms', () => {
    expect(isPrivateOrLocalHostname('localhost')).toBe(true);
    expect(isPrivateOrLocalHostname('127.0.0.1')).toBe(true);
    expect(isPrivateOrLocalHostname('10.1.2.3')).toBe(true);
    expect(isPrivateOrLocalHostname('192.168.1.1')).toBe(true);
    expect(isPrivateOrLocalHostname('169.254.10.10')).toBe(true);
    expect(isPrivateOrLocalHostname('[::1]')).toBe(true);
    expect(isPrivateOrLocalHostname('fe80::1')).toBe(true);
    // WHATWG URL canonicalises [::ffff:127.0.0.1] to hex form; both must be rejected.
    expect(isPrivateOrLocalHostname('::ffff:7f00:1')).toBe(true);
    expect(isPrivateOrLocalHostname('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrLocalHostname('64:ff9b::192.168.1.5')).toBe(true);
    expect(isPrivateOrLocalHostname('example.com')).toBe(false);
    expect(isPrivateOrLocalHostname('8.8.8.8')).toBe(false);
    expect(isPrivateOrLocalHostname('2001:4860:4860::8888')).toBe(false);
  });
});

describe('DASH MPD parser (packages/shared/src/dash.ts)', () => {
  it('parses ISO/IEC 23009-1 template specifiers ($Number%d$, $Number%5d$, $Time%04u$)', () => {
    const mpdXml = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S">
  <Period id="1" duration="PT10S">
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <Representation id="rep-num-d" bandwidth="1000000">
        <SegmentTemplate timescale="1000" media="chunk-$Number%d$.m4s" startNumber="1" duration="5000" />
      </Representation>
      <Representation id="rep-num-5d" bandwidth="2000000">
        <SegmentTemplate timescale="1000" media="seg-$Number%5d$.m4s" startNumber="42" duration="5000" />
      </Representation>
      <Representation id="rep-time-04u" bandwidth="3000000">
        <SegmentTemplate timescale="1000" media="time-$Time%04u$.m4s">
          <SegmentTimeline>
            <S t="5" d="2000" />
            <S t="2000" d="3000" />
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const parsed = parseMpd(mpdXml, 'https://example.com/dash/manifest.mpd');
    const reps = parsed.periods[0]!.adaptations[0]!.representations;

    // $Number%d$ with startNumber 1
    const repNumD = reps.find((r) => r.id === 'rep-num-d');
    expect(repNumD).toBeDefined();
    expect(repNumD!.segments[0]!.url).toBe('https://example.com/dash/chunk-1.m4s');
    expect(repNumD!.segments[1]!.url).toBe('https://example.com/dash/chunk-2.m4s');

    // $Number%5d$ with startNumber 42
    const repNum5d = reps.find((r) => r.id === 'rep-num-5d');
    expect(repNum5d).toBeDefined();
    expect(repNum5d!.segments[0]!.url).toBe('https://example.com/dash/seg-00042.m4s');
    expect(repNum5d!.segments[1]!.url).toBe('https://example.com/dash/seg-00043.m4s');

    // $Time%04u$ with time 5 and 2000
    const repTime04u = reps.find((r) => r.id === 'rep-time-04u');
    expect(repTime04u).toBeDefined();
    expect(repTime04u!.segments[0]!.url).toBe('https://example.com/dash/time-0005.m4s');
    expect(repTime04u!.segments[1]!.url).toBe('https://example.com/dash/time-2000.m4s');
  });

  it('extracts Initialization @_range byte range into initRange for SegmentTemplate and SegmentBase', () => {
    const mpdXml = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S">
  <Period id="1" duration="PT10S">
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <Representation id="tpl-init-range" bandwidth="1000000">
        <SegmentTemplate timescale="1000" media="chunk-$Number$.m4s" duration="5000">
          <Initialization sourceURL="init-tpl.mp4" range="0-823" />
        </SegmentTemplate>
      </Representation>
      <Representation id="base-init-range" bandwidth="2000000">
        <BaseURL>single-file.mp4</BaseURL>
        <SegmentBase>
          <Initialization range="bytes=100-500" />
        </SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const parsed = parseMpd(mpdXml, 'https://example.com/dash/manifest.mpd');
    const reps = parsed.periods[0]!.adaptations[0]!.representations;

    const tplRep = reps.find((r) => r.id === 'tpl-init-range');
    expect(tplRep).toBeDefined();
    expect(tplRep!.init).toBe('https://example.com/dash/init-tpl.mp4');
    expect(tplRep!.initRange).toBe('0-823');

    const baseRep = reps.find((r) => r.id === 'base-init-range');
    expect(baseRep).toBeDefined();
    expect(baseRep!.initRange).toBe('100-500');
    expect(baseRep!.singleFile).toBe('https://example.com/dash/single-file.mp4');
  });

  it('falls back omitted or empty SegmentList Initialization@sourceURL and SegmentURL@media to BaseURL', () => {
    const mpdXml = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT8S">
  <Period id="1" duration="PT8S">
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <Representation id="byte-range-inherited" bandwidth="1500000">
        <BaseURL>video.mp4</BaseURL>
        <SegmentList timescale="1000" duration="4000">
          <Initialization range="0-999" />
          <SegmentURL mediaRange="1000-4999" />
          <SegmentURL mediaRange="5000-8999" />
        </SegmentList>
      </Representation>
      <Representation id="empty-attrs-inherited" bandwidth="1200000">
        <BaseURL>empty-attrs.mp4</BaseURL>
        <SegmentList timescale="1000" duration="4000">
          <Initialization sourceURL="" range="0-511" />
          <SegmentURL media="" mediaRange="512-2047" />
        </SegmentList>
      </Representation>
      <Representation id="no-init-element" bandwidth="1000000">
        <BaseURL>no-init.mp4</BaseURL>
        <SegmentList timescale="1000" duration="4000">
          <SegmentURL mediaRange="0-3999" />
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const parsed = parseMpd(mpdXml, 'https://cdn.example.com/media/manifest.mpd');
    const reps = parsed.periods[0]!.adaptations[0]!.representations;

    const inherited = reps.find((r) => r.id === 'byte-range-inherited');
    expect(inherited).toBeDefined();
    expect(inherited!.init).toBe('https://cdn.example.com/media/video.mp4');
    expect(inherited!.initRange).toBe('0-999');
    expect(inherited!.segments).toEqual([
      { url: 'https://cdn.example.com/media/video.mp4', duration: 4, range: '1000-4999' },
      { url: 'https://cdn.example.com/media/video.mp4', duration: 4, range: '5000-8999' },
    ]);

    const emptyAttrs = reps.find((r) => r.id === 'empty-attrs-inherited');
    expect(emptyAttrs).toBeDefined();
    expect(emptyAttrs!.init).toBe('https://cdn.example.com/media/empty-attrs.mp4');
    expect(emptyAttrs!.initRange).toBe('0-511');
    expect(emptyAttrs!.segments).toEqual([
      { url: 'https://cdn.example.com/media/empty-attrs.mp4', duration: 4, range: '512-2047' },
    ]);

    const noInit = reps.find((r) => r.id === 'no-init-element');
    expect(noInit).toBeDefined();
    expect(noInit!.init).toBeUndefined();
    expect(noInit!.initRange).toBeUndefined();
    expect(noInit!.segments).toEqual([
      { url: 'https://cdn.example.com/media/no-init.mp4', duration: 4, range: '0-3999' },
    ]);
  });

  it('resolves explicit SegmentList Initialization@sourceURL and SegmentURL@media relative to BaseURL', () => {
    const mpdXml = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S">
  <Period id="1" duration="PT4S">
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <Representation id="explicit-urls" bandwidth="1500000">
        <BaseURL>streams/</BaseURL>
        <SegmentList timescale="1000" duration="4000">
          <Initialization sourceURL="init.mp4" range="0-799" />
          <SegmentURL media="seg1.m4s" />
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    const parsed = parseMpd(mpdXml, 'https://cdn.example.com/media/manifest.mpd');
    const rep = parsed.periods[0]!.adaptations[0]!.representations[0]!;
    expect(rep.init).toBe('https://cdn.example.com/media/streams/init.mp4');
    expect(rep.initRange).toBe('0-799');
    expect(rep.segments).toEqual([
      { url: 'https://cdn.example.com/media/streams/seg1.m4s', duration: 4, range: undefined },
    ]);
  });
});

describe('DASH MPD parser expansion bounds (packages/shared/src/dash.ts)', () => {
  function timelineMpd(options: {
    periodAttrs?: string;
    mpdAttrs?: string;
    timescale?: number;
    timeline: string;
    media?: string;
  }): string {
    const {
      periodAttrs = 'duration="PT30S"',
      mpdAttrs = 'type="static" mediaPresentationDuration="PT30S"',
      timescale = 1000,
      timeline,
      media = 'seg-$Number$-$Time$.m4s',
    } = options;
    return `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ${mpdAttrs}>
  <Period id="1" ${periodAttrs}>
    <AdaptationSet mimeType="video/mp4" codecs="avc1.4d401f">
      <Representation id="v1" bandwidth="1000000">
        <SegmentTemplate timescale="${timescale}" media="${media}" startNumber="1">
          <SegmentTimeline>${timeline}</SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  }

  it('keeps valid SegmentTimeline expansion byte-for-byte unchanged', () => {
    const parsed = parseMpd(
      timelineMpd({ timeline: '<S t="0" d="2000" r="2"/><S d="4000"/>' }),
      'https://example.com/dash/manifest.mpd',
    );
    const rep = parsed.periods[0]!.adaptations[0]!.representations[0]!;
    expect(rep.segments.map((segment) => segment.url)).toEqual([
      'https://example.com/dash/seg-1-0.m4s',
      'https://example.com/dash/seg-2-2000.m4s',
      'https://example.com/dash/seg-3-4000.m4s',
      'https://example.com/dash/seg-4-6000.m4s',
    ]);
    expect(rep.segments.map((segment) => segment.duration)).toEqual([2, 2, 2, 4]);
    expect(rep.timelineStartSec).toBe(0);
    expect(rep.timelineDurationSec).toBe(10);
  });

  it('rejects SegmentTimeline @d=0 instead of producing an infinite loop', () => {
    expect(() =>
      parseMpd(timelineMpd({ timeline: '<S t="0" d="0" r="-1"/>' }), 'https://example.com/dash/manifest.mpd'),
    ).toThrow(/@d must be a positive finite number/);
  });

  it('rejects open-ended SegmentTimeline when the period duration is unknown', () => {
    expect(() =>
      parseMpd(
        timelineMpd({
          mpdAttrs: 'type="dynamic"',
          periodAttrs: '',
          timeline: '<S t="0" d="2000" r="-1"/>',
        }),
        'https://example.com/live/manifest.mpd',
      ),
    ).toThrow(/requires a determinable period duration/);
  });

  it('rejects huge @r values before expanding repeats', () => {
    expect(() =>
      parseMpd(timelineMpd({ timeline: '<S t="0" d="2000" r="999999999"/>' }), 'https://example.com/dash/manifest.mpd'),
    ).toThrow(new RegExp(`exceeds the ${DASH_LIMITS.maxRepeat} repeat limit`));

    expect(() =>
      parseMpd(
        timelineMpd({ timeline: `<S t="0" d="2000" r="${DASH_LIMITS.maxRepeat + 1}"/>` }),
        'https://example.com/dash/manifest.mpd',
      ),
    ).toThrow(/repeat limit/);
  });

  it('rejects a tiny @d whose open-ended repeat would expand millions of segments', () => {
    expect(() =>
      parseMpd(
        timelineMpd({ timescale: 1_000_000_000, timeline: '<S t="0" d="1" r="-1"/>' }),
        'https://example.com/dash/manifest.mpd',
      ),
    ).toThrow(/would expand to 30000000000 segments/);
  });

  it('rejects huge template padding widths before allocating the padded value', () => {
    expect(() =>
      parseMpd(
        timelineMpd({
          timeline: '<S t="0" d="2000"/>',
          media: 'seg-$Number%1000000000d$.m4s',
        }),
        'https://example.com/dash/manifest.mpd',
      ),
    ).toThrow(/padding width/);
  });

  it('caps template-duration expansion', () => {
    const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT30S">
  <Period id="1" duration="PT30S">
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v1" bandwidth="1000">
        <SegmentTemplate timescale="1000000000" media="seg-$Number$.m4s" duration="1"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    expect(() => parseMpd(mpd, 'https://example.com/dash/manifest.mpd')).toThrow(/@duration would expand/);
  });

  it('caps periods, adaptations per period, representations per adaptation, and total segments', () => {
    const period = (index: number): string =>
      `<Period id="${index}"><AdaptationSet mimeType="video/mp4"><Representation id="v${index}" bandwidth="1"><BaseURL>v${index}.mp4</BaseURL></Representation></AdaptationSet></Period>`;
    const tooManyPeriods = `<MPD>${Array.from({ length: DASH_LIMITS.maxPeriods + 1 }, (_v, i) => period(i)).join('')}</MPD>`;
    expect(() => parseMpd(tooManyPeriods, 'https://example.com/manifest.mpd')).toThrow(/too many periods/);

    const adaptation = (index: number): string =>
      `<AdaptationSet mimeType="video/mp4"><Representation id="v${index}" bandwidth="1"><BaseURL>v${index}.mp4</BaseURL></Representation></AdaptationSet>`;
    const tooManyAdaptations = `<MPD><Period>${Array.from(
      { length: DASH_LIMITS.maxAdaptationsPerPeriod + 1 },
      (_v, i) => adaptation(i),
    ).join('')}</Period></MPD>`;
    expect(() => parseMpd(tooManyAdaptations, 'https://example.com/manifest.mpd')).toThrow(/too many adaptation sets/);

    const representation = (index: number): string =>
      `<Representation id="v${index}" bandwidth="1"><BaseURL>v${index}.mp4</BaseURL></Representation>`;
    const tooManyRepresentations = `<MPD><Period><AdaptationSet mimeType="video/mp4">${Array.from(
      { length: DASH_LIMITS.maxRepresentationsPerAdaptation + 1 },
      (_v, i) => representation(i),
    ).join('')}</AdaptationSet></Period></MPD>`;
    expect(() => parseMpd(tooManyRepresentations, 'https://example.com/manifest.mpd')).toThrow(
      /too many representations/,
    );

    const chunkRep = (index: number): string =>
      `<Representation id="r${index}" bandwidth="1"><SegmentTemplate timescale="1000" media="s-$Number$.m4s" startNumber="1"><SegmentTimeline><S d="1000" r="9999"/></SegmentTimeline></SegmentTemplate></Representation>`;
    const tooManySegments = `<MPD><Period duration="PT10000S"><AdaptationSet mimeType="video/mp4">${Array.from(
      { length: 11 },
      (_v, i) => chunkRep(i),
    ).join('')}</AdaptationSet></Period></MPD>`;
    expect(() => parseMpd(tooManySegments, 'https://example.com/manifest.mpd')).toThrow(/total segments/);
  });
});

describe('DASH MPD lazy segment expansion (packages/shared/src/dash.ts)', () => {
  const multiRepMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period id="0">
    <AdaptationSet id="0" contentType="video" mimeType="video/mp4" codecs="avc1.4d401f">
      <Representation id="v1080" bandwidth="5000000" width="1920" height="1080">
        <SegmentTemplate timescale="1000" initialization="v1080/init.mp4" media="v1080/seg-$RepresentationID$-$Bandwidth$-$Number%04d$-$Time$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="2000" r="9" />
            <S d="4000" />
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
      <Representation id="v720" bandwidth="2500000" width="1280" height="720">
        <SegmentTemplate timescale="1000" initialization="v720/init.mp4" media="v720/seg-$Number$.m4s" startNumber="1" duration="2000" />
      </Representation>
      <Representation id="v360" bandwidth="800000" width="640" height="360">
        <SegmentList timescale="1000" duration="2000">
          <Initialization sourceURL="v360/init.mp4" range="0-511" />
          <SegmentURL media="v360/seg-1.m4s" mediaRange="512-1023" />
          <SegmentURL media="v360/seg-2.m4s" mediaRange="1024-2047" />
        </SegmentList>
      </Representation>
    </AdaptationSet>
    <AdaptationSet id="1" contentType="audio" mimeType="audio/mp4" codecs="mp4a.40.2" lang="en">
      <Representation id="a128" bandwidth="128000">
        <SegmentTemplate timescale="1000" initialization="a128/init.mp4" media="a128/seg-$Number$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="2000" r="11" />
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

  it('skips per-segment URL expansion in describeDash and parseMpd({ expandSegments: false })', () => {
    const resolveSpy = vi.spyOn(urlModule, 'resolveUrl');
    try {
      const lazy = parseMpd(multiRepMpd, 'https://example.com/dash/manifest.mpd', { expandSegments: false });
      const resolvedLazyRefs = resolveSpy.mock.calls.map((c) => c[0]);
      // Only initialization URLs should be resolved; no per-segment URLs.
      expect(resolvedLazyRefs.some((ref) => ref.includes('seg-'))).toBe(false);
      for (const a of lazy.periods[0]!.adaptations) {
        for (const r of a.representations) {
          expect(r.segments).toEqual([]);
        }
      }

      resolveSpy.mockClear();
      const desc = describeDash(multiRepMpd, 'https://example.com/dash/manifest.mpd');
      const resolvedDescRefs = resolveSpy.mock.calls.map((c) => c[0]);
      expect(resolvedDescRefs.some((ref) => ref.includes('seg-'))).toBe(false);
      expect(desc.qualities).toHaveLength(3);
      expect(desc.audioTracks).toHaveLength(1);
      // Duration fallback without @mediaPresentationDuration: 10 * 2s + 4s = 24s
      expect(desc.durationSec).toBe(24);
    } finally {
      resolveSpy.mockRestore();
    }
  });

  it('expandRepresentationSegments matches eager parseMpd output and only expands the chosen representation', () => {
    const eager = parseMpd(multiRepMpd, 'https://example.com/dash/manifest.mpd');
    const lazy = parseMpd(multiRepMpd, 'https://example.com/dash/manifest.mpd', { expandSegments: false });

    expect(lazy.durationSec).toBe(eager.durationSec);
    expect(lazy.isLive).toBe(eager.isLive);

    const eagerVideoReps = eager.periods[0]!.adaptations[0]!.representations;
    const lazyVideoReps = lazy.periods[0]!.adaptations[0]!.representations;

    // Expand only v1080 (SegmentTimeline), v720 (SegmentTemplate @duration), and v360 (SegmentList) one by one
    const expanded1080 = expandRepresentationSegments(lazyVideoReps[0]!);
    expect(expanded1080).toEqual(eagerVideoReps[0]!.segments);
    // Other representations remain unexpanded
    expect(lazyVideoReps[1]!.segments).toEqual([]);
    expect(lazyVideoReps[2]!.segments).toEqual([]);
    expect(lazy.periods[0]!.adaptations[1]!.representations[0]!.segments).toEqual([]);

    // Idempotent second call returns same array reference
    expect(expandRepresentationSegments(lazyVideoReps[0]!)).toBe(expanded1080);

    // SegmentTemplate @duration and SegmentList match eager expansion identically
    expect(expandRepresentationSegments(lazyVideoReps[1]!)).toEqual(eagerVideoReps[1]!.segments);
    expect(expandRepresentationSegments(lazyVideoReps[2]!)).toEqual(eagerVideoReps[2]!.segments);
  });

  it('computes identical durationSec fallback when @mediaPresentationDuration is omitted for SegmentTemplate and SegmentList', () => {
    const templateOnlyMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period id="0" duration="PT10S">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v1" bandwidth="1000000">
        <SegmentTemplate timescale="1000" media="seg-$Number$.m4s" duration="2500" />
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const eagerTpl = parseMpd(templateOnlyMpd, 'https://example.com/manifest.mpd');
    const lazyTpl = parseMpd(templateOnlyMpd, 'https://example.com/manifest.mpd', { expandSegments: false });
    expect(lazyTpl.durationSec).toBe(eagerTpl.durationSec);
    expect(describeDash(templateOnlyMpd, 'https://example.com/manifest.mpd').durationSec).toBe(10);

    const listOnlyMpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">
  <Period id="0">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v1" bandwidth="1000000">
        <SegmentList timescale="1000" duration="3000">
          <SegmentURL media="s1.m4s" />
          <SegmentURL media="s2.m4s" />
          <SegmentURL media="s3.m4s" />
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const eagerList = parseMpd(listOnlyMpd, 'https://example.com/manifest.mpd');
    const lazyList = parseMpd(listOnlyMpd, 'https://example.com/manifest.mpd', { expandSegments: false });
    expect(lazyList.durationSec).toBe(eagerList.durationSec);
    expect(describeDash(listOnlyMpd, 'https://example.com/manifest.mpd').durationSec).toBe(9);
  });

  it('enforces identical validation errors when expandSegments is false', () => {
    const missingMedia = `<MPD><Period duration="PT10S"><AdaptationSet mimeType="video/mp4"><Representation id="v1" bandwidth="1000"><SegmentTemplate timescale="1000" duration="2000"/></Representation></AdaptationSet></Period></MPD>`;
    expect(() => parseMpd(missingMedia, 'https://example.com/m.mpd', { expandSegments: false })).toThrow(
      /SegmentTemplate without @media/,
    );

    const badDuration = `<MPD><Period duration="PT10S"><AdaptationSet mimeType="video/mp4"><Representation id="v1" bandwidth="1000"><SegmentTemplate timescale="1000" media="s-$Number$.m4s" duration="0"/></Representation></AdaptationSet></Period></MPD>`;
    expect(() => parseMpd(badDuration, 'https://example.com/m.mpd', { expandSegments: false })).toThrow(
      /positive finite @duration/,
    );

    const badTimelineD = `<MPD><Period duration="PT10S"><AdaptationSet mimeType="video/mp4"><Representation id="v1" bandwidth="1000"><SegmentTemplate timescale="1000" media="s-$Number$.m4s"><SegmentTimeline><S t="0" d="0"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period></MPD>`;
    expect(() => parseMpd(badTimelineD, 'https://example.com/m.mpd', { expandSegments: false })).toThrow(
      /@d must be a positive finite number/,
    );

    const badPadding = `<MPD><Period duration="PT10S"><AdaptationSet mimeType="video/mp4"><Representation id="v1" bandwidth="1000"><SegmentTemplate timescale="1000" media="s-$Number%999d$.m4s" duration="2000"/></Representation></AdaptationSet></Period></MPD>`;
    expect(() => parseMpd(badPadding, 'https://example.com/m.mpd', { expandSegments: false })).toThrow(/padding width/);

    const noSegInfo = `<MPD><Period duration="PT10S"><AdaptationSet mimeType="video/mp4"><Representation id="v1" bandwidth="1000"/></AdaptationSet></Period></MPD>`;
    expect(() => parseMpd(noSegInfo, 'https://example.com/m.mpd', { expandSegments: false })).toThrow(
      /no segment information/,
    );
  });

  it('pre-substitutes RepresentationID, Bandwidth, and escaped $$ without double-unescaping', () => {
    const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S">
  <Period id="0" duration="PT4S">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="rep-$Number$" bandwidth="500000">
        <SegmentTemplate timescale="1000" media="$$Number$$-$RepresentationID$-$Bandwidth%08d$-$Number%03d$.m4s" startNumber="7" duration="2000" />
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const parsed = parseMpd(mpd, 'https://example.com/dash/manifest.mpd');
    const rep = parsed.periods[0]!.adaptations[0]!.representations[0]!;
    const expected0 = formatTemplate('$$Number$$-$RepresentationID$-$Bandwidth%08d$-$Number%03d$.m4s', {
      id: 'rep-$Number$',
      bandwidth: 500000,
      number: 7,
      time: 0,
    });
    const expected1 = formatTemplate('$$Number$$-$RepresentationID$-$Bandwidth%08d$-$Number%03d$.m4s', {
      id: 'rep-$Number$',
      bandwidth: 500000,
      number: 8,
      time: 2000,
    });
    expect(rep.segments[0]!.url).toBe(`https://example.com/dash/${expected0}`);
    expect(rep.segments[1]!.url).toBe(`https://example.com/dash/${expected1}`);
  });
});
