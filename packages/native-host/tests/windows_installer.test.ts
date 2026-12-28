import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BUILD_HOST_PATH = path.join(REPO_ROOT, 'scripts', 'build-host.mjs');
const INSTALL_HOST_PATH = path.join(REPO_ROOT, 'scripts', 'install-host.mjs');
const PACKAGE_RELEASE_PATH = path.join(REPO_ROOT, 'scripts', 'package-release.mjs');
const VERIFY_PS1_PATH = path.join(REPO_ROOT, 'scripts', 'verify-installation.ps1');
const LAUNCHER_CMD_PATH = path.join(REPO_ROOT, 'dist', 'host', 'viddock-host-launcher.cmd');

/**
 * Mirrors the cmd.exe host.json parsing sequence in viddock-host-launcher.cmd:
 * 1. Match lines containing `"node"`
 * 2. `for /f "tokens=1,* delims=:"` -> keep everything after the first colon
 * 3. Strip quotes (`"`), trim leading spaces/tabs, strip trailing `,`, unescape `\\` -> `\`
 * 4. Validate existence; clear if missing so fallbacks run.
 */
function simulateCmdHostJsonParse(hostJsonContent: string, existingFiles: Set<string>): string {
  let nodeBin = '';
  for (const rawLine of hostJsonContent.split(/\r?\n/)) {
    if (!rawLine.includes('"node"')) continue;
    if (nodeBin) continue;
    const colonIdx = rawLine.indexOf(':');
    if (colonIdx === -1) continue;
    let candidate = rawLine.slice(colonIdx + 1);
    candidate = candidate.replace(/"/g, '');
    candidate = candidate.replace(/^[ \t]+/, '');
    if (candidate.endsWith(',')) candidate = candidate.slice(0, -1);
    candidate = candidate.replace(/\\\\/g, '\\');
    if (candidate && existingFiles.has(candidate)) {
      nodeBin = candidate;
    }
  }
  return nodeBin;
}

describe('Windows launcher, installer, packaging, and verification', () => {
  describe('viddock-host-launcher.cmd host.json path parsing and fallbacks', () => {
    it('generates a launcher that preserves drive colons, unescapes backslashes, validates existence, and emits no stdout', () => {
      if (!fs.existsSync(LAUNCHER_CMD_PATH)) {
        const res = spawnSync(process.execPath, [BUILD_HOST_PATH], { cwd: REPO_ROOT, encoding: 'utf8' });
        expect(res.status).toBe(0);
      }

      const cmd = fs.readFileSync(LAUNCHER_CMD_PATH, 'utf8');
      expect(cmd).toContain('\r\n');
      expect(cmd).not.toContain('tokens=2 delims=:');
      expect(cmd).toContain(
        'for /f "tokens=1,* delims=:" %%A in (\'findstr /c:"\\"node\\"" "%DIR%host.json" 2^>nul\')',
      );
      expect(cmd).toContain('set "NODE_BIN=!NODE_BIN:\\\\=\\!"');
      expect(cmd).toContain('if defined NODE_BIN if not exist "!NODE_BIN!" set "NODE_BIN="');

      // Fallbacks remain intact after host.json validation
      expect(cmd).toContain('if defined VIDDOCK_NODE');
      expect(cmd).toContain('where node >nul 2>&1');
      expect(cmd).toContain('%ProgramFiles%\\nodejs\\node.exe');
      expect(cmd).toContain('%LOCALAPPDATA%\\Programs\\node\\node.exe');

      // Every echo line must redirect to stderr so stdout stays clean for native messaging frames
      const echoLines = cmd
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^echo\b/i.test(line));
      expect(echoLines.length).toBeGreaterThan(0);
      for (const line of echoLines) {
        expect(line).toMatch(/>&2\s*$/);
      }
    });

    it('preserves Windows drive colons, spaces, and commas in parsed host.json paths', () => {
      const programFilesNode = 'C:\\Program Files\\nodejs\\node.exe';
      const hostJson = JSON.stringify(
        {
          node: programFilesNode,
          ffmpeg: 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
          ffprobe: 'C:\\Program Files\\ffmpeg\\bin\\ffprobe.exe',
        },
        null,
        2,
      );

      expect(simulateCmdHostJsonParse(hostJson, new Set([programFilesNode]))).toBe(programFilesNode);

      const commaPathNode = 'C:\\Users\\Doe, Jane\\nodejs\\node.exe';
      const commaJson = JSON.stringify({ node: commaPathNode, ffmpeg: null }, null, 2);
      expect(simulateCmdHostJsonParse(commaJson, new Set([commaPathNode]))).toBe(commaPathNode);

      const lastKeyNode = 'D:\\Tools\\Node 22\\node.exe';
      const lastKeyJson = JSON.stringify({ ffmpeg: null, node: lastKeyNode }, null, 2);
      expect(simulateCmdHostJsonParse(lastKeyJson, new Set([lastKeyNode]))).toBe(lastKeyNode);
    });

    it('clears stale, empty, or null host.json node paths so launcher falls back', () => {
      const staleJson = JSON.stringify({ node: 'C:\\Removed\\nodejs\\node.exe' }, null, 2);
      expect(simulateCmdHostJsonParse(staleJson, new Set(['C:\\Program Files\\nodejs\\node.exe']))).toBe('');

      const emptyJson = JSON.stringify({ node: '' }, null, 2);
      expect(simulateCmdHostJsonParse(emptyJson, new Set(['C:\\Program Files\\nodejs\\node.exe']))).toBe('');

      const nullJson = JSON.stringify({ node: null }, null, 2);
      expect(simulateCmdHostJsonParse(nullJson, new Set(['C:\\Program Files\\nodejs\\node.exe']))).toBe('');
    });

    it.runIf(process.platform === 'win32')(
      'completes a live length-prefixed hello handshake on native Windows with valid and stale host.json',
      async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-win-launcher-'));
        try {
          const distHost = path.join(REPO_ROOT, 'dist', 'host');
          for (const file of ['viddock-host-launcher.cmd', 'viddock-host.mjs', 'package.json']) {
            fs.copyFileSync(path.join(distHost, file), path.join(tmpDir, file));
          }

          const runHandshake = (envOverrides: Record<string, string | undefined> = {}) =>
            new Promise<{ ok?: boolean }>((resolve, reject) => {
              const comspec = process.env.ComSpec || 'cmd.exe';
              const proc = spawn(comspec, ['/d', '/c', path.join(tmpDir, 'viddock-host-launcher.cmd')], {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: { ...process.env, ...envOverrides },
              });
              const payload = Buffer.from(JSON.stringify({ id: 'win-test', type: 'hello' }));
              const header = Buffer.alloc(4);
              header.writeUInt32LE(payload.length, 0);
              proc.stdin.write(header);
              proc.stdin.write(payload);
              proc.stdin.end();

              let out = Buffer.alloc(0);
              const timer = setTimeout(() => {
                proc.kill();
                reject(new Error('Timed out waiting for native messaging handshake'));
              }, 5000);

              proc.stdout.on('data', (chunk: Buffer) => {
                out = Buffer.concat([out, chunk]);
                if (out.length >= 4) {
                  const len = out.readUInt32LE(0);
                  if (len > 0 && len < 1024 * 1024 && out.length >= 4 + len) {
                    clearTimeout(timer);
                    proc.kill();
                    resolve(JSON.parse(out.subarray(4, 4 + len).toString('utf8')));
                  }
                }
              });
            });

          // 1. Valid host.json with Windows drive colon path
          fs.writeFileSync(path.join(tmpDir, 'host.json'), JSON.stringify({ node: process.execPath }, null, 2) + '\n');
          const validResp = await runHandshake();
          expect(validResp.ok).toBe(true);

          // 2. Stale host.json path falls back to VIDDOCK_NODE
          fs.writeFileSync(
            path.join(tmpDir, 'host.json'),
            JSON.stringify({ node: 'C:\\NonExistent\\viddock-missing-node.exe' }, null, 2) + '\n',
          );
          const fallbackResp = await runHandshake({ VIDDOCK_NODE: process.execPath });
          expect(fallbackResp.ok).toBe(true);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    );
  });

  describe('package-release.mjs README.txt script path consistency', () => {
    it('documents scripts\\install.cmd, scripts\\install.ps1, scripts\\verify-installation.ps1, and scripts\\uninstall.cmd matching staged files', () => {
      const src = fs.readFileSync(PACKAGE_RELEASE_PATH, 'utf8');

      // Ensure README.txt template references scripts\... with Windows backslashes
      expect(src).toContain('Run scripts\\\\install.cmd (or scripts\\\\install.ps1) from this folder:');
      expect(src).toContain('scripts\\\\install.cmd --extension-id <YOUR_EXTENSION_ID>');
      expect(src).toContain('scripts\\\\verify-installation.ps1 (Windows)');
      expect(src).toContain('scripts\\\\uninstall.cmd (Windows)');

      // Must not instruct running root-level install.cmd
      expect(src).not.toContain("'  Run install.cmd (or install.ps1) from this folder:'");
      expect(src).not.toContain("'    install.cmd --extension-id <YOUR_EXTENSION_ID>'");

      // Every Windows script referenced in README.txt must exist in scripts/ and be copied by package-release.mjs
      for (const scriptName of ['install.cmd', 'install.ps1', 'verify-installation.ps1', 'uninstall.cmd']) {
        expect(src).toContain(`'${scriptName}'`);
        expect(fs.existsSync(path.join(REPO_ROOT, 'scripts', scriptName))).toBe(true);
      }
    });
  });

  describe('install-host.mjs Windows compatibility and flags', () => {
    it('uses npm.cmd with shell: isWin for auto-building and overwrites Windows manifests idempotently', () => {
      const src = fs.readFileSync(INSTALL_HOST_PATH, 'utf8');

      expect(src).not.toMatch(/execFileSync\(\s*['"]npm['"]/);
      expect(src).toMatch(/execFileSync\(\s*isWin \? 'npm\.cmd' : 'npm'/);
      expect(src).toContain('shell: isWin');

      // Windows must not abort when com.viddock.host.json already exists without --force
      expect(src).not.toContain('use --force to overwrite');
    });

    it('accepts --dry-run, --force, --all-browsers, and --extension-id flags cleanly', () => {
      const res = spawnSync(
        process.execPath,
        [
          INSTALL_HOST_PATH,
          '--dry-run',
          '--force',
          '--all-browsers',
          '--extension-id',
          'pknljchblnkgfmfcfdfkddedjofmjbkj',
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );

      expect(res.status).toBe(0);
      expect(res.stdout).toContain('Dry-run complete. No files were modified.');
      expect(res.stdout).toContain('pknljchblnkgfmfcfdfkddedjofmjbkj');
    });
  });

  describe('verify-installation.ps1 Windows checks', () => {
    it('checks HKCU registry keys, Node.js >= 20.3.0, FFmpeg/ffprobe, and live stdio hello handshake', () => {
      const ps1 = fs.readFileSync(VERIFY_PS1_PATH, 'utf8');

      expect(ps1).toContain('HKCU:\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.viddock.host');
      expect(ps1).toContain('20.3.0');
      expect(ps1).toContain("'ffmpeg'");
      expect(ps1).toContain("'ffprobe'");
      expect(ps1).toContain('writeUInt32LE');
      expect(ps1).toContain('readUInt32LE');
      expect(ps1).toContain("type: 'hello'");
      expect(ps1).toContain('"ok"');
    });
  });
});
