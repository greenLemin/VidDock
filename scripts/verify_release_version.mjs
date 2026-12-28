#!/usr/bin/env node
/**
 * Release version, packaging, and documentation parity check.
 *
 * Proves that versions, archive names, runtime prerequisites, bundled README paths,
 * and Chrome Web Store permission justifications stay aligned with the codebase:
 *   - root package.json == workspace package.json files == source & built manifest.json
 *   - packages/native-host/src/server.ts HOST_VERSION == built native host `hello` reply
 *   - minimum_chrome_version & Node.js runtime/build minimums documented in README & INSTALLATION
 *   - cross-platform companion archive name across packager, CI, release workflow, and docs
 *   - bundled README.txt script paths for macOS, Windows, and Linux
 *   - CHROMEWEBSTORE.md Permissions Justification table == apps/extension/manifest.json
 *
 * Run after `npm run build` (or `npm run package`):
 *   npm run verify:version
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const pkgVersion = rootPkg.version;
const sourceManifestPath = path.join(root, 'apps', 'extension', 'manifest.json');
const distManifestPath = path.join(root, 'apps', 'extension', 'dist', 'manifest.json');
const hostBundle = path.join(root, 'dist', 'host', 'viddock-host.mjs');

function fail(message) {
  console.error(`✗ [FAIL] ${message}`);
  process.exitCode = 1;
}

function pass(message) {
  console.log(`✓ [PASS] ${message}`);
}

function readText(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8').replace(/\r\n/g, '\n');
}

function readJson(relativePath) {
  return JSON.parse(readText(relativePath));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compareSets(label, expected, actual) {
  const missing = [...expected].filter((item) => !actual.has(item));
  const extra = [...actual].filter((item) => !expected.has(item));
  if (missing.length > 0 || extra.length > 0) {
    const parts = [];
    if (missing.length > 0) parts.push(`missing [${missing.join(', ')}]`);
    if (extra.length > 0) parts.push(`extra [${extra.join(', ')}]`);
    fail(`${label} mismatch: ${parts.join('; ')}`);
  } else {
    pass(`${label} match (${expected.size} entries)`);
  }
}

function readHostVersion() {
  return new Promise((resolve) => {
    if (!fs.existsSync(hostBundle)) {
      resolve(null);
      return;
    }
    const child = spawn(process.execPath, [hostBundle], { stdio: ['pipe', 'pipe', 'inherit'] });
    const payload = Buffer.from(JSON.stringify({ id: 'version-check', type: 'hello' }));
    const header = Buffer.alloc(4);
    if (os.endianness() === 'LE') header.writeUInt32LE(payload.length, 0);
    else header.writeUInt32BE(payload.length, 0);

    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 5000);

    child.stdout.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = os.endianness() === 'LE' ? buffer.readUInt32LE(0) : buffer.readUInt32BE(0);
      if (buffer.length < 4 + length) return;
      try {
        const reply = JSON.parse(buffer.subarray(4, 4 + length).toString('utf8'));
        finish(reply?.data?.version ?? null);
      } catch {
        finish(null);
      }
    });
    child.on('error', () => finish(null));
    child.stdin.write(header);
    child.stdin.write(payload);
  });
}

function checkWorkspaceAndSourceVersions(sourceManifest) {
  const workspacePackages = [
    'apps/extension/package.json',
    'packages/native-host/package.json',
    'packages/shared/package.json',
  ];
  for (const relPath of workspacePackages) {
    const wsVersion = readJson(relPath).version;
    if (wsVersion !== pkgVersion) {
      fail(`${relPath} version ${wsVersion} does not match root package.json ${pkgVersion}`);
    } else {
      pass(`${relPath} version == ${pkgVersion}`);
    }
  }

  if (sourceManifest.version !== pkgVersion) {
    fail(
      `apps/extension/manifest.json version ${sourceManifest.version} does not match root package.json ${pkgVersion}`,
    );
  } else {
    pass(`apps/extension/manifest.json version == ${pkgVersion}`);
  }

  const serverSource = readText('packages/native-host/src/server.ts');
  const hostVersionMatch = serverSource.match(/export const HOST_VERSION = '([^']+)';/);
  const sourceHostVersion = hostVersionMatch ? hostVersionMatch[1] : null;
  if (sourceHostVersion !== pkgVersion) {
    fail(`packages/native-host/src/server.ts HOST_VERSION is ${sourceHostVersion}, expected ${pkgVersion}`);
  } else {
    pass(`packages/native-host/src/server.ts HOST_VERSION == ${pkgVersion}`);
  }
}

function checkRuntimeRequirements(sourceManifest) {
  const minChrome = sourceManifest.minimum_chrome_version;
  if (!minChrome) {
    fail('apps/extension/manifest.json is missing minimum_chrome_version');
  } else {
    const chromeRe = new RegExp(
      `(?:Chrome[^.\\n]*\\b${escapeRegExp(minChrome)}\\b|minimum_chrome_version[^\\n]*${escapeRegExp(minChrome)})`,
      'i',
    );
    for (const docPath of ['README.md', 'docs/INSTALLATION.md']) {
      const content = readText(docPath);
      if (!chromeRe.test(content)) {
        fail(`${docPath} does not document minimum_chrome_version ${minChrome}`);
      } else {
        pass(`${docPath} documents minimum Chrome version ${minChrome}`);
      }
    }
  }

  const mainSource = readText('packages/native-host/src/main.ts');
  const runtimeNodeMatch = mainSource.match(/Node\.js\s*>=\s*(\d+\.\d+\.\d+)/);
  const runtimeNodeMin = runtimeNodeMatch ? runtimeNodeMatch[1] : null;
  const engineNodeMatch = String(rootPkg.engines?.node ?? '').match(/(\d+\.\d+\.\d+)/);
  const buildNodeMin = engineNodeMatch ? engineNodeMatch[1] : null;

  if (!runtimeNodeMin) {
    fail('Could not determine runtime Node.js minimum version from packages/native-host/src/main.ts');
  }
  if (!buildNodeMin) {
    fail('Could not determine build Node.js minimum version from root package.json engines.node');
  }

  for (const docPath of ['README.md', 'docs/INSTALLATION.md']) {
    const content = readText(docPath);
    if (runtimeNodeMin && !content.includes(runtimeNodeMin)) {
      fail(`${docPath} does not document runtime Node.js >= ${runtimeNodeMin}`);
    } else if (runtimeNodeMin && /Node\.js\s*>=\s*20\.0\.0/.test(content)) {
      fail(`${docPath} still references stale Node.js >= 20.0.0 instead of ${runtimeNodeMin}`);
    } else if (runtimeNodeMin) {
      pass(`${docPath} documents runtime Node.js >= ${runtimeNodeMin}`);
    }

    if (buildNodeMin && !content.includes(buildNodeMin)) {
      fail(`${docPath} does not document source build Node.js >= ${buildNodeMin}`);
    } else if (buildNodeMin) {
      pass(`${docPath} documents source build Node.js >= ${buildNodeMin}`);
    }
  }
}

function checkArchiveAndBundledReadmeParity() {
  const expectedCompanionArchive = `VidDock-v${pkgVersion}-companion-installer.zip`;
  const expectedChromeArchive = `VidDock-v${pkgVersion}-chrome.zip`;

  const noLegacyArchiveFiles = [
    'scripts/package-release.mjs',
    '.github/workflows/ci.yml',
    '.github/workflows/release.yml',
    'README.md',
    'docs/INSTALLATION.md',
    'docs/TROUBLESHOOTING.md',
    'CHROMEWEBSTORE.md',
  ];

  for (const relPath of noLegacyArchiveFiles) {
    const content = readText(relPath);
    if (content.includes('-macos-installer.zip')) {
      fail(`${relPath} still references legacy -macos-installer.zip archive name`);
    }
  }
  pass('no packaging, workflow, or user docs reference -macos-installer.zip');

  const packagerSource = readText('scripts/package-release.mjs');
  if (!packagerSource.includes('VidDock-${tag}-companion-installer.zip')) {
    fail('scripts/package-release.mjs does not output VidDock-${tag}-companion-installer.zip');
  } else {
    pass('scripts/package-release.mjs outputs VidDock-${tag}-companion-installer.zip');
  }

  const ciSource = readText('.github/workflows/ci.yml');
  if (!ciSource.includes('VidDock-${TAG}-companion-installer.zip')) {
    fail('.github/workflows/ci.yml does not check VidDock-${TAG}-companion-installer.zip');
  } else {
    pass('.github/workflows/ci.yml checks VidDock-${TAG}-companion-installer.zip');
  }

  const releaseSource = readText('.github/workflows/release.yml');
  if (!releaseSource.includes('VidDock-${{ steps.version.outputs.pkg_tag }}-companion-installer.zip')) {
    fail(
      '.github/workflows/release.yml does not publish VidDock-${{ steps.version.outputs.pkg_tag }}-companion-installer.zip',
    );
  } else {
    pass(
      '.github/workflows/release.yml publishes VidDock-${{ steps.version.outputs.pkg_tag }}-companion-installer.zip',
    );
  }

  for (const docPath of ['README.md', 'docs/INSTALLATION.md']) {
    const content = readText(docPath);
    if (!content.includes(expectedChromeArchive)) {
      fail(`${docPath} does not reference ${expectedChromeArchive}`);
    }
    if (!content.includes(expectedCompanionArchive)) {
      fail(`${docPath} does not reference ${expectedCompanionArchive}`);
    }
    if (content.includes(expectedChromeArchive) && content.includes(expectedCompanionArchive)) {
      pass(`${docPath} references ${expectedChromeArchive} and ${expectedCompanionArchive}`);
    }
  }

  // Verify bundled README.txt template in scripts/package-release.mjs
  const readmeBlockMatch = packagerSource.match(/path\.join\(staging,\s*'README\.txt'\)[\s\S]*?\.join\('\\n'\)/);
  if (!readmeBlockMatch) {
    fail('Could not locate bundled README.txt template in scripts/package-release.mjs');
  } else {
    const readmeBlock = readmeBlockMatch[0];
    const hasWindowsScriptsCmd = readmeBlock.includes('scripts\\\\install.cmd');
    const hasLinuxNodeInstaller = readmeBlock.includes('node scripts/install-host.mjs');
    const hasCombinedMacLinux = readmeBlock.includes('macOS / Linux installation:');
    const hasBareWindowsCmd = /Run install\.cmd|^\s*' {4}install\.cmd/m.test(readmeBlock);

    if (!hasWindowsScriptsCmd || hasBareWindowsCmd) {
      fail('Bundled README.txt in scripts/package-release.mjs must reference scripts\\install.cmd for Windows');
    } else {
      pass('Bundled README.txt references scripts\\install.cmd for Windows');
    }

    if (!hasLinuxNodeInstaller || hasCombinedMacLinux) {
      fail('Bundled README.txt in scripts/package-release.mjs must reference node scripts/install-host.mjs for Linux');
    } else {
      pass('Bundled README.txt references node scripts/install-host.mjs for Linux');
    }
  }
}

function checkChromeWebStorePermissions(sourceManifest) {
  const cwsContent = readText('CHROMEWEBSTORE.md');
  const sectionMatch = cwsContent.match(/## Permissions Justification([\s\S]*?)(?:\n## |\s*$)/);
  if (!sectionMatch) {
    fail('Could not find "## Permissions Justification" section in CHROMEWEBSTORE.md');
    return;
  }

  const documentedPermissions = new Set();
  const documentedHostPermissions = new Set();
  const documentedManifestFeatures = new Set();

  for (const line of sectionMatch[1].split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = trimmed
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length < 3) continue;
    const [permCell, typeCell] = cells;
    if (permCell === 'Permission' || /^-+$/.test(permCell)) continue;

    const tokenMatch = permCell.match(/`([^`]+)`/);
    if (!tokenMatch) continue;
    const token = tokenMatch[1];

    if (typeCell === 'permissions') {
      documentedPermissions.add(token);
    } else if (typeCell === 'host_permissions') {
      documentedHostPermissions.add(token);
    } else if (typeCell === 'manifest') {
      documentedManifestFeatures.add(token);
    } else {
      fail(`CHROMEWEBSTORE.md has unexpected permission type "${typeCell}" for "${token}"`);
    }
  }

  const expectedPermissions = new Set(sourceManifest.permissions ?? []);
  const expectedHostPermissions = new Set(sourceManifest.host_permissions ?? []);
  const expectedManifestFeatures = new Set();
  if (Array.isArray(sourceManifest.content_scripts) && sourceManifest.content_scripts.length > 0) {
    expectedManifestFeatures.add('content_scripts');
  }
  if (Array.isArray(sourceManifest.web_accessible_resources) && sourceManifest.web_accessible_resources.length > 0) {
    expectedManifestFeatures.add('web_accessible_resources');
  }

  compareSets('CHROMEWEBSTORE.md permissions', expectedPermissions, documentedPermissions);
  compareSets('CHROMEWEBSTORE.md host_permissions', expectedHostPermissions, documentedHostPermissions);
  compareSets('CHROMEWEBSTORE.md manifest features', expectedManifestFeatures, documentedManifestFeatures);
}

async function main() {
  console.log('Release version, packaging & documentation parity check');
  console.log(`  package.json: ${pkgVersion}`);

  const sourceManifest = JSON.parse(fs.readFileSync(sourceManifestPath, 'utf8'));
  const manifestVersion = fs.existsSync(distManifestPath)
    ? JSON.parse(fs.readFileSync(distManifestPath, 'utf8')).version
    : null;
  console.log(`  built manifest: ${manifestVersion ?? '(missing)'}`);

  const hostVersion = await readHostVersion();
  console.log(`  native host hello: ${hostVersion ?? '(no reply)'}`);

  if (manifestVersion !== pkgVersion) {
    fail(`built manifest version ${manifestVersion} does not match package.json ${pkgVersion}`);
  } else {
    pass(`dist manifest version == package.json version (${pkgVersion})`);
  }
  if (hostVersion !== pkgVersion) {
    fail(`native host reports ${hostVersion}, expected package.json ${pkgVersion}`);
  } else {
    pass(`native host reported version == package.json version (${pkgVersion})`);
  }

  checkWorkspaceAndSourceVersions(sourceManifest);
  checkRuntimeRequirements(sourceManifest);
  checkArchiveAndBundledReadmeParity();
  checkChromeWebStorePermissions(sourceManifest);
}

main().catch((error) => fail(error?.stack ?? String(error)));
