import { spawn, execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { UserFacingError } from './plans.ts';

const execFileP = promisify(execFile);

/**
 * Explicit allowlist mapping ffprobe `format.format_name` values to safe local-media
 * FFmpeg demuxers. Playlist and reference demuxers (hls, concat, dash, sdp, etc.) are
 * excluded so FFmpeg cannot initiate network calls or secondary local file reads.
 */
export const ALLOWED_MEDIA_FORMATS: Readonly<Record<string, string>> = {
  'mov,mp4,m4a,3gp,3g2,mj2': 'mov',
  mov: 'mov',
  mp4: 'mov',
  m4a: 'mov',
  'matroska,webm': 'matroska',
  matroska: 'matroska',
  webm: 'matroska',
  mpegts: 'mpegts',
  aac: 'aac',
  mp3: 'mp3',
  ogg: 'ogg',
  flac: 'flac',
  wav: 'wav',
  ac3: 'ac3',
  eac3: 'eac3',
};

export function resolveAllowedDemuxer(formatName: string | undefined): string {
  const normalized = formatName?.trim().toLowerCase();
  if (!normalized) {
    throw new UserFacingError('Downloaded media has an unknown container format', 'BAD_MEDIA');
  }
  if (!Object.hasOwn(ALLOWED_MEDIA_FORMATS, normalized)) {
    throw new UserFacingError(`Disallowed or unsupported media container format: ${normalized}`, 'BAD_MEDIA');
  }
  return ALLOWED_MEDIA_FORMATS[normalized]!;
}

export function getCandidateDirs(): string[] {
  const dirs: string[] = [];
  dirs.push(path.join(os.homedir(), 'Library', 'Application Support', 'VidDock', 'bin'));
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, 'VidDock', 'bin'));
      dirs.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
      const wingetPackages = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
      if (fs.existsSync(wingetPackages)) {
        for (const entry of fs.readdirSync(wingetPackages, { withFileTypes: true })) {
          if (entry.isDirectory() && /ffmpeg/i.test(entry.name)) {
            collectBinaryDirs(path.join(wingetPackages, entry.name), dirs);
          }
        }
      }
    }
    if (process.env.PATH) dirs.push(...process.env.PATH.split(path.delimiter));
    dirs.push(
      path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'chocolatey', 'bin'),
      path.join(process.env.USERPROFILE ?? os.homedir(), 'scoop', 'shims'),
    );
    if (process.env.PROGRAMFILES) {
      dirs.push(
        path.join(process.env.PROGRAMFILES, 'ffmpeg', 'bin'),
        path.join(process.env.PROGRAMFILES, 'VidDock', 'bin'),
      );
    }
    if (process.env['PROGRAMFILES(X86)']) {
      dirs.push(path.join(process.env['PROGRAMFILES(X86)'], 'ffmpeg', 'bin'));
    }
    // GUI-launched processes may not inherit the user's current PATH.
    for (const key of ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']) {
      try {
        const output = execFileSync('reg.exe', ['query', key, '/v', 'Path'], {
          encoding: 'utf8',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const value = output.match(/Path\s+REG_\w+\s+(.+)/i)?.[1];
        if (value) dirs.push(...value.split(path.delimiter));
      } catch {
        /* registry is an optional last resort */
      }
    }
  } else if (process.env.PATH) {
    dirs.push(...process.env.PATH.split(path.delimiter));
  }
  dirs.push(
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    '/usr/bin',
    '/bin',
    '/opt/local/bin',
    '/snap/bin',
  );
  return [...new Set(dirs.filter(Boolean))];
}

function collectBinaryDirs(root: string, dirs: string[]): void {
  if (!fs.existsSync(root)) return;
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/^bin$/i.test(path.basename(current))) dirs.push(current);
    }
  }
}

interface HostConfig {
  node?: string;
  ffmpeg?: string;
  ffprobe?: string;
}

export function readHostConfig(): HostConfig {
  const configPath = process.env.VIDDOCK_HOST_CONFIG;
  if (!configPath) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as HostConfig;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * `.cmd`/`.bat` files can only run through a shell, which would re-introduce command injection.
 * Batch launchers are rejected on every platform (they are never a safe ffmpeg executable).
 */
export function isWindowsBatchBinary(bin: string): boolean {
  return /\.(cmd|bat)$/i.test(bin);
}

function warnUnsupportedOverride(envKey: string, value: string): void {
  process.stderr.write(
    `[viddock-host] Ignoring ${envKey}=${value}: .cmd/.bat launchers require a shell and are unsupported; ` +
      'point the variable at a real ffmpeg/ffprobe executable instead.\n',
  );
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function findBinary(name: 'ffmpeg' | 'ffprobe'): string | undefined {
  const envKey = name === 'ffmpeg' ? 'VIDDOCK_FFMPEG' : 'VIDDOCK_FFPROBE';
  const fromEnv = process.env[envKey];
  if (fromEnv) {
    if (isWindowsBatchBinary(fromEnv)) {
      warnUnsupportedOverride(envKey, fromEnv);
      return undefined;
    }
    if (isFile(fromEnv)) return fromEnv;
  }
  const fromConfig = readHostConfig()[name];
  if (fromConfig && !isWindowsBatchBinary(fromConfig) && isFile(fromConfig)) return fromConfig;
  // Windows only accepts real executables (or an exact, non-batch file name).
  const exes = process.platform === 'win32' ? [`${name}.exe`, name] : [name];
  const dirs = getCandidateDirs();
  for (const d of dirs) {
    if (!d) continue;
    for (const exe of exes) {
      if (isWindowsBatchBinary(exe)) continue;
      const p = path.join(d, exe);
      try {
        if (!isFile(p)) continue;
        if (process.platform === 'win32') {
          fs.accessSync(p, fs.constants.R_OK);
        } else {
          fs.accessSync(p, fs.constants.X_OK);
        }
        return p;
      } catch {
        /* keep looking */
      }
    }
  }
  return undefined;
}

export async function binaryVersion(bin: string | undefined): Promise<string | undefined> {
  if (!bin) return undefined;
  if (isWindowsBatchBinary(bin)) return undefined;
  try {
    // argv array only: never route through cmd.exe/PowerShell.
    const { stdout } = await execFileP(bin, ['-version'], { timeout: 10_000, windowsHide: true });
    return stdout.split('\n')[0]?.trim();
  } catch {
    return undefined;
  }
}

export interface FfmpegResult {
  code: number | null;
  stderr: string;
}

const MAX_PROGRESS_LINE_BYTES = 16_384;

/** Parse an FFmpeg `-progress pipe:1` line into output time in seconds, or undefined if not a time line. */
export function parseFfmpegProgressLine(line: string): number | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  // FFmpeg emits both `out_time_us` and `out_time_ms` in microseconds.
  const match = /^(?:out_time_us|out_time_ms)=(-?\d+)$/.exec(trimmed);
  if (!match) return undefined;
  const us = Number(match[1]);
  if (!Number.isFinite(us) || us < 0) return undefined;
  return us / 1_000_000;
}

/** Run ffmpeg with an argv array (never through a shell). */
export function runFfmpeg(
  bin: string,
  args: string[],
  signal: AbortSignal,
  onProgress?: (outTimeSec: number) => void,
): Promise<FfmpegResult> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    if (isWindowsBatchBinary(bin)) {
      reject(
        new Error(`Unsupported binary "${path.basename(bin)}": .cmd/.bat launchers require a shell and are rejected`),
      );
      return;
    }
    const child = spawn(bin, args, {
      stdio: ['ignore', onProgress ? 'pipe' : 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-8000);
    });
    let stdoutBuf = '';
    const processLine = (line: string) => {
      if (!onProgress) return;
      const outTimeSec = parseFfmpegProgressLine(line);
      if (outTimeSec !== undefined) onProgress(outTimeSec);
    };
    if (onProgress && child.stdout) {
      child.stdout.on('data', (d: Buffer) => {
        stdoutBuf += d.toString('utf8');
        let nl = stdoutBuf.indexOf('\n');
        while (nl !== -1) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          processLine(line);
          nl = stdoutBuf.indexOf('\n');
        }
        if (stdoutBuf.length > MAX_PROGRESS_LINE_BYTES) {
          stdoutBuf = stdoutBuf.slice(-MAX_PROGRESS_LINE_BYTES);
        }
      });
    }
    const onAbort = () => {
      if (process.platform === 'win32' && child.pid) {
        try {
          execFileSync('taskkill', ['/pid', child.pid.toString(), '/f', '/t'], { stdio: 'ignore' });
        } catch {}
      }
      child.kill('SIGKILL');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => {
      signal.removeEventListener('abort', onAbort);
      reject(e);
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      if (stdoutBuf) {
        processLine(stdoutBuf);
        stdoutBuf = '';
      }
      if (signal.aborted) reject(new Error('aborted'));
      else resolve({ code, stderr });
    });
  });
}

export interface ProbeStream {
  index: number;
  codec_type: 'video' | 'audio' | 'subtitle' | 'data' | string;
  codec_name?: string;
  width?: number;
  height?: number;
  start_time?: string;
  duration?: string;
}

export interface ProbeResult {
  format: { duration?: string; format_name?: string; size?: string; start_time?: string };
  streams: ProbeStream[];
}

export function buildProbeArgs(file: string): string[] {
  return ['-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', file];
}

export async function probe(ffprobe: string, file: string, signal?: AbortSignal): Promise<ProbeResult> {
  if (isWindowsBatchBinary(ffprobe)) {
    throw new Error(
      `Unsupported binary "${path.basename(ffprobe)}": .cmd/.bat launchers require a shell and are rejected`,
    );
  }
  const { stdout } = await execFileP(ffprobe, buildProbeArgs(file), {
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    signal,
    windowsHide: true,
  });
  const result = JSON.parse(stdout) as ProbeResult;
  resolveAllowedDemuxer(result?.format?.format_name);
  return result;
}
