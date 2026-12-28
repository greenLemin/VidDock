#!/usr/bin/env node
/**
 * Shared Chromium Preferences JSON parser for detecting genuine VidDock extension installations.
 *
 * Strictly validates candidate extension entries in `extensions.settings`:
 *  1. Extension ID matches `^[a-p]{32}$`
 *  2. `manifest.name === "VidDock - Video Stream & Lecture Downloader"`
 *  3. `manifest.permissions` includes `"nativeMessaging"`
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const EXPECTED_EXTENSION_NAME = 'VidDock - Video Stream & Lecture Downloader';
export const REQUIRED_PERMISSION = 'nativeMessaging';
export const EXTENSION_ID_REGEX = /^[a-p]{32}$/;

const PREFERENCE_FILENAMES = new Set(['Preferences', 'Secure Preferences']);

/**
 * Returns the list of supported Chromium browser profile root directories for a platform.
 */
export function getBrowserSearchDirs(platform = process.platform, homeDir = os.homedir(), env = process.env) {
  if (platform === 'darwin') {
    const appSupport = path.join(homeDir, 'Library', 'Application Support');
    return [
      { browser: 'Google Chrome', dir: path.join(appSupport, 'Google', 'Chrome') },
      { browser: 'Google Chrome Canary', dir: path.join(appSupport, 'Google', 'Chrome Canary') },
      { browser: 'Chromium', dir: path.join(appSupport, 'Chromium') },
      { browser: 'Brave Browser', dir: path.join(appSupport, 'BraveSoftware', 'Brave-Browser') },
      { browser: 'Microsoft Edge', dir: path.join(appSupport, 'Microsoft Edge') },
      { browser: 'Vivaldi', dir: path.join(appSupport, 'Vivaldi') },
      { browser: 'Arc', dir: path.join(appSupport, 'Arc', 'User Data') },
    ];
  }

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    return [
      { browser: 'Google Chrome', dir: path.join(localAppData, 'Google', 'Chrome', 'User Data') },
      { browser: 'Microsoft Edge', dir: path.join(localAppData, 'Microsoft', 'Edge', 'User Data') },
      { browser: 'Brave Browser', dir: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data') },
      { browser: 'Chromium', dir: path.join(localAppData, 'Chromium', 'User Data') },
      { browser: 'Vivaldi', dir: path.join(localAppData, 'Vivaldi', 'User Data') },
    ];
  }

  const configDir = path.join(homeDir, '.config');
  return [
    { browser: 'Google Chrome', dir: path.join(configDir, 'google-chrome') },
    { browser: 'Chromium', dir: path.join(configDir, 'chromium') },
    { browser: 'Brave Browser', dir: path.join(configDir, 'BraveSoftware', 'Brave-Browser') },
    { browser: 'Microsoft Edge', dir: path.join(configDir, 'microsoft-edge') },
    { browser: 'Vivaldi', dir: path.join(configDir, 'vivaldi') },
  ];
}

/**
 * Recursively finds `Preferences` and `Secure Preferences` files up to `maxDepth` levels deep.
 */
export function findPreferenceFiles(baseDir, maxDepth = 3) {
  const results = [];
  if (!baseDir || !fs.existsSync(baseDir)) return results;

  const visit = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && PREFERENCE_FILENAMES.has(entry.name)) {
        results.push(fullPath);
      } else if (entry.isDirectory() && depth < maxDepth) {
        visit(fullPath, depth + 1);
      }
    }
  };

  visit(baseDir, 1);
  return results;
}

/**
 * Parses a single Chromium Preferences/Secure Preferences JSON file and returns
 * all extension entries matching VidDock's exact manifest name and nativeMessaging permission.
 */
export function extractMatchingExtensionsFromPreferences(prefFilePath, browserName = 'Chromium') {
  let parsed;
  try {
    const raw = fs.readFileSync(prefFilePath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const settings = parsed?.extensions?.settings;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return [];
  }

  const profileDir = path.dirname(prefFilePath);
  const profileName = path.basename(profileDir);
  const matches = [];

  for (const [id, entry] of Object.entries(settings)) {
    if (!EXTENSION_ID_REGEX.test(id)) continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;

    const manifest = entry.manifest;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) continue;
    if (manifest.name !== EXPECTED_EXTENSION_NAME) continue;
    if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes(REQUIRED_PERMISSION)) continue;

    const extensionPath = typeof entry.path === 'string' && entry.path.trim() ? entry.path.trim() : profileDir;

    matches.push({
      id,
      browser: browserName,
      profile: profileName,
      extensionPath,
      preferencesPath: prefFilePath,
    });
  }

  return matches;
}

/**
 * Detects genuine VidDock extension installations across supported Chromium browser profiles.
 * Deduplicates by distinct extension ID (preserving the first discovered profile/browser entry).
 */
export function detectVidDockExtensions({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  searchDirs = null,
} = {}) {
  const dirs = searchDirs ?? getBrowserSearchDirs(platform, homeDir, env);
  const seenIds = new Set();
  const matches = [];

  for (const { browser, dir } of dirs) {
    const prefFiles = findPreferenceFiles(dir, 3);
    for (const prefFile of prefFiles) {
      const found = extractMatchingExtensionsFromPreferences(prefFile, browser);
      for (const match of found) {
        if (!seenIds.has(match.id)) {
          seenIds.add(match.id);
          matches.push(match);
        }
      }
    }
  }

  return matches;
}

function sanitizeTsvField(value) {
  return String(value ?? '').replace(/[\t\r\n]+/g, ' ');
}

function runCli() {
  const cliArgs = process.argv.slice(2);
  let platform = process.platform;
  let format = 'json';

  for (let i = 0; i < cliArgs.length; i++) {
    const arg = cliArgs[i];
    if (arg === '--platform' && cliArgs[i + 1]) {
      platform = cliArgs[++i];
    } else if (arg.startsWith('--platform=')) {
      platform = arg.slice('--platform='.length);
    } else if (arg === '--format' && cliArgs[i + 1]) {
      format = cliArgs[++i];
    } else if (arg.startsWith('--format=')) {
      format = arg.slice('--format='.length);
    }
  }

  const matches = detectVidDockExtensions({ platform });

  if (format === 'tsv') {
    for (const m of matches) {
      console.log(
        [
          sanitizeTsvField(m.id),
          sanitizeTsvField(m.browser),
          sanitizeTsvField(m.extensionPath),
          sanitizeTsvField(m.preferencesPath),
        ].join('\t'),
      );
    }
  } else {
    console.log(JSON.stringify({ matches }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
