#!/usr/bin/env node
/**
 * Cross-platform VidDock release packager (replaces the zip/shasum-dependent shell pipeline).
 *
 * Produces in `release/`:
 *  - VidDock-v<version>-chrome.zip           store build of the extension (minified, no *.map)
 *  - VidDock-v<version>-macos-installer.zip  native companion host bundle + installer scripts
 *  - VidDock-v<version>-source.zip           clean source archive built from committed HEAD (`git archive`)
 *  - SHA256SUMS.txt                          SHA-256 checksums (Node crypto; `shasum` not required)
 *
 * Flags:
 *  --verify       run typecheck + lint before packaging (CI normally runs the full gate first)
 *  --skip-source  skip the source archive (useful on machines without git)
 *  --allow-dirty  allow packaging on a dirty working tree (local-only; source archive still uses HEAD)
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
const allowDirty = args.has('--allow-dirty');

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
        'macOS / Linux installation:',
        '  1. Open a terminal in this folder.',
        '  2. Run ./scripts/install-macos.sh',
        '     (optional: pass your Chrome extension ID if installed unpacked)',
        '',
        'Windows installation:',
        '  Run install.cmd (or install.ps1) from this folder:',
        '    install.cmd --extension-id <YOUR_EXTENSION_ID>',
        '',
        'Verification:  ./scripts/verify-installation.sh (macOS) or scripts/verify-installation.ps1 (Windows)',
        'Uninstall:     ./scripts/uninstall-macos.sh (macOS) or scripts/uninstall.cmd (Windows)',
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

function packageSourceArchive() {
  step('Packaging source archive');
  const headCheck = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (headCheck.error || headCheck.status !== 0) {
    log(
      '  WARNING: git is unavailable or repository has no HEAD commit; skipping source archive (use --skip-source to silence this)',
    );
    return null;
  }

  const statusResult = spawnSync('git', ['status', '--porcelain'], {
    cwd: root,
    encoding: 'utf8',
  });
  if (statusResult.error || statusResult.status !== 0) {
    fail(
      `failed to check git working tree status: ${statusResult.error?.message || statusResult.stderr?.trim() || 'unknown error'}`,
    );
  }
  const dirty = statusResult.stdout.trim();
  if (dirty) {
    if (!allowDirty) {
      fail(
        'working tree is dirty (uncommitted or untracked files present). ' +
          'Commit, stash, or clean your local changes (run `git status` to inspect) before packaging, ' +
          'or pass `--allow-dirty` for a local-only build (the source archive will still be created strictly from HEAD).',
      );
    }
    log('  WARNING: --allow-dirty specified on a dirty working tree; archiving committed HEAD only.');
  }

  const fileName = `VidDock-${tag}-source.zip`;
  const target = path.join(releaseDir, fileName);
  const archive = spawnSync(
    'git',
    ['archive', '--format=zip', `--prefix=VidDock-${tag}/`, '--output', target, 'HEAD'],
    {
      cwd: root,
      encoding: 'utf8',
    },
  );
  if (archive.error || archive.status !== 0) {
    fail(`git archive failed: ${archive.error?.message || archive.stderr?.trim() || `exit code ${archive.status}`}`);
  }

  const size = fs.statSync(target).size;
  log(`  ${fileName}  ${size.toLocaleString('en-US')} bytes (git archive HEAD)`);
  return { fileName, size };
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
