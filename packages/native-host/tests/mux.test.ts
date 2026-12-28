import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findBinary, probe, runFfmpeg, type ProbeResult } from '../src/ffmpeg.ts';
import { buildMuxArgs, chooseContainer, type ContainerChoice, type MuxInput } from '../src/mux.ts';
import { analyzeProbe, verifyOutput } from '../src/verify.ts';
import { ensureFixtures } from '../../../tests/helpers/fixtures.ts';

function makeMockInput(opts: {
  file: string;
  kind?: 'video' | 'audio' | 'muxed';
  videoCodecs?: string[];
  audioCodecs?: string[];
  videoStartTime?: string;
  audioStartTime?: string;
  formatStartTime?: string;
  avgFrameRate?: string;
  rFrameRate?: string;
}): MuxInput {
  const streams: ProbeResult['streams'] = [];
  let idx = 0;
  for (const vc of opts.videoCodecs ?? []) {
    streams.push({
      index: idx++,
      codec_type: 'video',
      codec_name: vc,
      width: 1280,
      height: 720,
      ...(opts.videoStartTime !== undefined ? { start_time: opts.videoStartTime } : {}),
      ...(opts.avgFrameRate !== undefined ? { avg_frame_rate: opts.avgFrameRate } : {}),
      ...(opts.rFrameRate !== undefined ? { r_frame_rate: opts.rFrameRate } : {}),
    });
  }
  for (const ac of opts.audioCodecs ?? []) {
    streams.push({
      index: idx++,
      codec_type: 'audio',
      codec_name: ac,
      ...(opts.audioStartTime !== undefined ? { start_time: opts.audioStartTime } : {}),
    });
  }
  return {
    file: opts.file,
    kind: opts.kind ?? 'muxed',
    probe: {
      format: {
        duration: '60.0',
        ...(opts.formatStartTime !== undefined ? { start_time: opts.formatStartTime } : {}),
      },
      streams,
    },
  };
}

describe('chooseContainer', () => {
  it('chooses mp4 for single h264 video + aac audio under auto', () => {
    const inputs = [makeMockInput({ file: 'in.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] })];
    const choice = chooseContainer('auto', inputs);
    expect(choice.ext).toBe('mp4');
    expect(choice.format).toBe('mp4');
  });

  it('chooses mkv for multi-track video feeds when layout is unspecified or multi-track', () => {
    const inputs = [
      makeMockInput({ file: 'v1.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'v2.mp4', videoCodecs: ['h264'] }),
    ];
    const autoChoice = chooseContainer('auto', inputs);
    expect(autoChoice.ext).toBe('mkv');

    const multiTrackChoice = chooseContainer('auto', inputs, 'multi-track');
    expect(multiTrackChoice.ext).toBe('mkv');
  });

  it('chooses mp4 for dual video feeds when layout is side-by-side or pip', () => {
    const inputs = [
      makeMockInput({ file: 'slides.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'] }),
    ];
    const sbsChoice = chooseContainer('auto', inputs, 'side-by-side');
    expect(sbsChoice.ext).toBe('mp4');
    expect(sbsChoice.format).toBe('mp4');

    const pipChoice = chooseContainer('auto', inputs, 'pip');
    expect(pipChoice.ext).toBe('mp4');
    expect(pipChoice.format).toBe('mp4');
  });

  it('respects explicit mp4 preference for composited dual stream', () => {
    const inputs = [
      makeMockInput({ file: 'slides.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'] }),
    ];
    const choice = chooseContainer('mp4', inputs, 'side-by-side');
    expect(choice.ext).toBe('mp4');
  });

  it('selects audio container for audio-only streams', () => {
    const singleAac = [makeMockInput({ file: 'a.aac', audioCodecs: ['aac'] })];
    expect(chooseContainer('auto', singleAac).ext).toBe('m4a');

    const singleOpus = [makeMockInput({ file: 'a.opus', audioCodecs: ['opus'] })];
    expect(chooseContainer('auto', singleOpus).ext).toBe('ogg');

    const multiAudio = [makeMockInput({ file: 'a.mka', audioCodecs: ['aac', 'opus'] })];
    expect(chooseContainer('auto', multiAudio).ext).toBe('mka');
  });
});

describe('buildMuxArgs', () => {
  it('uses stream copy for single video + audio input', () => {
    const inputs = [makeMockInput({ file: 'in.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] })];
    const choice = chooseContainer('auto', inputs);
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out.mp4',
      title: 'Sample',
    });

    expect(args).toContain('-c');
    expect(args).toContain('copy');
    expect(args).not.toContain('-filter_complex');
    expect(args).toContain('out.mp4');
  });

  it('builds hstack filtergraph and libx264 encoding for side-by-side layout', () => {
    const inputs = [
      makeMockInput({ file: 'presentation.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
    ];
    const choice = chooseContainer('auto', inputs, 'side-by-side');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out.mp4',
      title: 'Side-by-side Lecture',
      layout: 'side-by-side',
    });

    expect(args).toContain('-filter_complex');
    const fcIndex = args.indexOf('-filter_complex');
    const filter = args[fcIndex + 1];
    expect(filter).toContain('hstack=inputs=2:shortest=0[v]');
    expect(filter).toContain('fps=30');
    expect(filter).toContain('scale=960:540:force_original_aspect_ratio=decrease');
    expect(filter).toContain('pad=960:540:(ow-iw)/2:(oh-ih)/2');

    expect(args).toContain('-map');
    expect(args).toContain('[v]');
    // Both primary audio (index 0) and secondary audio (index 1) are mapped with metadata
    expect(args).toContain('0:a');
    expect(args).toContain('1:a');
    expect(args).toContain('-metadata:s:a:0');
    expect(args).toContain('title=Primary');
    expect(args).toContain('-metadata:s:a:1');
    expect(args).toContain('title=Secondary');

    expect(args).toContain('-c:v');
    expect(args).toContain('libx264');
    expect(args).toContain('-preset');
    expect(args).toContain('fast');
    expect(args).toContain('-crf');
    expect(args).toContain('22');
    expect(args).toContain('-pix_fmt');
    expect(args).toContain('yuv420p');
  });

  it('builds overlay filtergraph and libx264 encoding for pip layout', () => {
    const inputs = [
      makeMockInput({ file: 'presentation.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'] }),
    ];
    const choice = chooseContainer('auto', inputs, 'pip');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out.mp4',
      title: 'PiP Lecture',
      layout: 'pip',
    });

    expect(args).toContain('-filter_complex');
    const fcIndex = args.indexOf('-filter_complex');
    const filter = args[fcIndex + 1];
    expect(filter).toContain('overlay=W-w-24:H-h-24:shortest=0:eof_action=repeat[v]');
    expect(filter).toContain('fps=30');
    expect(filter).toContain('scale=320:-2');

    expect(args).toContain('-map');
    expect(args).toContain('[v]');
    expect(args).toContain('0:a');

    expect(args).toContain('-c:v');
    expect(args).toContain('libx264');
  });

  it('falls back to copy when layout is multi-track', () => {
    const inputs = [
      makeMockInput({ file: 'v1.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'v2.mp4', videoCodecs: ['h264'] }),
    ];
    const choice = chooseContainer('auto', inputs, 'multi-track');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out.mkv',
      title: 'Multi-track',
      layout: 'multi-track',
    });

    expect(args).not.toContain('-filter_complex');
    expect(args).toContain('-c');
    expect(args).toContain('copy');
  });

  it('falls back to copy if layout is side-by-side but input only has 1 video stream', () => {
    const inputs = [makeMockInput({ file: 'single.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] })];
    const choice = chooseContainer('auto', inputs, 'side-by-side');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out.mp4',
      title: 'Fallback',
      layout: 'side-by-side',
    });

    expect(args).not.toContain('-filter_complex');
    expect(args).toContain('-c');
    expect(args).toContain('copy');
  });

  it('builds overlay filtergraph with even-dimension scaling on base video for pip layout', () => {
    const inputs = [
      makeMockInput({ file: 'presentation_odd.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'] }),
    ];
    const choice = chooseContainer('auto', inputs, 'pip');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out.mp4',
      title: 'PiP Even Dimension Test',
      layout: 'pip',
    });

    expect(args).toContain('-filter_complex');
    const fcIndex = args.indexOf('-filter_complex');
    const filter = args[fcIndex + 1];
    expect(filter).toContain('scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1[main]');
    expect(filter).toContain('scale=320:-2,setsar=1[pip]');
    expect(filter).toContain('overlay=W-w-24:H-h-24:shortest=0:eof_action=repeat[v]');
  });

  it('disambiguates video stream indices when a single input contains multiple video streams', () => {
    const multiVideoInput: MuxInput = {
      file: 'multi.mp4',
      kind: 'video',
      probe: {
        format: { duration: '10.0' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 },
          { index: 1, codec_type: 'video', codec_name: 'h264', width: 640, height: 480 },
        ],
      },
    };

    const choiceSbs = chooseContainer('auto', [multiVideoInput], 'side-by-side');
    const sbsArgs = buildMuxArgs({
      inputs: [multiVideoInput],
      subtitles: [],
      choice: choiceSbs,
      output: 'out.mp4',
      title: 'SbS Disambiguation',
      layout: 'side-by-side',
    });
    const sbsFilter = sbsArgs[sbsArgs.indexOf('-filter_complex') + 1]!;
    expect(sbsFilter).toContain('[0:v:0]');
    expect(sbsFilter).toContain('[0:v:1]');
    expect(sbsFilter).not.toMatch(/\[0:v\]/);

    const choicePip = chooseContainer('auto', [multiVideoInput], 'pip');
    const pipArgs = buildMuxArgs({
      inputs: [multiVideoInput],
      subtitles: [],
      choice: choicePip,
      output: 'out.mp4',
      title: 'PiP Disambiguation',
      layout: 'pip',
    });
    const pipFilter = pipArgs[pipArgs.indexOf('-filter_complex') + 1]!;
    expect(pipFilter).toContain('[0:v:0]');
    expect(pipFilter).toContain('[0:v:1]');
    expect(pipFilter).not.toMatch(/\[0:v\]/);
  });
});

describe('dual-stream live remuxing integration', () => {
  it('remuxes synthetic mediasite lecture feeds into valid side-by-side and pip MP4s with synced audio', async () => {
    const ffmpeg = findBinary('ffmpeg');
    const ffprobe = findBinary('ffprobe');
    if (!ffmpeg || !ffprobe) {
      // Skip if ffmpeg is unavailable in test environment
      return;
    }

    const fixtureDir = await ensureFixtures();
    const cameraPath = path.join(fixtureDir, 'mediasite', 'camera.mp4');
    const screenPath = path.join(fixtureDir, 'mediasite', 'screen.mp4');

    expect(fs.existsSync(cameraPath)).toBe(true);
    expect(fs.existsSync(screenPath)).toBe(true);

    const cameraProbe = await probe(ffprobe, cameraPath);
    const screenProbe = await probe(ffprobe, screenPath);

    const inputs: MuxInput[] = [
      { file: screenPath, kind: 'muxed', probe: screenProbe },
      { file: cameraPath, kind: 'muxed', probe: cameraProbe },
    ];

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-mux-test-'));

    try {
      // 1. Test side-by-side
      const sbsOutput = path.join(tmpDir, 'lecture-sbs.mp4');
      const sbsChoice = chooseContainer('auto', inputs, 'side-by-side');
      expect(sbsChoice.ext).toBe('mp4');

      const sbsArgs = buildMuxArgs({
        inputs,
        subtitles: [],
        choice: sbsChoice,
        output: sbsOutput,
        title: 'Side-by-Side Test',
        layout: 'side-by-side',
      });

      const sbsRun = await runFfmpeg(ffmpeg, sbsArgs, new AbortController().signal);
      expect(sbsRun.code).toBe(0);
      expect(fs.existsSync(sbsOutput)).toBe(true);

      const sbsResultProbe = await probe(ffprobe, sbsOutput);
      const sbsAnalysis = analyzeProbe(sbsResultProbe, { video: true, audio: true, durationSec: 6 });
      expect(sbsAnalysis.errors).toEqual([]);

      const sbsVideo = sbsResultProbe.streams.find((s) => s.codec_type === 'video');
      const sbsAudio = sbsResultProbe.streams.find((s) => s.codec_type === 'audio');
      expect(sbsVideo).toBeDefined();
      expect(sbsAudio).toBeDefined();
      expect(sbsVideo?.codec_name).toBe('h264');
      expect(sbsAudio?.codec_name).toBe('aac');

      // 2. Test Picture-in-Picture
      const pipOutput = path.join(tmpDir, 'lecture-pip.mp4');
      const pipChoice = chooseContainer('auto', inputs, 'pip');
      expect(pipChoice.ext).toBe('mp4');

      const pipArgs = buildMuxArgs({
        inputs,
        subtitles: [],
        choice: pipChoice,
        output: pipOutput,
        title: 'PiP Test',
        layout: 'pip',
      });

      const pipRun = await runFfmpeg(ffmpeg, pipArgs, new AbortController().signal);
      expect(pipRun.code).toBe(0);
      expect(fs.existsSync(pipOutput)).toBe(true);

      const pipResultProbe = await probe(ffprobe, pipOutput);
      const pipAnalysis = analyzeProbe(pipResultProbe, { video: true, audio: true, durationSec: 6 });
      expect(pipAnalysis.errors).toEqual([]);

      const pipVideo = pipResultProbe.streams.find((s) => s.codec_type === 'video');
      const pipAudio = pipResultProbe.streams.find((s) => s.codec_type === 'audio');
      expect(pipVideo).toBeDefined();
      expect(pipAudio).toBeDefined();
      expect(pipVideo?.codec_name).toBe('h264');
      expect(pipAudio?.codec_name).toBe('aac');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('remuxes odd-dimension feeds into a valid, playable PiP MP4 without libx264 encoder crash', async () => {
    const ffmpeg = findBinary('ffmpeg');
    const ffprobe = findBinary('ffprobe');
    if (!ffmpeg || !ffprobe) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-mux-odd-pip-'));
    try {
      const screenOdd = path.join(tmpDir, 'screen_853x480.mp4');
      const cameraEven = path.join(tmpDir, 'camera_640x480.mp4');

      // Create 853x480 (standard 480p 16:9 odd width)
      await runFfmpeg(
        ffmpeg,
        [
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=1:size=853x480:rate=25',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:duration=1:sample_rate=44100',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv444p',
          '-c:a',
          'aac',
          '-b:a',
          '64k',
          '-shortest',
          screenOdd,
        ],
        new AbortController().signal,
      );

      // Create 640x480
      await runFfmpeg(
        ffmpeg,
        [
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=1:size=640x480:rate=25',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          cameraEven,
        ],
        new AbortController().signal,
      );

      const screenProbe = await probe(ffprobe, screenOdd);
      const cameraProbe = await probe(ffprobe, cameraEven);

      const inputs: MuxInput[] = [
        { file: screenOdd, kind: 'muxed', probe: screenProbe },
        { file: cameraEven, kind: 'video', probe: cameraProbe },
      ];

      const pipOutput = path.join(tmpDir, 'pip-odd.mp4');
      const pipChoice = chooseContainer('auto', inputs, 'pip');
      const pipArgs = buildMuxArgs({
        inputs,
        subtitles: [],
        choice: pipChoice,
        output: pipOutput,
        title: 'PiP Odd Integration',
        layout: 'pip',
      });

      const pipRun = await runFfmpeg(ffmpeg, pipArgs, new AbortController().signal);
      expect(pipRun.code).toBe(0);
      expect(fs.existsSync(pipOutput)).toBe(true);

      const resultProbe = await probe(ffprobe, pipOutput);
      const analysis = analyzeProbe(resultProbe, { video: true, audio: true, durationSec: 1 });
      expect(analysis.errors).toEqual([]);

      const vid = resultProbe.streams.find((s) => s.codec_type === 'video');
      expect(vid?.width).toBe(852); // Truncated to even width
      expect(vid?.height).toBe(480);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('guarantees slides/screen is main canvas and presenter camera is overlay inset in PiP layout regardless of input order', () => {
    // Input 0 is camera, Input 1 is slides
    const inputs: MuxInput[] = [
      makeMockInput({ file: 'camera_presenter.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'presentation_slides.mp4', videoCodecs: ['h264'] }),
    ];

    const choice = chooseContainer('auto', inputs, 'pip');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'pip_swapped.mp4',
      title: 'PiP Canvas Test',
      layout: 'pip',
    });

    const fcIndex = args.indexOf('-filter_complex');
    const filter = args[fcIndex + 1]!;
    // Slides (input 1) must be scaled as [main], camera (input 0) must be scaled as [pip]
    expect(filter).toContain('[1:v:0]setpts=PTS-STARTPTS,fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1[main]');
    expect(filter).toContain('[0:v:0]setpts=PTS-STARTPTS,fps=30,scale=320:-2,setsar=1[pip]');
    expect(filter).toContain('[main][pip]overlay=W-w-24:H-h-24:shortest=0:eof_action=repeat[v]');
  });

  it('maps and encodes decoupled audio stream when input container has standalone audio', () => {
    const inputs: MuxInput[] = [
      makeMockInput({ file: 'slides.mp4', videoCodecs: ['h264'] }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'] }),
      makeMockInput({ file: 'audio_mic.mp4', audioCodecs: ['aac'] }),
    ];

    const choice = chooseContainer('auto', inputs, 'side-by-side');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out_sbs_audio.mp4',
      title: 'Decoupled Audio SbS Test',
      layout: 'side-by-side',
    });

    expect(args).toContain('-map');
    expect(args).toContain('[v]');
    // Audio from input 2 should be mapped
    expect(args).toContain('2:a');
    expect(args).toContain('-c:a');
  });

  it('correctly orders slides and camera using track labels even when file paths are opaque stream.ts', () => {
    // Input 0 is Primary video (camera), Input 1 is Secondary video (slides)
    const inputs: MuxInput[] = [
      {
        ...makeMockInput({ file: '/tmp/work/t0/main/stream.ts', videoCodecs: ['h264'] }),
        label: 'Primary video',
      },
      {
        ...makeMockInput({ file: '/tmp/work/t1/main/stream.ts', videoCodecs: ['h264'] }),
        label: 'Secondary video (stream 2, type 1)',
      },
    ];

    const choice = chooseContainer('auto', inputs, 'pip');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'pip_labeled.mp4',
      title: 'PiP Labeled Test',
      layout: 'pip',
    });

    const fcIndex = args.indexOf('-filter_complex');
    const filter = args[fcIndex + 1]!;
    // Input 1 (Secondary video / slides) must be [main], Input 0 (Primary video / camera) must be [pip]
    expect(filter).toContain('[1:v:0]setpts=PTS-STARTPTS,fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1[main]');
    expect(filter).toContain('[0:v:0]setpts=PTS-STARTPTS,fps=30,scale=320:-2,setsar=1[pip]');
    expect(filter).toContain('[main][pip]overlay=W-w-24:H-h-24:shortest=0:eof_action=repeat[v]');
  });

  it('correctly selects slides feed as main canvas when presentation has 3 video streams in PiP', () => {
    const inputs: MuxInput[] = [
      {
        ...makeMockInput({ file: '/tmp/work/t0/main/stream.ts', videoCodecs: ['h264'] }),
        label: 'Primary video',
      },
      {
        ...makeMockInput({ file: '/tmp/work/t1/main/stream.ts', videoCodecs: ['h264'] }),
        label: 'Secondary video (stream 2, type 0)',
      },
      {
        ...makeMockInput({ file: '/tmp/work/t2/main/stream.ts', videoCodecs: ['h264'] }),
        label: 'Secondary video (stream 3, type 1)',
      },
    ];

    const choice = chooseContainer('auto', inputs, 'pip');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'pip_3streams.mp4',
      title: 'PiP 3 Streams Test',
      layout: 'pip',
    });

    const fcIndex = args.indexOf('-filter_complex');
    const filter = args[fcIndex + 1]!;
    // Input 2 (Secondary video stream 3, type 1 / slides) must be [main]
    expect(filter).toContain('[2:v:0]setpts=PTS-STARTPTS,fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1[main]');
  });

  it('transcodes video with libvpx-vp9 and audio with libopus when dual-stream choice is webm', () => {
    const inputs: MuxInput[] = [
      makeMockInput({ file: 'cam.mp4', videoCodecs: ['vp9'], audioCodecs: ['opus'] }),
      makeMockInput({ file: 'slides.mp4', videoCodecs: ['vp9'] }),
    ];

    const c: ContainerChoice = { ext: 'webm', format: 'webm' };
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice: c,
      output: 'dual.webm',
      title: 'WebM Dual Stream Test',
      layout: 'side-by-side',
    });

    expect(args).toContain('-c:v');
    expect(args).toContain('libvpx-vp9');
    expect(args).not.toContain('libx264');
    expect(args).toContain('-c:a');
  });

  it('correctly selects slides and camera feeds when presentation has 3 video streams in Side-by-Side layout', () => {
    const inputs: MuxInput[] = [
      {
        ...makeMockInput({ file: '/tmp/work/t0/main/stream.ts', videoCodecs: ['h264'] }),
        label: 'Primary video (Camera 1)',
      },
      {
        ...makeMockInput({ file: '/tmp/work/t1/main/stream.ts', videoCodecs: ['h264'] }),
        label: 'Secondary video (stream 2, type 0 - Camera 2)',
      },
      {
        ...makeMockInput({ file: '/tmp/work/t2/main/stream.ts', videoCodecs: ['h264'] }),
        label: 'Secondary video (stream 3, type 1 - Presentation Slides)',
      },
    ];

    const choice = chooseContainer('auto', inputs, 'side-by-side');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'sbs_3streams.mp4',
      title: 'Side-by-Side 3 Streams Test',
      layout: 'side-by-side',
    });

    const fcIndex = args.indexOf('-filter_complex');
    const filter = args[fcIndex + 1]!;
    // Input 2 (Slides) must be included in the filter, not omitted!
    expect(filter).toContain('[2:v:0]');
    expect(filter).toContain('hstack=inputs=2:shortest=0[v]');
  });

  it('TASK-P2-01: normalizes timestamps with setpts=PTS-STARTPTS in side-by-side and pip filtergraphs', () => {
    const inputs = [
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'presentation.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
    ];

    // 1. Side-by-side
    const sbsChoice = chooseContainer('auto', inputs, 'side-by-side');
    const sbsArgs = buildMuxArgs({
      inputs,
      subtitles: [],
      choice: sbsChoice,
      output: 'out_sbs.mp4',
      title: 'SbS PTS Test',
      layout: 'side-by-side',
    });
    const sbsFilter = sbsArgs[sbsArgs.indexOf('-filter_complex') + 1]!;
    expect(sbsFilter).toContain('setpts=PTS-STARTPTS');
    expect(sbsFilter).toMatch(/\[0:v:\d\]setpts=PTS-STARTPTS/);
    expect(sbsFilter).toMatch(/\[1:v:\d\]setpts=PTS-STARTPTS/);

    // 2. PiP
    const pipChoice = chooseContainer('auto', inputs, 'pip');
    const pipArgs = buildMuxArgs({
      inputs,
      subtitles: [],
      choice: pipChoice,
      output: 'out_pip.mp4',
      title: 'PiP PTS Test',
      layout: 'pip',
    });
    const pipFilter = pipArgs[pipArgs.indexOf('-filter_complex') + 1]!;
    expect(pipFilter).toContain('setpts=PTS-STARTPTS');
    expect(pipFilter).toMatch(/\[0:v:\d\]setpts=PTS-STARTPTS/);
    expect(pipFilter).toMatch(/\[1:v:\d\]setpts=PTS-STARTPTS/);
  });

  it('TASK-P2-01: applies aresample=async=1 and maps multiple audio tracks with Primary and Secondary metadata', () => {
    const inputs = [
      makeMockInput({ file: 'presenter_camera.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'slides_screen.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
    ];

    const choice = chooseContainer('auto', inputs, 'side-by-side');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out_dual_audio.mp4',
      title: 'Dual Audio Muxing Test',
      layout: 'side-by-side',
    });

    // Audio filter contains aresample=async=1
    expect(args).toContain('-af');
    const afIndex = args.indexOf('-af');
    expect(args[afIndex + 1]).toContain('aresample=async=1');

    // Maps both audio streams
    expect(args).toContain('-map');
    expect(args).toContain('0:a');
    expect(args).toContain('1:a');

    // Metadata specifies Primary and Secondary titles
    expect(args).toContain('-metadata:s:a:0');
    expect(args).toContain('title=Primary');
    expect(args).toContain('-metadata:s:a:1');
    expect(args).toContain('title=Secondary');

    // Audio is re-encoded with 192k aac
    expect(args).toContain('-c:a');
    expect(args).toContain('aac');
    expect(args).toContain('-b:a');
    expect(args).toContain('192k');
  });

  it('MS-10: selects only presenter camera audio (1:a) as Primary in PiP when both slides and camera carry audio', () => {
    const inputs = [
      makeMockInput({ file: 'slides_screen.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'presenter_camera.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
    ];

    const choice = chooseContainer('auto', inputs, 'pip');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'pip_ms10.mp4',
      title: 'MS-10 PiP Audio Selection',
      layout: 'pip',
    });

    const mappedAudio: string[] = [];
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '-map' && args[i + 1]!.includes(':a')) {
        mappedAudio.push(args[i + 1]!);
      }
    }
    expect(mappedAudio).toEqual(['1:a']);
    expect(args).toContain('-metadata:s:a:0');
    expect(args).toContain('title=Primary');
    expect(args).not.toContain('-metadata:s:a:1');
  });

  it('prefers decoupled audio over presenter camera audio in PiP and maps only that single track', () => {
    const inputs = [
      makeMockInput({ file: 'slides_screen.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'presenter_camera.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'lecture_mic.m4a', kind: 'audio', audioCodecs: ['aac'] }),
    ];

    const choice = chooseContainer('auto', inputs, 'pip');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'pip_decoupled_audio.mp4',
      title: 'PiP Decoupled Audio',
      layout: 'pip',
    });

    const mappedAudio: string[] = [];
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '-map' && args[i + 1]!.includes(':a')) {
        mappedAudio.push(args[i + 1]!);
      }
    }
    expect(mappedAudio).toEqual(['2:a']);
    expect(args).toContain('-metadata:s:a:0');
    expect(args).toContain('title=Primary');
    expect(args).not.toContain('-metadata:s:a:1');
  });

  it('MS-12: scales 1920x1080 camera inset to even width 320 relative to 1280x720 slides canvas in PiP', () => {
    const slidesInput: MuxInput = {
      file: 'slides_720p.mp4',
      kind: 'muxed',
      probe: {
        format: { duration: '60.0' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 },
          { index: 1, codec_type: 'audio', codec_name: 'aac' },
        ],
      },
    };
    const cameraInput: MuxInput = {
      file: 'camera_1080p.mp4',
      kind: 'muxed',
      probe: {
        format: { duration: '60.0' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
          { index: 1, codec_type: 'audio', codec_name: 'aac' },
        ],
      },
    };

    const inputs = [slidesInput, cameraInput];
    const choice = chooseContainer('auto', inputs, 'pip');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'pip_ms12.mp4',
      title: 'MS-12 PiP Inset Scaling',
      layout: 'pip',
    });

    const filter = args[args.indexOf('-filter_complex') + 1]!;
    expect(filter).toContain('[1:v:0]setpts=PTS-STARTPTS,fps=30,scale=320:-2,setsar=1[pip]');
    expect(filter).toContain('[0:v:0]setpts=PTS-STARTPTS,fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1[main]');
    expect(filter).toContain('[main][pip]overlay=W-w-24:H-h-24:shortest=0:eof_action=repeat[v]');
  });

  it('falls back to even expression scale=trunc(iw/4/2)*2:-2 when main canvas width is missing in PiP', () => {
    const slidesInput: MuxInput = {
      file: 'slides_unknown_dim.mp4',
      kind: 'video',
      probe: {
        format: { duration: '60.0' },
        streams: [{ index: 0, codec_type: 'video', codec_name: 'h264' }],
      },
    };
    const cameraInput: MuxInput = {
      file: 'camera_1080p.mp4',
      kind: 'muxed',
      probe: {
        format: { duration: '60.0' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
          { index: 1, codec_type: 'audio', codec_name: 'aac' },
        ],
      },
    };

    const inputs = [slidesInput, cameraInput];
    const choice = chooseContainer('auto', inputs, 'pip');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'pip_missing_width.mp4',
      title: 'PiP Missing Width Fallback',
      layout: 'pip',
    });

    const filter = args[args.indexOf('-filter_complex') + 1]!;
    expect(filter).toContain('[1:v:0]setpts=PTS-STARTPTS,fps=30,scale=trunc(iw/4/2)*2:-2,setsar=1[pip]');
    expect(filter).toContain('[main][pip]overlay=W-w-24:H-h-24:shortest=0:eof_action=repeat[v]');
  });

  it('caps inset height with even dimensions when overlaying a portrait camera on a landscape slide canvas in PiP', () => {
    const slidesInput: MuxInput = {
      file: 'slides_720p.mp4',
      kind: 'video',
      probe: {
        format: { duration: '60.0' },
        streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 }],
      },
    };
    const portraitCameraInput: MuxInput = {
      file: 'camera_portrait.mp4',
      kind: 'muxed',
      probe: {
        format: { duration: '60.0' },
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920 },
          { index: 1, codec_type: 'audio', codec_name: 'aac' },
        ],
      },
    };

    const inputs = [slidesInput, portraitCameraInput];
    const choice = chooseContainer('auto', inputs, 'pip');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'pip_portrait_cam.mp4',
      title: 'PiP Portrait Camera Cap',
      layout: 'pip',
    });

    const filter = args[args.indexOf('-filter_complex') + 1]!;
    expect(filter).toContain(
      '[1:v:0]setpts=PTS-STARTPTS,fps=30,scale=320:180:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[pip]',
    );
    expect(filter).toContain('[main][pip]overlay=W-w-24:H-h-24:shortest=0:eof_action=repeat[v]');
  });

  it('TASK-P2-01: empirically normalizes dual-stream feeds with delayed camera/audio start (<0.1s offset)', async () => {
    const ffmpeg = findBinary('ffmpeg');
    const ffprobe = findBinary('ffprobe');
    if (!ffmpeg || !ffprobe) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-mux-delayed-pts-'));
    try {
      const slidesPath = path.join(tmpDir, 'slides_feed.mp4');
      const cameraPath = path.join(tmpDir, 'camera_delayed.mp4');

      // Slides start immediately at t=0
      await runFfmpeg(
        ffmpeg,
        [
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=2:size=640x360:rate=25',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:duration=2:sample_rate=44100',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '64k',
          slidesPath,
        ],
        new AbortController().signal,
      );

      // Camera starts with 0.8s delayed PTS offset (delayed camera/audio start)
      await runFfmpeg(
        ffmpeg,
        [
          '-f',
          'lavfi',
          '-itsoffset',
          '0.8',
          '-i',
          'testsrc=duration=2:size=320x240:rate=25',
          '-f',
          'lavfi',
          '-itsoffset',
          '0.8',
          '-i',
          'sine=frequency=880:duration=2:sample_rate=44100',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '64k',
          cameraPath,
        ],
        new AbortController().signal,
      );

      const slidesProbe = await probe(ffprobe, slidesPath);
      const cameraProbe = await probe(ffprobe, cameraPath);

      const inputs: MuxInput[] = [
        { file: slidesPath, kind: 'muxed', probe: slidesProbe, label: 'Presentation slides' },
        { file: cameraPath, kind: 'muxed', probe: cameraProbe, label: 'Presenter camera' },
      ];

      const outPath = path.join(tmpDir, 'muxed_dual.mp4');
      const choice = chooseContainer('auto', inputs, 'side-by-side');
      const args = buildMuxArgs({
        inputs,
        subtitles: [],
        choice,
        output: outPath,
        title: 'Empirical Delayed Sync Test',
        layout: 'side-by-side',
      });

      const res = await runFfmpeg(ffmpeg, args, new AbortController().signal);
      expect(res.code).toBe(0);
      expect(fs.existsSync(outPath)).toBe(true);

      const outProbe = await probe(ffprobe, outPath);
      const analysis = analyzeProbe(outProbe, { video: true, audio: true, durationSec: 2 });
      expect(analysis.errors).toEqual([]);

      // Verify all audio tracks are preserved
      const audioStreams = outProbe.streams.filter((s) => s.codec_type === 'audio');
      expect(audioStreams.length).toBe(2);

      // Verify start_time offset for all streams is normalized to <0.1s
      const videoStream = outProbe.streams.find((s) => s.codec_type === 'video');
      expect(videoStream).toBeDefined();
      const videoStart = parseFloat(videoStream?.start_time ?? '0');
      expect(Math.abs(videoStart)).toBeLessThan(0.1);

      for (const a of audioStreams) {
        const audioStart = parseFloat(a.start_time ?? '0');
        expect(Math.abs(audioStart)).toBeLessThan(0.1);
        expect(Math.abs(audioStart - videoStart)).toBeLessThan(0.1);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('MS-11: preserves 30-second delayed slide PTS offset (+30/TB) relative to common origin in side-by-side and pip', () => {
    const inputs: MuxInput[] = [
      makeMockInput({
        file: 'camera.mp4',
        videoCodecs: ['h264'],
        audioCodecs: ['aac'],
        videoStartTime: '0.0',
        audioStartTime: '0.0',
        avgFrameRate: '30/1',
      }),
      makeMockInput({
        file: 'slides.mp4',
        videoCodecs: ['h264'],
        videoStartTime: '30.0',
        avgFrameRate: '30/1',
      }),
    ];

    const sbsArgs = buildMuxArgs({
      inputs,
      subtitles: [],
      choice: chooseContainer('auto', inputs, 'side-by-side'),
      output: 'sbs_delayed.mp4',
      title: 'Delayed Slides SbS',
      layout: 'side-by-side',
    });
    const sbsFilter = sbsArgs[sbsArgs.indexOf('-filter_complex') + 1]!;
    expect(sbsFilter).toContain('[0:v:0]setpts=PTS-STARTPTS,fps=30,');
    expect(sbsFilter).toContain('[1:v:0]setpts=PTS-STARTPTS+30/TB,fps=30:start_time=0,');

    const pipArgs = buildMuxArgs({
      inputs,
      subtitles: [],
      choice: chooseContainer('auto', inputs, 'pip'),
      output: 'pip_delayed.mp4',
      title: 'Delayed Slides PiP',
      layout: 'pip',
    });
    const pipFilter = pipArgs[pipArgs.indexOf('-filter_complex') + 1]!;
    expect(pipFilter).toContain('[0:v:0]setpts=PTS-STARTPTS,fps=30,');
    expect(pipFilter).toContain('[1:v:0]setpts=PTS-STARTPTS+30/TB,fps=30:start_time=0,');
  });

  it('MS-12: normalizes mixed 5 fps and 30 fps inputs with matching fps= filters and explicit EOF options', () => {
    const inputs: MuxInput[] = [
      makeMockInput({
        file: 'slides.mp4',
        videoCodecs: ['h264'],
        avgFrameRate: '5/1',
        rFrameRate: '5/1',
      }),
      makeMockInput({
        file: 'camera.mp4',
        videoCodecs: ['h264'],
        audioCodecs: ['aac'],
        avgFrameRate: '30/1',
        rFrameRate: '30/1',
      }),
    ];

    const sbsArgs = buildMuxArgs({
      inputs,
      subtitles: [],
      choice: chooseContainer('auto', inputs, 'side-by-side'),
      output: 'sbs_mixed_fps.mp4',
      title: 'Mixed FPS SbS',
      layout: 'side-by-side',
    });
    const sbsFilter = sbsArgs[sbsArgs.indexOf('-filter_complex') + 1]!;
    expect(sbsFilter).toContain('[0:v:0]setpts=PTS-STARTPTS,fps=30');
    expect(sbsFilter).toContain('[1:v:0]setpts=PTS-STARTPTS,fps=30');
    expect(sbsFilter).toContain('hstack=inputs=2:shortest=0[v]');

    const pipArgs = buildMuxArgs({
      inputs,
      subtitles: [],
      choice: chooseContainer('auto', inputs, 'pip'),
      output: 'pip_mixed_fps.mp4',
      title: 'Mixed FPS PiP',
      layout: 'pip',
    });
    const pipFilter = pipArgs[pipArgs.indexOf('-filter_complex') + 1]!;
    expect(pipFilter).toContain('[0:v:0]setpts=PTS-STARTPTS,fps=30');
    expect(pipFilter).toContain('[1:v:0]setpts=PTS-STARTPTS,fps=30');
    expect(pipFilter).toContain('overlay=W-w-24:H-h-24:shortest=0:eof_action=repeat[v]');
  });

  it('clamps targetFps to [24, 60] and defaults to 30 when frame-rate metadata is missing or invalid', () => {
    // Low frame rates clamp up to 24
    const lowFpsInputs = [
      makeMockInput({ file: 'slides.mp4', videoCodecs: ['h264'], avgFrameRate: '5/1' }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'], avgFrameRate: '15/1' }),
    ];
    const lowArgs = buildMuxArgs({
      inputs: lowFpsInputs,
      subtitles: [],
      choice: chooseContainer('auto', lowFpsInputs, 'side-by-side'),
      output: 'low.mp4',
      title: 'Low FPS',
      layout: 'side-by-side',
    });
    expect(lowArgs[lowArgs.indexOf('-filter_complex') + 1]).toContain('fps=24');

    // High frame rates clamp down to 60
    const highFpsInputs = [
      makeMockInput({ file: 'slides.mp4', videoCodecs: ['h264'], avgFrameRate: '30/1' }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'], avgFrameRate: '120/1' }),
    ];
    const highArgs = buildMuxArgs({
      inputs: highFpsInputs,
      subtitles: [],
      choice: chooseContainer('auto', highFpsInputs, 'side-by-side'),
      output: 'high.mp4',
      title: 'High FPS',
      layout: 'side-by-side',
    });
    expect(highArgs[highArgs.indexOf('-filter_complex') + 1]).toContain('fps=60');

    // Invalid/timebase frame rates (0/0, 90000/1) default to 30
    const badFpsInputs = [
      makeMockInput({ file: 'slides.mp4', videoCodecs: ['h264'], avgFrameRate: '0/0', rFrameRate: '90000/1' }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'], avgFrameRate: 'N/A', rFrameRate: '0/0' }),
    ];
    const badArgs = buildMuxArgs({
      inputs: badFpsInputs,
      subtitles: [],
      choice: chooseContainer('auto', badFpsInputs, 'side-by-side'),
      output: 'bad.mp4',
      title: 'Invalid FPS',
      layout: 'side-by-side',
    });
    expect(badArgs[badArgs.indexOf('-filter_complex') + 1]).toContain('fps=30');
  });

  it('applies adelay before aresample=async=1:first_pts=0 for delayed audio streams', () => {
    // Single audio stream delayed by 12.5s relative to camera video at t=0
    const singleDelayedAudioInputs: MuxInput[] = [
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'], videoStartTime: '0.0' }),
      makeMockInput({ file: 'slides.mp4', videoCodecs: ['h264'], videoStartTime: '0.0' }),
      makeMockInput({ file: 'mic.m4a', kind: 'audio', audioCodecs: ['aac'], audioStartTime: '12.5' }),
    ];
    const singleArgs = buildMuxArgs({
      inputs: singleDelayedAudioInputs,
      subtitles: [],
      choice: chooseContainer('auto', singleDelayedAudioInputs, 'side-by-side'),
      output: 'delayed_audio.mp4',
      title: 'Delayed Audio',
      layout: 'side-by-side',
    });
    const afIdx = singleArgs.indexOf('-af');
    expect(afIdx).toBeGreaterThan(-1);
    expect(singleArgs[afIdx + 1]).toBe('asetpts=PTS-STARTPTS,adelay=12500:all=1,aresample=async=1:first_pts=0');

    // Multiple audio streams with distinct offsets use per-stream -filter:a:k
    const multiAudioInputs: MuxInput[] = [
      makeMockInput({
        file: 'camera.mp4',
        videoCodecs: ['h264'],
        audioCodecs: ['aac'],
        videoStartTime: '0.0',
        audioStartTime: '0.0',
      }),
      makeMockInput({
        file: 'slides.mp4',
        videoCodecs: ['h264'],
        audioCodecs: ['aac'],
        videoStartTime: '15.0',
        audioStartTime: '15.0',
      }),
    ];
    const multiArgs = buildMuxArgs({
      inputs: multiAudioInputs,
      subtitles: [],
      choice: chooseContainer('auto', multiAudioInputs, 'side-by-side'),
      output: 'multi_delayed_audio.mp4',
      title: 'Multi Delayed Audio',
      layout: 'side-by-side',
    });
    expect(multiArgs).toContain('-filter:a:0');
    expect(multiArgs[multiArgs.indexOf('-filter:a:0') + 1]).toBe('aresample=async=1:first_pts=0');
    expect(multiArgs).toContain('-filter:a:1');
    expect(multiArgs[multiArgs.indexOf('-filter:a:1') + 1]).toBe(
      'asetpts=PTS-STARTPTS,adelay=15000:all=1,aresample=async=1:first_pts=0',
    );
  });

  it('guards against negative or corrupted start_time values while supporting shared wall-clock TS origins', () => {
    // Corrupted negative (-5000) and multi-hour offset (20000) must not produce huge PTS shifts
    const corruptedInputs: MuxInput[] = [
      makeMockInput({
        file: 'camera.mp4',
        videoCodecs: ['h264'],
        videoStartTime: '-5000',
        audioCodecs: ['aac'],
        audioStartTime: '0.0',
      }),
      makeMockInput({ file: 'slides.mp4', videoCodecs: ['h264'], videoStartTime: '20000' }),
    ];
    const corruptedArgs = buildMuxArgs({
      inputs: corruptedInputs,
      subtitles: [],
      choice: chooseContainer('auto', corruptedInputs, 'side-by-side'),
      output: 'corrupted.mp4',
      title: 'Corrupted Start Time',
      layout: 'side-by-side',
    });
    const corruptedFilter = corruptedArgs[corruptedArgs.indexOf('-filter_complex') + 1]!;
    expect(corruptedFilter).not.toContain('/TB');

    // Valid MPEG-TS wall-clock PTS (10000s and 10030s) preserves the 30s relative offset
    const wallClockInputs: MuxInput[] = [
      makeMockInput({
        file: 'camera.ts',
        videoCodecs: ['h264'],
        videoStartTime: '10000.0',
        audioCodecs: ['aac'],
        audioStartTime: '10000.0',
      }),
      makeMockInput({ file: 'slides.ts', videoCodecs: ['h264'], videoStartTime: '10030.0' }),
    ];
    const wallClockArgs = buildMuxArgs({
      inputs: wallClockInputs,
      subtitles: [],
      choice: chooseContainer('auto', wallClockInputs, 'side-by-side'),
      output: 'wallclock.mp4',
      title: 'Wall Clock TS',
      layout: 'side-by-side',
    });
    const wallClockFilter = wallClockArgs[wallClockArgs.indexOf('-filter_complex') + 1]!;
    expect(wallClockFilter).toContain('[0:v:0]setpts=PTS-STARTPTS,fps=30');
    expect(wallClockFilter).toContain('[1:v:0]setpts=PTS-STARTPTS+30/TB,fps=30');
  });

  it('empirically composes delayed, mixed-rate (5fps/30fps), uneven-length feeds without truncation and passes verifyOutput', async () => {
    const ffmpeg = findBinary('ffmpeg');
    const ffprobe = findBinary('ffprobe');
    if (!ffmpeg || !ffprobe) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-mux-mixed-cfr-'));
    try {
      const cameraPath = path.join(tmpDir, 'camera_30fps.mp4');
      const slidesPath = path.join(tmpDir, 'slides_5fps_delayed.ts');

      // 30fps camera + audio for 9 seconds starting at t=0
      await runFfmpeg(
        ffmpeg,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc=duration=9:size=640x360:rate=30',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:duration=9:sample_rate=44100',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '64k',
          cameraPath,
        ],
        new AbortController().signal,
      );

      // 5fps slides starting ~2s late and lasting only 3s (ends well before 9s narration finishes)
      await runFfmpeg(
        ffmpeg,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=duration=3:size=640x360:rate=5',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-pix_fmt',
          'yuv420p',
          '-output_ts_offset',
          '2',
          slidesPath,
        ],
        new AbortController().signal,
      );

      const cameraProbe = await probe(ffprobe, cameraPath);
      const slidesProbe = await probe(ffprobe, slidesPath);
      const inputs: MuxInput[] = [
        { file: cameraPath, kind: 'muxed', probe: cameraProbe, label: 'Presenter camera' },
        { file: slidesPath, kind: 'video', probe: slidesProbe, label: 'Presentation slides' },
      ];

      for (const layout of ['side-by-side', 'pip'] as const) {
        const outPath = path.join(tmpDir, `lecture_${layout}.mp4`);
        const choice = chooseContainer('auto', inputs, layout);
        const args = buildMuxArgs({
          inputs,
          subtitles: [],
          choice,
          output: outPath,
          title: `Mixed CFR ${layout}`,
          layout,
        });

        const res = await runFfmpeg(ffmpeg, args, new AbortController().signal);
        expect(res.code).toBe(0);

        // Full verification including start, midpoint, and near-end 3s decode windows
        const verified = await verifyOutput(
          { ffmpeg, ffprobe },
          outPath,
          { video: true, audio: true, durationSec: 9 },
          new AbortController().signal,
        );
        const videoStream = verified.probe.streams.find((s) => s.codec_type === 'video');
        expect(videoStream?.avg_frame_rate).toBe('30/1');
        expect(Math.abs(parseFloat(videoStream?.start_time ?? '0'))).toBeLessThan(0.1);
        expect(Number(verified.probe.format.duration)).toBeGreaterThanOrEqual(8.5);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
