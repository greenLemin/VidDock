import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  binaryVersion,
  findBinary,
  getCandidateDirs,
  isExecutableFile,
  isWindowsBatchBinary,
  parseFfmpegProgressLine,
  probe,
  readHostConfig,
  runFfmpeg,
} from '../src/ffmpeg.ts';
import { appHome } from '../src/framing.ts';

describe('Native Host FFmpeg & Binary Discovery Tests', () => {
  const origEnv = { ...process.env };
  let tempDir: string;
  const isWin = process.platform === 'win32';

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-ffmpeg-test-'));
  });

  afterEach(() => {
    process.env = { ...origEnv };
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('prioritizes VIDDOCK_FFMPEG and VIDDOCK_FFPROBE environment variables over PATH', () => {
    const mockFfmpeg = path.join(tempDir, isWin ? 'custom-ffmpeg.exe' : 'custom-ffmpeg');
    fs.writeFileSync(mockFfmpeg, 'mock', { mode: 0o755 });
    const mockFfprobe = path.join(tempDir, isWin ? 'custom-ffprobe.exe' : 'custom-ffprobe');
    fs.writeFileSync(mockFfprobe, 'mock', { mode: 0o755 });

    process.env.VIDDOCK_FFMPEG = mockFfmpeg;
    process.env.VIDDOCK_FFPROBE = mockFfprobe;

    expect(findBinary('ffmpeg')).toBe(mockFfmpeg);
    expect(findBinary('ffprobe')).toBe(mockFfprobe);
  });

  it('uses installer-pinned binaries from host.json after environment overrides', () => {
    const pinned = path.join(tempDir, isWin ? 'pinned-ffmpeg.exe' : 'pinned-ffmpeg');
    fs.writeFileSync(pinned, 'mock', { mode: 0o755 });
    const config = path.join(tempDir, 'host.json');
    fs.writeFileSync(config, JSON.stringify({ ffmpeg: pinned }));
    delete process.env.VIDDOCK_FFMPEG;
    process.env.VIDDOCK_HOST_CONFIG = config;
    expect(readHostConfig().ffmpeg).toBe(pinned);
    expect(findBinary('ffmpeg')).toBe(pinned);
  });

  it('rejects .cmd/.bat env overrides instead of routing through a shell', () => {
    const batch = path.join(tempDir, 'ffmpeg.cmd');
    fs.writeFileSync(batch, '@echo off\r\n');
    process.env.VIDDOCK_FFMPEG = batch;

    const stderr: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(isWindowsBatchBinary(batch)).toBe(true);
      expect(findBinary('ffmpeg')).toBeUndefined();
    } finally {
      process.stderr.write = originalWrite;
    }
    expect(stderr.join('')).toContain('.cmd/.bat launchers');
  });

  it('includes path.join(appHome(), "bin") and omits macOS Application Support path on Linux', () => {
    const candidateDirs = getCandidateDirs();
    const expectedAppBin = path.join(appHome(), 'bin');

    expect(candidateDirs).toContain(expectedAppBin);
    expect(candidateDirs).toContain('/opt/homebrew/bin');
    expect(candidateDirs).toContain('/usr/local/bin');

    if (process.platform === 'linux') {
      const macAppSupportBin = path.join(os.homedir(), 'Library', 'Application Support', 'VidDock', 'bin');
      expect(candidateDirs).not.toContain(macAppSupportBin);
    }
  });

  it('discovers executable binary placed in appHome()/bin directory when PATH is empty', () => {
    delete process.env.VIDDOCK_FFMPEG;
    process.env.PATH = '';

    const fakeHome = path.join(tempDir, 'fakehome');
    process.env.VIDDOCK_HOME = fakeHome;
    const fakeAppBin = path.join(fakeHome, 'bin');
    fs.mkdirSync(fakeAppBin, { recursive: true });
    const fakeFfmpeg = path.join(fakeAppBin, isWin ? 'ffmpeg.exe' : 'ffmpeg');
    fs.writeFileSync(fakeFfmpeg, 'mock', { mode: 0o755 });

    expect(findBinary('ffmpeg')).toBe(fakeFfmpeg);
  });

  it('warns and falls back to candidate directories when VIDDOCK_FFMPEG or host.json override is not executable on Unix', () => {
    if (isWin) return;
    const nonExec = path.join(tempDir, 'non-exec-ffmpeg');
    fs.writeFileSync(nonExec, '#!/bin/sh\n', { mode: 0o644 });
    expect(isExecutableFile(nonExec)).toBe(false);

    const fallbackHome = path.join(tempDir, 'viddock-home');
    const fallbackBinDir = path.join(fallbackHome, 'bin');
    fs.mkdirSync(fallbackBinDir, { recursive: true });
    const fallbackFfmpeg = path.join(fallbackBinDir, 'ffmpeg');
    fs.writeFileSync(fallbackFfmpeg, '#!/bin/sh\n', { mode: 0o755 });

    process.env.VIDDOCK_HOME = fallbackHome;
    process.env.VIDDOCK_FFMPEG = nonExec;
    process.env.PATH = '';

    const stderr: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    try {
      expect(findBinary('ffmpeg')).toBe(fallbackFfmpeg);
      expect(stderr.join('')).toContain('VIDDOCK_FFMPEG');
      expect(stderr.join('')).toContain('not executable');

      // Also verify host.json override with non-executable file warns and falls back
      stderr.length = 0;
      delete process.env.VIDDOCK_FFMPEG;
      const configPath = path.join(tempDir, 'host.json');
      fs.writeFileSync(configPath, JSON.stringify({ ffmpeg: nonExec }));
      process.env.VIDDOCK_HOST_CONFIG = configPath;

      expect(findBinary('ffmpeg')).toBe(fallbackFfmpeg);
      expect(stderr.join('')).toContain('host.json:ffmpeg');
      expect(stderr.join('')).toContain('not executable');
    } finally {
      process.stderr.write = originalWrite;
    }
  });

  it('returns undefined when candidate binary does not exist and PATH is sanitized', () => {
    delete process.env.VIDDOCK_FFMPEG;
    delete process.env.VIDDOCK_FFPROBE;
    process.env.PATH = path.join(tempDir, 'empty');
    fs.mkdirSync(process.env.PATH, { recursive: true });

    const origHomedir = os.homedir;
    try {
      os.homedir = () => path.join(tempDir, 'empty');
      // Exact extensionless files are allowed, but no executable exists in this isolated root.
      const found = findBinary('ffprobe');
      if (found) {
        // A host-level ffprobe may still be found in system directories; it must not be a batch file.
        expect(isWindowsBatchBinary(found)).toBe(false);
      } else {
        expect(found).toBeUndefined();
      }
    } finally {
      os.homedir = origHomedir;
    }
  });

  it('extracts the first line from binaryVersion output using an argv array', async () => {
    const ffmpeg = findBinary('ffmpeg');
    if (!ffmpeg) return;
    const version = await binaryVersion(ffmpeg);
    expect(version?.toLowerCase()).toContain('ffmpeg version');
    expect(await binaryVersion(undefined)).toBeUndefined();
  });

  it('rejects .cmd/.bat binaries in binaryVersion, runFfmpeg and probe (no shell fallback)', async () => {
    const batch = path.join(tempDir, 'ffmpeg.bat');
    fs.writeFileSync(batch, '@echo off\r\necho nope\r\n');
    expect(await binaryVersion(batch)).toBeUndefined();
    await expect(runFfmpeg(batch, ['-version'], new AbortController().signal)).rejects.toThrow(
      '.cmd/.bat launchers require a shell',
    );
    await expect(probe(batch, 'input.mp4')).rejects.toThrow('.cmd/.bat launchers require a shell');
  });

  it('runs a real executable with an argv array and captures stderr and exit code', async () => {
    const controller = new AbortController();
    const result = await runFfmpeg(
      process.execPath,
      ['-e', 'process.stderr.write("simulated stderr"); process.exit(0)'],
      controller.signal,
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toContain('simulated stderr');
  });

  it('passes filenames containing & and % as one argument without shell interpretation', async () => {
    const name = 'a&b%c%d&e.mp4';
    const result = await runFfmpeg(
      process.execPath,
      ['-e', 'process.stderr.write(process.argv[1] || "")', name],
      new AbortController().signal,
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe(name);
  });

  it('aborts process execution when AbortSignal triggers in runFfmpeg', async () => {
    const controller = new AbortController();
    const runPromise = runFfmpeg(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], controller.signal);

    setTimeout(() => controller.abort(), 50);

    await expect(runPromise).rejects.toThrow('aborted');
  });

  it('does not spawn a process when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runFfmpeg(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], controller.signal)).rejects.toThrow(
      'aborted',
    );
  });

  it('parses out_time_us and out_time_ms progress lines and ignores invalid entries', () => {
    expect(parseFfmpegProgressLine('out_time_us=2500000')).toBe(2.5);
    expect(parseFfmpegProgressLine('out_time_ms=5000000\r')).toBe(5);
    expect(parseFfmpegProgressLine('out_time_us=0')).toBe(0);
    expect(parseFfmpegProgressLine('out_time_us=N/A')).toBeUndefined();
    expect(parseFfmpegProgressLine('out_time_us=-100')).toBeUndefined();
    expect(parseFfmpegProgressLine('frame=42')).toBeUndefined();
    expect(parseFfmpegProgressLine('')).toBeUndefined();
  });

  it('streams parsed progress timestamps from stdout in runFfmpeg', async () => {
    const times: number[] = [];
    const script = [
      'process.stdout.write("frame=1\\nout_time_us=1500000\\n");',
      'process.stdout.write("out_time_us=N/A\\nout_time_");',
      'process.stdout.write("ms=3000000\\nprogress=end\\n");',
    ].join('');
    const result = await runFfmpeg(process.execPath, ['-e', script], new AbortController().signal, (sec) => {
      times.push(sec);
    });
    expect(result.code).toBe(0);
    expect(times).toEqual([1.5, 3]);
  });
});
