import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isTerminal, PROTOCOL_VERSION, validateDownloadRequest } from '@viddock/shared';
import type { HelloData, HostMessage, HostRequest } from '@viddock/shared';
import { binaryVersion, findBinary } from './ffmpeg.ts';
import {
  appHome,
  defaultOutputDir,
  encodeMessage,
  FatalProtocolError,
  MessageDecoder,
  validateExistingFile,
} from './framing.ts';
import { DEFAULT_WORK_DIR_MAX_AGE_MS, pruneWorkDirs, TaskManager } from './manager.ts';

export const HOST_VERSION = '1.0.0';
export const DEFAULT_WORK_DIR_PRUNE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.m4v',
  '.mkv',
  '.webm',
  '.mov',
  '.avi',
  '.ts',
  '.m2ts',
  '.mp3',
  '.m4a',
  '.aac',
  '.wav',
  '.flac',
  '.ogg',
]);

export type ExecFileRunner = (file: string, args: readonly string[], callback: (error: Error | null) => void) => void;

export interface HostServerOptions {
  home?: string;
  /** Injectable process launcher (unit-testable; never uses a shell). */
  execFile?: ExecFileRunner;
  shutdownGraceMs?: number;
  shutdownAbortWaitMs?: number;
  /** Upper bound for manager shutdown before the server gives up (bounded fallback). */
  shutdownFallbackMs?: number;
  /** Upper bound for flushing stdout before resolving/exiting. */
  flushTimeoutMs?: number;
  /** Interval between periodic stale work-dir prune sweeps while the host is running. */
  workDirPruneIntervalMs?: number;
  /** Maximum age for orphaned work directories before pruning. */
  workDirMaxAgeMs?: number;
}

/** Platform-specific, shell-free open/reveal command. */
export function buildOpenCommand(
  platform: NodeJS.Platform,
  file: string,
  reveal: boolean,
): { command: string; args: string[] } {
  if (platform === 'darwin') {
    return { command: 'open', args: reveal ? ['-R', file] : [file] };
  }
  if (platform === 'win32') {
    // explorer.exe expects "/select,<path>" as a single argv entry. Never invoke cmd /c start.
    return { command: 'explorer.exe', args: reveal ? [`/select,${file}`] : [file] };
  }
  return { command: 'xdg-open', args: [reveal ? path.dirname(file) : file] };
}

const defaultExecFile: ExecFileRunner = (file, args, callback) => {
  execFile(file, [...args], { windowsHide: true }, (err) => callback(err));
};

/** Protocol server: reads framed requests from `input`, writes framed replies to `output`. */
export class HostServer {
  readonly manager: TaskManager;
  private readonly workRoot: string;
  private inFlight = new Set<Promise<void>>();
  private startupPrunePromise?: Promise<void>;
  private activePrunePromise?: Promise<void>;
  private closed = false;
  private closePromise?: Promise<void>;
  private fatalProtocolError?: Error;
  private finishStart?: () => void;
  /** Cached hello payload (also the extension keepalive): binary discovery runs once per host. */
  private helloCache?: HelloData;
  private helloInFlight?: Promise<HelloData>;
  private readonly exec: ExecFileRunner;
  private readonly shutdownFallbackMs: number;
  private readonly flushTimeoutMs: number;
  private readonly workDirMaxAgeMs: number;
  private pruneTimer?: NodeJS.Timeout;

  constructor(
    private readonly input: NodeJS.ReadableStream,
    private readonly output: NodeJS.WritableStream,
    opts: HostServerOptions = {},
  ) {
    const home = opts.home ?? appHome();
    // Versioned scratch root: caches written by older host builds may contain un-decrypted
    // EXT-X-MAP init parts (pre-1.1.0 bug). A new root guarantees a resume never reuses corrupt
    // segments; the old `work` directory is left for the user/cache tooling, never silently mixed.
    this.workRoot = path.join(home, 'work-v2');
    fs.mkdirSync(this.workRoot, { recursive: true, mode: 0o700 });
    this.exec = opts.execFile ?? defaultExecFile;
    this.shutdownFallbackMs = Math.max(1, opts.shutdownFallbackMs ?? 8000);
    this.flushTimeoutMs = Math.max(1, opts.flushTimeoutMs ?? 2000);
    this.workDirMaxAgeMs = Math.max(0, opts.workDirMaxAgeMs ?? DEFAULT_WORK_DIR_MAX_AGE_MS);
    const pruneIntervalMs = Math.max(1, opts.workDirPruneIntervalMs ?? DEFAULT_WORK_DIR_PRUNE_INTERVAL_MS);
    this.manager = new TaskManager({
      workRoot: this.workRoot,
      onUpdate: (task) => this.send({ type: 'task.update', task }),
      shutdownGraceMs: opts.shutdownGraceMs,
      shutdownAbortWaitMs: opts.shutdownAbortWaitMs,
    });
    this.pruneTimer = setInterval(() => {
      if (this.closed || this.activePrunePromise) return;
      const sweep = this.runPruneSweep('periodic prune error').finally(() => {
        if (this.activePrunePromise === sweep) this.activePrunePromise = undefined;
      });
      this.activePrunePromise = sweep;
    }, pruneIntervalMs);
    this.pruneTimer.unref?.();
  }

  private runPruneSweep(errorPrefix: string): Promise<void> {
    const keep = new Set<string>();
    for (const task of this.manager.list()) {
      if (!isTerminal(task.state)) {
        keep.add(task.id);
      }
    }
    return pruneWorkDirs(this.workRoot, keep, this.workDirMaxAgeMs)
      .then(() => undefined)
      .catch((err) => {
        this.log(`${errorPrefix}: ${(err as Error).message}`);
      });
  }

  start(): Promise<void> {
    if (!this.startupPrunePromise) {
      this.startupPrunePromise = this.runPruneSweep('startup prune error');
    }
    return new Promise((resolve) => {
      let settled = false;
      const finishStart = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this.finishStart = finishStart;
      const decoder = new MessageDecoder(
        (msg) => {
          const p: Promise<void> = Promise.resolve(this.handle(msg))
            .catch((err) => this.log(`handler error: ${(err as Error).message}`))
            .finally(() => this.inFlight.delete(p));
          this.inFlight.add(p);
        },
        (err) => {
          this.log(`protocol error: ${err.message}`);
          // An oversized/invalid frame desynchronises the stream: stop consuming and fail closed.
          if (err instanceof FatalProtocolError) this.enterFatalProtocolState(err);
        },
      );
      this.input.on('data', (chunk: Buffer | string) =>
        decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );
      let ended = false;
      const end = async () => {
        if (ended) return;
        ended = true;
        if (decoder.isFatal() || decoder.hasPartialFrame()) {
          this.enterFatalProtocolState(
            decoder.fatalError() ?? new Error('Native messaging stream ended mid-frame (truncated or desynchronised)'),
            { skipClose: true },
          );
        }
        while (this.inFlight.size > 0) {
          await Promise.allSettled(Array.from(this.inFlight));
        }
        await this.close();
        finishStart();
      };
      this.input.on('end', () => void end());
      this.input.on('close', () => void end());
      this.input.on('error', () => void end());
      if ((this.input as NodeJS.ReadableStream & { readableEnded?: boolean }).readableEnded) void end();
    });
  }

  /** Protocol state that cannot be recovered from; the process must exit non-zero afterwards. */
  get fatalError(): Error | undefined {
    return this.fatalProtocolError;
  }

  get isFatal(): boolean {
    return this.fatalProtocolError !== undefined;
  }

  private enterFatalProtocolState(err: Error, opts: { skipClose?: boolean } = {}): void {
    if (this.fatalProtocolError) return;
    this.fatalProtocolError = err;
    this.log(`fatal protocol error: ${err.message}`);
    try {
      // Stop consuming input so any remaining payload bytes are never parsed as new frames.
      (this.input as NodeJS.ReadableStream & { pause?: () => void }).pause?.();
    } catch {}
    if (opts.skipClose) return;
    void this.close().finally(() => this.finishStart?.());
  }

  close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.doClose();
    return this.closePromise;
  }

  private async doClose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
    // Bounded fallback: even a wedged shutdown must not keep the host alive forever.
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.log('manager shutdown timed out; exiting with remaining work aborted');
        resolve();
      }, this.shutdownFallbackMs);
    });
    try {
      const pendingPrunes = [this.startupPrunePromise, this.activePrunePromise].filter(
        (p): p is Promise<void> => p !== undefined,
      );
      const shutdownWork =
        pendingPrunes.length > 0
          ? Promise.allSettled([this.manager.shutdown(), ...pendingPrunes]).then(() => undefined)
          : this.manager.shutdown();
      await Promise.race([shutdownWork, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    await this.flushOutput();
  }

  /** Wait for stdout to accept all buffered bytes before the process exits. */
  private flushOutput(): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, this.flushTimeoutMs);
      try {
        this.output.write(Buffer.alloc(0), (err?: Error | null) => {
          if (err) this.log(`stdout flush failed: ${err.message}`);
          finish();
        });
      } catch {
        finish();
      }
    });
  }

  private log(msg: string): void {
    // stdout is the protocol channel; logs go to stderr and never include URLs or headers.
    process.stderr.write(`[viddock-host] ${msg}\n`);
  }

  /** Write one framed message. Returns false when it could not be encoded/written. */
  private send(msg: HostMessage): boolean {
    if (this.closed && msg.type === 'task.update') return false;
    try {
      this.output.write(encodeMessage(msg));
      return true;
    } catch (e) {
      this.log(`send failed: ${(e as Error).message}`);
      return false;
    }
  }

  private reply(id: string, data?: unknown): void {
    const sent = this.send({ type: 'reply', id, ok: true, data });
    if (!sent) {
      // Never drop a reply silently: >1 MiB payloads are replaced with a compact, sendable error.
      this.send({
        type: 'reply',
        id,
        ok: false,
        error: 'Response exceeds the 1 MiB native-messaging limit and was not sent',
        code: 'REPLY_TOO_LARGE',
      });
    }
  }

  private fail(id: string, err: unknown): void {
    const e = err as Error & { code?: string };
    this.send({ type: 'reply', id, ok: false, error: e.message ?? String(err), code: e.code });
  }

  async handle(raw: unknown): Promise<void> {
    const m = raw as Partial<HostRequest> & { id?: unknown };
    if (!m || typeof m !== 'object' || typeof m.type !== 'string' || typeof m.id !== 'string') {
      this.log('ignored malformed message');
      return;
    }
    const id = m.id;
    try {
      switch (m.type) {
        case 'hello':
          this.reply(id, await this.hello());
          break;
        case 'download.start': {
          const req = validateDownloadRequest((m as { request?: unknown }).request);
          this.reply(id, this.manager.submit(req));
          break;
        }
        case 'download.pause':
          this.reply(id, this.manager.pause(this.taskId(m)));
          break;
        case 'download.resume':
          this.reply(id, this.manager.resume(this.taskId(m)));
          break;
        case 'download.cancel':
          this.reply(id, this.manager.cancel(this.taskId(m)));
          break;
        case 'download.stop':
          this.reply(id, this.manager.stop(this.taskId(m)));
          break;
        case 'download.remove':
          this.manager.remove(this.taskId(m));
          this.reply(id);
          break;
        case 'tasks.list':
          this.reply(id, this.manager.list());
          break;
        case 'config': {
          const n = (m as { maxSimultaneous?: unknown }).maxSimultaneous;
          if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error('maxSimultaneous must be a number');
          this.manager.setMaxSimultaneous(n);
          this.reply(id);
          break;
        }
        case 'file.open':
        case 'file.reveal': {
          const p = validateExistingFile((m as { path?: unknown }).path as string);
          const ext = path.extname(p).toLowerCase();
          if (!MEDIA_EXTENSIONS.has(ext)) throw new Error('Only media output files can be opened or revealed');
          const taskOutputs = this.manager
            .list()
            .map((task) => task.outputPath)
            .filter((output): output is string => typeof output === 'string')
            .map((output) => {
              try {
                return fs.realpathSync(output);
              } catch {
                return '';
              }
            });
          if (!taskOutputs.includes(p)) throw new Error('File is not a recorded task output');
          await this.openOrReveal(p, m.type === 'file.reveal');
          this.reply(id);
          break;
        }
        case 'diagnostics':
          this.reply(id, { ...(await this.hello()), tasks: this.manager.list().length, node: process.version });
          break;
        case 'cache.info':
          this.reply(id, await this.manager.getCacheInfo());
          break;
        case 'cache.clear':
          this.reply(id, await this.manager.clearCache());
          break;
        default:
          throw new Error(`Unknown message type: ${String(m.type)}`);
      }
    } catch (e) {
      this.fail(id, e);
    }
  }

  private taskId(m: { taskId?: unknown }): string {
    if (typeof m.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(m.taskId)) throw new Error('Invalid taskId');
    return m.taskId;
  }

  /**
   * Hello is also the extension keepalive command (sent every ~20 s). Binary discovery spawns child
   * processes, so compute the payload once and serve the cached value (single-flight) afterwards.
   */
  private hello(): Promise<HelloData> {
    if (this.helloCache) return Promise.resolve(this.helloCache);
    if (!this.helloInFlight) {
      this.helloInFlight = this.computeHello()
        .then((hello) => {
          this.helloCache = hello;
          return hello;
        })
        .finally(() => {
          this.helloInFlight = undefined;
        });
    }
    return this.helloInFlight;
  }

  private async computeHello(): Promise<HelloData> {
    const ffmpeg = findBinary('ffmpeg');
    const ffprobe = findBinary('ffprobe');
    return {
      protocol: PROTOCOL_VERSION,
      version: HOST_VERSION,
      platform: process.platform,
      node: process.version,
      ffmpeg: await binaryVersion(ffmpeg),
      ffprobe: await binaryVersion(ffprobe),
      defaultOutputDir: defaultOutputDir(),
    };
  }

  private openOrReveal(file: string, reveal: boolean): Promise<void> {
    const { command, args } = buildOpenCommand(process.platform, file, reveal);
    return new Promise((resolve, reject) => {
      this.exec(command, args, (err) => {
        // explorer.exe returns exit code 1 for a successful /select invocation.
        if (err && !(reveal && process.platform === 'win32')) reject(err);
        else resolve();
      });
    });
  }
}
