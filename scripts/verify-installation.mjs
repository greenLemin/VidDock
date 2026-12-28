#!/usr/bin/env node
/**
 * VidDock Cross-Platform Installation & Health Verification Tool
 * Checks OS, Node.js, FFmpeg/ffprobe, Native Messaging manifests, launcher permissions,
 * and live stdio hello handshake across Linux, macOS, and Windows.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const platform = process.platform;
const isWin = platform === 'win32';
const isMac = platform === 'darwin';
const isLinux = platform === 'linux';
const homeDir = os.homedir();

let passed = 0;
let warnings = 0;
let failed = 0;

function checkPass(msg) {
  console.log(`  [PASS] ${msg}`);
  passed++;
}

function checkWarn(msg) {
  console.log(`  [WARN] ${msg}`);
  warnings++;
}

function checkFail(msg) {
  console.log(`  [FAIL] ${msg}`);
  failed++;
}

function findExecutable(name) {
  const candidates = [];
  const addDir = (dir) => {
    if (dir) candidates.push(path.join(dir, isWin ? `${name}.exe` : name));
  };

  const envOverride = process.env[`VIDDOCK_${name.toUpperCase()}`];
  if (envOverride) candidates.push(envOverride);

  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    addDir(dir);
  }

  if (isWin) {
    const local = process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    const roots = [
      path.join(local, 'VidDock', 'bin'),
      path.join(local, 'Microsoft', 'WinGet', 'Links'),
      path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin'),
      path.join(process.env.USERPROFILE || homeDir, 'scoop', 'shims'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin'),
    ];
    for (const root of roots) addDir(root);
  }

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        if (!isWin) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      }
    } catch {}
  }
  return null;
}

function probeBinaryVersion(binPath) {
  try {
    const out = execFileSync(binPath, ['-version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: false,
    });
    return out.split(/\r?\n/)[0]?.trim() || '';
  } catch {
    return null;
  }
}

function probeLiveHandshake(launcherPath) {
  return new Promise((resolve) => {
    try {
      const isCmd = isWin && launcherPath.toLowerCase().endsWith('.cmd');
      const probeCommand = isCmd ? process.execPath : launcherPath;
      const probeArgs = isCmd ? [path.join(path.dirname(launcherPath), 'viddock-host.mjs')] : [];

      const proc = spawn(probeCommand, probeArgs, {
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
      });

      const payload = Buffer.from(JSON.stringify({ id: 'verify-1', type: 'hello' }));
      const header = Buffer.alloc(4);
      const isLE = os.endianness() === 'LE';
      if (isLE) header.writeUInt32LE(payload.length, 0);
      else header.writeUInt32BE(payload.length, 0);

      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          proc.kill();
        } catch {}
        resolve(result);
      };

      const timer = setTimeout(() => finish(null), 3000);

      let stdoutBuf = Buffer.alloc(0);
      proc.stdout.on('data', (chunk) => {
        stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
        if (stdoutBuf.length >= 4) {
          const resLen = isLE ? stdoutBuf.readUInt32LE(0) : stdoutBuf.readUInt32BE(0);
          if (stdoutBuf.length >= 4 + resLen) {
            try {
              const parsed = JSON.parse(stdoutBuf.subarray(4, 4 + resLen).toString('utf8'));
              finish(parsed);
            } catch {
              finish(null);
            }
          }
        }
      });

      proc.on('error', () => finish(null));
      proc.stdin.write(header);
      proc.stdin.write(payload);
    } catch {
      resolve(null);
    }
  });
}

function ffmpegInstallHint() {
  if (isMac) return 'brew install ffmpeg';
  if (isWin) return 'winget install Gyan.FFmpeg';
  return 'your package manager (e.g. sudo apt-get install ffmpeg)';
}

function getCandidateManifestPaths() {
  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    return [path.join(localAppData, 'VidDock', 'host', 'com.viddock.host.json')];
  }
  if (isMac) {
    const appSupport = path.join(homeDir, 'Library', 'Application Support');
    return [
      path.join(appSupport, 'Google', 'Chrome', 'NativeMessagingHosts', 'com.viddock.host.json'),
      path.join(appSupport, 'Google', 'Chrome Canary', 'NativeMessagingHosts', 'com.viddock.host.json'),
      path.join(appSupport, 'Chromium', 'NativeMessagingHosts', 'com.viddock.host.json'),
      path.join(appSupport, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts', 'com.viddock.host.json'),
      path.join(appSupport, 'Microsoft Edge', 'NativeMessagingHosts', 'com.viddock.host.json'),
      path.join(appSupport, 'Vivaldi', 'NativeMessagingHosts', 'com.viddock.host.json'),
      path.join(appSupport, 'Arc', 'User Data', 'NativeMessagingHosts', 'com.viddock.host.json'),
    ];
  }
  const configDir = path.join(homeDir, '.config');
  return [
    path.join(configDir, 'google-chrome', 'NativeMessagingHosts', 'com.viddock.host.json'),
    path.join(configDir, 'chromium', 'NativeMessagingHosts', 'com.viddock.host.json'),
    path.join(configDir, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts', 'com.viddock.host.json'),
    path.join(configDir, 'microsoft-edge', 'NativeMessagingHosts', 'com.viddock.host.json'),
  ];
}

async function main() {
  console.log('=== VidDock Installation & Verification Checklist ===');
  console.log('');

  // 1. Operating System & Architecture
  const arch = process.arch;
  if (isMac) {
    checkPass(`Operating system: macOS (${arch})`);
  } else if (isLinux) {
    checkPass(`Operating system: Linux (${arch})`);
  } else if (isWin) {
    checkPass(`Operating system: Windows (${arch})`);
  } else {
    checkWarn(`Operating system: ${platform} (${arch})`);
  }

  // 2. Node.js Runtime
  const nodeVer = process.version;
  const nodeMajor = Number(nodeVer.slice(1).split('.')[0]);
  if (nodeMajor >= 20) {
    checkPass(`Node.js runtime: ${nodeVer} (>= v20 required)`);
  } else {
    checkWarn(`Node.js runtime: ${nodeVer} (Node >= v20 recommended)`);
  }

  // 3. FFmpeg & ffprobe
  const ffmpegPath = findExecutable('ffmpeg');
  if (ffmpegPath && probeBinaryVersion(ffmpegPath) !== null) {
    checkPass(`FFmpeg installed: ${ffmpegPath}`);
  } else {
    checkFail(`FFmpeg NOT found on PATH. Install via: ${ffmpegInstallHint()}`);
  }

  const ffprobePath = findExecutable('ffprobe');
  if (ffprobePath && probeBinaryVersion(ffprobePath) !== null) {
    checkPass(`ffprobe installed: ${ffprobePath}`);
  } else {
    checkFail(`ffprobe NOT found on PATH. Install via: ${ffmpegInstallHint()}`);
  }

  // 4. Native Messaging Host Manifests & Launcher
  const candidates = getCandidateManifestPaths();
  const foundManifests = candidates.filter((p) => fs.existsSync(p));

  if (isWin) {
    const regKeys = [
      'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.viddock.host',
      'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.viddock.host',
      'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\com.viddock.host',
    ];
    let regFound = 0;
    for (const key of regKeys) {
      try {
        execFileSync('reg.exe', ['query', key, '/ve'], {
          stdio: 'ignore',
          windowsHide: true,
          shell: false,
        });
        checkPass(`Windows registry key registered: ${key}`);
        regFound++;
      } catch {}
    }
    if (regFound === 0) {
      checkFail('No Windows NativeMessagingHosts registry key found for com.viddock.host.');
    }
  }

  const launcherPaths = new Set();
  if (foundManifests.length === 0) {
    checkFail(`NativeMessaging manifest NOT registered (checked ${candidates[0]})`);
    console.log("       Run 'node scripts/install-host.mjs --extension-id <YOUR_EXTENSION_ID>' to register.");
  } else {
    for (const manifestPath of foundManifests) {
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        checkPass(`NativeMessaging manifest found: ${manifestPath}`);
        if (typeof manifest.path === 'string' && manifest.path.trim()) {
          launcherPaths.add(manifest.path);
        } else {
          checkFail(`Manifest missing valid 'path' field: ${manifestPath}`);
        }
      } catch (err) {
        checkFail(`Invalid JSON in manifest ${manifestPath}: ${err.message}`);
      }
    }
  }

  // 5. Launcher permissions & live stdio hello handshake
  for (const launcherPath of launcherPaths) {
    if (!fs.existsSync(launcherPath)) {
      checkFail(`Launcher path declared in manifest does not exist: ${launcherPath}`);
      continue;
    }

    if (!isWin) {
      try {
        fs.accessSync(launcherPath, fs.constants.X_OK);
        checkPass(`Host launcher exists and is executable: ${launcherPath}`);
      } catch {
        checkFail(`Host launcher is NOT executable (chmod +x needed): ${launcherPath}`);
        continue;
      }
    } else {
      checkPass(`Host launcher exists: ${launcherPath}`);
    }

    const response = await probeLiveHandshake(launcherPath);
    if (response && response.ok === true) {
      checkPass(`Live stdio handshake successful: ${JSON.stringify(response)}`);
    } else {
      checkFail(`Live stdio handshake failed for launcher: ${launcherPath}`);
    }
  }

  // 6. Built Extension Artifacts (only when running inside a source repository checkout)
  const extensionSourceDir = path.join(REPO_ROOT, 'apps', 'extension');
  if (fs.existsSync(extensionSourceDir)) {
    const extManifest = path.join(extensionSourceDir, 'dist', 'manifest.json');
    const extBg = path.join(extensionSourceDir, 'dist', 'background.js');
    if (fs.existsSync(extManifest) && fs.existsSync(extBg)) {
      checkPass(`Chrome unpacked extension bundle built: ${path.join(extensionSourceDir, 'dist')}`);
    } else {
      checkWarn("Extension bundle not yet built. Run 'npm run build:extension'");
    }
  }

  console.log('');
  console.log(`=== Summary: ${passed} Passed, ${warnings} Warnings, ${failed} Failed ===`);

  if (failed === 0) {
    console.log('All critical installation checks passed! VidDock is ready for use.');
    process.exit(0);
  } else {
    console.log('One or more critical checks failed. Please address the errors above.');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`Verification error: ${err?.message || err}`);
  process.exit(1);
});
