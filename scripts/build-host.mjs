import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist', 'host');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

/**
 * Single-source the host version: package.json is authoritative. The native host source keeps a
 * `HOST_VERSION` literal so it can be built standalone, but release builds rewrite it at bundle
 * time (esbuild plugin) instead of maintaining a second version number by hand.
 */
const HOST_VERSION_PATTERN = /(export const HOST_VERSION = ')[^']*(';)/;
const versionPlugin = {
  name: 'viddock-version',
  setup(buildApi) {
    buildApi.onLoad({ filter: /[\\/]packages[\\/]native-host[\\/]src[\\/]server\.ts$/ }, async (args) => {
      const source = await fs.promises.readFile(args.path, 'utf8');
      if (!HOST_VERSION_PATTERN.test(source)) {
        throw new Error(`Could not find the HOST_VERSION literal in ${path.relative(root, args.path)}`);
      }
      return { contents: source.replace(HOST_VERSION_PATTERN, `$1${pkg.version}$2`), loader: 'ts' };
    });
  },
};

// Clean and recreate output directory
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// 1. Bundle native host binary
const hostMjs = path.join(outDir, 'viddock-host.mjs');
await build({
  entryPoints: [path.join(root, 'packages/native-host/src/main.ts')],
  outfile: hostMjs,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  legalComments: 'none',
  sourcemap: false,
  minify: false,
  logLevel: 'info',
  plugins: [versionPlugin],
});
fs.chmodSync(hostMjs, 0o755);

const builtHost = fs.readFileSync(hostMjs, 'utf8');
if (!builtHost.includes(`HOST_VERSION = "${pkg.version}"`)) {
  throw new Error(`Built host bundle does not report HOST_VERSION = "${pkg.version}"`);
}

// 2. Write package.json for module resolution
fs.writeFileSync(
  path.join(outDir, 'package.json'),
  JSON.stringify({ type: 'module', name: 'viddock-host', version: pkg.version }, null, 2) + '\n',
);

// 3. Generate viddock-host-launcher.sh
const launcherPath = path.join(outDir, 'viddock-host-launcher.sh');
const launcherScript = `#!/bin/bash
# VidDock Native Host Launcher for macOS
# Ensures Node.js and FFmpeg are discoverable when Chrome launches the host from GUI context.
# NEVER write anything to stdout in this script. stdout is reserved for native messaging protocol frames.
set -e

# Resolve directory of this script (handling symlinks)
SOURCE="\${BASH_SOURCE[0]}"
while [ -h "$SOURCE" ]; do
  DIR="$( cd -P "$( dirname "$SOURCE" )" >/dev/null 2>&1 && pwd )"
  SOURCE="$(readlink "$SOURCE")"
  [[ $SOURCE != /* ]] && SOURCE="$DIR/$SOURCE"
done
DIR="$( cd -P "$( dirname "$SOURCE" )" >/dev/null 2>&1 && pwd )"

# Candidate search paths for Node.js, ffmpeg, and ffprobe
EXTRA_PATHS=(
  "/opt/homebrew/bin"
  "/opt/homebrew/sbin"
  "/usr/local/bin"
  "/usr/local/sbin"
  "$HOME/.local/bin"
  "$HOME/.volta/bin"
  "$HOME/.asdf/shims"
  "$HOME/.fnm/current/bin"
)

ORIG_PATH="$PATH"

# Detect highest installed NVM Node version
if [ -d "$HOME/.nvm/versions/node" ]; then
  LATEST_NVM_NODE="$(ls -d "$HOME/.nvm/versions/node"/v* 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$LATEST_NVM_NODE" ] && [ -d "$LATEST_NVM_NODE/bin" ]; then
    EXTRA_PATHS+=("$LATEST_NVM_NODE/bin")
  fi
fi

# Prepend candidate directories to PATH
for p in "\${EXTRA_PATHS[@]}"; do
  if [ -d "$p" ]; then
    PATH="$p:$PATH"
  fi
done
export PATH

# Validate that a candidate Node.js binary is executable and >= 20.3.0 (bash 3.2 compatible)
is_supported_node() {
  local bin="$1"
  local ver major minor
  if [ -z "$bin" ] || [ ! -x "$bin" ] || [ -d "$bin" ]; then
    return 1
  fi
  ver="$("$bin" -v 2>/dev/null || true)"
  case "$ver" in
    v[0-9]*.[0-9]*)
      ver="\${ver#v}"
      major="\${ver%%.*}"
      ver="\${ver#*.}"
      minor="\${ver%%.*}"
      major="\${major%%[!0-9]*}"
      minor="\${minor%%[!0-9]*}"
      if [ -n "$major" ] && [ -n "$minor" ]; then
        if [ "$major" -gt 20 ] || { [ "$major" -eq 20 ] && [ "$minor" -ge 3 ]; }; then
          return 0
        fi
      fi
      ;;
  esac
  return 1
}

# Resolve Node.js binary (>= 20.3.0) in priority order:
# 1. host.json, 2. VIDDOCK_NODE, 3. every PATH entry, 4. NVM/Homebrew/Volta/asdf/fnm/system fallbacks
NODE_BIN=""
CONFIG_NODE=""
if [ -f "$DIR/host.json" ]; then
  CONFIG_NODE="$(sed -n 's/.*"node"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$DIR/host.json" | head -n 1 || true)"
fi
if [ -n "$CONFIG_NODE" ] && is_supported_node "$CONFIG_NODE"; then
  NODE_BIN="$CONFIG_NODE"
fi

if [ -z "$NODE_BIN" ] && [ -n "\${VIDDOCK_NODE:-}" ] && is_supported_node "$VIDDOCK_NODE"; then
  NODE_BIN="$VIDDOCK_NODE"
fi

if [ -z "$NODE_BIN" ] && [ -n "$ORIG_PATH" ]; then
  OLD_IFS="$IFS"
  IFS=':'
  set -f
  for dir in $ORIG_PATH; do
    set +f
    IFS="$OLD_IFS"
    if [ -n "$dir" ] && is_supported_node "$dir/node"; then
      NODE_BIN="$dir/node"
      break
    fi
    IFS=':'
    set -f
  done
  set +f
  IFS="$OLD_IFS"
fi

if [ -z "$NODE_BIN" ] && [ -d "$HOME/.nvm/versions/node" ]; then
  NVM_DIRS="$(ls -d "$HOME/.nvm/versions/node"/v* 2>/dev/null | sort -V -r 2>/dev/null || ls -d "$HOME/.nvm/versions/node"/v* 2>/dev/null | sort -r || true)"
  if [ -n "$NVM_DIRS" ]; then
    while IFS= read -r nvm_dir; do
      if [ -n "$nvm_dir" ] && is_supported_node "$nvm_dir/bin/node"; then
        NODE_BIN="$nvm_dir/bin/node"
        break
      fi
    done <<EOF
$NVM_DIRS
EOF
  fi
fi

if [ -z "$NODE_BIN" ]; then
  for candidate in \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "$HOME/.volta/bin/node" \
    "$HOME/.asdf/shims/node" \
    "$HOME/.fnm/current/bin/node" \
    "$HOME/.local/bin/node" \
    "/usr/bin/node"; do
    if is_supported_node "$candidate"; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ]; then
  echo "[viddock-host-launcher] Fatal error: Node.js (>= 20.3.0) runtime not found in PATH or standard locations." >&2
  echo "[viddock-host-launcher] Please install Node.js (>= 20.3.0) or set VIDDOCK_NODE environment variable." >&2
  exit 1
fi

HOST_SCRIPT="$DIR/viddock-host.mjs"
export VIDDOCK_HOST_CONFIG="$DIR/host.json"
if [ ! -f "$HOST_SCRIPT" ]; then
  echo "[viddock-host-launcher] Fatal error: Host script not found at $HOST_SCRIPT" >&2
  exit 1
fi

# Execute Node replacing shell process. Pass all arguments from Chrome.
exec "$NODE_BIN" "$HOST_SCRIPT" "$@"
`;

fs.writeFileSync(launcherPath, launcherScript, { mode: 0o755 });

// 3b. Generate viddock-host-launcher.cmd for Windows
const launcherCmdPath = path.join(outDir, 'viddock-host-launcher.cmd');
const launcherCmdScript = `@echo off
rem VidDock Native Companion Host Launcher for Windows
rem NEVER write anything to stdout in this script. stdout is reserved for native messaging protocol frames.
setlocal enabledelayedexpansion

set "DIR=%~dp0"
set "HOST_SCRIPT=%DIR%viddock-host.mjs"
set "VIDDOCK_HOST_CONFIG=%DIR%host.json"

if not exist "%HOST_SCRIPT%" (
  echo [viddock-host-launcher] Fatal error: Host script not found at %HOST_SCRIPT% >&2
  exit /b 1
)

rem Prepend candidate directories to PATH
if defined LOCALAPPDATA (
  if exist "%LOCALAPPDATA%\\VidDock\\bin" set "PATH=%LOCALAPPDATA%\\VidDock\\bin;!PATH!"
)
if defined ProgramFiles (
  if exist "%ProgramFiles%\\ffmpeg\\bin" set "PATH=%ProgramFiles%\\ffmpeg\\bin;!PATH!"
  if exist "%ProgramFiles%\\VidDock\\bin" set "PATH=%ProgramFiles%\\VidDock\\bin;!PATH!"
)
if defined ProgramFiles(x86) (
  if exist "%ProgramFiles(x86)%\\ffmpeg\\bin" set "PATH=%ProgramFiles(x86)%\\ffmpeg\\bin;!PATH!"
)

rem Resolve Node.js binary
set "NODE_BIN="
if exist "%DIR%host.json" (
  for /f "tokens=2 delims=:" %%I in ('findstr /c:"node" "%DIR%host.json"') do set "NODE_BIN=%%~I"
  set "NODE_BIN=!NODE_BIN:,=!"
  set "NODE_BIN=!NODE_BIN:"=!"
)
if defined VIDDOCK_NODE (
  if not defined NODE_BIN if exist "%VIDDOCK_NODE%" set "NODE_BIN=%VIDDOCK_NODE%"
)

if not defined NODE_BIN (
  where node >nul 2>&1
  if !errorlevel! equ 0 (
    for /f "delims=" %%I in ('where node 2^>nul') do (
      if not defined NODE_BIN set "NODE_BIN=%%I"
    )
  )
)

if not defined NODE_BIN (
  if defined ProgramFiles if exist "%ProgramFiles%\\nodejs\\node.exe" set "NODE_BIN=%ProgramFiles%\\nodejs\\node.exe"
)
if not defined NODE_BIN (
  if defined LOCALAPPDATA if exist "%LOCALAPPDATA%\\Programs\\node\\node.exe" set "NODE_BIN=%LOCALAPPDATA%\\Programs\\node\\node.exe"
)

if not defined NODE_BIN (
  echo [viddock-host-launcher] Fatal error: Node.js ^>= 20.3.0 runtime not found in PATH or standard locations. >&2
  echo [viddock-host-launcher] Please install Node.js ^>= 20.3.0 or set VIDDOCK_NODE environment variable. >&2
  exit /b 1
)

"%NODE_BIN%" "%HOST_SCRIPT%" %*
`;
fs.writeFileSync(launcherCmdPath, launcherCmdScript);

// 4. Generate manifest template com.viddock.host.json
const manifestTemplate = {
  name: 'com.viddock.host',
  description: 'VidDock Native Companion Host',
  path: '__HOST_PATH__',
  type: 'stdio',
  allowed_origins: ['chrome-extension://__EXTENSION_ID__/'],
};
const manifestPath = path.join(outDir, 'com.viddock.host.json');
fs.writeFileSync(manifestPath, JSON.stringify(manifestTemplate, null, 2) + '\n', { mode: 0o644 });

console.log('native host built ->', path.relative(root, outDir));
console.log('  - viddock-host.mjs (binary)');
console.log('  - viddock-host-launcher.sh (executable launcher)');
console.log('  - viddock-host-launcher.cmd (Windows batch launcher)');
console.log('  - com.viddock.host.json (manifest template)');
