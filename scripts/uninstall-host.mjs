#!/usr/bin/env node
/**
 * VidDock Native Host Cross-Platform Uninstaller
 * Supports Linux (.config + .local/share), macOS (Application Support), and Windows (Registry HKCU + LOCALAPPDATA).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function printUsage() {
  console.log(`
VidDock Native Host Cross-Platform Uninstaller

Usage:
  node scripts/uninstall-host.mjs [options]

Options:
  --dry-run       Preview manifests and host files to be removed without deleting them
  -v, --verbose   Show detailed information for scanned paths
  -h, --help      Show this help message
`);
}

const args = process.argv.slice(2);
let dryRun = false;
let verbose = false;

for (const arg of args) {
  if (arg === '--dry-run') {
    dryRun = true;
  } else if (arg === '-v' || arg === '--verbose') {
    verbose = true;
  } else if (arg === '-h' || arg === '--help') {
    printUsage();
    process.exit(0);
  }
}

const platform = process.platform;
const homeDir = os.homedir();

function platformLabel(p) {
  if (p === 'win32') return 'Windows';
  if (p === 'darwin') return 'macOS';
  if (p === 'linux') return 'Linux';
  return p;
}

const label = platformLabel(platform);

console.log('============================================================');
console.log(`       VidDock Native Companion Uninstaller (${label})      `);
console.log('============================================================');

let removedManifests = 0;
let removedHostDir = false;

if (platform === 'win32') {
  const localAppData = process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  const hostDir = path.join(localAppData, 'VidDock', 'host');
  const keys = [
    'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.viddock.host',
    'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.viddock.host',
    'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\com.viddock.host',
  ];

  for (const key of keys) {
    if (dryRun) {
      console.log(`  [DRY-RUN] Would remove registry key: ${key}`);
      removedManifests++;
    } else {
      try {
        execFileSync('reg.exe', ['delete', key, '/f'], {
          stdio: 'ignore',
          windowsHide: true,
          shell: false,
        });
        console.log(`  [✓] Removed registry key: ${key}`);
        removedManifests++;
      } catch {
        if (verbose) console.log(`  [-] Registry key not present: ${key}`);
      }
    }
  }

  if (fs.existsSync(hostDir)) {
    if (dryRun) {
      console.log(`  [DRY-RUN] Would remove: ${hostDir}`);
      removedHostDir = true;
    } else {
      fs.rmSync(hostDir, { recursive: true, force: true });
      console.log(`  [✓] Removed: ${hostDir}`);
      removedHostDir = true;
    }
  } else if (verbose) {
    console.log(`  [-] Not present: ${hostDir}`);
  }
} else {
  const manifestDirs = [];
  let hostDir;

  if (platform === 'darwin') {
    const appSupport = path.join(homeDir, 'Library', 'Application Support');
    hostDir = path.join(appSupport, 'VidDock', 'host');
    manifestDirs.push(
      path.join(appSupport, 'Google', 'Chrome', 'NativeMessagingHosts'),
      path.join(appSupport, 'Google', 'Chrome Canary', 'NativeMessagingHosts'),
      path.join(appSupport, 'Google', 'Chrome Beta', 'NativeMessagingHosts'),
      path.join(appSupport, 'Google', 'Chrome Dev', 'NativeMessagingHosts'),
      path.join(appSupport, 'Chromium', 'NativeMessagingHosts'),
      path.join(appSupport, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      path.join(appSupport, 'Microsoft Edge', 'NativeMessagingHosts'),
      path.join(appSupport, 'Microsoft', 'Edge', 'NativeMessagingHosts'),
      path.join(appSupport, 'Vivaldi', 'NativeMessagingHosts'),
      path.join(appSupport, 'Arc', 'User Data', 'NativeMessagingHosts'),
    );
  } else {
    const configDir = path.join(homeDir, '.config');
    hostDir = path.join(homeDir, '.local', 'share', 'viddock', 'host');
    manifestDirs.push(
      path.join(configDir, 'google-chrome', 'NativeMessagingHosts'),
      path.join(configDir, 'chromium', 'NativeMessagingHosts'),
      path.join(configDir, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
      path.join(configDir, 'microsoft-edge', 'NativeMessagingHosts'),
    );
  }

  for (const dir of manifestDirs) {
    const manifestPath = path.join(dir, 'com.viddock.host.json');
    if (fs.existsSync(manifestPath)) {
      if (dryRun) {
        console.log(`  [DRY-RUN] Would remove: ${manifestPath}`);
      } else {
        fs.rmSync(manifestPath, { force: true });
        console.log(`  [✓] Removed: ${manifestPath}`);
      }
      removedManifests++;
    } else if (verbose) {
      console.log(`  [-] Not present: ${manifestPath}`);
    }
  }

  if (fs.existsSync(hostDir)) {
    if (dryRun) {
      console.log(`  [DRY-RUN] Would remove: ${hostDir}`);
    } else {
      fs.rmSync(hostDir, { recursive: true, force: true });
      console.log(`  [✓] Removed: ${hostDir}`);
    }
    removedHostDir = true;
  } else if (verbose) {
    console.log(`  [-] Not present: ${hostDir}`);
  }
}

console.log('============================================================');
if (dryRun) {
  console.log(
    `Dry-run complete (${label}). Found ${removedManifests} manifest/registration(s)` +
      `${removedHostDir ? ' and host directory' : ''} eligible for removal.`,
  );
} else if (removedManifests > 0 || removedHostDir) {
  console.log(
    `VidDock ${label} companion uninstalled (${removedManifests} manifest/registration(s) removed` +
      `${removedHostDir ? ', host directory removed' : ''}).`,
  );
} else {
  console.log(`No VidDock ${label} companion files or manifests were found. Nothing to uninstall.`);
}
console.log('============================================================');
