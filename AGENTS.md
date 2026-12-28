# AGENTS.md

Guidance for contributors and coding agents working in the **VidDock** repository.

## Prerequisites

Install the following tools before running the full local verification suite:

- **Node.js `>=22.18.0`** (enforced by `engines.node` in `package.json`; CI uses Node 22) and **npm** (`>=10`).
- **FFmpeg & `ffprobe`**: Both `ffmpeg` and `ffprobe` must be installed and available on `PATH` (or in standard OS package-manager locations such as Homebrew on macOS or Chocolatey `C:\ProgramData\chocolatey\bin` on Windows). Required for remuxing/probing media streams in unit tests, integration tests, E2E tests, and native-host execution.
  - macOS: `brew install ffmpeg`
  - Ubuntu/Debian: `sudo apt-get update && sudo apt-get install -y ffmpeg`
  - Verify with:
    ```bash
    ffmpeg -version
    ffprobe -version
    ```
- **Playwright Chromium**: Required for browser-based extension, UI, and empirical checks (`test:extension`, `test:ui`, `test:empirical`).
  - Install with: `npx playwright install --with-deps chromium`

## Setup & Automatic Git Hooks

Run `npm install` after cloning (or `npm ci` in CI / clean environments). The `prepare` script automatically configures **Husky** git hooks on macOS, Linux, and Windows (and skips cleanly when `CI` is set or `.git` is absent so `npm ci` succeeds in CI containers).

- **Pre-commit (`.husky/pre-commit`)**: Runs `npx lint-staged` on staged files only:
  - `eslint` on staged `.ts`, `.js`, and `.mjs` files.
  - `prettier --check` on staged Prettier-supported files (`.ts`, `.js`, `.mjs`, `.cjs`, `.json`, `.md`, `.css`, `.html`, `.yml`, `.yaml`).
  - Unstaged hunks in partially staged files are stashed and restored safely by `lint-staged`.
- **Pre-push (`.husky/pre-push`)**: Runs `npm run typecheck` to catch cross-file TypeScript errors before code reaches remote CI.

Heavy browser, E2E, and packaging suites are intentionally excluded from git hooks because they require FFmpeg and Playwright Chromium. Run them manually before opening a pull request.

## Local Verification Commands

These commands match `.github/workflows/ci.yml` and `package.json`:

### Formatting, Linting & Type Checking

| Command                | Description                                                                   |
| ---------------------- | ----------------------------------------------------------------------------- |
| `npm run format:check` | Verify formatting across the repository with Prettier (`prettier --check .`). |
| `npm run format`       | Auto-format all supported files with Prettier (`prettier --write .`).         |
| `npm run lint`         | Run ESLint across the repository (`eslint .`).                                |
| `npm run typecheck`    | Run strict TypeScript type checking (`tsc -p tsconfig.json --noEmit`).        |

### Building & Packaging

| Command                   | Description                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `npm run build`           | Build both the native companion host (`build:host`) and the Chrome extension (`build:extension`).            |
| `npm run build:host`      | Build the native companion host (`packages/native-host`).                                                    |
| `npm run build:extension` | Build the Chrome extension to `apps/extension/dist/`.                                                        |
| `npm run build:prod`      | Build minified production extension bundle without source maps.                                              |
| `npm run package`         | Build release archives (`release/VidDock-v*-chrome.zip`, macOS installer, source zip, and `SHA256SUMS.txt`). |
| `npm run verify:version`  | Verify version consistency across `package.json`, extension manifest, and release metadata.                  |

### Testing

| Command                    | Description                                                                                       | Prerequisites                             |
| -------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `npm test`                 | Run both `unit` and `integration` Vitest projects (`pretest` runs `npm run build`).               | Node `>=22.18.0`, FFmpeg                  |
| `npm run test:unit`        | Run fast unit tests only (`vitest run --project unit`).                                           | Node `>=22.18.0`, `npm run build`, FFmpeg |
| `npm run test:integration` | Run integration tests (`vitest run --project integration`).                                       | Node `>=22.18.0`, FFmpeg                  |
| `npm run test:coverage`    | Run unit tests with V8 coverage reporting.                                                        | Node `>=22.18.0`, `npm run build`, FFmpeg |
| `npm run test:e2e`         | Run the synthetic HLS/DASH and native-host E2E harness (`node tests/e2e/run.mjs`).                | Node `>=22.18.0`, FFmpeg                  |
| `npm run test:extension`   | Run real unpacked-extension Chromium checks (`scripts/verify_extension_e2e.mjs`).                 | Node `>=22.18.0`, Playwright Chromium     |
| `npm run test:ui`          | Run rendered light/dark UI audit (`scripts/verify_ui.mjs`).                                       | Node `>=22.18.0`, Playwright Chromium     |
| `npm run test:empirical`   | Run empirical Chromium accessibility and stress checks (`scripts/test_m2_empirical_browser.mjs`). | Node `>=22.18.0`, Playwright Chromium     |

### Important Prerequisite for `npm run test:unit`

Both `npm run build` and the FFmpeg binaries (`ffmpeg` and `ffprobe`) are required **before** running `npm run test:unit`:

- Unlike `npm test`, which triggers the `pretest` script (`npm run build`) in `package.json`, `npm run test:unit` bypasses `pretest`. Without a prior `npm run build`, `apps/extension/tests/challenger_m2.test.ts` fails because `apps/extension/dist` does not contain the built extension HTML files.
- Without `ffmpeg` and `ffprobe`, `packages/native-host/tests/job.test.ts` fails with `NO_FFMPEG` errors and skips FFmpeg-dependent tests.

### Full Local Quality Gate

| Command          | Description                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run verify` | Run `format:check`, `lint`, `typecheck`, `test`, `build`, `test:e2e`, `test:extension`, `test:ui`, `test:empirical`, and `verify:version` in sequence. |

## Repository Guardrails

- Do **not** disable ESLint rules in `eslint.config.js`, weaken Prettier settings in `.prettierrc.json`, or relax strict compiler options in `tsconfig.json`.
- Extension HTML pages must not include inline `<script>` tags or dynamic code evaluation (`eval`, `new Function`).
- Native host code must use `child_process.execFile()` with explicit argument arrays (never shell execution) and validate output paths via `resolveOutputDir()`, `sanitizeFilename()`, and `safeRealpath()`.
- Do not introduce telemetry, analytics, or external CDN scripts.
