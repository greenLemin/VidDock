# AGENTS.md

Instructions for coding agents and contributors working on VidDock.

## Prerequisites

- **Node.js:** >= 22.18.0 (CI uses Node 22)
- **Dependencies:** `npm ci`
- **FFmpeg & ffprobe:** Required for integration tests and the E2E suite
- **Playwright Chromium:** Required for browser suites (`npx playwright install --with-deps chromium` on Linux, or `npx playwright install chromium` when system libraries are already present)

## Local Commands Matching CI Jobs

The Ubuntu CI workflow in `.github/workflows/ci.yml` splits verification into five focused jobs plus a `validate` aggregator. Run the exact matching commands locally:

### 1. Static Checks (`static-checks`)

Does not require FFmpeg, Chromium, or a prior build:

```bash
npm run format:check
npm run lint
npm run typecheck
```

To auto-format files with Prettier:

```bash
npm run format
```

### 2. Build (`build-ubuntu`)

Builds the native companion host (`dist/host/`) and unpacked Chrome extension (`apps/extension/dist/`, mirrored to `dist/extension/`):

```bash
npm run build
```

Individual build targets:

```bash
npm run build:host
npm run build:extension
npm run build:prod
```

### 3. Unit & Integration Tests (`unit-integration`)

Requires FFmpeg and a completed `npm run build` (some tests verify `apps/extension/dist`):

```bash
npm run test:ci
```

`npm run test:ci` runs Vitest (`unit` and `integration` projects) without re-running `npm run build`.

Other test commands:

```bash
npm test                  # Runs pretest (npm run build) followed by unit + integration tests
npm run test:unit         # Unit tests only
npm run test:integration  # Integration tests only (requires FFmpeg + build)
npm run test:coverage     # Unit test coverage report
```

### 4. E2E & Browser Suites (`e2e-browser`)

Requires FFmpeg, Playwright Chromium, and a completed `npm run build`:

```bash
npm run test:e2e
npm run test:extension
npm run test:ui
npm run test:empirical
```

### 5. Release Packaging (`package-ubuntu`)

Runs its own minified production extension build (with zero source maps) and native host build, then creates release archives and `release/SHA256SUMS.txt`:

```bash
npm run package
npm run verify:version
```

### Full Local Verification

Runs static checks, a single build, unit & integration tests, all browser suites, and version consistency verification in sequence:

```bash
npm run verify
```

## Coding & Security Guardrails

- **Manifest V3 CSP:** Never add inline `<script>` blocks to extension HTML views (`popup`, `dashboard`, `settings`).
- **Native Host Security:** Never use `child_process.exec()`; always use `child_process.execFile()` with explicit argument arrays and validate paths inside the user's home directory.
- **Privacy:** Never introduce telemetry, analytics, or external CDN scripts.
- **Single-Sourced Version:** `package.json` is the single source of truth for version numbers across the extension manifest, native host, and release archives.
