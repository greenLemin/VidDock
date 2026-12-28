import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Native messaging stdio framing: 4-byte native-endian length + UTF-8 JSON. */
export const MAX_INCOMING = 64 * 1024 * 1024; // extension -> host may be large (Chrome allows 4 GiB); we cap at 64 MiB
export const MAX_OUTGOING = 1024 * 1024 - 1024; // host -> extension hard limit is 1 MiB

export function encodeMessage(msg: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  if (body.length > MAX_OUTGOING) throw new Error('Outgoing message exceeds the 1 MiB native messaging limit');
  const header = Buffer.alloc(4);
  if (os.endianness() === 'LE') header.writeUInt32LE(body.length, 0);
  else header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Raised for framing states that cannot be recovered from without desynchronising the stream. */
export class FatalProtocolError extends Error {
  readonly fatal = true;
  constructor(message: string) {
    super(message);
    this.name = 'FatalProtocolError';
  }
}

/**
 * Incremental decoder: push chunks, receive complete messages via callback.
 *
 * A malformed frame length leaves the remaining bytes indistinguishable from a new length prefix
 * (stream desync), so oversized headers are terminal: `isFatal()` turns true, the buffer is dropped
 * and all later pushes are ignored. The owner must stop reading and exit non-zero.
 */
export class MessageDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private fatal = false;
  private failure?: Error;
  constructor(
    private readonly onMessage: (msg: unknown) => void,
    private readonly onError: (err: Error) => void,
  ) {}

  push(chunk: Buffer): void {
    if (this.fatal) return;
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 4) return;
      const len = os.endianness() === 'LE' ? this.buf.readUInt32LE(0) : this.buf.readUInt32BE(0);
      if (len > MAX_INCOMING) {
        this.fatal = true;
        this.failure = new FatalProtocolError(
          `Incoming frame length ${len} exceeds the ${MAX_INCOMING}-byte limit; protocol state is unrecoverable`,
        );
        this.buf = Buffer.alloc(0);
        this.onError(this.failure);
        return;
      }
      if (this.buf.length < 4 + len) return;
      const body = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      try {
        this.onMessage(JSON.parse(body.toString('utf8')));
      } catch (e) {
        this.onError(e as Error);
      }
    }
  }

  isFatal(): boolean {
    return this.fatal;
  }

  fatalError(): Error | undefined {
    return this.failure;
  }

  /** True when the stream ended in the middle of a declared frame (truncated/desynced input). */
  hasPartialFrame(): boolean {
    return this.buf.length > 0;
  }
}

export function appHome(): string {
  if (process.env.VIDDOCK_HOME) return process.env.VIDDOCK_HOME;
  switch (process.platform) {
    case 'darwin':
      return path.join(os.homedir(), 'Library', 'Application Support', 'VidDock');
    case 'win32':
      return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'VidDock');
    default:
      return path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share'), 'viddock');
  }
}

export function defaultOutputDir(): string {
  return process.env.VIDDOCK_OUTPUT_DIR ?? path.join(os.homedir(), 'Downloads', 'VidDock');
}

/** Roots under which output may be written: the user's home dir (plus explicit test override). */
function allowedRoots(): string[] {
  const roots = [os.homedir()];
  if (process.env.VIDDOCK_ALLOWED_ROOT) roots.push(process.env.VIDDOCK_ALLOWED_ROOT);
  return roots.map((r) => safeRealpath(r));
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isInside(child: string, parent: string): boolean {
  if (!path.isAbsolute(child) || !path.isAbsolute(parent)) return false;
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export class PathError extends Error {
  readonly code = 'PATH_ERROR';
}

/**
 * Top-level entries inside `os.homedir()` that contain credentials, startup items, or application
 * state across macOS, Windows, and Linux. Dot-prefixed entries (`.ssh`, `.gnupg`, `.aws`,
 * `.config`, `.local`, `.kube`, `.docker`, ...) are also blocked separately below.
 */
const BLOCKED_HOME_TOP_LEVEL = new Set(['library', 'appdata', 'start menu']);

function isInsideExplicitOverride(real: string, homeReal: string): boolean {
  const override = process.env.VIDDOCK_ALLOWED_ROOT;
  if (!override) return false;
  const overrideReal = safeRealpath(override);
  // Setting VIDDOCK_ALLOWED_ROOT to os.homedir() itself must never bypass the home deny-list.
  if (overrideReal === homeReal) return false;
  return isInside(real, overrideReal);
}

/**
 * Returns true if `real` targets `appHome()` or a sensitive subdirectory of `os.homedir()`
 * (dot-prefixed entries, macOS `Library`, Windows `AppData`/`Start Menu`, or sensitive XDG/AppData
 * env roots). Explicit non-home `VIDDOCK_ALLOWED_ROOT` test directories (such as Windows
 * `os.tmpdir()` under `AppData\Local\Temp`) remain usable for automated tests.
 */
function isBlockedSensitivePath(real: string): boolean {
  const appHomeReal = safeRealpath(appHome());
  if (isInside(real, appHomeReal)) return true;

  const homeReal = safeRealpath(os.homedir());
  if (isInsideExplicitOverride(real, homeReal)) return false;

  if (isInside(real, homeReal)) {
    const rel = path.relative(homeReal, real);
    if (rel !== '') {
      const firstSegment = rel.split(path.sep).find((seg) => seg.length > 0);
      if (firstSegment) {
        if (firstSegment.startsWith('.')) return true;
        if (BLOCKED_HOME_TOP_LEVEL.has(firstSegment.toLowerCase())) return true;
      }
    }
  }

  // Platform-specific redirected app/config/data roots (e.g. custom APPDATA / XDG_*).
  const envRoots = [
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    process.env.XDG_CONFIG_HOME,
    process.env.XDG_DATA_HOME,
  ];
  for (const envRoot of envRoots) {
    if (!envRoot) continue;
    const envReal = safeRealpath(envRoot);
    if (isInside(real, envReal)) return true;
  }

  return false;
}

function assertPathAllowed(real: string, kind: 'output' | 'file'): void {
  if (!allowedRoots().some((r) => isInside(real, r))) {
    throw new PathError(
      kind === 'output' ? 'Output directory must be inside your home folder' : 'Path outside allowed folders',
    );
  }
  if (isBlockedSensitivePath(real)) {
    throw new PathError(
      kind === 'output'
        ? 'Output directory cannot be inside a hidden or protected system folder'
        : 'Path cannot be inside a hidden or protected system folder',
    );
  }
}

function describeFsPathError(e: unknown, fallback: string): string {
  const code = (e as { code?: string }).code;
  if (code === 'EACCES' || code === 'EPERM') return 'Permission denied accessing the output directory';
  if (code === 'EROFS') return 'Output directory is on a read-only filesystem';
  if (code === 'ENOSPC') return 'Not enough disk space in the output directory';
  if (code === 'ENOTDIR' || code === 'EEXIST') return 'Output directory path is not a directory';
  if (code === 'ELOOP') return 'Output directory contains a symbolic link loop';
  return fallback;
}

/**
 * Walk up from `dir` using `lstatSync` (which does not follow the final symlink) to find the
 * deepest existing path component, rejecting dangling symlinks, symlink loops, and non-directories.
 */
function resolveAncestorCanonical(dir: string): string {
  let existing = dir;
  let existingStat: fs.Stats | undefined;

  for (;;) {
    try {
      existingStat = fs.lstatSync(existing);
      break;
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const parent = path.dirname(existing);
        if (parent === existing) break;
        existing = parent;
        continue;
      }
      if (code === 'ELOOP') throw new PathError('Output directory contains a symbolic link loop');
      throw new PathError(describeFsPathError(e, 'Cannot access output directory'));
    }
  }

  if (!existingStat) {
    throw new PathError('Output directory could not be resolved');
  }

  let realExisting: string;
  try {
    realExisting = fs.realpathSync(existing);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new PathError('Output directory contains a broken symbolic link');
    }
    if (code === 'ELOOP') {
      throw new PathError('Output directory contains a symbolic link loop');
    }
    throw new PathError(describeFsPathError(e, 'Cannot resolve output directory'));
  }

  try {
    if (!fs.statSync(realExisting).isDirectory()) {
      throw new PathError('Output directory path is not a directory');
    }
  } catch (e) {
    if (e instanceof PathError) throw e;
    throw new PathError(describeFsPathError(e, 'Cannot inspect output directory'));
  }

  return path.join(realExisting, path.relative(existing, dir));
}

/** Resolve and create the output dir; reject anything outside allowed roots or in sensitive paths. */
export function resolveOutputDir(requested: string | undefined): string {
  let dir = requested && requested.trim() ? requested.trim() : defaultOutputDir();
  if (dir.startsWith('~')) dir = path.join(os.homedir(), dir.slice(1));
  if (!path.isAbsolute(dir)) throw new PathError('Output directory must be an absolute path');
  if (dir.includes('\0')) throw new PathError('Output directory contains a NUL byte');
  dir = path.resolve(dir);

  const real = resolveAncestorCanonical(dir);
  assertPathAllowed(real, 'output');

  let finalReal: string;
  try {
    fs.mkdirSync(real, { recursive: true });
    finalReal = fs.realpathSync(real);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT') throw new PathError('Output directory contains a broken symbolic link');
    throw new PathError(describeFsPathError(e, 'Cannot create output directory'));
  }

  assertPathAllowed(finalReal, 'output');

  try {
    fs.accessSync(finalReal, fs.constants.W_OK);
  } catch (e) {
    throw new PathError(describeFsPathError(e, 'Cannot write to output directory'));
  }
  return finalReal;
}

/** Re-validate an existing output directory immediately before publishing files into it. */
export function validateOutputDirForPublish(dir: string): string {
  if (typeof dir !== 'string' || dir.includes('\0') || !path.isAbsolute(dir)) {
    throw new PathError('Invalid output directory');
  }
  try {
    fs.lstatSync(dir);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new PathError('Output directory no longer exists');
    if (code === 'ELOOP') throw new PathError('Output directory contains a symbolic link loop');
    throw new PathError(describeFsPathError(e, 'Cannot access output directory'));
  }
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new PathError('Output directory contains a broken symbolic link');
    }
    if (code === 'ELOOP') throw new PathError('Output directory contains a symbolic link loop');
    throw new PathError(describeFsPathError(e, 'Cannot resolve output directory'));
  }
  assertPathAllowed(real, 'output');
  try {
    if (!fs.statSync(real).isDirectory()) {
      throw new PathError('Output directory path is not a directory');
    }
  } catch (e) {
    if (e instanceof PathError) throw e;
    throw new PathError(describeFsPathError(e, 'Cannot inspect output directory'));
  }
  return real;
}

/** Only files inside allowed roots (and outside blocked sensitive paths) may be opened/revealed. */
export function validateExistingFile(p: string): string {
  if (typeof p !== 'string' || p.includes('\0') || !path.isAbsolute(p)) throw new PathError('Invalid path');
  try {
    fs.lstatSync(p);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new PathError('File no longer exists');
    if (code === 'ELOOP') throw new PathError('Path contains a symbolic link loop');
    throw new PathError('Cannot access file');
  }
  let real: string;
  try {
    real = fs.realpathSync(p);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new PathError('Path contains a broken symbolic link');
    if (code === 'ELOOP') throw new PathError('Path contains a symbolic link loop');
    throw new PathError('Cannot access file');
  }
  assertPathAllowed(real, 'file');
  return real;
}
