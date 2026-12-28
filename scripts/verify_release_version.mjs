#!/usr/bin/env node
/**
 * Release version single-source check.
 *
 * Proves that the version reported by every workspace manifest and build artifact
 * comes from `package.json`:
 *   package.json  ==  workspace package.json files  ==  apps/extension/dist/manifest.json  ==  native host `hello` reply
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
const manifestPath = path.join(root, 'apps', 'extension', 'dist', 'manifest.json');
const hostBundle = path.join(root, 'dist', 'host', 'viddock-host.mjs');

function fail(message) {
  console.error(`✗ [FAIL] ${message}`);
  process.exitCode = 1;
}

function pass(message) {
  console.log(`✓ [PASS] ${message}`);
}

export function resolveWorkspaceManifestPaths(repoRoot, workspacesConfig) {
  const patterns = Array.isArray(workspacesConfig)
    ? workspacesConfig
    : Array.isArray(workspacesConfig?.packages)
      ? workspacesConfig.packages
      : [];

  const found = new Set();

  for (const rawPattern of patterns) {
    if (typeof rawPattern !== 'string') continue;
    const pattern = rawPattern.trim().replace(/\/+$/, '');
    if (!pattern || pattern.startsWith('!')) continue;

    if (pattern.endsWith('/*')) {
      const parentDir = path.join(repoRoot, pattern.slice(0, -2));
      if (!fs.existsSync(parentDir) || !fs.statSync(parentDir).isDirectory()) continue;
      const entries = fs.readdirSync(parentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const candidate = path.join(parentDir, entry.name, 'package.json');
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          found.add(candidate);
        }
      }
    } else {
      const candidate = path.join(repoRoot, pattern, 'package.json');
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        found.add(candidate);
      }
    }
  }

  return Array.from(found).sort((a, b) => a.localeCompare(b));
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

export function checkWorkspaceVersions(repoRoot, expectedVersion, workspacesConfig) {
  const workspaceManifests = resolveWorkspaceManifestPaths(repoRoot, workspacesConfig);
  const declaredPatterns = Array.isArray(workspacesConfig)
    ? workspacesConfig
    : Array.isArray(workspacesConfig?.packages)
      ? workspacesConfig.packages
      : [];

  if (declaredPatterns.length > 0 && workspaceManifests.length === 0) {
    return {
      ok: false,
      results: [],
      error: 'workspaces declared in package.json resolved to 0 workspace manifests',
    };
  }

  const results = workspaceManifests.map((wsManifestPath) => {
    const relativePath = path.relative(repoRoot, wsManifestPath).split(path.sep).join('/');
    const wsPkg = JSON.parse(fs.readFileSync(wsManifestPath, 'utf8'));
    const version = wsPkg.version ?? null;
    return {
      path: relativePath,
      version,
      matches: version === expectedVersion,
    };
  });

  return {
    ok: results.every((r) => r.matches),
    results,
    error: null,
  };
}

async function main() {
  console.log('Release version consistency check');
  console.log(`  package.json: ${pkgVersion}`);

  const workspaceCheck = checkWorkspaceVersions(root, pkgVersion, rootPkg.workspaces);
  for (const ws of workspaceCheck.results) {
    console.log(`  workspace ${ws.path}: ${ws.version ?? '(missing)'}`);
  }

  const manifestVersion = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')).version
    : null;
  console.log(`  built manifest: ${manifestVersion ?? '(missing)'}`);

  const hostVersion = await readHostVersion();
  console.log(`  native host hello: ${hostVersion ?? '(no reply)'}`);

  if (workspaceCheck.error) {
    fail(workspaceCheck.error);
  } else {
    for (const ws of workspaceCheck.results) {
      if (!ws.matches) {
        fail(
          `workspace manifest ${ws.path} version ${ws.version ?? '(missing)'} does not match package.json ${pkgVersion}`,
        );
      } else {
        pass(`workspace manifest ${ws.path} version == package.json version (${pkgVersion})`);
      }
    }
  }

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
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((error) => fail(error?.stack ?? String(error)));
}
