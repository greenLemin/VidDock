import fs from 'node:fs';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  appHome,
  defaultOutputDir,
  encodeMessage,
  isInside,
  MAX_OUTGOING,
  MessageDecoder,
  PathError,
  resolveOutputDir,
  validateExistingFile,
} from '../src/framing.ts';
import { DiagnosticLogBuffer, HostServer, buildOpenCommand } from '../src/server.ts';
import * as nativeHostIndex from '../src/index.ts';

describe('packages/native-host: server.ts & framing.ts', () => {
  it('re-exports all submodules from index.ts', () => {
    expect(nativeHostIndex.HostServer).toBeDefined();
    expect(nativeHostIndex.encodeMessage).toBeDefined();
  });

  it('encodeMessage serializes JSON with 4-byte prefix and enforces 1 MiB limit', () => {
    const msg = { type: 'hello', value: 42 };
    const buf = encodeMessage(msg);

    expect(buf.length).toBeGreaterThan(4);
    const len = os.endianness() === 'LE' ? buf.readUInt32LE(0) : buf.readUInt32BE(0);
    expect(len).toBe(buf.length - 4);
    expect(JSON.parse(buf.subarray(4).toString('utf8'))).toEqual(msg);

    // Exceeding 1 MiB limit
    const huge = { type: 'huge', data: 'x'.repeat(MAX_OUTGOING + 100) };
    expect(() => encodeMessage(huge)).toThrow('Outgoing message exceeds the 1 MiB native messaging limit');
  });

  it('MessageDecoder decodes messages and handles chunked delivery', () => {
    const received: unknown[] = [];
    const errors: Error[] = [];
    const decoder = new MessageDecoder(
      (m) => received.push(m),
      (e) => errors.push(e),
    );

    const msg1 = { id: '1', type: 'ping' };
    const msg2 = { id: '2', type: 'pong' };

    const buf1 = encodeMessage(msg1);
    const buf2 = encodeMessage(msg2);

    // Deliver msg1 in small 2-byte fragments
    for (let i = 0; i < buf1.length; i += 2) {
      decoder.push(buf1.subarray(i, Math.min(buf1.length, i + 2)));
    }

    expect(received.length).toBe(1);
    expect(received[0]).toEqual(msg1);

    // Deliver msg2 all at once
    decoder.push(buf2);
    expect(received.length).toBe(2);
    expect(received[1]).toEqual(msg2);
    expect(errors.length).toBe(0);
  });

  it('MessageDecoder fails closed on oversized messages and still reports JSON syntax errors', () => {
    const errors: Error[] = [];
    const decoder = new MessageDecoder(
      () => {},
      (e) => errors.push(e),
    );

    // 1. Oversized length header (> 64 MiB): fatal protocol state, later pushes are ignored.
    const badHeader = Buffer.alloc(4);
    if (os.endianness() === 'LE') badHeader.writeUInt32LE(70_000_000, 0);
    else badHeader.writeUInt32BE(70_000_000, 0);

    decoder.push(badHeader);
    expect(errors.length).toBe(1);
    expect(errors[0]!.message).toContain('exceeds the 67108864-byte limit');
    expect(decoder.isFatal()).toBe(true);

    // SEC-D4: after a framing desync the remaining bytes must never be reinterpreted as frames.
    const corruptPayload = Buffer.from('{ invalid_json_syntax: ');
    const corruptBuf = Buffer.alloc(4 + corruptPayload.length);
    if (os.endianness() === 'LE') corruptBuf.writeUInt32LE(corruptPayload.length, 0);
    else corruptBuf.writeUInt32BE(corruptPayload.length, 0);
    corruptPayload.copy(corruptBuf, 4);
    decoder.push(corruptBuf);
    expect(errors.length).toBe(1);

    // JSON syntax errors in an otherwise valid frame are still surfaced (non-fatal).
    const jsonErrors: Error[] = [];
    const jsonDecoder = new MessageDecoder(
      () => {},
      (e) => jsonErrors.push(e),
    );
    jsonDecoder.push(corruptBuf);
    expect(jsonErrors.length).toBe(1);
    expect(jsonDecoder.isFatal()).toBe(false);
  });

  it('path helpers validate and enforce boundaries', () => {
    expect(appHome()).toBeDefined();
    expect(defaultOutputDir()).toBeDefined();

    process.env.VIDDOCK_HOME = '/custom/viddock/home';
    expect(appHome()).toBe('/custom/viddock/home');
    delete process.env.VIDDOCK_HOME;

    process.env.VIDDOCK_OUTPUT_DIR = '/custom/viddock/output';
    expect(defaultOutputDir()).toBe('/custom/viddock/output');
    delete process.env.VIDDOCK_OUTPUT_DIR;

    const rootDir = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/etc/shadow';
    expect(isInside(path.join(os.homedir(), 'Downloads'), os.homedir())).toBe(true);
    expect(isInside(rootDir, os.homedir())).toBe(false);

    // Relative path check
    expect(() => resolveOutputDir('relative/path')).toThrow('Output directory must be an absolute path');

    // NUL byte check
    expect(() => resolveOutputDir('/tmp/test\0bad')).toThrow(PathError);

    // Outside home directory check
    expect(() => resolveOutputDir(rootDir)).toThrow(PathError);

    // Valid dir inside home directory
    const validDir = path.join(os.homedir(), 'Downloads', 'VidDock_Test_Output');
    try {
      const resolved = resolveOutputDir(validDir);
      expect(fs.existsSync(resolved)).toBe(true);
    } finally {
      try {
        fs.rmSync(validDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('validateExistingFile verifies file existence and security boundary', () => {
    const tmpFile = path.join(os.homedir(), `viddock_test_file_${Date.now()}.txt`);
    fs.writeFileSync(tmpFile, 'test');
    try {
      const validated = validateExistingFile(tmpFile);
      expect(validated).toBe(fs.realpathSync(tmpFile));

      // Nonexistent file
      expect(() => validateExistingFile(path.join(os.homedir(), 'nonexistent_123.txt'))).toThrow(
        'File no longer exists',
      );
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  });

  it('HostServer dispatches RPC commands and writes framed replies', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-server-home-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpHome;
    const input = new PassThrough();
    const output = new PassThrough();

    interface TestReply {
      type?: string;
      id?: string;
      ok?: boolean;
      error?: string;
      data?: { protocol?: number; tasks?: number; runId?: string };
    }

    const server = new HostServer(input, output, { home: tmpHome });
    const replies: TestReply[] = [];

    const decoder = new MessageDecoder(
      (msg) => replies.push(msg as TestReply),
      () => {},
    );
    output.on('data', (chunk) => decoder.push(chunk));

    try {
      const rpcReplies = () => replies.filter((r) => r.type === 'reply');

      // 1. Hello command
      await server.handle({ id: 'req_1', type: 'hello' });
      expect(rpcReplies()[0]!.id).toBe('req_1');
      expect(rpcReplies()[0]!.ok).toBe(true);
      expect(rpcReplies()[0]!.data?.protocol).toBe(3);

      // 2. tasks.list command
      await server.handle({ id: 'req_2', type: 'tasks.list' });
      expect(rpcReplies()[1]!.id).toBe('req_2');
      expect(rpcReplies()[1]!.ok).toBe(true);
      expect(Array.isArray(rpcReplies()[1]!.data)).toBe(true);

      // 3. config command
      await server.handle({ id: 'req_3', type: 'config', maxSimultaneous: 5 });
      expect(rpcReplies()[2]!.id).toBe('req_3');
      expect(rpcReplies()[2]!.ok).toBe(true);

      // 4. diagnostics command
      await server.handle({ id: 'req_4', type: 'diagnostics' });
      expect(rpcReplies()[3]!.id).toBe('req_4');
      expect(rpcReplies()[3]!.data?.tasks).toBe(0);

      // 5. cache.info and cache.clear
      await server.handle({ id: 'req_5', type: 'cache.info' });
      expect(rpcReplies()[4]!.ok).toBe(true);

      await server.handle({ id: 'req_6', type: 'cache.clear' });
      expect(rpcReplies()[5]!.ok).toBe(true);

      // 6. Download start, pause, resume, cancel, remove
      await server.handle({
        id: 'req_dl_1',
        type: 'download.start',
        request: {
          taskId: 'task_lifecycle_1',
          runId: 'run_lifecycle_1',
          title: 'Lifecycle Video',
          fileName: 'video.mp4',
          container: 'mp4',
          outputDir: tmpHome,
          tracks: [{ type: 'direct', url: 'https://example.com/video.mp4' }],
        },
      });
      const dlReply = rpcReplies().find((r) => r.id === 'req_dl_1');
      expect(dlReply).toBeDefined();
      expect(dlReply?.ok).toBe(true);
      expect(dlReply?.data?.runId).toBe('run_lifecycle_1');

      await server.handle({ id: 'req_dl_pause', type: 'download.pause', taskId: 'task_lifecycle_1' });
      expect(rpcReplies().find((r) => r.id === 'req_dl_pause')?.ok).toBe(true);

      await server.handle({ id: 'req_dl_resume', type: 'download.resume', taskId: 'task_lifecycle_1' });
      expect(rpcReplies().find((r) => r.id === 'req_dl_resume')?.ok).toBe(true);

      await server.handle({ id: 'req_dl_stop', type: 'download.stop', taskId: 'task_lifecycle_1' });
      expect(rpcReplies().find((r) => r.id === 'req_dl_stop')?.ok).toBe(true);

      await server.handle({ id: 'req_dl_cancel', type: 'download.cancel', taskId: 'task_lifecycle_1' });
      expect(rpcReplies().find((r) => r.id === 'req_dl_cancel')?.ok).toBe(true);

      await server.handle({ id: 'req_dl_remove', type: 'download.remove', taskId: 'task_lifecycle_1' });
      expect(rpcReplies().find((r) => r.id === 'req_dl_remove')?.ok).toBe(true);

      await server.handle({ id: 'req_cfg_bad', type: 'config', maxSimultaneous: 'not-a-number' as unknown as number });
      expect(rpcReplies().find((r) => r.id === 'req_cfg_bad')?.ok).toBe(false);

      // file.open and file.reveal
      const testFilePath = path.join(tmpHome, 'sample_open.mp4');
      fs.writeFileSync(testFilePath, 'open content');
      vi.spyOn(server.manager, 'list').mockReturnValue([{ outputPath: testFilePath } as never]);
      (server as unknown as { openOrReveal: () => Promise<void> }).openOrReveal = async () => {};
      await server.handle({ id: 'req_open', type: 'file.open', path: testFilePath });
      expect(rpcReplies().find((r) => r.id === 'req_open')?.ok).toBe(true);

      await server.handle({ id: 'req_reveal', type: 'file.reveal', path: testFilePath });
      expect(rpcReplies().find((r) => r.id === 'req_reveal')?.ok).toBe(true);

      // 7. Invalid taskId rejection
      await server.handle({ id: 'req_invalid_task', type: 'download.pause', taskId: 'invalid taskId with spaces!!' });
      const invalidReply = rpcReplies().find((r) => r.id === 'req_invalid_task');
      expect(invalidReply?.ok).toBe(false);
      expect(invalidReply?.error).toContain('Invalid taskId');

      // 8. Unknown message type returns ok: false
      await server.handle({ id: 'req_7', type: 'invalid_type' });
      const unkReply = rpcReplies().find((r) => r.id === 'req_7');
      expect(unkReply?.ok).toBe(false);

      // 9. Malformed message without id is ignored
      const countBefore = rpcReplies().length;
      await server.handle({ type: 'hello' });
      expect(rpcReplies().length).toBe(countBefore);
    } finally {
      await server.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('buildOpenCommand is shell-free and keeps special characters in one argument', () => {
    const winFile = 'C:\\Users\\Jake\\Videos\\a&b%c.mp4';
    expect(buildOpenCommand('win32', winFile, false)).toEqual({ command: 'explorer.exe', args: [winFile] });
    expect(buildOpenCommand('win32', winFile, true)).toEqual({
      command: 'explorer.exe',
      args: [`/select,${winFile}`],
    });
    expect(buildOpenCommand('darwin', winFile, true)).toEqual({ command: 'open', args: ['-R', winFile] });
    expect(buildOpenCommand('linux', '/home/jake/a&b%c.mp4', false)).toEqual({
      command: 'xdg-open',
      args: ['/home/jake/a&b%c.mp4'],
    });
    expect(buildOpenCommand('linux', '/home/jake/a&b%c.mp4', true)).toEqual({
      command: 'xdg-open',
      args: ['/home/jake'],
    });
    expect(buildOpenCommand('win32', winFile, false).command).not.toBe('cmd');
  });

  it('HostServer opens/reveals through an injected, shell-free launcher', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-server-open-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpHome;
    const input = new PassThrough();
    const output = new PassThrough();
    const calls: { command: string; args: readonly string[] }[] = [];
    const server = new HostServer(input, output, {
      home: tmpHome,
      execFile: (command, args, callback) => {
        calls.push({ command, args });
        callback(null);
      },
    });
    const special = path.join(tmpHome, 'a&b%c.mp4');
    fs.writeFileSync(special, 'media');
    vi.spyOn(server.manager, 'list').mockReturnValue([{ outputPath: special } as never]);

    try {
      await server.handle({ id: 'open_special', type: 'file.open', path: special });
      await server.handle({ id: 'reveal_special', type: 'file.reveal', path: special });

      const expectedOpen = buildOpenCommand(process.platform, fs.realpathSync(special), false);
      const expectedReveal = buildOpenCommand(process.platform, fs.realpathSync(special), true);
      expect(calls).toEqual([
        { command: expectedOpen.command, args: expectedOpen.args },
        { command: expectedReveal.command, args: expectedReveal.args },
      ]);
      expect(calls.some((c) => c.command === 'cmd' || c.command === 'cmd.exe')).toBe(false);
      expect(calls.flatMap((c) => c.args).join('\n')).toContain('a&b%c.mp4');
    } finally {
      await server.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('allows Windows reveal when Explorer reports its normal non-zero select status', async () => {
    if (process.platform !== 'win32') return;
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-server-reveal-'));
    const prevAllowedRoot = process.env.VIDDOCK_ALLOWED_ROOT;
    process.env.VIDDOCK_ALLOWED_ROOT = tmpHome;
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new HostServer(input, output, {
      home: tmpHome,
      execFile: (_command, _args, callback) => callback(new Error('exit code 1')),
    });
    const media = path.join(tmpHome, 'video.mp4');
    fs.writeFileSync(media, 'media');
    vi.spyOn(server.manager, 'list').mockReturnValue([{ outputPath: media } as never]);
    const replies: { id?: string; ok?: boolean }[] = [];
    const decoder = new MessageDecoder(
      (msg) => replies.push(msg as { id?: string; ok?: boolean }),
      () => {},
    );
    output.on('data', (chunk) => decoder.push(chunk));
    try {
      await server.handle({ id: 'reveal', type: 'file.reveal', path: media });
      expect(replies[0]).toMatchObject({ id: 'reveal', ok: true });
    } finally {
      if (prevAllowedRoot === undefined) delete process.env.VIDDOCK_ALLOWED_ROOT;
      else process.env.VIDDOCK_ALLOWED_ROOT = prevAllowedRoot;
      await server.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('start() drains in-flight requests and shuts down on stdin EOF', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-server-eof-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpHome;
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new HostServer(input, output, { home: tmpHome, shutdownGraceMs: 0 });
    const shutdownSpy = vi.spyOn(server.manager, 'shutdown');
    const replies: { id?: string; type?: string }[] = [];
    const decoder = new MessageDecoder(
      (msg) => replies.push(msg as { id?: string; type?: string }),
      () => {},
    );
    output.on('data', (chunk) => decoder.push(chunk));

    try {
      const started = server.start();
      input.write(encodeMessage({ id: 'eof_hello', type: 'hello' }));
      input.end();
      await started;

      expect(replies.some((r) => r.type === 'reply' && r.id === 'eof_hello')).toBe(true);
      expect(shutdownSpy).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('uses a bounded fallback when manager shutdown hangs', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-server-fallback-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpHome;
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new HostServer(input, output, {
      home: tmpHome,
      shutdownFallbackMs: 30,
      flushTimeoutMs: 100,
    });
    server.manager.shutdown = () => new Promise<void>(() => {});

    try {
      const started = server.start();
      input.end();
      const began = Date.now();
      await Promise.race([
        started,
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error('shutdown fallback did not fire')), 1500)),
      ]);
      expect(Date.now() - began).toBeLessThan(1500);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('DiagnosticLogBuffer bounds entry count and byte size while stripping sensitive values', () => {
    const buffer = new DiagnosticLogBuffer({
      maxEntries: 5,
      maxBytes: 1024,
      homeDir: '/Users/alice',
    });

    for (let i = 0; i < 12; i++) {
      buffer.push(
        'error',
        `event ${i} https://secret.edu/video.m3u8?token=SECRET_TOK_${i} Authorization: Bearer JWT_${i} Cookie: sid=COOK_${i} /Users/alice/Downloads/Private_${i}.mp4`,
        { code: 'HTTP_403' },
      );
    }

    const { logs, stats } = buffer.snapshot();
    expect(logs.length).toBeLessThanOrEqual(5);
    expect(stats.maxEntries).toBe(5);
    expect(stats.maxBytes).toBe(1024);
    expect(stats.dropped).toBeGreaterThanOrEqual(7);
    expect(Buffer.byteLength(JSON.stringify(logs), 'utf8')).toBeLessThanOrEqual(1024);

    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain('secret.edu');
    expect(serialized).not.toContain('SECRET_TOK_');
    expect(serialized).not.toContain('JWT_');
    expect(serialized).not.toContain('COOK_');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).toContain('[redacted-url]');
  });

  it('HostServer diagnostics returns versions, taskCounts, cache, sanitized logs, and stays well below 1 MiB', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-server-diag-'));
    process.env.VIDDOCK_ALLOWED_ROOT = tmpHome;
    const input = new PassThrough();
    const output = new PassThrough();
    const rawFrames: Buffer[] = [];
    const replies: Array<{ type: string; id?: string; ok?: boolean; data?: Record<string, unknown> }> = [];
    const decoder = new MessageDecoder(
      (msg) => replies.push(msg as { type: string; id?: string; ok?: boolean; data?: Record<string, unknown> }),
      () => {},
    );
    output.on('data', (chunk: Buffer) => {
      rawFrames.push(chunk);
      decoder.push(chunk);
    });

    const stderrChunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    const server = new HostServer(input, output, {
      home: tmpHome,
      logBufferMaxEntries: 40,
      logBufferMaxBytes: 8 * 1024,
    });

    try {
      // Trigger both malformed messages (stderr + ring buffer) and handler failures
      for (let i = 0; i < 60; i++) {
        await server.handle({
          id: `bad_${i}`,
          type: `unknown_https://secret.edu/p?token=TOK_${i}_/Users/bob/file`,
        });
      }
      await server.handle({ bad: true });

      rawFrames.length = 0;
      await server.handle({ id: 'diag_1', type: 'diagnostics' });

      const diagReply = replies.find((r) => r.id === 'diag_1');
      expect(diagReply?.ok).toBe(true);
      const data = diagReply?.data as {
        version: string;
        node: string;
        defaultOutputDir: string;
        tasks: number;
        taskCounts: { total: number; active: number; failed: number };
        cache: { bytes: number; dirCount: number };
        logs: Array<{ timestamp: string; level: string; message: string }>;
        logBuffer: { maxEntries: number; maxBytes: number; dropped: number };
      };

      expect(data.version).toBeDefined();
      expect(data.node).toBe(process.version);
      expect(data.tasks).toBe(0);
      expect(data.taskCounts.total).toBe(0);
      expect(data.taskCounts.active).toBe(0);
      expect(data.taskCounts.failed).toBe(0);
      expect(typeof data.cache.bytes).toBe('number');
      expect(typeof data.cache.dirCount).toBe('number');
      expect(data.logs.length).toBeLessThanOrEqual(40);
      expect(data.logs.length).toBeGreaterThan(0);
      expect(data.logBuffer.dropped).toBeGreaterThan(0);
      expect(data.defaultOutputDir).not.toContain(os.homedir());

      const serialized = JSON.stringify(data);
      expect(serialized).not.toContain('secret.edu');
      expect(serialized).not.toContain('TOK_');
      expect(serialized).not.toContain('/Users/bob');

      // Ensure framed diagnostics reply stays far under the 1 MiB native messaging limit
      const replyBytes = Buffer.concat(rawFrames).length;
      expect(replyBytes).toBeLessThan(MAX_OUTGOING);
      expect(replyBytes).toBeLessThan(32 * 1024);

      // stderr still receives host logs while stdout remains strictly protocol-framed
      expect(stderrChunks.some((line) => line.includes('[viddock-host]'))).toBe(true);
    } finally {
      stderrSpy.mockRestore();
      await server.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
