# VidDock Agent & Local Verification Guide

## Prerequisites

- **Node.js**: `>=22.18.0` (CI runs Node.js 22).
- **FFmpeg binaries**: Both `ffmpeg` and `ffprobe` must be installed and available on `PATH` (or in standard OS package-manager locations such as Homebrew on macOS or Chocolatey `C:\ProgramData\chocolatey\bin` on Windows). Verify with:

  ```bash
  ffmpeg -version
  ffprobe -version
  ```

- **Dependencies**: Install workspace packages with `npm ci`.

## Local Verification Commands

Run these commands from the repository root to match CI checks:

```bash
# Formatting
npm run format:check
# Auto-fix formatting if needed:
npm run format

# Linting
npm run lint

# TypeScript typechecking
npm run typecheck

# Build native host and Chrome extension (apps/extension/dist)
npm run build

# Unit tests
npm run test:unit

# Unit + integration tests (automatically runs pretest -> npm run build)
npm test

# Unit test coverage (enforces 80% thresholds in vitest.config.ts)
npm run test:coverage

# Release packaging
npm run package

# Release version consistency (run after npm run build or npm run package)
npm run verify:version

# Full verification gate (format, lint, typecheck, tests, coverage, build, E2E, UI, version check)
npm run verify
```

### Command Notes

- `npm run format:check`: Verifies Prettier formatting across the repository (including `AGENTS.md`).
- `npm run test:coverage`: Runs unit tests with v8 coverage and enforces the 80% thresholds (statements, branches, functions, lines) configured in `vitest.config.ts`. Coverage output in `coverage/` is ignored by Git and Prettier.
- `npm run verify:version`: Verifies that `package.json`, `apps/extension/dist/manifest.json`, and the `dist/host/viddock-host.mjs` `hello` reply all report the same version. Must be run after `npm run build` (or `npm run package`).
- `npm run verify`: Runs the full verification pipeline used by release workflows (`format:check`, `lint`, `typecheck`, `test`, `test:coverage`, `build`, browser/E2E checks, and `verify:version`).

## Important Prerequisite for `npm run test:unit`

Both `npm run build` and the FFmpeg binaries (`ffmpeg` and `ffprobe`) are required **before** running `npm run test:unit`:

- Unlike `npm test`, which triggers the `pretest` script (`npm run build`) in `package.json`, `npm run test:unit` bypasses `pretest`. Without a prior `npm run build`, `apps/extension/tests/challenger_m2.test.ts` fails because `apps/extension/dist` does not contain the built extension HTML files.
- Without `ffmpeg` and `ffprobe`, `packages/native-host/tests/job.test.ts` fails with `NO_FFMPEG` errors and skips FFmpeg-dependent tests.
