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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTrailingSeparators(p: string): string {
  return p.replace(/[/\\]+$/, '');
}

function isFilesystemRoot(p: string): boolean {
  const normalized = stripTrailingSeparators(p);
  if (!normalized) return true;
  return stripTrailingSeparators(path.parse(p).root) === normalized;
}

/**
 * Strip local filesystem roots (scratch root, app home, user home, and generic absolute home
 * prefixes) from error strings before they leave the native host.
 */
export function redactLocalPaths(text: string, opts: { workRoot?: string } = {}): string {
  if (!text) return text;
  const entries: { prefix: string; replacement: string }[] = [];
  const seen = new Set<string>();

  const addRoot = (raw: string | undefined, replacement: string) => {
    if (!raw) return;
    const candidates = [raw, path.resolve(raw), safeRealpath(raw)];
    for (const c of candidates) {
      const cleaned = stripTrailingSeparators(c);
      if (!cleaned || isFilesystemRoot(c)) continue;
      const key = process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ prefix: cleaned, replacement });
    }
  };

  addRoot(opts.workRoot, '<work>');
  const homeDir = appHome();
  addRoot(path.join(homeDir, 'work-v2'), '<work>');
  addRoot(homeDir, '<work>');
  addRoot(os.homedir(), '<home>');

  entries.sort((a, b) => b.prefix.length - a.prefix.length);

  let out = text;
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  for (const { prefix, replacement } of entries) {
    const pattern = escapeRegExp(prefix).replace(/[/\\]+/g, '[/\\\\]+');
    const re = new RegExp(`${pattern}(?=$|[/\\\\:'"\\s,;)\\]}])`, flags);
    out = out.replace(re, replacement);
  }

  // Fallback for absolute user home prefixes (Windows <drive>:\Users\<user> before POSIX /Users/<user>, /home/<user>)
  // Avoid matching URL paths like https://example.com/home/page by checking the preceding character.
  out = out.replace(/(?<![A-Za-z0-9._-])[A-Za-z]:[/\\]Users[/\\][^/\\\s:'",;)\]}]+/gi, '<home>');
  out = out.replace(/(?<![A-Za-z0-9._-])\/(?:private\/)?Users\/[^/\s:'",;)\]}]+/g, '<home>');
  out = out.replace(/(?<![A-Za-z0-9._-])\/home\/[^/\s:'",;)\]}]+/g, '<home>');

  return out;
}

export class PathError extends Error {
  readonly code = 'PATH_ERROR';
}

/** Resolve and create the output dir; reject anything outside the allowed roots (incl. via symlinks). */
export function resolveOutputDir(requested: string | undefined): string {
  let dir = requested && requested.trim() ? requested.trim() : defaultOutputDir();
  if (dir.startsWith('~')) dir = path.join(os.homedir(), dir.slice(1));
  if (!path.isAbsolute(dir)) throw new PathError('Output directory must be an absolute path');
  if (dir.includes('\0')) throw new PathError('Output directory contains a NUL byte');
  dir = path.resolve(dir);
  // Walk up to the deepest existing ancestor and resolve symlinks there.
  let existing = dir;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const realExisting = safeRealpath(existing);
  const real = path.join(realExisting, path.relative(existing, dir));
  if (!allowedRoots().some((r) => isInside(real, r))) {
    throw new PathError('Output directory must be inside your home folder');
  }
  try {
    fs.mkdirSync(real, { recursive: true });
    fs.accessSync(real, fs.constants.W_OK);
  } catch (e) {
    throw new PathError(`Cannot write to output directory: ${redactLocalPaths((e as Error).message)}`);
  }
  return real;
}

/** Only files inside allowed roots may be opened/revealed. */
export function validateExistingFile(p: string): string {
  if (typeof p !== 'string' || p.includes('\0') || !path.isAbsolute(p)) throw new PathError('Invalid path');
  const real = safeRealpath(p);
  if (!fs.existsSync(real)) throw new PathError('File no longer exists');
  if (!allowedRoots().some((r) => isInside(real, r))) throw new PathError('Path outside allowed folders');
  return real;
}
