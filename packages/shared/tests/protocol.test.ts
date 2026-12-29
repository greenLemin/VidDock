import { describe, expect, it } from 'vitest';
import { validateDownloadRequest } from '../src/protocol.ts';
import type { DualStreamLayout } from '../src/types.ts';

describe('validateDownloadRequest', () => {
  const baseRequest = {
    taskId: 'task-1234_abc',
    title: 'Lecture Video',
    fileName: 'lecture_video',
    container: 'mp4',
    tracks: [
      {
        type: 'direct',
        url: 'https://example.com/video.mp4',
        label: 'Video',
      },
    ],
    subtitles: [],
    subtitleMode: 'none',
    headers: {},
    options: {
      segmentConcurrency: 4,
      maxRetries: 3,
      retryBaseMs: 500,
    },
  };

  it('accepts a valid request without layout', () => {
    const validated = validateDownloadRequest(baseRequest);
    expect(validated.taskId).toBe('task-1234_abc');
    expect(validated.container).toBe('mp4');
    expect(validated.layout).toBeUndefined();
  });

  const validLayouts: DualStreamLayout[] = ['separate', 'side-by-side', 'pip', 'multi-track'];
  it.each(validLayouts)('accepts valid layout: %s', (layout) => {
    const validated = validateDownloadRequest({ ...baseRequest, layout });
    expect(validated.layout).toBe(layout);
  });

  it('rejects unsupported string layout values', () => {
    expect(() => validateDownloadRequest({ ...baseRequest, layout: 'grid' })).toThrow(
      'Invalid request: layout unsupported',
    );
    expect(() => validateDownloadRequest({ ...baseRequest, layout: 'vertical' })).toThrow(
      'Invalid request: layout unsupported',
    );
    expect(() => validateDownloadRequest({ ...baseRequest, layout: 'unknown' })).toThrow(
      'Invalid request: layout unsupported',
    );
  });

  it('rejects non-string layout values', () => {
    expect(() => validateDownloadRequest({ ...baseRequest, layout: 123 })).toThrow(
      'Invalid request: layout unsupported',
    );
    expect(() => validateDownloadRequest({ ...baseRequest, layout: {} })).toThrow(
      'Invalid request: layout unsupported',
    );
  });

  it('rejects invalid taskId characters', () => {
    expect(() => validateDownloadRequest({ ...baseRequest, taskId: 'bad task!' })).toThrow(
      'Invalid request: taskId has illegal characters',
    );
  });

  it('accepts a runId generation and rejects illegal characters', () => {
    const validated = validateDownloadRequest({ ...baseRequest, runId: 'run-1234_abc' });
    expect(validated.runId).toBe('run-1234_abc');
    expect(() => validateDownloadRequest({ ...baseRequest, runId: 'bad run!' })).toThrow(
      'Invalid request: runId has illegal characters',
    );
  });

  it('rejects empty tracks array', () => {
    expect(() => validateDownloadRequest({ ...baseRequest, tracks: [] })).toThrow(
      'Invalid request: tracks must have 1..8 entries',
    );
  });

  it('rejects unsupported container', () => {
    expect(() => validateDownloadRequest({ ...baseRequest, container: 'avi' })).toThrow(
      'Invalid request: container unsupported',
    );
  });

  it('validates subtitles and subtitleMode', () => {
    const withSubs = {
      ...baseRequest,
      subtitles: [{ url: 'https://example.com/subs.vtt', language: 'en', label: 'English' }],
      subtitleMode: 'embed',
    };
    const validated = validateDownloadRequest(withSubs);
    expect(validated.subtitleMode).toBe('embed');
    expect(validated.subtitles).toHaveLength(1);
    expect(validated.subtitles[0]?.language).toBe('en');
  });

  describe('segmentToleranceRate and live options validation', () => {
    it('accepts valid segmentToleranceRate numbers', () => {
      const v1 = validateDownloadRequest({
        ...baseRequest,
        options: { ...baseRequest.options, segmentToleranceRate: 0.05 },
      });
      expect(v1.options.segmentToleranceRate).toBe(0.05);

      const v2 = validateDownloadRequest({
        ...baseRequest,
        options: { ...baseRequest.options, segmentToleranceRate: 0 },
      });
      expect(v2.options.segmentToleranceRate).toBe(0);

      const v3 = validateDownloadRequest({
        ...baseRequest,
        options: { ...baseRequest.options, segmentToleranceRate: 1 },
      });
      expect(v3.options.segmentToleranceRate).toBe(1);
    });

    it('defaults segmentToleranceRate to 0.02 when omitted', () => {
      const validated = validateDownloadRequest(baseRequest);
      expect(validated.options.segmentToleranceRate).toBe(0.02);
    });

    it('rejects invalid segmentToleranceRate values', () => {
      expect(() =>
        validateDownloadRequest({
          ...baseRequest,
          options: { ...baseRequest.options, segmentToleranceRate: -0.01 },
        }),
      ).toThrow('Invalid request: segmentToleranceRate must be a number between 0 and 1');

      expect(() =>
        validateDownloadRequest({
          ...baseRequest,
          options: { ...baseRequest.options, segmentToleranceRate: 1.5 },
        }),
      ).toThrow('Invalid request: segmentToleranceRate must be a number between 0 and 1');

      expect(() =>
        validateDownloadRequest({
          ...baseRequest,
          options: { ...baseRequest.options, segmentToleranceRate: 'fast' as unknown as number },
        }),
      ).toThrow('Invalid request: segmentToleranceRate must be a number between 0 and 1');
    });

    it('validates liveMode and liveDurationSeconds', () => {
      const v = validateDownloadRequest({
        ...baseRequest,
        options: { ...baseRequest.options, liveMode: 'duration', liveDurationSeconds: 60 },
      });
      expect(v.options.liveMode).toBe('duration');
      expect(v.options.liveDurationSeconds).toBe(60);

      expect(() =>
        validateDownloadRequest({
          ...baseRequest,
          options: { ...baseRequest.options, liveMode: 'invalid' as unknown as 'dvr' },
        }),
      ).toThrow('Invalid request: invalid liveMode');
    });
  });

  describe('per-origin cookies and audioOnly intent', () => {
    it('accepts a per-origin cookie map and preserves exact origins', () => {
      const validated = validateDownloadRequest({
        ...baseRequest,
        headers: {
          cookies: {
            'https://media.example.com': 'session=abc',
            'https://keys.example.com:8443': 'key=xyz',
          },
          referer: 'https://example.com/watch',
        },
      });
      expect(validated.headers.cookies).toEqual({
        'https://media.example.com': 'session=abc',
        'https://keys.example.com:8443': 'key=xyz',
      });
      expect(validated.headers.cookie).toBeUndefined();
    });

    it('accepts the legacy single cookie for backward compatibility', () => {
      const validated = validateDownloadRequest({
        ...baseRequest,
        headers: { cookie: 'legacy=1' },
      });
      expect(validated.headers.cookie).toBe('legacy=1');
      expect(validated.headers.cookies).toBeUndefined();
    });

    it('rejects cookie keys that are not bare http(s) origins', () => {
      for (const key of [
        'https://media.example.com/path',
        'https://media.example.com?token=1',
        'ftp://media.example.com',
        'not-a-url',
        'https://user:pass@media.example.com',
      ]) {
        expect(() => validateDownloadRequest({ ...baseRequest, headers: { cookies: { [key]: 'a=1' } } })).toThrow(
          'Invalid request:',
        );
      }
    });

    it('rejects unsafe cookie values', () => {
      expect(() =>
        validateDownloadRequest({
          ...baseRequest,
          headers: { cookies: { 'https://media.example.com': 'a=1\r\nX-Injected: yes' } },
        }),
      ).toThrow('contains illegal characters');
    });

    it('validates audioOnly as an optional boolean on every track type', () => {
      const validated = validateDownloadRequest({
        ...baseRequest,
        tracks: [
          { type: 'hls', url: 'https://example.com/master.m3u8', audioOnly: true },
          { type: 'dash', url: 'https://example.com/manifest.mpd', audioOnly: false },
          { type: 'direct', url: 'https://example.com/video.mp4', audioOnly: true },
        ],
      });
      expect(validated.tracks.map((t) => t.audioOnly)).toEqual([true, false, true]);
      expect(() =>
        validateDownloadRequest({
          ...baseRequest,
          tracks: [{ type: 'dash', url: 'https://example.com/manifest.mpd', audioOnly: 'yes' }],
        }),
      ).toThrow('audioOnly must be a boolean');
    });
  });

  describe('timed slide entries validation', () => {
    it('accepts valid slides tracks and presentation-level slides', () => {
      const validated = validateDownloadRequest({
        ...baseRequest,
        tracks: [
          ...baseRequest.tracks,
          {
            type: 'slides',
            label: 'Slides',
            slides: [
              { url: 'https://slides.example.com/s1.jpg', timeSec: 0, title: 'Intro' },
              { url: 'https://slides.example.com/s2.jpg', timeSec: 12.5 },
            ],
          },
        ],
        slides: [{ url: 'https://slides.example.com/s1.jpg', timeSec: 0 }],
      });
      expect(validated.tracks).toHaveLength(2);
      expect(validated.tracks[1]?.type).toBe('slides');
      if (validated.tracks[1]?.type === 'slides') {
        expect(validated.tracks[1].slides).toHaveLength(2);
        expect(validated.tracks[1].slides[0]?.title).toBe('Intro');
      }
      expect(validated.slides).toHaveLength(1);
    });

    it('rejects non-http(s) slide URLs', () => {
      for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://slides.example.com/s1.jpg']) {
        expect(() =>
          validateDownloadRequest({
            ...baseRequest,
            tracks: [{ type: 'slides', slides: [{ url: badUrl, timeSec: 0 }] }],
          }),
        ).toThrow('must be an http(s) URL');
      }
    });

    it('rejects empty slides track and excessive slide counts', () => {
      expect(() =>
        validateDownloadRequest({
          ...baseRequest,
          tracks: [{ type: 'slides', slides: [] }],
        }),
      ).toThrow('must have 1..2000 entries');

      const tooMany = Array.from({ length: 2001 }, (_, i) => ({
        url: `https://slides.example.com/s${i}.jpg`,
        timeSec: i,
      }));
      expect(() =>
        validateDownloadRequest({
          ...baseRequest,
          slides: tooMany,
        }),
      ).toThrow('must have 0..2000 entries');
    });

    it('rejects invalid slide timestamps and overly long titles', () => {
      for (const badTime of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1e7, '10' as unknown as number]) {
        expect(() =>
          validateDownloadRequest({
            ...baseRequest,
            tracks: [{ type: 'slides', slides: [{ url: 'https://slides.example.com/s1.jpg', timeSec: badTime }] }],
          }),
        ).toThrow('timeSec must be a finite number');
      }

      expect(() =>
        validateDownloadRequest({
          ...baseRequest,
          tracks: [
            {
              type: 'slides',
              slides: [{ url: 'https://slides.example.com/s1.jpg', timeSec: 0, title: 'x'.repeat(201) }],
            },
          ],
        }),
      ).toThrow('too long');
    });
  });
});
