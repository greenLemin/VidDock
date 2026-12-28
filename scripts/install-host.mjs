#!/usr/bin/env node
/**
 * VidDock Native Host Cross-Platform Installer
 * Supports Windows (Registry HKCU), macOS (Application Support), and Linux (.config).
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function printUsage() {
  console.log(`
VidDock Native Host Cross-Platform Installer

Usage:
  node scripts/install-host.mjs [options] [EXTENSION_ID]

Options:
  --extension-id <ID>  Chrome extension ID (32 lowercase letters a-p)
  --launcher <PATH>    Path to viddock-host-launcher script (.cmd or .sh)
  --all-browsers       Register for Chrome, Edge, Brave, Chromium, etc.
  --dry-run            Simulate installation without writing any files or registry keys
  --force              Overwrite existing manifest files silently
  -h, --help           Show this help message

Examples:
  node scripts/install-host.mjs
  node scripts/install-host.mjs pknljchblnkgfmfcfdfkddedjofmjbkj
  node scripts/install-host.mjs --extension-id pknljchblnkgfmfcfdfkddedjofmjbkj --all-browsers
`);
}

// 1. Parse CLI arguments
const args = process.argv.slice(2);
let extensionId = '';
let customLauncher = '';
let allBrowsers = false;
let dryRun = false;
let _force = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (!arg) continue;
  if (arg === '--help' || arg === '-h') {
    printUsage();
    process.exit(0);
  } else if (arg === '--all-browsers') {
    allBrowsers = true;
  } else if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '--force') {
    _force = true;
  } else if (arg === '--extension-id') {
    extensionId = args[++i] || '';
  } else if (arg.startsWith('--extension-id=')) {
    extensionId = arg.slice('--extension-id='.length);
  } else if (arg === '--launcher') {
    customLauncher = args[++i] || '';
  } else if (arg.startsWith('--launcher=')) {
    customLauncher = arg.slice('--launcher='.length);
  } else if (!arg.startsWith('-') && !extensionId) {
    extensionId = arg;
  } else {
    console.error(`Error: Unknown option: ${arg}`);
    printUsage();
    process.exit(1);
  }
}

console.log('============================================================');
console.log(`       VidDock Native Companion Installer (${process.platform})      `);
console.log('============================================================');

// 2. Resolve Host Launcher
const isWin = process.platform === 'win32';
const launcherFileName = isWin ? 'viddock-host-launcher.cmd' : 'viddock-host-launcher.sh';
let launcherPath = '';

if (customLauncher) {
  if (fs.existsSync(customLauncher)) {
    launcherPath = path.resolve(customLauncher);
  } else {
    console.error(`Error: Specified launcher not found at ${customLauncher}`);
    process.exit(1);
  }
} else {
  const candidates = [
    path.join(REPO_ROOT, 'dist', 'host', launcherFileName),
    path.join(__dirname, '..', 'dist', 'host', launcherFileName),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      launcherPath = c;
      break;
    }
  }
  if (!launcherPath && fs.existsSync(path.join(REPO_ROOT, 'scripts', 'build-host.mjs'))) {
    console.log('Host launcher not found. Building host via npm run build:host...');
    try {
      execFileSync('npm', ['run', 'build:host'], { cwd: REPO_ROOT, stdio: 'inherit' });
      const built = path.join(REPO_ROOT, 'dist', 'host', launcherFileName);
      if (fs.existsSync(built)) launcherPath = built;
    } catch {
      /* ignore build failure */
    }
  }
}

if (!launcherPath || !fs.existsSync(launcherPath)) {
  console.error(`Error: Could not locate ${launcherFileName}.`);
  console.error('Please build the native host first by running: npm run build:host');
  process.exit(1);
}

const hostDir = path.dirname(launcherPath);
console.log(`[1/4] Native Host Launcher located:\n      ${launcherPath}`);

function findExecutable(name) {
  const candidates = [];
  const addDir = (dir) => {
    if (dir) candidates.push(path.join(dir, isWin ? `${name}.exe` : name));
  };
  if (process.env[`VIDDOCK_${name.toUpperCase()}`]) candidates.push(process.env[`VIDDOCK_${name.toUpperCase()}`]);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) addDir(dir);
  if (isWin) {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const roots = [
      path.join(local, 'VidDock', 'bin'),
      path.join(local, 'Microsoft', 'WinGet', 'Links'),
      path.join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin'),
      path.join(process.env.USERPROFILE || os.homedir(), 'scoop', 'shims'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin'),
    ];
    for (const root of roots) addDir(root);
    const packages = path.join(local, 'Microsoft', 'WinGet', 'Packages');
    if (fs.existsSync(packages)) {
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name.toLowerCase() === `${name}.exe`) candidates.push(full);
        }
      };
      for (const entry of fs.readdirSync(packages, { withFileTypes: true })) {
        if (entry.isDirectory() && /ffmpeg/i.test(entry.name)) walk(path.join(packages, entry.name));
      }
    }
  }
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

// 3. Resolve Extension ID
const ID_REGEX = /^[a-p]{32}$/;
let targetExtensionId = extensionId;

if (!targetExtensionId) {
  // Attempt auto-detection in user preferences
  const prefDirs = [];
  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    prefDirs.push(
      path.join(localAppData, 'Google', 'Chrome', 'User Data'),
      path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
      path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
    );
  } else if (process.platform === 'darwin') {
    const appSupport = path.join(os.homedir(), 'Library', 'Application Support');
    prefDirs.push(
      path.join(appSupport, 'Google', 'Chrome'),
      path.join(appSupport, 'Google', 'Chrome Canary'),
      path.join(appSupport, 'Chromium'),
      path.join(appSupport, 'BraveSoftware', 'Brave-Browser'),
      path.join(appSupport, 'Microsoft Edge'),
    );
  } else {
    const config = path.join(os.homedir(), '.config');
    prefDirs.push(path.join(config, 'google-chrome'), path.join(config, 'chromium'));
  }

  for (const pDir of prefDirs) {
    if (!fs.existsSync(pDir)) continue;
    try {
      const entries = fs.readdirSync(pDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const prefFile = path.join(pDir, entry.name, 'Preferences');
        if (fs.existsSync(prefFile)) {
          const content = fs.readFileSync(prefFile, 'utf8');
          const match = content.match(/"([a-p]{32})":\{[^}]*"name":\s*"VidDock"/);
          if (match && match[1]) {
            targetExtensionId = match[1];
            break;
          }
        }
      }
      if (targetExtensionId) break;
    } catch {}
  }
}

if (!targetExtensionId) {
  if (dryRun) {
    targetExtensionId = 'pknljchblnkgfmfcfdfkddedjofmjbkj';
    console.log(`[2/4] [DRY-RUN] Using simulation Extension ID: ${targetExtensionId}`);
  } else {
    console.error('Error: Extension ID was not provided and could not be auto-detected.');
    console.error('Please provide your 32-character Extension ID as an argument:');
    console.error('  node scripts/install-host.mjs <EXTENSION_ID>');
    process.exit(1);
  }
} else {
  if (!ID_REGEX.test(targetExtensionId)) {
    console.error(
      `Error: Extension ID '${targetExtensionId}' is invalid. Must be exactly 32 lowercase letters matching [a-p].`,
    );
    process.exit(1);
  }
  console.log(`[2/4] Target Extension ID: ${targetExtensionId}`);
}

// 4. Verify system runtime dependencies
console.log('[3/4] Verifying system runtime and dependencies...');
const nodeVer = process.version;
const [nodeMajor = 0, nodeMinor = 0] = nodeVer.slice(1).split('.').map(Number);
if (nodeMajor > 20 || (nodeMajor === 20 && nodeMinor >= 3)) {
  console.log(`      [✓] Node.js: ${process.execPath} (${nodeVer})`);
} else {
  console.error(`      [✗] Error: Node.js version is ${nodeVer} (< 20.3.0). VidDock requires Node.js >= 20.3.0.`);
  process.exit(1);
}

// Check ffmpeg / ffprobe
let ffmpegBin;
try {
  const whereCmd = isWin ? 'where' : 'which';
  const out = execFileSync(whereCmd, ['ffmpeg'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  ffmpegBin = out.split('\n')[0]?.trim();
} catch {}

if (ffmpegBin) {
  console.log(`      [✓] FFmpeg:  ${ffmpegBin}`);
} else {
  console.log('      [!] Note: FFmpeg not detected in PATH.');
}

// Live Handshake probe
const handshakeResult = await new Promise((resolveResult) => {
  try {
    // Never route a launcher through a shell. On Windows, `.cmd` requires cmd.exe, so probe the
    // underlying Node host directly instead (same code the launcher runs).
    const isCmd = isWin && launcherPath.endsWith('.cmd');
    const probeCommand = isCmd ? process.execPath : launcherPath;
    const probeArgs = isCmd ? [path.join(path.dirname(launcherPath), 'viddock-host.mjs')] : [];
    const proc = spawn(probeCommand, probeArgs, { stdio: ['pipe', 'pipe', 'ignore'], shell: false });
    const payload = Buffer.from(JSON.stringify({ id: 'install-probe', type: 'hello' }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);

    proc.stdin.write(header);
    proc.stdin.write(payload);

    let stdoutBuf = Buffer.alloc(0);
    proc.stdout.on('data', (chunk) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
      if (stdoutBuf.length >= 4) {
        const len = stdoutBuf.readUInt32LE(0);
        if (stdoutBuf.length >= 4 + len) {
          const resp = JSON.parse(stdoutBuf.slice(4, 4 + len).toString('utf8'));
          proc.kill();
          resolveResult(resp);
        }
      }
    });

    setTimeout(() => {
      proc.kill();
      resolveResult(null);
    }, 3000);
  } catch {
    resolveResult(null);
  }
});

if (handshakeResult && handshakeResult.ok) {
  console.log(
    `      [✓] Live stdio host handshake probe succeeded (protocol: ${handshakeResult.data?.protocol || 1}).`,
  );
}

// 5. Register Native Messaging Host
console.log('[4/4] Registering Native Messaging Host manifests...');

// Prepare destination host directory
let installHostDir;
if (isWin) {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  installHostDir = path.join(localAppData, 'VidDock', 'host');
} else if (process.platform === 'darwin') {
  installHostDir = path.join(os.homedir(), 'Library', 'Application Support', 'VidDock', 'host');
} else {
  installHostDir = path.join(os.homedir(), '.local', 'share', 'viddock', 'host');
}

let installedLauncherPath = launcherPath;
if (!dryRun) {
  fs.mkdirSync(installHostDir, { recursive: true });
  const filesToCopy = [launcherFileName, 'viddock-host.mjs', 'package.json'];
  for (const f of filesToCopy) {
    const src = path.join(hostDir, f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(installHostDir, f));
      if (!isWin && (f.endsWith('.sh') || f.endsWith('.mjs'))) {
        fs.chmodSync(path.join(installHostDir, f), 0o755);
      }
    }
  }
  installedLauncherPath = path.join(installHostDir, launcherFileName);
  const hostConfig = {
    node: process.execPath,
    ffmpeg: findExecutable('ffmpeg'),
    ffprobe: findExecutable('ffprobe'),
  };
  fs.writeFileSync(path.join(installHostDir, 'host.json'), JSON.stringify(hostConfig, null, 2) + '\n', 'utf8');
}

const manifestContent = {
  name: 'com.viddock.host',
  description: 'VidDock Native Companion Host',
  path: installedLauncherPath,
  type: 'stdio',
  allowed_origins: [`chrome-extension://${targetExtensionId}/`],
};

const manifestJson = JSON.stringify(manifestContent, null, 2) + '\n';
let installedCount = 0;

if (isWin) {
  // Windows registry registration
  const manifestFilePath = path.join(installHostDir, 'com.viddock.host.json');
  if (dryRun) {
    console.log(`      [DRY-RUN] Would write manifest: ${manifestFilePath}`);
  } else {
    if (fs.existsSync(manifestFilePath) && !_force) {
      console.error(`Error: Manifest already exists at ${manifestFilePath}; use --force to overwrite.`);
      process.exit(1);
    }
    fs.writeFileSync(manifestFilePath, manifestJson, 'utf8');
    console.log(`      [✓] Manifest written: ${manifestFilePath}`);
  }

  const regKeys = ['HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.viddock.host'];
  if (allBrowsers) {
    regKeys.push(
      'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.viddock.host',
      'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\com.viddock.host',
    );
  }

  for (const key of regKeys) {
    if (dryRun) {
      console.log(`      [DRY-RUN] Would register registry key: ${key}`);
      installedCount++;
    } else {
      try {
        execFileSync('reg.exe', ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestFilePath, '/f'], {
          stdio: 'ignore',
        });
        console.log(`      [✓] Registry registered: ${key}`);
        installedCount++;
      } catch (err) {
        console.warn(`      [!] Registry registration failed for ${key}:`, err.message);
      }
    }
  }
} else {
  // macOS and Linux filesystem directories
  const targetDirs = [];
  if (process.platform === 'darwin') {
    const appSupport = path.join(os.homedir(), 'Library', 'Application Support');
    targetDirs.push(path.join(appSupport, 'Google', 'Chrome', 'NativeMessagingHosts'));
    if (allBrowsers) {
      targetDirs.push(
        path.join(appSupport, 'Google', 'Chrome Canary', 'NativeMessagingHosts'),
        path.join(appSupport, 'Chromium', 'NativeMessagingHosts'),
        path.join(appSupport, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
        path.join(appSupport, 'Microsoft Edge', 'NativeMessagingHosts'),
        path.join(appSupport, 'Vivaldi', 'NativeMessagingHosts'),
        path.join(appSupport, 'Arc', 'User Data', 'NativeMessagingHosts'),
      );
    }
  } else {
    const config = path.join(os.homedir(), '.config');
    targetDirs.push(path.join(config, 'google-chrome', 'NativeMessagingHosts'));
    if (allBrowsers) {
      targetDirs.push(
        path.join(config, 'chromium', 'NativeMessagingHosts'),
        path.join(config, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
        path.join(config, 'microsoft-edge', 'NativeMessagingHosts'),
      );
    }
  }

  for (const dir of targetDirs) {
    const manifestFile = path.join(dir, 'com.viddock.host.json');
    if (dryRun) {
      console.log(`      [DRY-RUN] Would create: ${manifestFile}`);
      installedCount++;
    } else {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(manifestFile, manifestJson, { mode: 0o644 });
        console.log(`      [✓] Installed: ${manifestFile}`);
        installedCount++;
      } catch (err) {
        console.warn(`      [!] Skipped ${dir}: ${err.message}`);
      }
    }
  }
}

console.log('============================================================');
if (dryRun) {
  console.log('Dry-run complete. No files were modified.');
} else {
  console.log(`VidDock Native Host companion installed successfully (${installedCount} target(s) registered).`);
  console.log(`Extension Origin: chrome-extension://${targetExtensionId}/`);
  console.log(`Launcher Path:    ${installedLauncherPath}`);
}
console.log('============================================================');
