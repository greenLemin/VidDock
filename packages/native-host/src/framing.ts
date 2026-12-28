import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Native messaging stdio framing: 4-byte native-endian length + UTF-8 JSON. */
export const MAX_INCOMING = 64 * 1024 * 1024; // extension -> host may be large (Chrome allows 4 GiB); we cap at 64 MiB
export const MAX_OUTGOING = 1024 * 1024 - 1024; // host -> extension hard limit is 1 MiB
const IS_LITTLE_ENDIAN = os.endianness() === 'LE';
const EMPTY_BUFFER = Buffer.alloc(0);

export function encodeMessage(msg: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  if (body.length > MAX_OUTGOING) throw new Error('Outgoing message exceeds the 1 MiB native messaging limit');
  const header = Buffer.alloc(4);
  if (IS_LITTLE_ENDIAN) header.writeUInt32LE(body.length, 0);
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
  private chunks: Buffer[] = [];
  private headIndex = 0;
  private headOffset = 0;
  private bufferedBytes = 0;
  private readonly headerBuf = Buffer.allocUnsafe(4);
  private fatal = false;
  private failure?: Error;
  constructor(
    private readonly onMessage: (msg: unknown) => void,
    private readonly onError: (err: Error) => void,
  ) {}

  push(chunk: Buffer): void {
    if (this.fatal || chunk.length === 0) return;
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.length;
    for (;;) {
      if (this.fatal || this.bufferedBytes < 4) return;
      const len = this.peekHeaderLength();
      if (len > MAX_INCOMING) {
        this.fatal = true;
        this.failure = new FatalProtocolError(
          `Incoming frame length ${len} exceeds the ${MAX_INCOMING}-byte limit; protocol state is unrecoverable`,
        );
        this.resetBuffer();
        this.onError(this.failure);
        return;
      }
      if (this.bufferedBytes < 4 + len) return;
      this.discard(4);
      const body = this.readBytes(len);
      try {
        this.onMessage(JSON.parse(body.toString('utf8')));
      } catch (e) {
        this.onError(e as Error);
      }
    }
  }

  private peekHeaderLength(): number {
    const head = this.chunks[this.headIndex]!;
    if (head.length - this.headOffset >= 4) {
      return IS_LITTLE_ENDIAN ? head.readUInt32LE(this.headOffset) : head.readUInt32BE(this.headOffset);
    }
    let copied = 0;
    let idx = this.headIndex;
    let off = this.headOffset;
    while (copied < 4) {
      const chunk = this.chunks[idx]!;
      const take = Math.min(4 - copied, chunk.length - off);
      chunk.copy(this.headerBuf, copied, off, off + take);
      copied += take;
      idx++;
      off = 0;
    }
    return IS_LITTLE_ENDIAN ? this.headerBuf.readUInt32LE(0) : this.headerBuf.readUInt32BE(0);
  }

  private discard(count: number): void {
    if (count === 0) return;
    if (count === this.bufferedBytes) {
      this.resetBuffer();
      return;
    }
    this.bufferedBytes -= count;
    let remaining = count;
    while (remaining > 0) {
      const chunk = this.chunks[this.headIndex]!;
      const available = chunk.length - this.headOffset;
      if (remaining < available) {
        this.headOffset += remaining;
        return;
      }
      remaining -= available;
      this.chunks[this.headIndex] = EMPTY_BUFFER;
      this.headIndex++;
      this.headOffset = 0;
    }
    this.compactIfNeeded();
  }

  private readBytes(len: number): Buffer {
    if (len === 0) return EMPTY_BUFFER;
    const head = this.chunks[this.headIndex]!;
    const available = head.length - this.headOffset;
    if (available >= len) {
      const body = head.subarray(this.headOffset, this.headOffset + len);
      this.discard(len);
      return body;
    }
    const body = Buffer.allocUnsafe(len);
    let written = 0;
    while (written < len) {
      const chunk = this.chunks[this.headIndex]!;
      const chunkAvail = chunk.length - this.headOffset;
      const take = Math.min(len - written, chunkAvail);
      chunk.copy(body, written, this.headOffset, this.headOffset + take);
      written += take;
      if (take < chunkAvail) {
        this.headOffset += take;
      } else {
        this.chunks[this.headIndex] = EMPTY_BUFFER;
        this.headIndex++;
        this.headOffset = 0;
      }
    }
    this.bufferedBytes -= len;
    if (this.bufferedBytes === 0) {
      this.resetBuffer();
    } else {
      this.compactIfNeeded();
    }
    return body;
  }

  private compactIfNeeded(): void {
    if (this.headIndex >= 64 && this.headIndex * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIndex);
      this.headIndex = 0;
    }
  }

  private resetBuffer(): void {
    this.chunks = [];
    this.headIndex = 0;
    this.headOffset = 0;
    this.bufferedBytes = 0;
  }

  isFatal(): boolean {
    return this.fatal;
  }

  fatalError(): Error | undefined {
    return this.failure;
  }

  /** True when the stream ended in the middle of a declared frame (truncated/desynced input). */
  hasPartialFrame(): boolean {
    return this.bufferedBytes > 0;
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
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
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
    throw new PathError(`Cannot write to output directory: ${(e as Error).message}`);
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
