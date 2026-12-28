#!/usr/bin/env bash
# VidDock Release Packaging Script (POSIX wrapper)
#
# The real implementation is `scripts/package-release.mjs`, which is cross-platform and does not
# require `zip` or `shasum` binaries. This wrapper is kept for POSIX users and CI scripts that
# invoke the historical entry point directly.
#
# Usage:  npm run package  (or)  bash scripts/build-release.sh [--verify] [--skip-source] [--allow-dirty]

set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"

exec node "$SCRIPT_DIR/package-release.mjs" "$@"
