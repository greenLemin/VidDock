# AGENTS.md

Instructions for coding agents and contributors working on VidDock.

## Prerequisites

- **Node.js:** `>=22.18.0` (CI runs Node.js 22)
- **Dependencies:** Install workspace packages with `npm ci`
- **FFmpeg & ffprobe:** Required for unit/integration tests and the E2E suite. Both `ffmpeg` and `ffprobe` must be installed and available on `PATH` (or in standard OS package-manager locations such as Homebrew on macOS or Chocolatey `C:\ProgramData\chocolatey\bin` on Windows). Verify with:

  ```bash
  ffmpeg -version
  ffprobe -version
  ```

- **Playwright Chromium:** Required for browser suites (`npx playwright install --with-deps chromium` on Linux, or `npx playwright install chromium` when system libraries are already present)

## Local Commands Matching CI Jobs

The Ubuntu CI workflow in `.github/workflows/ci.yml` splits verification into five focused jobs plus a `validate` aggregator. Run the exact matching commands from the repository root:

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

Requires FFmpeg (`ffmpeg` and `ffprobe`) and a completed `npm run build`:

```bash
npm run test:ci
```

`npm run test:ci` runs Vitest (`unit` and `integration` projects) without re-running `npm run build`.

Other test commands:

```bash
npm test                  # Runs pretest (npm run build) followed by unit + integration tests
npm run test:unit         # Unit tests only (requires prior npm run build + FFmpeg)
npm run test:integration  # Integration tests only (requires prior npm run build + FFmpeg)
npm run test:coverage     # Unit test coverage report
```

#### Important Prerequisite for `npm run test:unit` and `npm run test:ci`

Both `npm run build` and the FFmpeg binaries (`ffmpeg` and `ffprobe`) are required **before** running `npm run test:unit` or `npm run test:ci`:

- Unlike `npm test`, which triggers the `pretest` script (`npm run build`) in `package.json`, `npm run test:unit` and `npm run test:ci` bypass `pretest`. Without a prior `npm run build`, `apps/extension/tests/challenger_m2.test.ts` fails because `apps/extension/dist` does not contain the built extension HTML files.
- Without `ffmpeg` and `ffprobe`, `packages/native-host/tests/job.test.ts` fails with `NO_FFMPEG` errors and skips FFmpeg-dependent tests.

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
