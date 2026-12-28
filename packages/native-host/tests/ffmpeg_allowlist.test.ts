import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserFacingError } from '../src/plans.ts';

const execFileMock = vi.hoisted(() => {
  const fn = vi.fn();
  const custom = vi.fn();
  (fn as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] = custom;
  return { fn, custom };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: execFileMock.fn,
  };
});

import { ALLOWED_MEDIA_FORMATS, buildProbeArgs, probe, resolveAllowedDemuxer } from '../src/ffmpeg.ts';

describe('FFmpeg probe protocol whitelist and format allowlist', () => {
  beforeEach(() => {
    execFileMock.custom.mockReset();
  });

  it('passes -protocol_whitelist file before the input file path to ffprobe', async () => {
    execFileMock.custom.mockResolvedValue({
      stdout: JSON.stringify({
        format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '12.0' },
        streams: [{ index: 0, codec_type: 'video', codec_name: 'h264' }],
      }),
      stderr: '',
    });

    const res = await probe('/usr/bin/ffprobe', '/tmp/video.mp4');
    expect(res.format.format_name).toBe('mov,mp4,m4a,3gp,3g2,mj2');

    expect(execFileMock.custom).toHaveBeenCalledTimes(1);
    const [bin, args] = execFileMock.custom.mock.calls[0] as [string, string[]];
    expect(bin).toBe('/usr/bin/ffprobe');
    expect(args).toEqual(buildProbeArgs('/tmp/video.mp4'));

    const wlIndex = args.indexOf('-protocol_whitelist');
    const fileIndex = args.indexOf('/tmp/video.mp4');
    expect(wlIndex).toBeGreaterThanOrEqual(0);
    expect(args[wlIndex + 1]).toBe('file');
    expect(wlIndex).toBeLessThan(fileIndex);
  });

  it.each(['hls', 'concat', 'dash', 'sdp', 'hls,applehttp', 'rtp', 'rtsp', ''])(
    'rejects mocked probe output with disallowed format_name "%s" as BAD_MEDIA',
    async (disallowedFormat) => {
      execFileMock.custom.mockResolvedValue({
        stdout: JSON.stringify({
          format: disallowedFormat ? { format_name: disallowedFormat, duration: '10.0' } : { duration: '10.0' },
          streams: [{ index: 0, codec_type: 'video', codec_name: 'h264' }],
        }),
        stderr: '',
      });

      const err = await probe('/usr/bin/ffprobe', '/tmp/crafted.mp4').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UserFacingError);
      expect((err as UserFacingError).code).toBe('BAD_MEDIA');
    },
  );

  it.each(['mov,mp4,m4a,3gp,3g2,mj2', 'matroska,webm', 'mpegts', 'aac', 'mp3', 'ogg', 'flac', 'wav', 'ac3', 'eac3'])(
    'accepts allowed local container format_name "%s"',
    async (allowedFormat) => {
      execFileMock.custom.mockResolvedValue({
        stdout: JSON.stringify({
          format: { format_name: allowedFormat, duration: '5.0' },
          streams: [{ index: 0, codec_type: 'audio', codec_name: 'aac' }],
        }),
        stderr: '',
      });

      const res = await probe('/usr/bin/ffprobe', '/tmp/valid.bin');
      expect(res.format.format_name).toBe(allowedFormat);
      expect(resolveAllowedDemuxer(allowedFormat)).toBe(ALLOWED_MEDIA_FORMATS[allowedFormat]);
    },
  );
});
