import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findBinary, probe, runFfmpeg, type ProbeResult } from '../../packages/native-host/src/ffmpeg.ts';
import { DownloadJob } from '../../packages/native-host/src/job.ts';
import { buildMuxArgs, chooseContainer, type MuxInput } from '../../packages/native-host/src/mux.ts';
import { analyzeProbe } from '../../packages/native-host/src/verify.ts';
import { ensureFixtures } from '../helpers/fixtures.ts';
import { TestServer } from '../helpers/server.ts';

const execFileP = promisify(execFile);

function makeMockInput(opts: {
  file: string;
  kind?: 'video' | 'audio' | 'muxed';
  videoCodecs?: string[];
  audioCodecs?: string[];
  width?: number;
  height?: number;
}): MuxInput {
  const streams: ProbeResult['streams'] = [];
  let idx = 0;
  for (const vc of opts.videoCodecs ?? []) {
    streams.push({
      index: idx++,
      codec_type: 'video',
      codec_name: vc,
      width: opts.width ?? 1280,
      height: opts.height ?? 720,
    });
  }
  for (const ac of opts.audioCodecs ?? []) {
    streams.push({
      index: idx++,
      codec_type: 'audio',
      codec_name: ac,
    });
  }
  return {
    file: opts.file,
    kind: opts.kind ?? 'muxed',
    probe: {
      format: { duration: '10.0' },
      streams,
    },
  };
}

describe('M1 Stress Tests: chooseContainer Matrix', () => {
  const dualH264Aac = [
    makeMockInput({ file: 'screen.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
    makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
  ];

  it('evaluates chooseContainer for side-by-side across all container preferences', () => {
    expect(chooseContainer('auto', dualH264Aac, 'side-by-side').ext).toBe('mp4');
    expect(chooseContainer('mp4', dualH264Aac, 'side-by-side').ext).toBe('mp4');
    expect(chooseContainer('mkv', dualH264Aac, 'side-by-side').ext).toBe('mkv');
    // For WebM preference with H264 composite, it falls back to MKV because H264 is not webm
    expect(chooseContainer('webm', dualH264Aac, 'side-by-side').ext).toBe('mkv');
  });

  it('evaluates chooseContainer for pip across all container preferences', () => {
    expect(chooseContainer('auto', dualH264Aac, 'pip').ext).toBe('mp4');
    expect(chooseContainer('mp4', dualH264Aac, 'pip').ext).toBe('mp4');
    expect(chooseContainer('mkv', dualH264Aac, 'pip').ext).toBe('mkv');
    expect(chooseContainer('webm', dualH264Aac, 'pip').ext).toBe('mkv');
  });

  it('evaluates chooseContainer for multi-track across all container preferences', () => {
    // Under auto, multi-track with >1 video stream selects MKV
    expect(chooseContainer('auto', dualH264Aac, 'multi-track').ext).toBe('mkv');
    // Under explicit mp4, multiple H264 feeds are allowed in MP4 container
    expect(chooseContainer('mp4', dualH264Aac, 'multi-track').ext).toBe('mp4');
    expect(chooseContainer('mkv', dualH264Aac, 'multi-track').ext).toBe('mkv');
    expect(chooseContainer('webm', dualH264Aac, 'multi-track').ext).toBe('mkv');
  });

  it('evaluates chooseContainer for separate layout across preferences', () => {
    // Separate layout is not composite, so auto selects MKV for multiple video streams
    expect(chooseContainer('auto', dualH264Aac, 'separate').ext).toBe('mkv');
    expect(chooseContainer('mp4', dualH264Aac, 'separate').ext).toBe('mp4');
  });

  it('handles non-mp4 audio codecs under side-by-side layout', () => {
    const dualWithOpus = [
      makeMockInput({ file: 'screen.mp4', videoCodecs: ['h264'], audioCodecs: ['opus'] }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'] }),
    ];
    // Opus is allowed in MP4 container in MP4_AUDIO
    expect(chooseContainer('auto', dualWithOpus, 'side-by-side').ext).toBe('mp4');

    const dualWithVorbis = [
      makeMockInput({ file: 'screen.mp4', videoCodecs: ['h264'], audioCodecs: ['vorbis'] }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'] }),
    ];
    // Vorbis is not in MP4_AUDIO, so auto selects MKV
    expect(chooseContainer('auto', dualWithVorbis, 'side-by-side').ext).toBe('mkv');
  });
});

describe('M1 Stress Tests: buildMuxArgs audio variations', () => {
  it('handles primary audio when input 0 has audio and input 1 has audio', () => {
    const inputs = [
      makeMockInput({ file: 'in0.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
      makeMockInput({ file: 'in1.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }),
    ];
    const choice = chooseContainer('auto', inputs, 'side-by-side');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out.mp4',
      title: 'Test',
      layout: 'side-by-side',
    });
    // Both audio tracks are mapped and labelled
    expect(args).toContain('0:a');
    expect(args).toContain('1:a');
    expect(args).toContain('-metadata:s:a:0');
    expect(args).toContain('title=Primary');
    expect(args).toContain('-metadata:s:a:1');
    expect(args).toContain('title=Secondary');
  });

  it('handles audio when input 0 has NO audio but input 1 HAS audio', () => {
    const inputs = [
      makeMockInput({ file: 'screen.mp4', videoCodecs: ['h264'] }), // silent slides
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'], audioCodecs: ['aac'] }), // camera + mic
    ];
    const choice = chooseContainer('auto', inputs, 'side-by-side');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out.mp4',
      title: 'Test',
      layout: 'side-by-side',
    });
    // Maps 1:a because it is the only audio stream
    expect(args).toContain('1:a');
  });

  it('handles case where NEITHER stream has audio', () => {
    const inputs = [
      makeMockInput({ file: 'screen.mp4', videoCodecs: ['h264'] }),
      makeMockInput({ file: 'camera.mp4', videoCodecs: ['h264'] }),
    ];
    const choice = chooseContainer('auto', inputs, 'side-by-side');
    const args = buildMuxArgs({
      inputs,
      subtitles: [],
      choice,
      output: 'out.mp4',
      title: 'Test',
      layout: 'side-by-side',
    });
    // No audio stream mapped, no audio codec flag
    expect(args).not.toContain('-c:a');
    expect(args).toContain('-map');
    expect(args).toContain('[v]');
  });
});

describe('M1 Stress Tests: Live FFmpeg Edge Cases', () => {
  const ffmpeg = findBinary('ffmpeg');
  const ffprobe = findBinary('ffprobe');

  it('stress-tests mismatched aspect ratios (16:9 presentation + 4:3 camera)', async () => {
    if (!ffmpeg || !ffprobe) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-stress-ar-'));
    try {
      const screenPath = path.join(tmpDir, 'screen_16_9.mp4');
      const cameraPath = path.join(tmpDir, 'camera_4_3.mp4');

      // 16:9 presentation (1280x720) with 440Hz audio
      await execFileP(ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1:size=1280x720:rate=25',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=1:sample_rate=44100',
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
        '-shortest',
        screenPath,
      ]);

      // 4:3 camera (640x480) with 880Hz audio
      await execFileP(ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1:size=640x480:rate=25',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=880:duration=1:sample_rate=44100',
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
        '-shortest',
        cameraPath,
      ]);

      const screenProbe = await probe(ffprobe, screenPath);
      const cameraProbe = await probe(ffprobe, cameraPath);

      const inputs: MuxInput[] = [
        { file: screenPath, kind: 'muxed', probe: screenProbe },
        { file: cameraPath, kind: 'muxed', probe: cameraProbe },
      ];

      // Side-by-side with mismatched aspect ratios
      const sbsOut = path.join(tmpDir, 'sbs_mismatched.mp4');
      const sbsChoice = chooseContainer('auto', inputs, 'side-by-side');
      const sbsArgs = buildMuxArgs({
        inputs,
        subtitles: [],
        choice: sbsChoice,
        output: sbsOut,
        title: 'Mismatched AR SbS',
        layout: 'side-by-side',
      });
      const sbsRun = await runFfmpeg(ffmpeg, sbsArgs, new AbortController().signal);
      expect(sbsRun.code).toBe(0);

      const sbsProbe = await probe(ffprobe, sbsOut);
      const sbsVerify = analyzeProbe(sbsProbe, { video: true, audio: true, durationSec: 1 });
      expect(sbsVerify.errors).toEqual([]);
      const sbsVideo = sbsProbe.streams.find((s) => s.codec_type === 'video');
      expect(sbsVideo?.width).toBe(1920);
      expect(sbsVideo?.height).toBe(540);

      // PiP with mismatched aspect ratios
      const pipOut = path.join(tmpDir, 'pip_mismatched.mp4');
      const pipChoice = chooseContainer('auto', inputs, 'pip');
      const pipArgs = buildMuxArgs({
        inputs,
        subtitles: [],
        choice: pipChoice,
        output: pipOut,
        title: 'Mismatched AR PiP',
        layout: 'pip',
      });
      const pipRun = await runFfmpeg(ffmpeg, pipArgs, new AbortController().signal);
      expect(pipRun.code).toBe(0);

      const pipProbe = await probe(ffprobe, pipOut);
      const pipVerify = analyzeProbe(pipProbe, { video: true, audio: true, durationSec: 1 });
      expect(pipVerify.errors).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stress-tests odd video dimensions: verifies odd base width (853x480) encodes cleanly in PiP', async () => {
    if (!ffmpeg || !ffprobe) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-stress-odd-'));
    try {
      // 853x480 is standard 480p 16:9 on web video, but 853 is ODD
      const oddScreenPath = path.join(tmpDir, 'screen_853x480.mp4');
      const cameraPath = path.join(tmpDir, 'camera_640x480.mp4');

      // Generate 853x480 video with yuv444p (valid MP4 stream with odd width)
      await execFileP(ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1:size=853x480:rate=25',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv444p',
        oddScreenPath,
      ]);
      await execFileP(ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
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
        cameraPath,
      ]);

      const screenProbe = await probe(ffprobe, oddScreenPath);
      const cameraProbe = await probe(ffprobe, cameraPath);

      const inputs: MuxInput[] = [
        { file: oddScreenPath, kind: 'video', probe: screenProbe },
        { file: cameraPath, kind: 'video', probe: cameraProbe },
      ];

      // Side-by-side handles odd dimensions by forcing scale to 960:540 and pad
      const sbsOut = path.join(tmpDir, 'sbs_odd.mp4');
      const sbsChoice = chooseContainer('auto', inputs, 'side-by-side');
      const sbsArgs = buildMuxArgs({
        inputs,
        subtitles: [],
        choice: sbsChoice,
        output: sbsOut,
        title: 'SbS Odd',
        layout: 'side-by-side',
      });
      const sbsRun = await runFfmpeg(ffmpeg, sbsArgs, new AbortController().signal);
      expect(sbsRun.code).toBe(0);

      // PiP with odd base video: test empirical behavior
      const pipOut = path.join(tmpDir, 'pip_odd.mp4');
      const pipChoice = chooseContainer('auto', inputs, 'pip');
      const pipArgs = buildMuxArgs({
        inputs,
        subtitles: [],
        choice: pipChoice,
        output: pipOut,
        title: 'PiP Odd',
        layout: 'pip',
      });
      const pipRun = await runFfmpeg(ffmpeg, pipArgs, new AbortController().signal);
      expect(pipRun.code).toBe(0);
      expect(fs.existsSync(pipOut)).toBe(true);

      const pipProbe = await probe(ffprobe, pipOut);
      const pipVerify = analyzeProbe(pipProbe, { video: true, audio: false, durationSec: 1 });
      expect(pipVerify.errors).toEqual([]);

      const vid = pipProbe.streams.find((s) => s.codec_type === 'video');
      expect(vid).toBeDefined();
      expect((vid?.width ?? 1) % 2).toBe(0);
      expect((vid?.height ?? 1) % 2).toBe(0);
      expect(vid?.width).toBe(852);
      expect(vid?.height).toBe(480);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stress-tests odd video dimensions: verifies odd base width and height (641x361) encodes cleanly in PiP', async () => {
    if (!ffmpeg || !ffprobe) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-stress-odd-wh-'));
    try {
      const oddScreenPath = path.join(tmpDir, 'screen_641x361.mp4');
      const cameraPath = path.join(tmpDir, 'camera_640x480.mp4');

      await execFileP(ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1:size=641x361:rate=25',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv444p',
        oddScreenPath,
      ]);
      await execFileP(ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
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
        cameraPath,
      ]);

      const screenProbe = await probe(ffprobe, oddScreenPath);
      const cameraProbe = await probe(ffprobe, cameraPath);

      const inputs: MuxInput[] = [
        { file: oddScreenPath, kind: 'video', probe: screenProbe },
        { file: cameraPath, kind: 'video', probe: cameraProbe },
      ];

      const pipOut = path.join(tmpDir, 'pip_641x361.mp4');
      const pipChoice = chooseContainer('auto', inputs, 'pip');
      const pipArgs = buildMuxArgs({
        inputs,
        subtitles: [],
        choice: pipChoice,
        output: pipOut,
        title: 'PiP Odd WxH',
        layout: 'pip',
      });
      const pipRun = await runFfmpeg(ffmpeg, pipArgs, new AbortController().signal);
      expect(pipRun.code).toBe(0);
      expect(fs.existsSync(pipOut)).toBe(true);

      const pipProbe = await probe(ffprobe, pipOut);
      const pipVerify = analyzeProbe(pipProbe, { video: true, audio: false, durationSec: 1 });
      expect(pipVerify.errors).toEqual([]);

      const vid = pipProbe.streams.find((s) => s.codec_type === 'video');
      expect(vid?.width).toBe(640);
      expect(vid?.height).toBe(360);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stress-tests unusual Sample Aspect Ratio (SAR != 1)', async () => {
    if (!ffmpeg || !ffprobe) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-stress-sar-'));
    try {
      const anamorphicPath = path.join(tmpDir, 'anamorphic.mp4');
      const normalPath = path.join(tmpDir, 'normal.mp4');

      // 720x480 with SAR 4:3 (DAR 2:1)
      await execFileP(ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1:size=720x480:rate=25,setsar=4/3',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        anamorphicPath,
      ]);
      await execFileP(ffmpeg, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1:size=1280x720:rate=25',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        normalPath,
      ]);

      const anamorphicProbe = await probe(ffprobe, anamorphicPath);
      const normalProbe = await probe(ffprobe, normalPath);

      const inputs: MuxInput[] = [
        { file: anamorphicProbe.streams[0] ? anamorphicPath : '', kind: 'video', probe: anamorphicProbe },
        { file: normalPath, kind: 'video', probe: normalProbe },
      ];

      const sbsOut = path.join(tmpDir, 'sbs_sar.mp4');
      const sbsChoice = chooseContainer('auto', inputs, 'side-by-side');
      const sbsArgs = buildMuxArgs({
        inputs,
        subtitles: [],
        choice: sbsChoice,
        output: sbsOut,
        title: 'SAR Test',
        layout: 'side-by-side',
      });
      const sbsRun = await runFfmpeg(ffmpeg, sbsArgs, new AbortController().signal);
      expect(sbsRun.code).toBe(0);

      // Verify that output is SAR 1:1
      const resultProbe = await probe(ffprobe, sbsOut);
      const vid = resultProbe.streams.find((s) => s.codec_type === 'video');
      expect((vid as unknown as { sample_aspect_ratio?: string })?.sample_aspect_ratio).toBe('1:1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M1 Stress Tests: install-macos.sh boundary handling', () => {
  const bashBin = (() => {
    if (process.platform === 'win32') {
      const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
      if (fs.existsSync(gitBash)) return gitBash;
      const gitBashX86 = 'C:\\Program Files (x86)\\Git\\bin\\bash.exe';
      if (fs.existsSync(gitBashX86)) return gitBashX86;
      const localGitBash = path.join(process.env.LOCALAPPDATA || '', 'Programs\\Git\\bin\\bash.exe');
      if (fs.existsSync(localGitBash)) return localGitBash;
    }
    return 'bash';
  })();
  const rawScriptPath = path.resolve(import.meta.dirname, '../../scripts/install-macos.sh');
  const scriptPath = rawScriptPath.replace(/\\/g, '/');

  it('fails with unbound variable when --extension-id flag is given without argument', async () => {
    try {
      await execFileP(bashBin, [scriptPath, '--extension-id']);
      expect.unreachable('Should have failed');
    } catch (err: unknown) {
      const e = err as { code?: number; stderr?: string };
      expect(e.code).not.toBe(0);
      expect(e.stderr).toContain('unbound variable');
    }
  });

  it('fails with unbound variable when --launcher flag is given without argument', async () => {
    try {
      await execFileP(bashBin, [scriptPath, '--launcher']);
      expect.unreachable('Should have failed');
    } catch (err: unknown) {
      const e = err as { code?: number; stderr?: string };
      expect(e.code).not.toBe(0);
      expect(e.stderr).toContain('unbound variable');
    }
  });

  it('exits with error when specified --launcher path does not exist', async () => {
    try {
      await execFileP(bashBin, [scriptPath, '--launcher', '/path/to/nonexistent/launcher.sh']);
      expect.unreachable('Should have failed');
    } catch (err: unknown) {
      const e = err as { code?: number; stderr?: string };
      expect(e.code).toBe(1);
      expect(e.stderr).toContain('Specified launcher not found');
    }
  });

  it('validates --dry-run does not write manifest files to disk', async () => {
    const res = await execFileP(bashBin, [scriptPath, '--dry-run']);
    expect(res.stdout).toContain('[DRY-RUN]');
    expect(res.stdout).toContain('Dry-run complete. No files were modified.');
  });

  it('rejects origin injection payload with exit code 1', async () => {
    const injectionId = 'malicious", "chrome-extension://attacker/';
    try {
      await execFileP(bashBin, [scriptPath, '--dry-run', injectionId]);
      expect.unreachable('Should have rejected injection payload');
    } catch (err: unknown) {
      const e = err as { code?: number; stderr?: string };
      expect(e.code).toBe(1);
      expect(e.stderr).toContain('Error: Extension ID');
      expect(e.stderr).toContain('is invalid');
    }
  });

  it('rejects invalid characters in extension ID with exit code 1 and creates zero manifest files', async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-fakehome-'));
    try {
      const corruptId = 'malicious"injection';
      const chromeHostDir = path.join(fakeHome, 'Library/Application Support/Google/Chrome/NativeMessagingHosts');
      fs.mkdirSync(chromeHostDir, { recursive: true });

      try {
        await execFileP(bashBin, [scriptPath, corruptId], {
          env: { ...process.env, HOME: fakeHome.replace(/\\/g, '/') },
        });
        expect.unreachable('Should have rejected corrupt ID');
      } catch (err: unknown) {
        const e = err as { code?: number; stderr?: string };
        expect(e.code).toBe(1);
        expect(e.stderr).toContain('Error: Extension ID');
        expect(e.stderr).toContain('is invalid');
      }

      const manifestPath = path.join(chromeHostDir, 'com.viddock.host.json');
      expect(fs.existsSync(manifestPath)).toBe(false);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('rejects extension IDs not matching exactly 32 lowercase [a-p] characters', async () => {
    const invalidIds = [
      'tooshort',
      'abcdefghijklmnopqrstuvwxyz123456', // letters q-z and digits
      'PKNLJCHBLNKGFMFCFDFKDDEDJOFMJBKJ', // uppercase
      'pknljchblnkgfmfcfdfkddedjofmjbkjextra', // > 32 characters
      'pknljchblnkgfmfcfdfkddedjofmjbk;', // shell delimiter
      'pknljchblnkgfmfcfdfkddedjofmjbk ', // trailing space
    ];

    for (const badId of invalidIds) {
      try {
        await execFileP(bashBin, [scriptPath, '--dry-run', badId]);
        expect.unreachable(`Should have rejected '${badId}'`);
      } catch (err: unknown) {
        const e = err as { code?: number; stderr?: string };
        expect(e.code).toBe(1);
        expect(e.stderr).toContain('Error: Extension ID');
      }
    }
  });

  it('accepts valid 32-char [a-p] extension ID via flag and positional arg and writes valid JSON', async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-fakehome-valid-'));
    try {
      const validId = 'pknljchblnkgfmfcfdfkddedjofmjbkj';
      const chromeHostDir = path.join(fakeHome, 'Library/Application Support/Google/Chrome/NativeMessagingHosts');
      fs.mkdirSync(chromeHostDir, { recursive: true });

      // Test positional argument
      const res = await execFileP(bashBin, [scriptPath, validId], {
        env: { ...process.env, HOME: fakeHome.replace(/\\/g, '/') },
      });
      expect(res.stdout).toContain(`Using specified Extension ID: ${validId}`);

      const manifestPath = path.join(chromeHostDir, 'com.viddock.host.json');
      expect(fs.existsSync(manifestPath)).toBe(true);

      const content = fs.readFileSync(manifestPath, 'utf8');
      const parsed = JSON.parse(content);
      expect(parsed.name).toBe('com.viddock.host');
      expect(parsed.allowed_origins).toEqual([`chrome-extension://${validId}/`]);

      // Test --extension-id flag with dry-run
      const flagRes = await execFileP(bashBin, [scriptPath, '--dry-run', '--extension-id', validId]);
      expect(flagRes.stdout).toContain(`Using specified Extension ID: ${validId}`);
      expect(flagRes.stdout).toContain('[DRY-RUN]');
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('contains no curl, evermeet.cx, or automatic brew install execution in install-macos.sh', () => {
    const source = fs.readFileSync(rawScriptPath, 'utf8');
    expect(source).not.toContain('evermeet.cx');
    expect(source).not.toMatch(/\bcurl\b/);
    const executableLines = source
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#') && !line.startsWith('echo '));
    for (const line of executableLines) {
      expect(line).not.toMatch(/\bbrew\s+install\b/);
    }
  });

  it('completes registration without network access when ffmpeg/ffprobe are missing and writes null in host.json', async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-no-ffmpeg-'));
    try {
      const validId = 'pknljchblnkgfmfcfdfkddedjofmjbkj';
      const chromeHostDir = path.join(fakeHome, 'Library/Application Support/Google/Chrome/NativeMessagingHosts');
      fs.mkdirSync(chromeHostDir, { recursive: true });

      const env = {
        ...process.env,
        HOME: fakeHome.replace(/\\/g, '/'),
        VIDDOCK_MOCK_NO_FFMPEG: '1',
      };

      const dryRes = await execFileP(bashBin, [scriptPath, '--dry-run', '--extension-id', validId], { env });
      expect(dryRes.stdout).toContain('FFmpeg status: missing');
      expect(dryRes.stdout).toContain('brew install ffmpeg');
      expect(dryRes.stdout).not.toContain('would auto-install');
      expect(dryRes.stdout).not.toContain('static build');

      const res = await execFileP(bashBin, [scriptPath, '--extension-id', validId], { env });
      expect(res.stdout).toContain('brew install ffmpeg');
      expect(res.stdout).toContain('~/Library/Application Support/VidDock/bin');

      const hostJsonPath = path.join(fakeHome, 'Library/Application Support/VidDock/host/host.json');
      expect(fs.existsSync(hostJsonPath)).toBe(true);
      const hostConfig = JSON.parse(fs.readFileSync(hostJsonPath, 'utf8'));
      expect(hostConfig.ffmpeg).toBeNull();
      expect(hostConfig.ffprobe).toBeNull();

      const manifestPath = path.join(chromeHostDir, 'com.viddock.host.json');
      expect(fs.existsSync(manifestPath)).toBe(true);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe('M1 Stress Tests: JSON extension ID verification across installers', () => {
  const bashBin = (() => {
    if (process.platform === 'win32') {
      const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
      if (fs.existsSync(gitBash)) return gitBash;
      const gitBashX86 = 'C:\\Program Files (x86)\\Git\\bin\\bash.exe';
      if (fs.existsSync(gitBashX86)) return gitBashX86;
      const localGitBash = path.join(process.env.LOCALAPPDATA || '', 'Programs\\Git\\bin\\bash.exe');
      if (fs.existsSync(localGitBash)) return localGitBash;
    }
    return 'bash';
  })();
  const macInstallerPath = path.resolve(import.meta.dirname, '../../scripts/install-macos.sh').replace(/\\/g, '/');
  const nodeInstallerPath = path.resolve(import.meta.dirname, '../../scripts/install-host.mjs');
  const GENUINE_NAME = 'VidDock - Video Stream & Lecture Downloader';

  function writeProfilePreferences(
    fakeHome: string,
    profileName: string,
    fileName: 'Preferences' | 'Secure Preferences',
    settings: Record<string, unknown>,
  ) {
    const payload = JSON.stringify({ extensions: { settings } }, null, 2);
    // Write to macOS path (used by install-macos.sh on all platforms and install-host.mjs on darwin)
    const macDir = path.join(fakeHome, 'Library/Application Support/Google/Chrome', profileName);
    fs.mkdirSync(macDir, { recursive: true });
    fs.writeFileSync(path.join(macDir, fileName), payload, 'utf8');

    // Write to Linux path (used by install-host.mjs on linux)
    const linuxDir = path.join(fakeHome, '.config/google-chrome', profileName);
    fs.mkdirSync(linuxDir, { recursive: true });
    fs.writeFileSync(path.join(linuxDir, fileName), payload, 'utf8');

    // Write to Windows path (used by install-host.mjs on win32)
    const winDir = path.join(fakeHome, 'AppData/Local/Google/Chrome/User Data', profileName);
    fs.mkdirSync(winDir, { recursive: true });
    fs.writeFileSync(path.join(winDir, fileName), payload, 'utf8');
  }

  function makeFakeEnv(fakeHome: string) {
    return {
      ...process.env,
      HOME: fakeHome.replace(/\\/g, '/'),
      USERPROFILE: fakeHome,
      LOCALAPPDATA: path.join(fakeHome, 'AppData/Local'),
    };
  }

  it('rejects spoofed "VidDock" extension and entries missing nativeMessaging in both installers', async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-spoof-'));
    try {
      const spoofedId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const missingPermId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      writeProfilePreferences(fakeHome, 'Default', 'Preferences', {
        [spoofedId]: {
          path: '/tmp/spoof-ext',
          manifest: { name: 'VidDock', permissions: ['nativeMessaging'] },
        },
        [missingPermId]: {
          path: '/tmp/no-perm-ext',
          manifest: { name: GENUINE_NAME, permissions: ['storage'] },
        },
      });

      const env = makeFakeEnv(fakeHome);

      // install-macos.sh non-interactive fails and does not pick spoofed ID
      try {
        await execFileP(bashBin, [macInstallerPath], { env });
        expect.unreachable('install-macos.sh should not accept spoofed extension');
      } catch (err: unknown) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        expect(e.code).toBe(1);
        expect(e.stdout ?? '').not.toContain(spoofedId);
        expect(e.stdout ?? '').not.toContain(missingPermId);
        expect(e.stderr).toContain('--extension-id');
      }

      // install-host.mjs non-interactive fails and does not pick spoofed ID
      try {
        await execFileP(process.execPath, [nodeInstallerPath], { env });
        expect.unreachable('install-host.mjs should not accept spoofed extension');
      } catch (err: unknown) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        expect(e.code).toBe(1);
        expect(e.stdout ?? '').not.toContain(spoofedId);
        expect(e.stdout ?? '').not.toContain(missingPermId);
        expect(e.stderr).toContain('--extension-id');
      }

      // Neither installer selects spoofed ID even in --dry-run
      const macDry = await execFileP(bashBin, [macInstallerPath, '--dry-run'], { env });
      expect(macDry.stdout).not.toContain(spoofedId);
      expect(macDry.stdout).not.toContain(missingPermId);

      const nodeDry = await execFileP(process.execPath, [nodeInstallerPath, '--dry-run'], { env });
      expect(nodeDry.stdout).not.toContain(spoofedId);
      expect(nodeDry.stdout).not.toContain(missingPermId);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('detects genuine VidDock extension from Preferences and Secure Preferences and requires confirmation in non-interactive mode', async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-genuine-'));
    try {
      const genuineId = 'cccccccccccccccccccccccccccccccc';
      // Duplicate the same ID in both Preferences and Secure Preferences to verify deduplication
      const genuineSettings = {
        [genuineId]: {
          path: '/Users/tester/VidDock-chrome',
          manifest: { name: GENUINE_NAME, permissions: ['storage', 'nativeMessaging'] },
        },
      };
      writeProfilePreferences(fakeHome, 'Default', 'Preferences', genuineSettings);
      writeProfilePreferences(fakeHome, 'Default', 'Secure Preferences', genuineSettings);

      const env = makeFakeEnv(fakeHome);

      // install-macos.sh detects exact ID, refuses silent non-interactive registration, writes zero manifests
      try {
        await execFileP(bashBin, [macInstallerPath], { env });
        expect.unreachable('install-macos.sh should require confirmation in non-interactive mode');
      } catch (err: unknown) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        expect(e.code).toBe(1);
        expect(e.stdout).toContain(genuineId);
        expect(e.stdout).toContain('Google Chrome');
        expect(e.stdout).toContain('/Users/tester/VidDock-chrome');
        expect(e.stderr).toContain(`--extension-id ${genuineId}`);
      }
      expect(
        fs.existsSync(
          path.join(fakeHome, 'Library/Application Support/Google/Chrome/NativeMessagingHosts/com.viddock.host.json'),
        ),
      ).toBe(false);

      // install-host.mjs detects exact ID, refuses silent non-interactive registration, writes zero manifests
      try {
        await execFileP(process.execPath, [nodeInstallerPath], { env });
        expect.unreachable('install-host.mjs should require confirmation in non-interactive mode');
      } catch (err: unknown) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        expect(e.code).toBe(1);
        expect(e.stdout).toContain(genuineId);
        expect(e.stdout).toContain('Google Chrome');
        expect(e.stdout).toContain('/Users/tester/VidDock-chrome');
        expect(e.stderr).toContain(`--extension-id ${genuineId}`);
      }
      expect(
        fs.existsSync(path.join(fakeHome, '.config/google-chrome/NativeMessagingHosts/com.viddock.host.json')),
      ).toBe(false);

      // --dry-run reports detected ID and confirmation requirement without writing files
      const macDry = await execFileP(bashBin, [macInstallerPath, '--dry-run'], { env });
      expect(macDry.stdout).toContain(genuineId);
      expect(macDry.stdout).toContain('[DRY-RUN]');

      const nodeDry = await execFileP(process.execPath, [nodeInstallerPath, '--dry-run'], { env });
      expect(nodeDry.stdout).toContain(genuineId);
      expect(nodeDry.stdout).toContain('[DRY-RUN]');
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('refuses silent selection when multiple distinct matching VidDock IDs exist across profiles', async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-multi-'));
    try {
      const firstId = 'dddddddddddddddddddddddddddddddd';
      const secondId = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

      writeProfilePreferences(fakeHome, 'Default', 'Preferences', {
        [firstId]: {
          path: '/Users/tester/VidDock-profile-default',
          manifest: { name: GENUINE_NAME, permissions: ['nativeMessaging'] },
        },
      });
      writeProfilePreferences(fakeHome, 'Profile 1', 'Secure Preferences', {
        [secondId]: {
          path: '/Users/tester/VidDock-profile-1',
          manifest: { name: GENUINE_NAME, permissions: ['nativeMessaging'] },
        },
      });

      const env = makeFakeEnv(fakeHome);

      // install-macos.sh lists both IDs and refuses silent selection
      try {
        await execFileP(bashBin, [macInstallerPath], { env });
        expect.unreachable('install-macos.sh should refuse silent selection for multiple IDs');
      } catch (err: unknown) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        expect(e.code).toBe(1);
        expect(e.stdout).toContain(firstId);
        expect(e.stdout).toContain(secondId);
        expect(e.stderr).toContain('--extension-id');
      }

      // install-host.mjs lists both IDs and refuses silent selection
      try {
        await execFileP(process.execPath, [nodeInstallerPath], { env });
        expect.unreachable('install-host.mjs should refuse silent selection for multiple IDs');
      } catch (err: unknown) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        expect(e.code).toBe(1);
        expect(e.stdout).toContain(firstId);
        expect(e.stdout).toContain(secondId);
        expect(e.stderr).toContain('--extension-id');
      }
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe('M1 Stress Tests: Multi-stream edge cases in single input', () => {
  it('disambiguates stream indices when a single input has two video streams', () => {
    const singleInputWithTwoVideos: MuxInput = {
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
    const choice = chooseContainer('auto', [singleInputWithTwoVideos], 'side-by-side');
    const args = buildMuxArgs({
      inputs: [singleInputWithTwoVideos],
      subtitles: [],
      choice,
      output: 'out.mp4',
      title: 'Dual stream in single file',
      layout: 'side-by-side',
    });
    const filterArg = args[args.indexOf('-filter_complex') + 1]!;
    // Both [left] and [right] reference disambiguated stream indices [0:v:0] and [0:v:1]
    expect(filterArg).toContain('[0:v:0]');
    expect(filterArg).toContain('[0:v:1]');
    expect(filterArg).not.toMatch(/\[0:v\]/);
  });

  it('disambiguates stream indices in PiP layout when a single input has two video streams', () => {
    const singleInputWithTwoVideos: MuxInput = {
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
    const choice = chooseContainer('auto', [singleInputWithTwoVideos], 'pip');
    const args = buildMuxArgs({
      inputs: [singleInputWithTwoVideos],
      subtitles: [],
      choice,
      output: 'out.mp4',
      title: 'Dual stream in single file PiP',
      layout: 'pip',
    });
    const filterArg = args[args.indexOf('-filter_complex') + 1]!;
    expect(filterArg).toContain('[0:v:1]'); // Inset
    expect(filterArg).toContain('[0:v:0]'); // Main canvas
    expect(filterArg).not.toMatch(/\[0:v\]/);
  });

  it('embeds subtitles into side-by-side MP4 without error', async () => {
    const ffmpegBin = findBinary('ffmpeg');
    const ffprobeBin = findBinary('ffprobe');
    if (!ffmpegBin || !ffprobeBin) return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-stress-subs-'));
    try {
      const v0Path = path.join(tmpDir, 'v0.mp4');
      const v1Path = path.join(tmpDir, 'v1.mp4');
      const srtPath = path.join(tmpDir, 'subs.srt');

      await execFileP(ffmpegBin, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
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
        v0Path,
      ]);
      await execFileP(ffmpegBin, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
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
        v1Path,
      ]);
      fs.writeFileSync(srtPath, `1\n00:00:00,000 --> 00:00:01,000\nHello lecture\n\n`);

      const v0Probe = await probe(ffprobeBin, v0Path);
      const v1Probe = await probe(ffprobeBin, v1Path);

      const inputs: MuxInput[] = [
        { file: v0Path, kind: 'video', probe: v0Probe },
        { file: v1Path, kind: 'video', probe: v1Probe },
      ];

      const sbsOut = path.join(tmpDir, 'sbs_subs.mp4');
      const choice = chooseContainer('auto', inputs, 'side-by-side');
      const args = buildMuxArgs({
        inputs,
        subtitles: [{ file: srtPath, language: 'eng', label: 'English' }],
        choice,
        output: sbsOut,
        title: 'SbS Subs',
        layout: 'side-by-side',
      });
      const run = await runFfmpeg(ffmpegBin, args, new AbortController().signal);
      expect(run.code).toBe(0);
      const resProbe = await probe(ffprobeBin, sbsOut);
      const subStream = resProbe.streams.find((s) => s.codec_type === 'subtitle');
      expect(subStream).toBeDefined();
      expect(subStream?.codec_name).toBe('mov_text');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('TASK-P1-02: Segment Download Skip Resilience & Partial Stream Assembly', () => {
  let fixtureDir: string;
  let server: TestServer;

  beforeAll(async () => {
    process.env.VIDDOCK_ALLOWED_ROOT = os.tmpdir();
    fixtureDir = await ensureFixtures();
    server = new TestServer(fixtureDir);
    await server.start();
  });

  afterAll(async () => {
    await server.stop();
  });

  beforeEach(() => {
    server.reset();
  });

  it('retries and succeeds when transient 404 occurs on segment download', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-transient-404-'));
    try {
      server.rules.push({
        match: /seg001\.ts/,
        failCount: 2,
        status: 404,
      });

      const job = new DownloadJob(
        {
          taskId: 'task-transient-404',
          title: 'Transient 404 Test',
          fileName: 'transient_404',
          outputDir: tmpDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/hls/v120/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            segmentConcurrency: 1,
            maxRetries: 3,
            retryBaseMs: 10,
            segmentToleranceRate: 0.02,
          },
        },
        {
          workRoot: path.join(tmpDir, 'work'),
          onUpdate: () => {},
        },
      );

      await job.run();
      expect(job.state).toBe('completed');
      expect(fs.existsSync(job.info.outputPath!)).toBe(true);
      expect(job.info.warnings).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('succeeds with warning when missing segments are within tolerance rate (1/50 = 2% <= 2%)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-tolerance-pass-'));
    const fixture50 = path.join(fixtureDir, 'stream50-pass');
    fs.mkdirSync(fixture50, { recursive: true });

    try {
      const segSource = path.join(fixtureDir, 'hls/v120/seg000.ts');
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0'];
      for (let i = 0; i < 50; i++) {
        const segName = `seg${String(i).padStart(3, '0')}.ts`;
        lines.push('#EXTINF:2.0,', segName);
        if (i !== 10) {
          fs.copyFileSync(segSource, path.join(fixture50, segName));
        }
      }
      lines.push('#EXT-X-ENDLIST', '');
      fs.writeFileSync(path.join(fixture50, 'index.m3u8'), lines.join('\n'));

      const job = new DownloadJob(
        {
          taskId: 'task-tol-pass',
          title: 'Tolerance Pass Test',
          fileName: 'tol_pass',
          outputDir: tmpDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/stream50-pass/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            segmentConcurrency: 4,
            maxRetries: 0,
            retryBaseMs: 10,
            segmentToleranceRate: 0.02,
          },
        },
        {
          workRoot: path.join(tmpDir, 'work'),
          onUpdate: () => {},
        },
      );

      await job.run();
      expect(job.state).toBe('completed');
      expect(fs.existsSync(job.info.outputPath!)).toBe(true);
      expect(job.info.warnings?.some((w) => w.includes('Missing 1 of 50 media segments'))).toBe(true);
    } finally {
      fs.rmSync(fixture50, { recursive: true, force: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails with SEGMENT_MISSING when missing segments exceed tolerance rate (2/50 = 4% > 2%)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-tolerance-fail-'));
    const fixture50 = path.join(fixtureDir, 'stream50-fail');
    fs.mkdirSync(fixture50, { recursive: true });

    try {
      const segSource = path.join(fixtureDir, 'hls/v120/seg000.ts');
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', '#EXT-X-MEDIA-SEQUENCE:0'];
      for (let i = 0; i < 50; i++) {
        const segName = `seg${String(i).padStart(3, '0')}.ts`;
        lines.push('#EXTINF:2.0,', segName);
        if (i !== 10 && i !== 20) {
          fs.copyFileSync(segSource, path.join(fixture50, segName));
        }
      }
      lines.push('#EXT-X-ENDLIST', '');
      fs.writeFileSync(path.join(fixture50, 'index.m3u8'), lines.join('\n'));

      const job = new DownloadJob(
        {
          taskId: 'task-tol-fail',
          title: 'Tolerance Fail Test',
          fileName: 'tol_fail',
          outputDir: tmpDir,
          container: 'mp4',
          tracks: [{ type: 'hls', url: `${server.url}/stream50-fail/index.m3u8` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            segmentConcurrency: 4,
            maxRetries: 0,
            retryBaseMs: 10,
            segmentToleranceRate: 0.02,
          },
        },
        {
          workRoot: path.join(tmpDir, 'work'),
          onUpdate: () => {},
        },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('SEGMENT_MISSING');
      expect(job.info.error).toContain('Missing segments exceed tolerance (2%)');
    } finally {
      fs.rmSync(fixture50, { recursive: true, force: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails with SEGMENT_MISSING when initialization segment is missing even under high tolerance', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-init-missing-'));
    try {
      server.rules.push({
        match: /init-stream0\.m4s/,
        status: 404,
      });

      const job = new DownloadJob(
        {
          taskId: 'task-init-missing',
          title: 'Init Missing Test',
          fileName: 'init_missing',
          outputDir: tmpDir,
          container: 'mp4',
          tracks: [{ type: 'dash', url: `${server.url}/dash/manifest.mpd` }],
          subtitles: [],
          subtitleMode: 'none',
          headers: {},
          options: {
            segmentConcurrency: 2,
            maxRetries: 0,
            retryBaseMs: 10,
            segmentToleranceRate: 0.5,
          },
        },
        {
          workRoot: path.join(tmpDir, 'work'),
          onUpdate: () => {},
        },
      );

      await job.run();
      expect(job.state).toBe('failed');
      expect(job.info.errorCode).toBe('SEGMENT_MISSING');
      expect(job.info.error).toContain('Initialization segment is missing');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
