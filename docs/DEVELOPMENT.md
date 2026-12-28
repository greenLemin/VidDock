# VidDock Development Guide

This guide covers everything developers need to know to set up, build, test, and package VidDock locally.

---

## 1. Prerequisites & Environment Setup

To develop VidDock, your machine should meet the following requirements:

- **OS:** macOS 12+ (Apple Silicon or Intel), Windows 10+, or Linux. The extension, native companion host, and test suites are cross-platform.
- **Node.js:** **>= 22.18.0** for building and testing from source (type-stripping of `tests/**/*.ts` helpers and `import.meta.dirname` are used by the E2E runner). The shipped native companion only _requires_ Node >= 20 at runtime; see `package.json` `engines`.
- **npm:** >= 10.0.0 (Check with `npm -v`).
- **FFmpeg & ffprobe:** Required for stream probing, remuxing, and generating E2E fixtures.
- **Google Chrome:** (or Chromium, Brave, Microsoft Edge).

Install the core system dependencies using your platform's package manager, for example:

```bash
# macOS
brew install node ffmpeg

# Windows (PowerShell)
winget install OpenJS.NodeJS.LTS Gyan.FFmpeg

# Debian/Ubuntu
sudo apt-get install nodejs ffmpeg
```

Clone the repository and install all workspace dependencies:

```bash
git clone https://github.com/greenLemin/VidDock.git
cd VidDock
npm install
```

---

## 2. Workspace Architecture

VidDock is organized as an npm multi-workspace repository:

```
VidDock/
├── apps/
│   └── extension/             # Chrome Manifest V3 extension
│       ├── src/
│       │   ├── background/    # Sniffer, media store, task coordinator, native client
│       │   ├── content/       # Video element and Mediasite DOM detector scripts
│       │   ├── popup/         # Extension action popup UI
│       │   ├── dashboard/     # Download management dashboard UI
│       │   ├── settings/      # User configuration page
│       │   ├── styles/        # Shared glassmorphism CSS design system
│       │   └── ui/            # Formatting and component utilities
│       ├── dist/              # Built unpacked extension (gitignored)
│       └── manifest.json      # Base Manifest V3 configuration template
├── packages/
│   ├── shared/                # Universal TypeScript library
│   │   ├── src/
│   │   │   ├── hls.ts         # RFC 8216 HLS parser & playlist generation
│   │   │   ├── dash.ts        # ISO/IEC 23009-1 DASH MPD parser
│   │   │   ├── mediasite.ts   # Mediasite metadata & Smooth Streaming helpers
│   │   │   ├── protocol.ts    # Native messaging protocol schema & validation
│   │   │   ├── filename.ts    # Filename sanitization and templating
│   │   │   └── types.ts       # Shared TypeScript interfaces & types
│   └── native-host/           # Cross-platform native messaging companion (com.viddock.host)
│       ├── src/
│       │   ├── framing.ts     # 32-bit LE stdio JSON framing & path containment
│       │   ├── server.ts      # HostServer request dispatcher
│       │   ├── manager.ts     # TaskManager concurrency & job coordination
│       │   ├── job.ts         # DownloadJob execution & segment assembler
│       │   ├── http.ts        # Resumable HTTP client with retry backoff
│       │   ├── mux.ts         # Lossless remuxing & composition filter complex
│       │   └── verify.ts      # Output validation via ffprobe
├── dist/                      # Built companion host and launchers (gitignored)
├── release/                   # Packaged release archives (gitignored)
├── scripts/                   # Build, install, and release scripts
└── tests/                     # Integration and end-to-end test suites
```

---

## 3. Build System & NPM Scripts

VidDock uses `esbuild` for rapid, zero-config TypeScript bundling.

### NPM Script Reference

| Script                     | Command                                           | Purpose                                                                                                                                     |
| :------------------------- | :------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run dev`              | `node scripts/build-extension.mjs --watch`        | Builds extension in incremental watch mode.                                                                                                 |
| `npm run build`            | `npm run build:host && npm run build:extension`   | Dev build of both companion and extension (source maps included).                                                                           |
| `npm run build:extension`  | `node scripts/build-extension.mjs`                | Dev build of the extension to `apps/extension/dist/` (unminified, source maps).                                                             |
| `npm run build:host`       | `node scripts/build-host.mjs`                     | Builds companion host to `dist/host/viddock-host.mjs`.                                                                                      |
| `npm run build:prod`       | `node scripts/build-extension.mjs --minify`       | Store build of the extension (minified, **no `*.map`**).                                                                                    |
| `npm run host:install`     | `bash scripts/install-macos.sh`                   | Registers companion host manifest in Chrome directories (macOS/Linux).                                                                      |
| `npm run host:uninstall`   | `bash scripts/uninstall-macos.sh`                 | Removes companion host manifests (macOS/Linux).                                                                                             |
| `npm run icons`            | `node scripts/generate-icons.mjs`                 | Generates 16x16, 48x48, 128x128 extension icons.                                                                                            |
| `npm test`                 | `vitest run --project unit --project integration` | Runs all unit and integration test suites (pretest builds).                                                                                 |
| `npm run test:unit`        | `vitest run --project unit`                       | Runs fast in-memory unit tests.                                                                                                             |
| `npm run test:integration` | `vitest run --project integration`                | Runs multi-segment remuxing integration tests.                                                                                              |
| `npm run test:e2e`         | `node tests/e2e/run.mjs`                          | Build checks + stdio handshake + synthetic streams + five-tier Vitest E2E suite.                                                            |
| `npm run test:extension`   | `node scripts/verify_extension_e2e.mjs`           | Real unpacked extension in Chromium (Playwright); generates fixtures if missing.                                                            |
| `npm run test:ui`          | `node scripts/verify_ui.mjs`                      | Rendered UI audit + screenshots (light/dark, 380–1280 px).                                                                                  |
| `npm run test:empirical`   | `node scripts/test_m2_empirical_browser.mjs`      | Empirical Chromium accessibility/stress checks.                                                                                             |
| `npm run lint`             | `eslint .`                                        | Lints codebase using ESLint 9 flat config.                                                                                                  |
| `npm run format`           | `prettier --write .`                              | Formats all files with Prettier.                                                                                                            |
| `npm run format:check`     | `prettier --check .`                              | Verifies code formatting without modifying files.                                                                                           |
| `npm run typecheck`        | `tsc -p tsconfig.json --noEmit`                   | Strict TypeScript compiler check across all packages.                                                                                       |
| `npm run package`          | `node scripts/package-release.mjs`                | Store build + release zips + SHA-256 checksums (cross-platform).                                                                            |
| `npm run verify:version`   | `node scripts/verify_release_version.mjs`         | Proves package.json == dist manifest == native host `hello` version.                                                                        |
| `npm run verify`           | Combined verification pipeline                    | `format:check` → `lint` → `typecheck` → `test` → `build` → `test:e2e` → `test:extension` → `test:ui` → `test:empirical` → `verify:version`. |

> The browser harnesses (`test:extension`, `test:ui`, `test:empirical`) need Playwright's Chromium.
> Install it once with `npx playwright install chromium` (CI uses `--with-deps chromium`).

---

## 4. Testing Framework & Strategy

### 4.1 Vitest Projects (`vitest.config.ts`)

VidDock defines Vitest **projects** in the root `vitest.config.ts` (there is no `vitest.workspace.ts`):

1. **Unit Project (`unit`):** Tests pure functions, parsers, and validation logic in `packages/shared`, `packages/native-host`, and `apps/extension` (`packages/*/tests/**/*.test.ts`, `apps/extension/tests/**/*.test.ts`). Executes in parallel.
2. **Integration Project (`integration`):** Tests multi-chunk downloading, container remuxing, and file verification (`tests/integration/**/*.test.ts`). Executes sequentially (`fileParallelism: false`) with extended timeouts (120 seconds).

Run all tests:

```bash
npm test
```

### 4.2 End-to-End Synthetic Server Testing (`tests/e2e/run.mjs`)

The E2E test suite validates the entire build and runtime pipeline without relying on external websites:

1. **Build Validation:** Verifies that `apps/extension/dist/manifest.json` is valid Manifest V3, its version matches `package.json`, it is CSP-compliant (no inline scripts), and all referenced service worker/popup assets exist.
2. **Native Host Validation:** Checks that the native host launcher exists (`.sh` on POSIX, `.cmd` on Windows) and its manifest is syntactically valid JSON.
3. **Live Handshake Test:** Spawns the native host launcher via Node.js `child_process.spawn`, encodes a 32-bit length-prefixed `hello` request, and verifies that the host returns `ok: true`, the **version from `package.json`**, and detected FFmpeg binaries within 4 seconds.
4. **Synthetic Media Server:** Launches an internal HTTP server serving synthetic HLS playlists, DASH manifests, and video segments to verify parser correctness.
5. **Five-tier Vitest suite:** 90 tests across tiers 1–5 (features, boundaries, combinations, real-world flows, adversarial hardening).

Fixtures are generated on demand by `tests/helpers/fixtures.ts` (`ensureFixtures()`, cached under `.tmp/fixtures/`) and require FFmpeg. `npm run test:extension` generates them automatically if they are missing.

Run the E2E test suite:

```bash
npm run test:e2e
```

### 4.3 Browser harnesses (Playwright)

The evidence harnesses load the real unpacked extension and/or rendered pages:

- `npm run test:extension` — real extension in Chromium: content-script detection, HLS parsing, popup rendering, service-worker rehydration, and a real `chrome.downloads` completion. Requires `npm run build` first and writes screenshots to `docs/verification/`.
- `npm run test:ui` — light/dark rendered UI audit (layout, target sizes, ARIA) plus screenshots.
- `npm run test:empirical` — accessibility and stress checks in a real Chromium profile.

Install the browser once per machine: `npx playwright install chromium` (CI adds `--with-deps`).

---

## 5. Development Inner Loop

1. **Start the build watcher:**
   ```bash
   npm run dev
   ```
2. **Install companion host locally:**

   ```bash
   # macOS / Linux
   bash scripts/install-macos.sh
   # Windows (Registry + manifest, no shell launcher)
   node scripts/install-host.mjs
   ```

3. **Load unpacked extension in Chrome:**
   - Navigate to `chrome://extensions/`.
   - Enable **Developer mode**.
   - Click **Load unpacked** and select `apps/extension/dist`.
4. **Run health verification:**

   ```bash
   # macOS / Linux
   ./scripts/verify-installation.sh
   # Windows (dry-run validates Node, FFmpeg, and the live stdio handshake)
   node scripts/install-host.mjs --dry-run
   ```

5. **Inspect logs:**
   - Chrome Extension logs: Right-click the extension icon -> **Inspect popup**, or navigate to `chrome://extensions/` -> Inspect views: **service worker**.
   - Native host companion logs: Host logs are emitted to standard error (`stderr`), appearing in Chrome's native messaging log or when executing the launcher directly from Terminal.

---

## 6. Release Packaging (`npm run package`)

To package release bundles for distribution:

```bash
npm run package
```

`npm run package` runs `node scripts/package-release.mjs`, which is cross-platform and does **not**
require `zip` or `shasum` binaries (stock Windows lacks them). `scripts/build-release.sh` is kept as a
POSIX wrapper that simply delegates to the same Node script with the same flags.

The packager:

1. Rebuilds the extension in **production mode** (`node scripts/build-extension.mjs --minify`: minified
   bundles, **no `*.map`**) and rebuilds the native companion host (whose `HOST_VERSION` is injected
   from `package.json`).
2. Fails loudly if the built manifest/host version differs from `package.json`, or if any source map
   appears in the store output.
3. Writes to `release/`:
   1. `VidDock-v1.1.0-chrome.zip` — Chrome Web Store upload: only runtime files (manifest, bundles,
      HTML/CSS, icons), minified, no source maps.
   2. `VidDock-v1.1.0-macos-installer.zip` — native companion bundle: pre-built host, `.sh`/`.cmd`
      launchers, install/uninstall/verify scripts, LICENSE, README.
   3. `VidDock-v1.1.0-source.zip` — clean source archive built strictly from committed `HEAD` via
      `git archive`. Packaging fails on a dirty working tree unless `--allow-dirty` is passed for
      local-only testing.
   4. `SHA256SUMS.txt` — SHA-256 digests generated with Node `crypto` (compatible with
      `sha256sum -c` / `shasum -a 256 -c`; on Windows use `Get-FileHash`).
4. Does **not** re-run the test suite by default (CI runs `npm run verify` before packaging). Flags:
   `--verify` also runs `typecheck` + `lint`; `--skip-source` skips the source archive on machines
   without git; `--allow-dirty` allows local-only packaging on a dirty working tree (the source
   archive still captures `HEAD` only).

`release/` is gitignored; artifacts are never committed. `npm run build` remains the unminified
developer build **with** source maps for debugging; only the packaged store build is minified.

### Version single-sourcing

`package.json` `version` is the only version literal that must be maintained. Build scripts inject it
into `apps/extension/dist/manifest.json` and the native host bundle at build time, and
`npm run verify:version` proves `package.json == dist manifest == native host hello` at runtime.
The E2E runner derives the expected handshake version from `package.json` as well.

---

## 7. Working-Tree Hygiene

The repository root has gitignored artifacts left behind by manual and E2E runs. They are **not**
tracked, are not part of the product state, and must not be added to git:

- `chunk-stream*.m4s`, `init-stream*.m4s`, `init.mp4` — scratch HLS/DASH media from manual tests.
  They can never leak into a release artifact: the store ZIP is built only from
  `apps/extension/dist/`, and the source ZIP excludes gitignored paths. One compatibility exception:
  `tests/helpers/e2e_media_server.ts` falls back to the root `init.mp4` when the generated fMP4
  fixture lacks `hls-fmp4/init.mp4`, so keep it until the fixture generator emits that file.
- `dist/`, `apps/extension/dist/`, `release/`, `coverage/`, `.tmp/` — generated output; rebuilt by the
  scripts above (fixtures live in `.tmp/fixtures/`).
- `TEST_READY.md` and `TEST_INFRA.md` live at the repository root by convention (E2E publication and
  infrastructure documents).

Deleting the untracked root media files is safe for packaging but may force the fMP4 fallback to
regenerate fixtures; `.gitignore` already excludes `*.mp4`, `*.m4s`, and the output directories.
