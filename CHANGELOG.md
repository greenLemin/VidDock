# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.1.0] - 2026-11-03

### Security

- **Per-origin credentials:** Session cookies are now scoped to exact http(s) origins, never persisted to
  `storage.local`, never broadcast to extension pages, and re-collected on retry/resume. HLS key/init
  origins receive only their own cookies. Legacy single-cookie tasks are scoped to the primary track.
- **Shell-free Windows execution:** `.cmd`/`.bat` FFmpeg/ffprobe launchers are rejected; all child
  processes use argv arrays. Native `open`/`reveal` uses `explorer.exe` instead of `cmd /c start`.
- **Third-pass hardening:** page-controlled poster URLs render only when first-party, http(s), and
  non-private (no tracking pixels / localhost GETs); privileged messages and `viddock-ui` ports validate
  the sender; the native HTTP client denies private/loopback targets unless the job's manifest is itself
  private; native-messaging framing fails closed on invalid frames; credential-like query parameters are
  redacted from persisted terminal task snapshots.
- **Protocol v3:** Explicit protocol handshake rejects incompatible companion hosts; task runs carry a
  `runId` so late updates from a previous attempt cannot affect a retry.

### Fixed

- Chrome direct-download progress now uses `chrome.downloads.search` (the previous `delta.bytesReceived`
  field does not exist), with restart reconciliation and final byte backfill.
- Cancel/retry/stop races can no longer resurrect or downgrade tasks; Cancel is terminal.
- Live recordings support Stop & Save and Start New; unsafe live pause/resume is rejected. Cancel never
  publishes a partial file.
- HLS child playlists and init/fragment MP4s no longer appear as duplicate downloadable cards.
- DOM/Mediasite quality refs equal to the manifest URL no longer break HLS/DASH selection.
- Signed-URL dedupe preserves semantic `t`/`e`/range values while collapsing rotating signatures;
  SPA route pruning handles query/hash routes and signed URLs correctly.
- DASH segment expansion and manifest bodies are bounded; unsafe multi-period joins fail with
  `UNSUPPORTED_MULTIPERIOD` instead of emitting corrupt output.
- Streaming downloads use an inactivity timeout and validate ETag/Content-Range on resume.
- Detector poster updates, listener/observer cleanup, Mediasite slides-only recovery, per-tab sniffing,
  subtitle/quality/audio-only settings, and UI loading/error/progress states are corrected.
- **Third-pass correctness:** AES-128 HLS `EXT-X-MAP` init sections are decrypted (explicit IV honoured,
  key/map rotation supported) instead of prepended as ciphertext; media item ids are tab-scoped so a fresh
  tab can never submit another tab's expired signed URL/Referer; Mediasite detection re-arms after a
  definitive report and on SPA route changes; hash-only navigation no longer prunes media cards; chunked
  direct media is size-probed so the minimum-size setting applies; Chrome-UI cancels report cancelled (not
  failed); Chrome retry keeps the filename template; reserved output files are cleaned on failure and a
  replacement run cannot delete a newer run's work directory.
- **Third-pass UX:** keyboard focus survives live download/media updates; "Clear completed" no longer
  deletes failed diagnostics (a separate confirmed action handles failed/cancelled); live captures render
  as indeterminate ("N captured") instead of a false 0% / "of 0 B"; the dock no longer averages
  incompatible percentages; long unbroken filenames no longer break dashboard cards or force page-level
  horizontal scroll; onboarding traps/restores focus and inerts the background; all measured WCAG AA
  contrast failures (hover, onboarding, placeholder, control boundaries, dark danger hover) are fixed.
- **Third-pass reliability/performance:** task history is bounded (100 terminal tasks + 30-day age prune)
  and Progress persistence is coalesced from one full-map write per 500 ms tick to at most one per second;
  the idle watchdog no longer wakes the service worker; native resume is de-duplicated and a memoised 20 s
  keepalive keeps long jobs alive without spawning ffmpeg probes; storage write failures retry and surface
  a warning instead of failing silently.

### Added

- Real unpacked-extension Chromium E2E (`npm run test:extension`): content-script detection, HLS parsing,
  popup rendering, service-worker rehydration, and a real `chrome.downloads` completion with exact bytes.
- **Third-pass features:** "Download again" for finished downloads; completion/failure notification actions
  (Open file / Show in folder / Retry / Open dashboard); truthful indeterminate live progress in popup and
  dashboard; platform-aware companion setup copy; scoped "Clear completed" vs "Clear failed & cancelled".
- **815 unit/integration tests (46 files)**, 90 E2E tests (5 tiers), 32 runner checks, 23 real-extension
  checks, 102 rendered-UI checks, and 61 empirical browser checks. See
  `docs/VIDDOCK_THIRD_PASS_REPORT.md`, `docs/FINAL_IMPROVEMENT_REPORT.md` and `docs/RELEASE_NOTES_1.1.0.md`.

### Build & Release

- `package.json` `version` is now the single source of truth: builds inject it into the built
  `manifest.json` and the native host bundle, and `npm run verify:version` proves all three agree.
- `npm run package` now produces a **production** store build (minified esbuild output, **no source
  maps**) and works on Windows/macOS/Linux without `zip` or `shasum` (Node-based archiver + SHA-256).
  `npm run build` remains the unminified developer build with source maps.
- CI installs Playwright Chromium and runs the real-extension, rendered-UI, and empirical browser
  harnesses; a Windows build/package job is added. UI/empirical harnesses are now npm scripts
  (`test:ui`, `test:empirical`).
- `.gitattributes` normalizes `*.sh` to LF; shell scripts were re-normalized so `bash -n` parses on
  Windows checkouts.
- Store paperwork added: `CHROMEWEBSTORE.md` (listing copy, per-permission justifications, checklists)
  and `PRIVACY.md` (local-only processing, no telemetry, storage/cookie/retention truth).
- Documentation truth pass across ARCHITECTURE, DEVELOPMENT, LIMITATIONS, SECURITY, TEST_INFRA, TEST_READY,
  README: corrected sniffing API, frontend description, message size/chunking, work-directory paths,
  watchdog/service-worker behaviour, test counts/tiers, concurrency limits, platform support, and the
  local download-history disclosure.

---

## [1.0.0] - 2026-10-21

### Initial Production Release

VidDock v1.0.0 marks the initial production release of the 100% free, privacy-first, open-source video downloader extension and macOS native companion host.

### Highlights

#### Chrome Extension (Manifest V3)

- **Manifest V3 Architecture:** Built from the ground up for modern Chrome Manifest V3 using service workers and declarative extension policies.
- **Network Stream Sniffer:** High-performance request interception observing HTTP requests for media manifests (`.m3u8`, `.mpd`, `.ism/manifest`, `.mp4`, `.webm`, `.m4v`).
- **Session Header & Cookie Preservation:** Automatically preserves necessary session headers (`Referer`, `Origin`, `User-Agent`, authorization cookies) to ensure authenticated streams download smoothly without authorization failures.
- **Glassmorphic User Interface:** Clean, accessible macOS-style user interface built with modern CSS custom properties and zero external framework bloat:
  - **Extension Toolbar Popup:** Instant stream overview on active tab, bitrate/resolution badges, and quick download button.
  - **Download Dashboard:** Real-time progress bars, download speeds (MB/s), duration indicators, ETA calculations, pause/resume/cancel controls, and one-click file reveal in macOS Finder.
  - **Settings Console:** Configurable download destination directories, concurrent task limits (1 to 10 parallel tasks), container preferences (Auto / MP4 / MKV), and custom filename naming templates (`{title} - {quality} ({date})`).

#### Native Companion Host (`com.viddock.host`)

- **Native Messaging Stdio Engine:** Robust, asynchronous framing protocol using 32-bit native-endian length headers and UTF-8 JSON message bodies.
- **Concurrent Chunk Downloader:** Multi-chunk HTTP engine supporting resumable byte-range downloads (`Range: bytes=...`), automatic retry with exponential backoff, and temporary scratch file isolation.
- **Filesystem & Path Traversal Security:** Rigid containment model enforcing that all operations occur strictly within canonical subdirectories of the user's home folder (`~`), preventing path traversal (`..`), symlink escapes, and NUL byte injection.
- **Command Injection Immunity:** Complete elimination of shell evaluation; all system binaries (`ffmpeg`, `ffprobe`, `open`) are executed via `child_process.execFile` with explicit immutable parameter arrays.

#### Mediasite Lecture Archiving Engine

- **Automated Dual-Stream Detection:** Content scripts and sniffer hooks recognize Mediasite player instances and parse JSON payloads from `PlayerService.svc/json/GetPlayerOptions`.
- **Smooth Streaming to HLS Translation:** Translates legacy Microsoft Smooth Streaming manifest URLs (`.ism/manifest`) to playable Apple HLS manifests (`(format=m3u8-aapl)`).
- **Dual-Feed Composition Modes:**
  - **Side-by-Side:** High-definition side-by-side composition using FFmpeg `hstack` filter complex, scaling feeds to 960x540 with aspect-ratio preserving padding into a unified 1920x540 canvas.
  - **Picture-in-Picture (PiP):** Full-screen slide presentation with presenter camera feed overlaid in the bottom-right corner at 1/3.5 scale with 24px margins. Features `trunc(iw/2)*2:trunc(ih/2)*2` dimension normalization to ensure valid even pixel dimensions required by H.264/yuv420p video codecs.
  - **Separate Streams:** Downloads presenter camera and slide streams as distinct, standalone media files for modular archival.

#### Lossless Remuxing Pipeline (`mux.ts`)

- **Zero-Transcoding Stream Copying:** Preserves original video and audio packets using FFmpeg `-c copy` whenever container formats permit, eliminating generational compression loss and reducing export times to seconds.
- **Intelligent Container Selection:** Automatically selects target containers (`mp4`, `mkv`, `webm`, `m4a`) based on input codec compatibility without relabelling mismatched codecs.
- **Apple QuickTime Compatibility:** Injects `+faststart` moov atom flags and adds `-tag:v hvc1` tags to HEVC streams for seamless native playback in macOS Finder, QuickTime Player, and iOS.
- **Quality & Duration Probing (`verify.ts`):** Automatically validates completed remuxes using `ffprobe` to verify audio/video presence, detect stream desync, and ensure duration matches manifest specifications within tolerance.

#### Automation, Verification & Packaging

- **`scripts/install-macos.sh`:** Automated installer registering `com.viddock.host.json` across Google Chrome, Chrome Canary, Chromium, Brave Browser, and Microsoft Edge.
- **`scripts/verify-installation.sh`:** End-to-end environment diagnostic tool checking Node.js (>=20), FFmpeg, ffprobe, launcher file permissions, and executing live stdio handshakes.
- **`scripts/build-release.sh`:** Deterministic release packaging producing unpacked Chrome extension zips, macOS companion installer packages, source archives, and cryptographic `SHA256SUMS.txt` checksums.

#### Comprehensive Test Suite

- **Unit Testing:** Vitest test suite covering HLS/DASH manifest parsers, URL utilities, filename sanitization, stdio protocol framing, and FFmpeg argument generation.
- **Integration Testing:** Multi-segment downloading, container remuxing, and network error recovery tests.
- **End-to-End Test Harness:** Synthetic HLS/DASH stream server validating live browser requests, manifest transformations, and companion stdio handshakes.
