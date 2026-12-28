import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildNativeHostManifest,
  detectExtensionId,
  extractVidDockExtensionId,
  getBrowserProfileRoots,
  mergeAllowedOrigins,
  readExistingManifest,
  writeNativeHostManifest,
} from '../../scripts/lib/installer-utils.mjs';

const execFileP = promisify(execFile);

const ID_ONE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ID_TWO = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ID_THREE = 'cccccccccccccccccccccccccccccccc';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'viddock-installer-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.chmodSync(dir, 0o755);
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('getBrowserProfileRoots', () => {
  it('returns all 7 supported macOS Chromium browser roots', () => {
    const home = path.join('/Users', 'tester');
    const roots = getBrowserProfileRoots({ platform: 'darwin', homeDir: home });
    const appSupport = path.join(home, 'Library', 'Application Support');
    expect(roots).toEqual([
      path.join(appSupport, 'Google', 'Chrome'),
      path.join(appSupport, 'Google', 'Chrome Canary'),
      path.join(appSupport, 'Chromium'),
      path.join(appSupport, 'BraveSoftware', 'Brave-Browser'),
      path.join(appSupport, 'Microsoft Edge'),
      path.join(appSupport, 'Vivaldi'),
      path.join(appSupport, 'Arc', 'User Data'),
    ]);
  });

  it('returns Chrome, Chromium, Brave, and Edge roots on Linux', () => {
    const home = path.join('/home', 'tester');
    const roots = getBrowserProfileRoots({ platform: 'linux', homeDir: home });
    const cfg = path.join(home, '.config');
    expect(roots).toEqual([
      path.join(cfg, 'google-chrome'),
      path.join(cfg, 'chromium'),
      path.join(cfg, 'BraveSoftware', 'Brave-Browser'),
      path.join(cfg, 'microsoft-edge'),
    ]);
  });

  it('returns Chrome, Chromium, Brave, and Edge roots on Windows', () => {
    const localAppData = path.join('C:', 'Users', 'tester', 'AppData', 'Local');
    const roots = getBrowserProfileRoots({ platform: 'win32', localAppData });
    expect(roots).toEqual([
      path.join(localAppData, 'Google', 'Chrome', 'User Data'),
      path.join(localAppData, 'Chromium', 'User Data'),
      path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
    ]);
  });
});

describe('extractVidDockExtensionId', () => {
  it('detects VidDock when nested active_permissions precedes full manifest.name', () => {
    const prefs = {
      extensions: {
        settings: {
          [ID_ONE]: {
            active_permissions: {
              api: ['downloads', 'nativeMessaging', 'storage'],
              explicit_host: ['<all_urls>'],
            },
            manifest: {
              manifest_version: 3,
              name: 'VidDock - Video Stream & Lecture Downloader',
              version: '1.1.0',
            },
          },
        },
      },
    };
    expect(extractVidDockExtensionId(JSON.stringify(prefs))).toBe(ID_ONE);
  });

  it('ignores invalid extension IDs and non-VidDock names', () => {
    const prefs = {
      extensions: {
        settings: {
          'not-a-valid-extension-id-1234567': {
            manifest: { name: 'VidDock - Video Stream & Lecture Downloader' },
          },
          [ID_ONE]: {
            manifest: { name: 'Other Extension' },
          },
          [ID_TWO]: {
            manifest: { name: 'MyVidDock Clone' },
          },
          [ID_THREE]: {
            manifest: { name: 'VidDock' },
          },
        },
      },
    };
    expect(extractVidDockExtensionId(prefs)).toBe(ID_THREE);
  });

  it('returns null for malformed JSON or missing extensions.settings', () => {
    expect(extractVidDockExtensionId('{not valid json')).toBeNull();
    expect(extractVidDockExtensionId(null)).toBeNull();
    expect(extractVidDockExtensionId({})).toBeNull();
    expect(extractVidDockExtensionId({ extensions: {} })).toBeNull();
  });
});

describe('detectExtensionId', () => {
  it('detects VidDock from Preferences and Secure Preferences in macOS paths with spaces', () => {
    const fakeHome = makeTempDir();
    const arcSecurePrefs = path.join(
      fakeHome,
      'Library',
      'Application Support',
      'Arc',
      'User Data',
      'Profile 1',
      'Secure Preferences',
    );
    writeJson(arcSecurePrefs, {
      extensions: {
        settings: {
          [ID_TWO]: {
            active_permissions: { api: ['nativeMessaging'] },
            manifest: { name: 'VidDock - Video Stream & Lecture Downloader' },
          },
        },
      },
    });

    expect(detectExtensionId({ platform: 'darwin', homeDir: fakeHome })).toBe(ID_TWO);
  });

  it('detects VidDock across Linux and Windows browser layouts', () => {
    const linuxHome = makeTempDir();
    writeJson(path.join(linuxHome, '.config', 'BraveSoftware', 'Brave-Browser', 'Default', 'Preferences'), {
      extensions: {
        settings: {
          [ID_ONE]: {
            active_permissions: { api: ['storage'] },
            manifest: { name: 'VidDock - Video Stream & Lecture Downloader' },
          },
        },
      },
    });
    expect(detectExtensionId({ platform: 'linux', homeDir: linuxHome })).toBe(ID_ONE);

    const winLocal = makeTempDir();
    writeJson(path.join(winLocal, 'Microsoft', 'Edge', 'User Data', 'Profile 2', 'Secure Preferences'), {
      extensions: {
        settings: {
          [ID_THREE]: {
            manifest: { name: 'VidDock - Video Stream & Lecture Downloader' },
          },
        },
      },
    });
    expect(detectExtensionId({ platform: 'win32', localAppData: winLocal })).toBe(ID_THREE);
  });

  it('skips malformed and unreadable preference files without aborting scan', () => {
    const fakeHome = makeTempDir();
    const corruptPrefs = path.join(fakeHome, '.config', 'google-chrome', 'Default', 'Preferences');
    fs.mkdirSync(path.dirname(corruptPrefs), { recursive: true });
    fs.writeFileSync(corruptPrefs, '{corrupt json!!!', 'utf8');

    const validPrefs = path.join(fakeHome, '.config', 'google-chrome', 'Profile 1', 'Secure Preferences');
    writeJson(validPrefs, {
      extensions: {
        settings: {
          [ID_ONE]: {
            manifest: { name: 'VidDock - Video Stream & Lecture Downloader' },
          },
        },
      },
    });

    expect(detectExtensionId({ platform: 'linux', homeDir: fakeHome })).toBe(ID_ONE);
  });
});

describe('mergeAllowedOrigins and manifest helpers', () => {
  it('merges existing valid origins, deduplicates, filters invalid entries, and appends new target', () => {
    const merged = mergeAllowedOrigins(
      [
        `chrome-extension://${ID_ONE}/`,
        `chrome-extension://${ID_ONE}/`,
        'https://evil.example.com/',
        'chrome-extension://INVALID/',
        42,
      ],
      ID_TWO,
    );
    expect(merged).toEqual([`chrome-extension://${ID_ONE}/`, `chrome-extension://${ID_TWO}/`]);
  });

  it('replaces allowed_origins when replaceOrigins is true', () => {
    const replaced = mergeAllowedOrigins([`chrome-extension://${ID_ONE}/`, `chrome-extension://${ID_TWO}/`], ID_THREE, {
      replaceOrigins: true,
    });
    expect(replaced).toEqual([`chrome-extension://${ID_THREE}/`]);
  });

  it('throws when targetExtensionId is invalid', () => {
    expect(() => mergeAllowedOrigins([], 'invalid-id')).toThrow(/invalid/i);
  });

  it('reads, merges, and writes native host manifests while supporting replaceOrigins and dryRun', () => {
    const tempDir = makeTempDir();
    const manifestPath = path.join(tempDir, 'NativeMessagingHosts', 'com.viddock.host.json');
    const launcherPath = path.join(tempDir, 'viddock-host-launcher.sh');

    const dryManifest = writeNativeHostManifest(manifestPath, {
      launcherPath,
      extensionId: ID_ONE,
      dryRun: true,
    });
    expect(dryManifest.allowed_origins).toEqual([`chrome-extension://${ID_ONE}/`]);
    expect(fs.existsSync(manifestPath)).toBe(false);

    writeNativeHostManifest(manifestPath, { launcherPath, extensionId: ID_ONE });
    writeNativeHostManifest(manifestPath, { launcherPath, extensionId: ID_TWO });

    const mergedOnDisk = readExistingManifest(manifestPath);
    expect(mergedOnDisk?.allowed_origins).toEqual([`chrome-extension://${ID_ONE}/`, `chrome-extension://${ID_TWO}/`]);

    writeNativeHostManifest(manifestPath, {
      launcherPath,
      extensionId: ID_THREE,
      replaceOrigins: true,
    });
    const replacedOnDisk = readExistingManifest(manifestPath);
    expect(replacedOnDisk?.allowed_origins).toEqual([`chrome-extension://${ID_THREE}/`]);
  });

  it('builds a valid manifest structure via buildNativeHostManifest', () => {
    const manifest = buildNativeHostManifest({
      launcherPath: '/tmp/viddock-host-launcher.sh',
      extensionId: ID_ONE,
      existingManifest: { allowed_origins: [`chrome-extension://${ID_TWO}/`] },
    });
    expect(manifest).toEqual({
      name: 'com.viddock.host',
      description: 'VidDock Native Companion Host',
      path: '/tmp/viddock-host-launcher.sh',
      type: 'stdio',
      allowed_origins: [`chrome-extension://${ID_TWO}/`, `chrome-extension://${ID_ONE}/`],
    });
  });
});

describe.skipIf(process.platform === 'win32')('CLI integration: installers and macOS uninstaller', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../..');
  const installHostScript = path.join(repoRoot, 'scripts', 'install-host.mjs');
  const installMacosScript = path.join(repoRoot, 'scripts', 'install-macos.sh');
  const uninstallMacosScript = path.join(repoRoot, 'scripts', 'uninstall-macos.sh');

  it('install-host.mjs auto-detects VidDock, merges origins on reinstall, and honors --replace-origins', async () => {
    const fakeHome = makeTempDir();
    const fakeLauncher = path.join(fakeHome, 'viddock-host-launcher.sh');
    fs.writeFileSync(fakeLauncher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const profileDir =
      process.platform === 'darwin'
        ? path.join(fakeHome, 'Library', 'Application Support', 'Google', 'Chrome', 'Default')
        : path.join(fakeHome, '.config', 'google-chrome', 'Default');

    writeJson(path.join(profileDir, 'Preferences'), {
      extensions: {
        settings: {
          [ID_ONE]: {
            active_permissions: { api: ['nativeMessaging', 'downloads'] },
            manifest: { name: 'VidDock - Video Stream & Lecture Downloader' },
          },
        },
      },
    });

    const dryRes = await execFileP(process.execPath, [installHostScript, '--dry-run', '--launcher', fakeLauncher], {
      env: { ...process.env, HOME: fakeHome },
    });
    expect(dryRes.stdout).toContain(`Target Extension ID: ${ID_ONE}`);
    expect(dryRes.stdout).not.toContain('simulation Extension ID');

    await execFileP(process.execPath, [installHostScript, '--launcher', fakeLauncher, ID_ONE], {
      env: { ...process.env, HOME: fakeHome },
    });
    await execFileP(process.execPath, [installHostScript, '--launcher', fakeLauncher, ID_TWO], {
      env: { ...process.env, HOME: fakeHome },
    });

    const manifestPath =
      process.platform === 'darwin'
        ? path.join(
            fakeHome,
            'Library',
            'Application Support',
            'Google',
            'Chrome',
            'NativeMessagingHosts',
            'com.viddock.host.json',
          )
        : path.join(fakeHome, '.config', 'google-chrome', 'NativeMessagingHosts', 'com.viddock.host.json');

    const merged = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(merged.allowed_origins).toEqual([`chrome-extension://${ID_ONE}/`, `chrome-extension://${ID_TWO}/`]);

    await execFileP(process.execPath, [installHostScript, '--launcher', fakeLauncher, '--replace-origins', ID_THREE], {
      env: { ...process.env, HOME: fakeHome },
    });
    const replaced = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(replaced.allowed_origins).toEqual([`chrome-extension://${ID_THREE}/`]);
  });

  it('install-macos.sh detects from Application Support Preferences/Secure Preferences, merges origins, and honors --replace-origins', async () => {
    const fakeHome = makeTempDir();
    const fakeHostDir = path.join(fakeHome, 'src-host');
    fs.mkdirSync(fakeHostDir, { recursive: true });
    const fakeLauncher = path.join(fakeHostDir, 'viddock-host-launcher.sh');
    fs.writeFileSync(fakeLauncher, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(fakeHostDir, 'viddock-host.mjs'), '// stub\n', 'utf8');

    const securePrefs = path.join(
      fakeHome,
      'Library',
      'Application Support',
      'Google',
      'Chrome',
      'Default',
      'Secure Preferences',
    );
    writeJson(securePrefs, {
      extensions: {
        settings: {
          [ID_ONE]: {
            active_permissions: { api: ['nativeMessaging'] },
            manifest: { name: 'VidDock - Video Stream & Lecture Downloader' },
          },
        },
      },
    });

    const dryRes = await execFileP('bash', [installMacosScript, '--dry-run', '--launcher', fakeLauncher], {
      env: { ...process.env, HOME: fakeHome },
    });
    expect(dryRes.stdout).toContain(`Auto-detected installed VidDock Extension ID: ${ID_ONE}`);

    await execFileP('bash', [installMacosScript, '--launcher', fakeLauncher, ID_ONE], {
      env: { ...process.env, HOME: fakeHome },
    });
    await execFileP('bash', [installMacosScript, '--launcher', fakeLauncher, ID_TWO], {
      env: { ...process.env, HOME: fakeHome },
    });

    const manifestPath = path.join(
      fakeHome,
      'Library',
      'Application Support',
      'Google',
      'Chrome',
      'NativeMessagingHosts',
      'com.viddock.host.json',
    );
    const merged = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(merged.allowed_origins).toEqual([`chrome-extension://${ID_ONE}/`, `chrome-extension://${ID_TWO}/`]);

    await execFileP('bash', [installMacosScript, '--launcher', fakeLauncher, '--replace-origins', ID_THREE], {
      env: { ...process.env, HOME: fakeHome },
    });
    const replaced = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    expect(replaced.allowed_origins).toEqual([`chrome-extension://${ID_THREE}/`]);
  });

  it('uninstall-macos.sh removes host, bin, and empty VidDock dir while preserving ~/Downloads/VidDock', async () => {
    const fakeHome = makeTempDir();
    const appSupportVidDock = path.join(fakeHome, 'Library', 'Application Support', 'VidDock');
    const hostDir = path.join(appSupportVidDock, 'host');
    const binDir = path.join(appSupportVidDock, 'bin');
    const downloadsDir = path.join(fakeHome, 'Downloads', 'VidDock');
    const manifestPath = path.join(
      fakeHome,
      'Library',
      'Application Support',
      'Google',
      'Chrome',
      'NativeMessagingHosts',
      'com.viddock.host.json',
    );

    fs.mkdirSync(hostDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.writeFileSync(path.join(hostDir, 'viddock-host.mjs'), '// host\n');
    fs.writeFileSync(path.join(binDir, 'ffmpeg'), 'binary');
    fs.writeFileSync(path.join(downloadsDir, 'lecture.mp4'), 'video');
    writeJson(manifestPath, { name: 'com.viddock.host' });

    const dryRes = await execFileP('bash', [uninstallMacosScript, '--dry-run'], {
      env: { ...process.env, HOME: fakeHome },
    });
    expect(dryRes.stdout).toContain(`Would remove: ${hostDir}`);
    expect(dryRes.stdout).toContain(`Would remove: ${binDir}`);
    expect(dryRes.stdout).toContain(`Would remove empty directory (if empty): ${appSupportVidDock}`);
    expect(fs.existsSync(binDir)).toBe(true);

    await execFileP('bash', [uninstallMacosScript], {
      env: { ...process.env, HOME: fakeHome },
    });

    expect(fs.existsSync(manifestPath)).toBe(false);
    expect(fs.existsSync(hostDir)).toBe(false);
    expect(fs.existsSync(binDir)).toBe(false);
    expect(fs.existsSync(appSupportVidDock)).toBe(false);
    expect(fs.existsSync(path.join(downloadsDir, 'lecture.mp4'))).toBe(true);
  });

  it('uninstall-macos.sh preserves non-empty VidDock directory when unexpected user files exist', async () => {
    const fakeHome = makeTempDir();
    const appSupportVidDock = path.join(fakeHome, 'Library', 'Application Support', 'VidDock');
    const binDir = path.join(appSupportVidDock, 'bin');
    const userNote = path.join(appSupportVidDock, 'user-notes.txt');

    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'ffmpeg'), 'binary');
    fs.writeFileSync(userNote, 'keep me');

    await execFileP('bash', [uninstallMacosScript], {
      env: { ...process.env, HOME: fakeHome },
    });

    expect(fs.existsSync(binDir)).toBe(false);
    expect(fs.existsSync(userNote)).toBe(true);
  });
});
