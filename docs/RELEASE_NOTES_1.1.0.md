# VidDock 1.1.0 — Release Notes & Third-Pass Verification Addendum

**Release date:** 2026-11-03 · **Version:** 1.1.0 · **Type:** hardening release (no breaking changes)

This release captures the second-pass hardening work plus the third-pass release-readiness pass.
Functional changes are documented in `CHANGELOG.md` under `[1.1.0]`; this note records what the
third pass changed about packaging, versioning, CI, and documentation truth.

## Packaging (store build vs developer build)

- `npm run package` now builds the extension in **production mode**: esbuild minification, **no
  `*.map` files**, no dev-only files. The packager fails if a source map is present.
- `npm run build` (and `build:extension`) remains the developer build with source maps and readable
  output for debugging.
- Measured at the 2026-11-03 release-readiness checkpoint (`npm run package`, 10:53): developer
  `apps/extension/dist` = **2,012,629 B** (1,353,370 B of it source maps, 25 files); production store
  build = **397,955 B across 16 files, 0 maps**; store ZIP = **123,758 B**. The native host bundle is
  291,768 B. (The previous unminified/mapped release ZIP shipped the whole dev dist tree.)
  Re-run `npm run package` after the working tree is frozen to refresh these artifact byte counts.
- Packaging is now cross-platform: `scripts/package-release.mjs` uses a small Node ZIP writer and
  Node `crypto` for SHA-256, so `npm run package` works on Windows without `zip`/`shasum`.
  `scripts/build-release.sh` remains as a POSIX wrapper for the same Node entry point.
- The source archive is built from the working tree (tracked + untracked-but-not-ignored files) and
  warns when the tree is dirty; release archives are only reproducible from a clean, tagged commit.

## Version single-sourcing

`package.json` `version` now drives every artifact:

| Artifact                 | Mechanism                                                              |
| ------------------------ | ---------------------------------------------------------------------- |
| Built `manifest.json`    | Build script rewrites `version` from `package.json`                    |
| Native host `hello`      | esbuild plugin rewrites the `HOST_VERSION` literal from `package.json` |
| E2E runner               | Reads `package.json` and asserts manifest + handshake match            |
| `npm run verify:version` | Proves all three agree in one command                                  |

## CI & test reproducibility

- CI installs Playwright Chromium (`npx playwright install --with-deps chromium`) before browser work.
- The real-extension (23), rendered-UI (100), and empirical (57) harnesses are now npm scripts
  (`test:extension`, `test:ui`, `test:empirical`) and run in the Ubuntu CI job.
- `test:extension` generates its media fixtures on demand (`ensureFixtures()`), so it no longer depends
  on a previous E2E run.
- A Windows build/package CI job validates the Windows install path and the cross-platform packager.
- `.gitattributes` forces LF for `*.sh`/CRLF for `*.cmd`; the shell scripts were re-normalized and
  `bash -n` passes on this Windows checkout.

## Documentation truth corrections (supersedes earlier reports)

| Prior claim                                                                | Corrected statement                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ARCHITECTURE: sniffer uses `declarativeNetRequest` / `onSendHeaders`       | It uses `chrome.webRequest.onBeforeRequest` + `onHeadersReceived`; DNR is not used.                                                                                                                                                                                                                              |
| ARCHITECTURE: "Lit/HTML5 frontend"                                         | Vanilla TypeScript controller classes; no frontend framework dependency.                                                                                                                                                                                                                                         |
| ARCHITECTURE/LIMITATIONS: host chunks oversized messages                   | No chunking: `encodeMessage()` throws above 1 MiB − 1 KiB and `send()` logs/drops it.                                                                                                                                                                                                                            |
| ARCHITECTURE/SECURITY: scratch dir `~/.VidDock/work-v2`                    | Per-platform `appHome()/work-v2/<task-id>` (Application Support / `%APPDATA%` / XDG).                                                                                                                                                                                                                            |
| ARCHITECTURE: native port keeps the SW alive; downloads immune to SW death | Port close pauses jobs; recovery waits for the 60 s watchdog; nothing is lost, but downloads can pause.                                                                                                                                                                                                          |
| ARCHITECTURE: alarm runs "during active downloads"                         | Watchdog is armed only while native work can be acted on (active task or interrupted queued task); idle/paused/terminal states do not keep the worker waking every 60 s.                                                                                                                                         |
| TEST_READY/TEST_INFRA: 64 E2E tests, 4 tiers                               | 90 E2E tests across 5 tiers (30/20/8/6/26) + 32 runner assertions.                                                                                                                                                                                                                                               |
| TEST_INFRA: `tests/helpers/e2e_server.ts`                                  | Actual filename is `tests/helpers/e2e_media_server.ts`.                                                                                                                                                                                                                                                          |
| DEVELOPMENT: `vitest.workspace.ts`                                         | Projects are defined in `vitest.config.ts` (`unit`, `integration`).                                                                                                                                                                                                                                              |
| SECURITY: "URL logging: stream URLs exist in memory only"                  | Download history (titles, page/media URLs, file paths) is stored locally in `chrome.storage.local`; finished tasks are capped at 100 and auto-pruned after 30 days, credential-like query parameters are redacted from the persisted terminal copy, and cookies are stripped before storage and never persisted. |
| LIMITATIONS/manifest description: macOS-only companion                     | macOS, Windows, and Linux are supported (Windows via `install-host.mjs`).                                                                                                                                                                                                                                        |
| README/CHANGELOG: 1–8 concurrent downloads                                 | UI allows 1–10; the host clamps to 1–16.                                                                                                                                                                                                                                                                         |
| DEVELOPMENT: Node >= 20 for everything                                     | Runtime companion needs Node >= 20; building/testing from source requires Node >= 22.18.                                                                                                                                                                                                                         |
| AUDIT_AND_FINAL_REPORT: stale artifact sizes / "0 skipped"                 | Current sizes are above; unit tests skip a few FFmpeg-dependent cases when FFmpeg is absent, and the E2E tiers require FFmpeg.                                                                                                                                                                                   |

Full local-data and cookie details are in `PRIVACY.md`; store permission justifications are in
`CHROMEWEBSTORE.md`.

## Remaining release actions (not code)

- Capture Chrome Web Store screenshots at 1280×800 / 640×400 (existing `docs/verification/*.png` are QA-sized).
- Host `PRIVACY.md` at a stable public URL and add the monitored contact email in the CWS dashboard.
- Commit the working tree before tagging: the release source archive is only reproducible from a
  clean commit, and `scripts/build-release.sh`/CI expect tracked sources.
- The companion bundle keeps the historical `-macos-installer.zip` name; the host and launchers inside
  are cross-platform, and Windows installation uses `node scripts/install-host.mjs` from source.
