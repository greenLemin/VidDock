#!/usr/bin/env node
/**
 * Shared zero-dependency helper for VidDock companion installers.
 *
 * Provides:
 *  - Cross-platform Chromium browser profile root discovery (macOS, Linux, Windows)
 *  - Safe JSON parsing of `Preferences` and `Secure Preferences` to detect VidDock's Extension ID
 *  - Native messaging manifest (`com.viddock.host.json`) origin merging and writing
 *  - CLI subcommands (`detect-extension-id`, `write-manifest`) for shell installers
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXTENSION_ID_REGEX = /^[a-p]{32}$/;
export const CHROME_EXTENSION_ORIGIN_REGEX = /^chrome-extension:\/\/[a-p]{32}\/$/;
export const MANIFEST_NAME = 'com.viddock.host';
export const MANIFEST_DESCRIPTION = 'VidDock Native Companion Host';
export const VIDDOCK_NAME_PREFIX = 'VidDock';

const PREFERENCE_FILES = ['Preferences', 'Secure Preferences'];

/**
 * Resolve the effective home directory for the target platform.
 */
function resolveHomeDir(platform, homeDir) {
  if (homeDir) return homeDir;
  if (platform === 'win32') {
    return process.env.USERPROFILE || os.homedir();
  }
  return process.env.HOME || os.homedir();
}

/**
 * Return candidate Chromium browser user-data directories for the given platform.
 *
 * Supported browsers:
 *  - macOS (darwin): Chrome, Chrome Canary, Chromium, Brave, Edge, Vivaldi, Arc
 *  - Linux: Chrome, Chromium, Brave, Edge
 *  - Windows (win32): Chrome, Chromium, Brave, Edge
 */
export function getBrowserProfileRoots({ platform = process.platform, homeDir, localAppData } = {}) {
  const effectiveHome = resolveHomeDir(platform, homeDir);

  if (platform === 'darwin') {
    const appSupport = path.join(effectiveHome, 'Library', 'Application Support');
    return [
      path.join(appSupport, 'Google', 'Chrome'),
      path.join(appSupport, 'Google', 'Chrome Canary'),
      path.join(appSupport, 'Chromium'),
      path.join(appSupport, 'BraveSoftware', 'Brave-Browser'),
      path.join(appSupport, 'Microsoft Edge'),
      path.join(appSupport, 'Vivaldi'),
      path.join(appSupport, 'Arc', 'User Data'),
    ];
  }

  if (platform === 'win32') {
    const appDataLocal = localAppData || process.env.LOCALAPPDATA || path.join(effectiveHome, 'AppData', 'Local');
    return [
      path.join(appDataLocal, 'Google', 'Chrome', 'User Data'),
      path.join(appDataLocal, 'Chromium', 'User Data'),
      path.join(appDataLocal, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      path.join(appDataLocal, 'Microsoft', 'Edge', 'User Data'),
    ];
  }

  const configDir = path.join(effectiveHome, '.config');
  return [
    path.join(configDir, 'google-chrome'),
    path.join(configDir, 'chromium'),
    path.join(configDir, 'BraveSoftware', 'Brave-Browser'),
    path.join(configDir, 'microsoft-edge'),
  ];
}

/**
 * Extract the VidDock Extension ID from parsed or raw JSON preference data.
 * Matches entries under `extensions.settings` whose key matches `/^[a-p]{32}$/`
 * and whose `manifest.name` starts with `"VidDock"`.
 */
export function extractVidDockExtensionId(preferencesInput) {
  let parsed = preferencesInput;
  if (typeof preferencesInput === 'string') {
    try {
      parsed = JSON.parse(preferencesInput);
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return null;
  }

  const settings = parsed.extensions?.settings;
  if (!settings || typeof settings !== 'object') {
    return null;
  }

  for (const [extId, entry] of Object.entries(settings)) {
    if (!EXTENSION_ID_REGEX.test(extId)) continue;
    if (!entry || typeof entry !== 'object') continue;
    const name = entry.manifest?.name;
    if (typeof name === 'string' && name.startsWith(VIDDOCK_NAME_PREFIX)) {
      return extId;
    }
  }

  return null;
}

/**
 * Try reading and parsing a single Chromium preference file for a VidDock Extension ID.
 * Silently returns `null` if the file does not exist, is unreadable, or is malformed JSON.
 */
function scanPreferenceFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return extractVidDockExtensionId(raw);
  } catch {
    return null;
  }
}

/**
 * Scan a single profile directory for `Preferences` and `Secure Preferences`.
 */
function scanProfileDirectory(profileDir) {
  for (const fileName of PREFERENCE_FILES) {
    const id = scanPreferenceFile(path.join(profileDir, fileName));
    if (id) return id;
  }
  return null;
}

/**
 * Discover and scan Chromium browser profiles for an installed VidDock Extension ID.
 * Handles paths with spaces safely via Node filesystem APIs and ignores unreadable
 * or malformed preference files without aborting the scan.
 */
export function detectExtensionId({ platform = process.platform, homeDir, localAppData, browserDirs } = {}) {
  const roots = Array.isArray(browserDirs) ? browserDirs : getBrowserProfileRoots({ platform, homeDir, localAppData });

  for (const rootDir of roots) {
    let entries;
    try {
      if (!fs.existsSync(rootDir)) continue;
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }

    // Check immediate subdirectories (e.g. Default, Profile 1, Profile 2) with Default prioritized.
    const subdirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => {
        if (a === 'Default') return -1;
        if (b === 'Default') return 1;
        return a.localeCompare(b);
      });

    for (const subdir of subdirs) {
      const id = scanProfileDirectory(path.join(rootDir, subdir));
      if (id) return id;
    }

    // Also check preference files directly inside rootDir in case a profile dir was passed directly.
    const directId = scanProfileDirectory(rootDir);
    if (directId) return directId;
  }

  return null;
}

/**
 * Merge an existing `allowed_origins` list with a target Extension ID.
 *
 * - Preserves valid `chrome-extension://<32-char-a-p-id>/` entries from `existingOrigins`
 * - Deduplicates origins while preserving order
 * - Appends `chrome-extension://<targetExtensionId>/` if not already present
 * - When `replaceOrigins` is true, returns only `[chrome-extension://<targetExtensionId>/]`
 */
export function mergeAllowedOrigins(existingOrigins, targetExtensionId, { replaceOrigins = false } = {}) {
  if (typeof targetExtensionId !== 'string' || !EXTENSION_ID_REGEX.test(targetExtensionId)) {
    throw new Error(
      `Extension ID '${targetExtensionId}' is invalid. Must be exactly 32 lowercase letters matching [a-p].`,
    );
  }

  const targetOrigin = `chrome-extension://${targetExtensionId}/`;
  if (replaceOrigins) {
    return [targetOrigin];
  }

  const seen = new Set();
  const merged = [];

  if (Array.isArray(existingOrigins)) {
    for (const origin of existingOrigins) {
      if (typeof origin !== 'string') continue;
      if (!CHROME_EXTENSION_ORIGIN_REGEX.test(origin)) continue;
      if (seen.has(origin)) continue;
      seen.add(origin);
      merged.push(origin);
    }
  }

  if (!seen.has(targetOrigin)) {
    merged.push(targetOrigin);
  }

  return merged;
}

/**
 * Read and parse an existing `com.viddock.host.json` manifest if present and valid.
 */
export function readExistingManifest(manifestPath) {
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Build the `com.viddock.host.json` native messaging manifest object.
 */
export function buildNativeHostManifest({
  launcherPath,
  extensionId,
  existingManifest = null,
  replaceOrigins = false,
}) {
  if (typeof launcherPath !== 'string' || launcherPath.length === 0) {
    throw new Error('launcherPath must be a non-empty string.');
  }

  const allowedOrigins = mergeAllowedOrigins(existingManifest?.allowed_origins, extensionId, { replaceOrigins });

  return {
    name: MANIFEST_NAME,
    description: MANIFEST_DESCRIPTION,
    path: launcherPath,
    type: 'stdio',
    allowed_origins: allowedOrigins,
  };
}

/**
 * Read any existing manifest at `manifestPath`, merge `allowed_origins` (unless `replaceOrigins` is true),
 * and write the updated manifest atomically/cleanly to disk.
 */
export function writeNativeHostManifest(
  manifestPath,
  { launcherPath, extensionId, replaceOrigins = false, mode = 0o644, dryRun = false } = {},
) {
  const existingManifest = readExistingManifest(manifestPath);
  const manifest = buildNativeHostManifest({
    launcherPath,
    extensionId,
    existingManifest,
    replaceOrigins,
  });

  if (!dryRun) {
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    if (process.platform === 'win32') {
      fs.writeFileSync(manifestPath, serialized, 'utf8');
    } else {
      fs.writeFileSync(manifestPath, serialized, { encoding: 'utf8', mode });
      fs.chmodSync(manifestPath, mode);
    }
  }

  return manifest;
}

function parseCliFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--platform') {
      flags.platform = argv[++i];
    } else if (arg.startsWith('--platform=')) {
      flags.platform = arg.slice('--platform='.length);
    } else if (arg === '--manifest') {
      flags.manifest = argv[++i];
    } else if (arg.startsWith('--manifest=')) {
      flags.manifest = arg.slice('--manifest='.length);
    } else if (arg === '--launcher') {
      flags.launcher = argv[++i];
    } else if (arg.startsWith('--launcher=')) {
      flags.launcher = arg.slice('--launcher='.length);
    } else if (arg === '--extension-id') {
      flags.extensionId = argv[++i];
    } else if (arg.startsWith('--extension-id=')) {
      flags.extensionId = arg.slice('--extension-id='.length);
    } else if (arg === '--replace-origins') {
      flags.replaceOrigins = true;
    } else if (arg === '--dry-run') {
      flags.dryRun = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return flags;
}

function runCli(argv) {
  const [command, ...rest] = argv;
  if (!command) {
    console.error('Usage: node scripts/lib/installer-utils.mjs <detect-extension-id|write-manifest> [options]');
    process.exit(1);
  }

  const flags = parseCliFlags(rest);

  if (command === 'detect-extension-id') {
    const id = detectExtensionId({ platform: flags.platform || process.platform });
    if (id) {
      process.stdout.write(`${id}\n`);
    }
    return;
  }

  if (command === 'write-manifest') {
    if (!flags.manifest || !flags.launcher || !flags.extensionId) {
      console.error('Error: write-manifest requires --manifest, --launcher, and --extension-id.');
      process.exit(1);
    }
    writeNativeHostManifest(flags.manifest, {
      launcherPath: flags.launcher,
      extensionId: flags.extensionId,
      replaceOrigins: Boolean(flags.replaceOrigins),
      dryRun: Boolean(flags.dryRun),
    });
    return;
  }

  console.error(`Error: Unknown command: ${command}`);
  process.exit(1);
}

const isMainModule =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
