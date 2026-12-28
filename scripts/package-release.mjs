#!/usr/bin/env node
/**
 * Cross-platform VidDock release packager (replaces the zip/shasum-dependent shell pipeline).
 *
 * Produces in `release/`:
 *  - VidDock-v<version>-chrome.zip           store build of the extension (minified, no *.map)
 *  - VidDock-v<version>-macos-installer.zip  native companion host bundle + installer scripts
 *  - VidDock-v<version>-source.zip           tracked + untracked-but-not-ignored working-tree source
 *  - SHA256SUMS.txt                          SHA-256 checksums (Node crypto; `shasum` not required)
 *
 * Flags:
 *  --verify       run typecheck + lint before packaging (CI normally runs the full gate first)
 *  --skip-source  skip the source archive (useful on machines without git)
 *
 * `scripts/build-release.sh` is a POSIX wrapper around this script. Packaging never depends on
 * `zip` or `shasum` binaries, so `npm run package` works on Windows too.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeZip } from './lib/zip.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const tag = `v${version}`;
const releaseDir = path.join(root, 'release');
const extensionDist = path.join(root, 'apps', 'extension', 'dist');
const hostDist = path.join(root, 'dist', 'host');
const args = new Set(process.argv.slice(2));
const runVerify = args.has('--verify');
const skipSource = args.has('--skip-source');

function log(message) {
  console.log(`[package] ${message}`);
}

function fail(message) {
  console.error(`\n[package] ERROR: ${message}`);
  process.exit(1);
}

function step(message) {
  console.log(`\n-> ${message}`);
}

function runNode(script, scriptArgs = []) {
  const result = spawnSync(process.execPath, [path.join(root, script), ...scriptArgs], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) fail(`failed to launch ${script}: ${result.error.message}`);
  if (result.status !== 0) fail(`${script} exited with code ${result.status}`);
}

function runNpm(scriptName) {
  const isWindows = process.platform === 'win32';
  const result = spawnSync(isWindows ? 'npm.cmd' : 'npm', ['run', scriptName], {
    cwd: root,
    stdio: 'inherit',
    shell: isWindows,
  });
  if (result.error) fail(`failed to launch "npm run ${scriptName}": ${result.error.message}`);
  if (result.status !== 0) fail(`"npm run ${scriptName}" exited with code ${result.status}`);
}

function walkFiles(baseDir) {
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) files.push(absolute);
    }
  };
  visit(baseDir);
  return files.sort((left, right) => left.localeCompare(right));
}

function zipEntries(baseDir, files, { executable = new Set() } = {}) {
  return files.map((absolute) => {
    const relative = path.relative(baseDir, absolute).split(path.sep).join('/');
    return {
      name: relative,
      data: fs.readFileSync(absolute),
      mode: executable.has(path.basename(absolute)) ? 0o100755 : 0o100644,
    };
  });
}

function dirStats(dir) {
  if (!fs.existsSync(dir)) return { total: 0, maps: 0, files: 0 };
  const files = walkFiles(dir);
  let total = 0;
  let maps = 0;
  for (const file of files) {
    const size = fs.statSync(file).size;
    total += size;
    if (file.endsWith('.map')) maps += size;
  }
  return { total, maps, files: files.length };
}

function writeArtifact(fileName, entries) {
  const target = path.join(releaseDir, fileName);
  writeZip(target, entries);
  const size = fs.statSync(target).size;
  log(`  ${fileName}  ${size.toLocaleString('en-US')} bytes, ${entries.length} entries`);
  return { fileName, size };
}

function verifyNoSourceMaps(files, label) {
  const maps = files.filter((file) => file.endsWith('.map'));
  if (maps.length > 0) {
    fail(`${label} contains source maps, which must never ship: ${maps.map((file) => path.basename(file)).join(', ')}`);
  }
}

function packageChromeExtension() {
  step('Packaging Chrome Web Store build');
  const files = walkFiles(extensionDist);
  verifyNoSourceMaps(files, 'extension dist');
  const stat = dirStats(extensionDist);
  log(`  unpacked store build: ${stat.total.toLocaleString('en-US')} bytes (${stat.files} files, 0 maps)`);

  // The store ZIP must contain only extension runtime files. Fail loudly if build output ever
  // gains editor/OS junk or repository artifacts.
  const unexpected = files.filter((file) =>
    /(^|[\\/])(\.DS_Store|Thumbs\.db|node_modules|release|\.git)([\\/]|$)/i.test(file),
  );
  if (unexpected.length > 0) {
    fail(`extension dist contains non-runtime files: ${unexpected.map((file) => path.basename(file)).join(', ')}`);
  }

  return writeArtifact(`VidDock-${tag}-chrome.zip`, zipEntries(extensionDist, files));
}

function packageCompanionInstaller() {
  step('Packaging native companion installer bundle');
  if (!fs.existsSync(path.join(hostDist, 'viddock-host.mjs'))) {
    fail('dist/host/viddock-host.mjs is missing; run "npm run build:host" first');
  }

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'viddock-installer-'));
  try {
    fs.cpSync(hostDist, path.join(staging, 'dist', 'host'), { recursive: true });
    fs.mkdirSync(path.join(staging, 'scripts'), { recursive: true });
    for (const script of [
      'install-macos.sh',
      'uninstall-macos.sh',
      'verify-installation.sh',
      'install-host.mjs',
      'uninstall-host.mjs',
      'verify-installation.mjs',
      'install.cmd',
      'install.ps1',
      'uninstall.cmd',
      'uninstall.ps1',
      'verify-installation.ps1',
    ]) {
      const source = path.join(root, 'scripts', script);
      if (!fs.existsSync(source)) fail(`missing installer script: scripts/${script}`);
      fs.copyFileSync(source, path.join(staging, 'scripts', script));
    }
    fs.copyFileSync(path.join(root, 'LICENSE'), path.join(staging, 'LICENSE'));
    fs.writeFileSync(
      path.join(staging, 'README.txt'),
      [
        `VidDock Native Companion Host (${tag})`,
        '================================================',
        '',
        'This bundle contains the local native messaging companion host for VidDock.',
        'The companion enables lossless FFmpeg stream remuxing, HLS/DASH downloads,',
        'and Mediasite multi-track lecture assembly.',
        '',
        'macOS installation:',
        '  1. Open a terminal in this folder.',
        '  2. Run ./scripts/install-macos.sh',
        '     (or: node scripts/install-host.mjs --extension-id <YOUR_EXTENSION_ID>)',
        '',
        'Linux installation:',
        '  1. Open a terminal in this folder.',
        '  2. Run node scripts/install-host.mjs --extension-id <YOUR_EXTENSION_ID>',
        '     (add --all-browsers to register for Chromium, Brave, and Edge as well)',
        '',
        'Windows installation:',
        '  Run scripts\\install.cmd (or scripts\\install.ps1) from this folder:',
        '    scripts\\install.cmd --extension-id <YOUR_EXTENSION_ID>',
        '    (or: node scripts/install-host.mjs --extension-id <YOUR_EXTENSION_ID>)',
        '',
        'Verification:',
        '  macOS:   ./scripts/verify-installation.sh  (or: node scripts/verify-installation.mjs)',
        '  Linux:   node scripts/verify-installation.mjs  (or: ./scripts/verify-installation.sh)',
        '  Windows: node scripts/verify-installation.mjs  (or: scripts\\verify-installation.ps1)',
        '',
        'Uninstall:',
        '  macOS:   ./scripts/uninstall-macos.sh  (or: node scripts/uninstall-host.mjs)',
        '  Linux:   node scripts/uninstall-host.mjs',
        '  Windows: scripts\\uninstall.cmd  (or: node scripts/uninstall-host.mjs)',
        '',
      ].join('\n'),
    );

    const files = walkFiles(staging);
    const executable = new Set([
      'install-macos.sh',
      'uninstall-macos.sh',
      'verify-installation.sh',
      'install-host.mjs',
      'uninstall-host.mjs',
      'verify-installation.mjs',
    ]);
    for (const file of files) {
      // The launcher generated by build-host.mjs is the runtime entry point for Chrome.
      if (file.endsWith('viddock-host-launcher.sh')) executable.add(path.basename(file));
    }
    const entries = zipEntries(staging, files, { executable });
    return writeArtifact(`VidDock-${tag}-macos-installer.zip`, entries);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function listGitSourceFiles() {
  const result = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout.split('\0').filter(Boolean);
}

function packageSourceArchive() {
  step('Packaging source archive');
  const listed = listGitSourceFiles();
  if (!listed) {
    log('  WARNING: git is unavailable; skipping source archive (use --skip-source to silence this)');
    return null;
  }

  const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  if (dirty) {
    log('  WARNING: working tree is dirty; the source archive captures the current working-tree files.');
    log('           Release source archives are only reproducible from a clean, tagged commit.');
  }

  const included = listed.filter((relative) => {
    const normalised = relative.split(path.sep).join('/');
    if (/^(node_modules|release|dist|coverage|\.tmp|\.git)\//.test(normalised)) return false;
    if (/(^|\/)\.DS_Store$/i.test(normalised)) return false;
    if (normalised.endsWith('.map')) return false;
    return true;
  });

  const entries = [];
  for (const relative of included) {
    const absolute = path.join(root, relative);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) continue;
    const name = `VidDock-${tag}/${relative.split(path.sep).join('/')}`;
    const mode = path.basename(relative).endsWith('.sh') ? 0o100755 : 0o100644;
    entries.push({ name, data: fs.readFileSync(absolute), mode });
  }
  return writeArtifact(`VidDock-${tag}-source.zip`, entries);
}

function writeChecksums(artifacts) {
  step('Generating SHA256SUMS.txt');
  const lines = artifacts.filter(Boolean).map(({ fileName }) => {
    const digest = crypto
      .createHash('sha256')
      .update(fs.readFileSync(path.join(releaseDir, fileName)))
      .digest('hex');
    return `${digest}  ${fileName}`;
  });
  const checksumPath = path.join(releaseDir, 'SHA256SUMS.txt');
  fs.writeFileSync(checksumPath, `${lines.join('\n')}\n`);
  log(`  ${checksumPath.replace(`${root}${path.sep}`, '')}`);
  for (const line of lines) console.log(`  ${line}`);
}

function main() {
  log(`VidDock release ${tag}`);
  const before = dirStats(extensionDist);
  if (before.files > 0) {
    log(
      `existing extension dist (before production build): ${before.total.toLocaleString('en-US')} bytes, ` +
        `${before.maps.toLocaleString('en-US')} bytes of source maps`,
    );
  }

  if (runVerify) {
    step('Running fast quality gates (--verify)');
    runNpm('typecheck');
    runNpm('lint');
  }

  step('Building production extension + native host');
  runNode('scripts/build-extension.mjs', ['--minify']);
  runNode('scripts/build-host.mjs');

  step('Verifying version single-source and production output');
  const distManifest = JSON.parse(fs.readFileSync(path.join(extensionDist, 'manifest.json'), 'utf8'));
  if (distManifest.version !== version) {
    fail(`dist manifest version ${distManifest.version} != package.json version ${version}`);
  }
  const hostBundle = fs.readFileSync(path.join(hostDist, 'viddock-host.mjs'), 'utf8');
  if (!hostBundle.includes(`HOST_VERSION = "${version}"`)) {
    fail(`native host bundle does not report HOST_VERSION = "${version}"`);
  }
  log(`  package.json = dist manifest = host build = ${version}`);

  fs.rmSync(releaseDir, { recursive: true, force: true });
  fs.mkdirSync(releaseDir, { recursive: true });

  const artifacts = [packageChromeExtension(), packageCompanionInstaller()];
  if (!skipSource) artifacts.push(packageSourceArchive());
  writeChecksums(artifacts);

  const after = dirStats(extensionDist);
  console.log('\n----------------------------------------');
  log(`production extension dist: ${after.total.toLocaleString('en-US')} bytes (${after.files} files, 0 maps)`);
  log(`release artifacts in ${path.relative(root, releaseDir)}/`);
  console.log('----------------------------------------');
  log(`VidDock ${tag} packaging complete.`);
}

main();
