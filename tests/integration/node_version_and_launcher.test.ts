import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@viddock/shared';

const execFileP = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_HOST_DIR = path.join(REPO_ROOT, 'dist', 'host');
const TEST_EXTENSION_ID = 'pknljchblnkgfmfcfdfkddedjofmjbkj';
const isPosix = process.platform !== 'win32';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function createStubNode(dir: string, version: string, opts: { delegate?: boolean; markerFile?: string } = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  const binPath = path.join(dir, 'node');
  const lines = [
    '#!/bin/sh',
    'if [ "$1" = "-v" ] || [ "$1" = "--version" ]; then',
    `  printf '%s\\n' ${shellQuote(version)}`,
    '  exit 0',
    'fi',
  ];
  if (opts.markerFile) {
    lines.push(`printf '%s\\n' "$*" >> ${shellQuote(opts.markerFile)}`);
  }
  if (opts.delegate) {
    lines.push(`exec ${shellQuote(process.execPath)} "$@"`);
  } else {
    lines.push(`printf 'unexpected execution of stub node %s\\n' ${shellQuote(version)} >&2`);
    lines.push('exit 1');
  }
  fs.writeFileSync(binPath, lines.join('\n') + '\n', { mode: 0o755 });
  return binPath;
}

function createStubTool(dir: string, name: string, output: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const binPath = path.join(dir, name);
  const script = `#!/bin/sh\nprintf '%s\\n' ${shellQuote(output)}\nexit 0\n`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

function copyBuiltHost(destDir: string): string {
  fs.mkdirSync(destDir, { recursive: true });
  for (const file of ['viddock-host-launcher.sh', 'viddock-host.mjs', 'package.json']) {
    const src = path.join(DIST_HOST_DIR, file);
    const dst = path.join(destDir, file);
    fs.copyFileSync(src, dst);
    if (file.endsWith('.sh') || file.endsWith('.mjs')) {
      fs.chmodSync(dst, 0o755);
    }
  }
  return path.join(destDir, 'viddock-host-launcher.sh');
}

async function runCommand(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

async function runHelloHandshake(
  launcherPath: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  response: { ok?: boolean; id?: string; data?: { protocol?: number } } | null;
  rawStdout: Buffer;
  stderr: string;
  exitCode: number | null;
}> {
  return new Promise((resolve) => {
    const proc = spawn(launcherPath, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const payload = Buffer.from(JSON.stringify({ id: 'test-hello', type: 'hello' }), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);

    let stdoutBuf = Buffer.alloc(0);
    let stderr = '';
    let settled = false;

    const finish = (
      response: { ok?: boolean; id?: string; data?: { protocol?: number } } | null,
      exitCode: number | null,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ response, rawStdout: stdoutBuf, stderr, exitCode });
    };

    const timer = setTimeout(() => {
      proc.kill();
      finish(null, null);
    }, 10_000);

    proc.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
      if (stdoutBuf.length >= 4) {
        const len = stdoutBuf.readUInt32LE(0);
        if (stdoutBuf.length >= 4 + len) {
          const parsed = JSON.parse(stdoutBuf.subarray(4, 4 + len).toString('utf8')) as {
            ok?: boolean;
            id?: string;
            data?: { protocol?: number };
          };
          proc.kill();
          finish(parsed, 0);
        }
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    proc.on('close', (code) => {
      finish(null, code ?? 1);
    });

    proc.stdin.write(header);
    proc.stdin.write(payload);
  });
}

async function hasSupportedSystemFallbackNode(): Promise<boolean> {
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const { stdout } = await execFileP(candidate, ['-v']);
      const [major = 0, minor = 0] = stdout.trim().replace(/^v/, '').split('.').map(Number);
      if (major > 20 || (major === 20 && minor >= 3)) {
        return true;
      }
    } catch {
      // Ignore non-executable or broken system candidates
    }
  }
  return false;
}

describe('Node.js >= 20.3.0 enforcement and launcher runtime selection', () => {
  beforeAll(async () => {
    if (!fs.existsSync(path.join(DIST_HOST_DIR, 'viddock-host-launcher.sh'))) {
      await execFileP(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-host.mjs')], {
        cwd: REPO_ROOT,
      });
    }
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe.skipIf(!isPosix)('viddock-host-launcher.sh', () => {
    it('skips stubbed Node 18 before Node 22 under minimal PATH and completes a hello handshake', async () => {
      const workDir = makeTempDir('viddock-launcher-18-22-');
      const homeDir = path.join(workDir, 'home');
      const hostDir = path.join(workDir, 'host');
      const node18Dir = path.join(workDir, 'node18');
      const node22Dir = path.join(workDir, 'node22');
      const marker18 = path.join(workDir, 'node18.used');
      const marker22 = path.join(workDir, 'node22.used');

      fs.mkdirSync(homeDir, { recursive: true });
      const launcherPath = copyBuiltHost(hostDir);
      createStubNode(node18Dir, 'v18.19.1', { delegate: false, markerFile: marker18 });
      createStubNode(node22Dir, 'v22.23.5', { delegate: true, markerFile: marker22 });

      const result = await runHelloHandshake(launcherPath, {
        HOME: homeDir,
        PATH: `${node18Dir}:${node22Dir}:/usr/bin:/bin`,
      });

      expect(result.response?.ok).toBe(true);
      expect(result.response?.id).toBe('test-hello');
      expect(result.response?.data?.protocol).toBe(PROTOCOL_VERSION);
      expect(fs.existsSync(marker18)).toBe(false);
      expect(fs.existsSync(marker22)).toBe(true);
    });

    it('rejects Node 20.2.0 and accepts Node 20.3.0', async () => {
      const workDir = makeTempDir('viddock-launcher-202-203-');
      const homeDir = path.join(workDir, 'home');
      const hostDir = path.join(workDir, 'host');
      const node202Dir = path.join(workDir, 'node202');
      const node203Dir = path.join(workDir, 'node203');
      const marker202 = path.join(workDir, 'node202.used');
      const marker203 = path.join(workDir, 'node203.used');

      fs.mkdirSync(homeDir, { recursive: true });
      const launcherPath = copyBuiltHost(hostDir);
      const node202Bin = createStubNode(node202Dir, 'v20.2.0', { delegate: false, markerFile: marker202 });
      createStubNode(node203Dir, 'v20.3.0', { delegate: true, markerFile: marker203 });

      // Put Node 20.2.0 in host.json, VIDDOCK_NODE, and first on PATH; Node 20.3.0 comes after it.
      fs.writeFileSync(path.join(hostDir, 'host.json'), JSON.stringify({ node: node202Bin }) + '\n');

      const accepted = await runHelloHandshake(launcherPath, {
        HOME: homeDir,
        VIDDOCK_NODE: node202Bin,
        PATH: `${node202Dir}:${node203Dir}:/usr/bin:/bin`,
      });

      expect(accepted.response?.ok).toBe(true);
      expect(accepted.response?.data?.protocol).toBe(PROTOCOL_VERSION);
      expect(fs.existsSync(marker202)).toBe(false);
      expect(fs.existsSync(marker203)).toBe(true);

      // When no supported system fallback exists, verify launcher exits with code 1 and mentions >= 20.3.0.
      if (!(await hasSupportedSystemFallbackNode())) {
        const rejected = await runHelloHandshake(launcherPath, {
          HOME: homeDir,
          VIDDOCK_NODE: node202Bin,
          PATH: `${node202Dir}:/usr/bin:/bin`,
        });

        expect(rejected.exitCode).toBe(1);
        expect(rejected.rawStdout.length).toBe(0);
        expect(rejected.stderr).toContain('20.3.0');
      }
    });
  });

  describe.skipIf(!isPosix)('scripts/install-macos.sh', () => {
    it('rejects Node 20.2.0 and accepts Node 20.3.0', async () => {
      const workDir = makeTempDir('viddock-install-macos-');
      const homeDir = path.join(workDir, 'home');
      const node202Dir = path.join(workDir, 'node202');
      const node203Dir = path.join(workDir, 'node203');
      fs.mkdirSync(homeDir, { recursive: true });

      createStubNode(node202Dir, 'v20.2.0', { delegate: true });
      createStubNode(node203Dir, 'v20.3.0', { delegate: true });

      const scriptPath = path.join(REPO_ROOT, 'scripts', 'install-macos.sh');
      const launcherPath = path.join(DIST_HOST_DIR, 'viddock-host-launcher.sh');

      const rejected = await runCommand(
        'bash',
        [scriptPath, '--dry-run', '--launcher', launcherPath, TEST_EXTENSION_ID],
        {
          HOME: homeDir,
          PATH: `${node202Dir}:/usr/bin:/bin`,
        },
      );
      expect(rejected.exitCode).toBe(1);
      expect(rejected.stderr).toContain('20.3.0');

      const accepted = await runCommand(
        'bash',
        [scriptPath, '--dry-run', '--launcher', launcherPath, TEST_EXTENSION_ID],
        {
          HOME: homeDir,
          PATH: `${node203Dir}:/usr/bin:/bin`,
        },
      );
      expect(accepted.exitCode).toBe(0);
      expect(accepted.stdout).toContain('[✓] Node.js:');
      expect(accepted.stdout).toContain('v20.3.0');
    });
  });

  describe('scripts/install-host.mjs', () => {
    it('rejects Node 20.2.0 and accepts Node 20.3.0', async () => {
      const workDir = makeTempDir('viddock-install-host-');
      const homeDir = path.join(workDir, 'home');
      fs.mkdirSync(homeDir, { recursive: true });

      const scriptPath = path.join(REPO_ROOT, 'scripts', 'install-host.mjs');
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
      };

      const rejected = await runCommand(
        process.execPath,
        [
          '--import',
          "data:text/javascript,Object.defineProperty(process,'version',{value:'v20.2.0'})",
          scriptPath,
          '--dry-run',
          TEST_EXTENSION_ID,
        ],
        baseEnv,
      );
      expect(rejected.exitCode).toBe(1);
      expect(rejected.stderr).toContain('20.3.0');

      const accepted = await runCommand(
        process.execPath,
        [
          '--import',
          "data:text/javascript,Object.defineProperty(process,'version',{value:'v20.3.0'})",
          scriptPath,
          '--dry-run',
          TEST_EXTENSION_ID,
        ],
        baseEnv,
      );
      expect(accepted.exitCode).toBe(0);
      expect(accepted.stdout).toContain('[✓] Node.js:');
      expect(accepted.stdout).toContain('v20.3.0');
    });
  });

  describe.skipIf(!isPosix)('scripts/verify-installation.sh', () => {
    it('fails on Node 20.2.0 and passes on Node 20.3.0', async () => {
      const workDir = makeTempDir('viddock-verify-install-');
      const homeDir = path.join(workDir, 'home');
      const bin202Dir = path.join(workDir, 'bin202');
      const bin203Dir = path.join(workDir, 'bin203');
      fs.mkdirSync(homeDir, { recursive: true });

      createStubNode(bin202Dir, 'v20.2.0', { delegate: false });
      createStubTool(bin202Dir, 'ffmpeg', 'ffmpeg version stub');
      createStubTool(bin202Dir, 'ffprobe', 'ffprobe version stub');

      createStubNode(bin203Dir, 'v20.3.0', { delegate: true });
      createStubTool(bin203Dir, 'ffmpeg', 'ffmpeg version stub');
      createStubTool(bin203Dir, 'ffprobe', 'ffprobe version stub');

      const scriptPath = path.join(REPO_ROOT, 'scripts', 'verify-installation.sh');

      const rejected = await runCommand('bash', [scriptPath], {
        HOME: homeDir,
        PATH: `${bin202Dir}:/usr/bin:/bin`,
      });
      expect(rejected.exitCode).toBe(1);
      expect(rejected.stdout).toContain('FAIL');
      expect(rejected.stdout).toContain('v20.2.0');
      expect(rejected.stdout).toContain('20.3.0');

      const accepted = await runCommand('bash', [scriptPath], {
        HOME: homeDir,
        PATH: `${bin203Dir}:/usr/bin:/bin`,
      });
      expect(accepted.exitCode).toBe(0);
      expect(accepted.stdout).toContain('PASS');
      expect(accepted.stdout).toContain('v20.3.0');
      expect(accepted.stdout).toContain('20.3.0');
    });
  });
});
