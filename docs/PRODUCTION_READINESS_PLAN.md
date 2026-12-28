# VidDock — Production-Readiness Review & Implementation Plan

_Review date: 2026-11-18 · Baseline: `main` @ `42daa54` + ~12.4k lines of uncommitted work · v1.1.0_

Target: a **free, self-hosted, on-device** Chrome (MV3) video download helper, with a local companion
only where the browser cannot do the job.

---

## 1. Executive summary

**The engineering core is strong; the "last mile" (first run, Windows, distribution) is not production-ready.**

| Area                           | State        | Notes                                                                                                                   |
| ------------------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Static gates                   | Green        | `typecheck`, `lint`, `format:check` clean.                                                                              |
| Unit + integration             | Green        | 46 files / **815 tests** pass (26 s) on Windows, Node 24, FFmpeg 8.1.1.                                                 |
| Real-Chrome detection          | Works        | Loaded `dist/extension` in Chrome 157 via chrome-devtools-mcp. HLS master + direct MP4 detected, badge = 2, SW healthy. |
| UI (popup / settings)          | Good         | Clean dark/light UI, solid a11y tree, accurate setup panel.                                                             |
| Real-Chrome ↔ real native host | **Untested** | No automated test connects a real browser to a real registered host.                                                    |
| First run without the host     | **Broken**   | HLS/DASH/Mediasite downloads silently queue forever (reproduced).                                                       |
| Windows end-to-end             | **Fragile**  | ffmpeg/Node discovery fails after the documented install; reveal reports failure; installer not shipped.                |
| Distribution                   | **Missing**  | No stable extension ID, requires system Node + FFmpeg, no Windows uninstaller, CI never executed.                       |
| Repo hygiene                   | Poor         | 50 untracked + 49 modified files uncommitted; stray media in repo root; 5 overlapping "final report" docs.              |

**Verdict:** not shippable to non-developers today. Roughly **3–4 focused weeks** gets it to a trustworthy v1.2/v2.0,
dominated by Phase 1 (blockers), Phase 2 (security) and Phase 5 (distribution).

### Do you need a desktop app?

**No GUI desktop app is needed.** The extension already provides popup, dashboard and settings, and a native-messaging
host is the correct privileged helper. What _is_ needed is to make that host **a proper installable
companion** (no Node/FFmpeg prerequisites, registered automatically, with an uninstaller). An optional tray app
(Phase 7) is only worthwhile if you want downloads to survive closing the browser — today the host exits when
Chrome closes the port, by design.

---

## 2. How this review was done

| Method                                                                                                    | Result                                                                                                 |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Ran `typecheck`, `lint`, `format:check`, `vitest --project unit --project integration`                    | All pass.                                                                                              |
| Inspected packaging (`release/*.zip`, `scripts/package-release.mjs`, installers, launchers, CI, manifest) | Findings F-04, F-05, F-23, F-24.                                                                       |
| **chrome-devtools-mcp** (CLI, `--categoryExtensions`): installed `dist/extension` into Chrome 157         | Verified SW, detection, popup, settings, console; reproduced F-01 and the `unload` deprecation (F-18). |
| Local media server (`.tmp/fixtures`) as a test page                                                       | HLS + direct detection confirmed.                                                                      |
| Two parallel read-only sub-agent code reviews (native host + shared; extension)                           | Findings below. Many were **reproduced empirically** by the reviewers (flagged "verified").            |
| `modern-web-guidance` skill (consulted by the extension reviewer: dialog, spinner, dark-mode)             | Informed F-19–F-22.                                                                                    |

**Not done (needs your go-ahead, touches your system):** registering the host in HKCU and driving a real download through
real Chrome → real host; measuring a >30 s MV3 SW idle suspend. Both are Phase 6 tasks.

---

## 3. Findings

Severity: **P0** blocks release · **P1** fix before general release · **P2** polish/hardening.
"V" = reproduced (by me or a reviewer); "R" = from code reading.

### 3.1 First run / product blockers

| ID       | Sev    | Finding                                                                                                                                                                                                                                                                                                                                             | V   |
| -------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| **F-01** | **P0** | **Host missing ⇒ HLS/DASH/Mediasite "Download" silently queues forever.** In real Chrome: `startDownload` returned `ok`, task = `queued`, `interrupted:true`, **no error**, 60 s watchdog alarm armed. Popup shows "Queued", only a small "Offline" pill (`task_coordinator.ts:1582-1591`, `popup/index.ts:759-766,2073`, `lifecycle.ts:12-34`).    | V   |
| **F-02** | **P0** | **Windows ffmpeg/Node discovery fails right after the documented install** (`winget install Gyan.FFmpeg`). Chrome keeps its old `PATH`; `ffmpeg.ts:9-42` never checks WinGet links/packages, Chocolatey, Scoop; `.cmd` launcher misses fnm/Volta. Error text says "brew install ffmpeg" (`job.ts:339`). `hello` is cached forever (`server.ts:63`). | V   |
| **F-03** | P1     | No stable extension ID: manifest has no `key`, but docs/CI/installer examples hard-code `pknljchblnk…`. A user copying the documented ID gets "host not found".                                                                                                                                                                                     | R   |
| **F-04** | **P0** | **Windows installer is not shipped.** Settings UI says `node scripts/install-host.mjs …`; the `…-macos-installer.zip` contains only `.sh` scripts (`package-release.mjs:141-155`). The bundle's README tells Windows users to use "the source checkout".                                                                                            | V   |
| **F-05** | P1     | No Windows uninstaller (only `uninstall-macos.sh`). Registry key + `%LOCALAPPDATA%\VidDock` are never cleaned. `--force` is parsed but unused (`install-host.mjs:44`).                                                                                                                                                                              | R   |
| **F-06** | P1     | Host requires **system Node** (≥ 20.3 really — `AbortSignal.any` — while docs say ≥ 20; `engines` says ≥ 22.18) **and** system FFmpeg. Unacceptable for non-developers.                                                                                                                                                                             | V   |
| **F-07** | P1     | "Show in folder" reports failure on every Windows call (`explorer.exe /select` exits 1; `server.ts:44-51`).                                                                                                                                                                                                                                         | V   |
| **F-08** | P1     | Host-less direct-MP4 path: a download-complete event that wakes a cold SW is dropped → task ends `completed` with **no notification** (`index.ts:63-65`, `task_coordinator.ts:1669-1674`).                                                                                                                                                          | V   |
| **F-09** | P1     | Errors are swallowed in UI: popup shows "Error starting download" and drops `res.error` (`popup/index.ts:2104-2108`); storage-write-health warning computed but never rendered.                                                                                                                                                                     | R   |
| **F-10** | P2     | Output directory is a free-text field and the host only allows paths under `~` (`D:\Videos` rejected). No folder picker.                                                                                                                                                                                                                            | V   |

### 3.2 Security & privacy

| ID       | Sev | Finding                                                                                                                                                                                                                                                                                  | V   |
| -------- | --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| **F-11** | P1  | **Credentialed request replay from a page-controlled URL.** `sniffer.ts:106-107` matches `playeroptions` anywhere (query string included) and the SW replays method + body + `credentials:'include'` (`:166-204,243,546`). A hostile page can trigger a cookie-bearing POST to any host. | V   |
| **F-12** | P1  | **SSRF guard is literal-host only** (no DNS). `localtest.me`, single-label/`.local`/`.lan` names and redirects to them are fetched (`http.ts:242-253,355-387`, `url.ts:270-315`). Blind GETs to localhost/LAN with side effects.                                                         | V   |
| **F-13** | P1  | `file.open` accepts any path under home incl. `.bat/.exe` (`server.ts:286-291`) ⇒ UI bug becomes code execution. Should be limited to recorded `outputPath`s + media extensions.                                                                                                         | V   |
| **F-14** | P1  | **Cookie origin policy + false privacy copy.** Cookies for origins named inside an untrusted manifest are collected and sent to the host (`cookies.ts:101-139`); onboarding says "credentials never leave your browser" (`popup/index.html:224`). Wording is false.                      | V   |
| **F-15** | P1  | **Incognito unhandled**: default `spanning`; cookies read without `storeId`; SW fetches use the regular jar; task titles/URLs persisted to `storage.local`.                                                                                                                              | R   |
| **F-16** | P2  | `chrome.downloads.download` receives `item.url` with no scheme check (a `file:///` direct item went straight through) (`task_coordinator.ts:783-787,1200-1204`).                                                                                                                         | V   |
| **F-17** | P2  | `web_accessible_resources: icons/*` for `<all_urls>` is unused and lets any site fingerprint the extension. Full `Referer` incl. query is sent to every segment host. ffmpeg runs without an explicit `-protocol_whitelist`. `tabs` permission is redundant.                             | R   |

### 3.3 Correctness & reliability

| ID       | Sev | Finding                                                                                                                                                                                                                                                                   | V   |
| -------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| **F-25** | P1  | **`verifyOutput` rejects good files** (any decode stderr, e.g. "non monotonically increasing dts" ⇒ `VERIFY_FAILED`, file stranded in work dir) (`verify.ts:97`). **Init-section concatenation across changed `EXT-X-MAP`/periods corrupts output** (`plans.ts:123-140`). | V   |
| **F-26** | P1  | **Live DASH broken for common manifests**: `SegmentTemplate@duration` without `mediaPresentationDuration` ⇒ 1 segment; `S@r=-1` rejected (`dash.ts:263-320`).                                                                                                             | V   |
| **F-27** | P1  | DASH 100k segment budget counts _all_ representations → a 12 h VOD with 10 reps is rejected though only 2 are downloaded (`dash.ts:62-93`).                                                                                                                               | V   |
| **F-28** | P1  | **No retry on Windows `EPERM/EBUSY/EACCES`** during rename (Defender/indexer) → whole job fails with "permission denied" (`http.ts:705,722`, `job.ts:115-137`).                                                                                                           | R   |
| **F-29** | P1  | **SW never idles / host resident all session**: native port connects on every SW start; `webRequest` listeners on `<all_urls>` with no `types` filter plus `requestBody` on every request (`native_client.ts:34`, `index.ts:75-86`).                                      | R   |
| **F-30** | P1  | **Sniffer refetches every `.m3u8/.mpd`** with cookies (live playlists every few seconds), no Referer; 403/401 manifests vanish silently (`sniffer.ts:241-242,423-439`).                                                                                                   | V   |
| **F-31** | P1  | **MIME-only detection** floods popup with `video/mp2t`/`video/mp4` extensionless segments; `206` partials mis-size or hide real files; `Content-Range` ignored (`sniffer.ts:256-293`).                                                                                    | V   |
| **F-32** | P2  | Min Chrome is 116 but CSS uses `light-dark()` ×35 (Chrome 123) (`manifest.json:6`, `styles/tokens.css`).                                                                                                                                                                  | R   |
| **F-33** | P2  | Work dir under **Roaming** AppData; no disk-space pre-check; no ffmpeg stall timeout; no HLS segment cap (600k segments ≈ 386 MB RSS); live HLS dedupes by URL not `seq`; direct downloads can be mislabelled `.mp4`; `pruneWorkDirs` silently deletes paused jobs >24 h. | V/R |
| **F-34** | P2  | Content scripts: no `match_about_blank`; scripts not injected into already-open tabs after install; mutation observer fires on any `src`/`poster` change and `querySelectorAll('*')` per mutation (`video_detector.ts:148,351`).                                          | R   |
| **F-35** | P2  | Smaller: `HttpClient` retries credentialed URLs 5×; `tasks.list` can hit `REPLY_TOO_LARGE`; pause→resume immediately is a no-op; `sanitizeFilename` misses `COM¹/LPT¹/CONIN$`; VP9+Opus allowed in `.mp4`; dead `MEDIA_DETECTED` handler; partitioned cookies missed.     | R   |

### 3.4 Modern-platform / UX / accessibility

| ID       | Sev | Finding                                                                                                                                                                                                                                                                                     | V   |
| -------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| **F-18** | P2  | **`unload` listener** in `popup/index.ts:259` and `dashboard/index.ts:241` — Chrome DevTools "Deprecated feature used" (reproduced). `pagehide` is already registered; delete the `unload` line.                                                                                            | V   |
| **F-19** | P2  | Onboarding is a `div[role=dialog][aria-modal]` with a hand-written focus trap/`inert` toggling. Use native `<dialog>` + `showModal()`.                                                                                                                                                      | R   |
| **F-20** | P2  | Forced-colors: `.progress-fill`/status dots are background-only and vanish in Windows High Contrast. Reduced-motion turns the indeterminate bar into a solid full bar (reads as 100%).                                                                                                      | R   |
| **F-21** | P2  | Unsupported reasons live in a **disabled** button's text (unreachable by keyboard/SR). On `chrome://` pages popup says "No Media Detected" and Rescan fails silently. Popup opens a new dashboard/settings tab each click (use `openOptionsPage`/focus existing); `<a href="#">` as button. | R   |
| **F-22** | P2  | Store metadata: no `homepage_url`, `author`; CSP lacks `base-uri 'none'`; `<all_urls>` content scripts ×2 in all frames + `cookies` + `nativeMessaging` + `webRequest` will get heavy review scrutiny.                                                                                      | R   |

### 3.5 Release engineering & repo hygiene

| ID       | Sev | Finding                                                                                                                                                                                                                                                             |
| -------- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F-23** | P1  | **~12.4k lines uncommitted** (49 modified, 50 untracked, incl. `.gitattributes`, `PRIVACY.md`, all tier tests, `cookies.ts`, installer/packaging scripts). Git warns LF→CRLF on ~27 files. Release artifacts in `release/` come from a dirty tree (unreproducible). |
| **F-24** | P1  | **CI has never run** (docs admit it). The Windows job runs only `test:unit`+build+package — no integration/e2e/native handshake, no FFmpeg. macOS CI installs with the hard-coded ID.                                                                               |
| **F-36** | P2  | Stray media in repo root (`init.mp4`, `init-stream*.m4s`, `chunk-stream*.m4s`) — some test writes to `cwd` (ignored by `.gitignore`, but wrong).                                                                                                                    |
| **F-37** | P2  | Five overlapping "final/third-pass/audit/plan" reports plus `TEST_READY.md` claiming "READY" create contradictory sources of truth; `.tmp/` holds ~80 logs.                                                                                                         |

---

## 4. Implementation plan

Effort: S ≈ ≤0.5 d · M ≈ 1–2 d · L ≈ 3–5 d. Each task lists **acceptance criteria (AC)**.
Order matters: Phase 0 → 1 are sequential; Phases 2–4 can run in parallel after Phase 1.

### Phase 0 — Baseline & hygiene (≈1 d) — _do first_

| #   | Task                                                                                                                                                                                                                                                    | Size | AC                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------- |
| 0.1 | Commit `.gitattributes` **first**, then `git add --renormalize .`; then land the working tree as logical commits (core host, extension, tests, docs, release scripts). Tag nothing yet.                                                                 | S    | `git status` clean; no CRLF warnings; `npm run verify` green on the clean tree. |
| 0.2 | Fix the test that writes to `cwd` (grep `init.mp4`/`chunk-stream` in `tests/helpers/fixtures.ts`, `tests/e2e/*`); delete root media.                                                                                                                    | S    | Running the suite leaves no new untracked files.                                |
| 0.3 | Consolidate docs: keep `CHANGELOG.md`, `RELEASE_NOTES_1.1.0.md`, this plan; move `AUDIT_AND_FINAL_REPORT`, `FINAL_IMPROVEMENT_REPORT`, `VIDDOCK_IMPROVEMENT_PLAN`, `VIDDOCK_THIRD_PASS_REPORT` to `docs/archive/`; fold `TEST_READY` into `TEST_INFRA`. | S    | One source of truth; README links valid.                                        |
| 0.4 | Push a branch and **actually run CI**; fix whatever fails (never executed).                                                                                                                                                                             | M    | Green Ubuntu + macOS + Windows jobs.                                            |

### Phase 1 — First-run & Windows blockers (≈4–5 d) — _release gate_

**1.1 Honest "host not installed" experience (F-01, F-09)** — M

- `task_coordinator.startDownload`: if engine = native and the host has **never** connected this session
  (or last error is `host not found`), **reject** with a typed error `HOST_NOT_INSTALLED` instead of `queued/interrupted`.
  Keep the silent-queue behavior only for a host that was connected and then dropped.
- Popup: for non-direct items with `native.connected === false`, replace the Download button with
  "Install companion to download HLS/DASH" → opens Settings → setup panel. Promote the banner (not just the pill).
- Surface `res.error.message` in the popup instead of "Error starting download".
- `onInstalled` (reason `install`): open the Settings/setup page once.
- Watchdog must not stay armed for a task that can never start.
- **AC:** unit test for `HOST_NOT_INSTALLED`; re-run my real-Chrome repro (`startDownload` on the HLS item) → returns an error, no queued task, no alarm; UI test asserts banner + button state.

**1.2 Robust FFmpeg/Node discovery on Windows (F-02, F-06 interim)** — M

- `ffmpeg.ts`: search order = `VIDDOCK_FFMPEG` env → installer-pinned path in `host.json` → `%LOCALAPPDATA%\VidDock\bin` → `PATH` →
  `%LOCALAPPDATA%\Microsoft\WinGet\Links`, `…\WinGet\Packages\*FFmpeg*\**\bin`, `C:\ProgramData\chocolatey\bin`, `~\scoop\shims`,
  `%ProgramFiles%\ffmpeg\bin` → registry `PATH` (HKCU/HKLM `Environment`) as last resort.
- `install-host.mjs`/`install-macos.sh`: resolve and **write** `node`, `ffmpeg`, `ffprobe` absolute paths into `host.json`
  beside the launcher; launcher reads it first (checks Node ≥ 20.3).
- Make `hello` re-probe FFmpeg (short TTL, or on Settings "Test Connection"); platform-aware error text (winget/brew/apt).
- Startup version gate: refuse with a clear message if `process.versions.node` < 20.3 (and report in `hello`).
- **AC:** test that spawns the built host with `PATH=C:\Windows\System32` and still finds the winget ffmpeg; unit tests for each search root; error message differs per OS.

**1.3 Ship a working Windows installer + uninstaller (F-04, F-05)** — M

- Rename artifact to `VidDock-vX-companion-<os>.zip` (or one zip with both); include `install-host.mjs`, `uninstall-host.mjs`
  (removes HKCU keys for Chrome/Edge/Brave, `%LOCALAPPDATA%\VidDock\host`, optionally work dir), `verify-installation.ps1/.mjs`.
- Provide `install.cmd`/`install.ps1` wrappers so the command in Settings works from the unzipped folder;
  make Settings show a path-agnostic command (and Copy button).
- Implement or remove `--force`; fix README/INSTALLATION/bundle README.
- **AC:** CI Windows job unzips the release artifact into a temp dir, runs the installer with a test ID, performs a stdio handshake, runs uninstall, asserts registry + files gone.

**1.4 Stable extension ID (F-03)** — S

- Generate a dev key, add `"key"` to `apps/extension/manifest.json` (keep the private key out of the repo), and record the derived ID.
- Host manifest `allowed_origins` supports a list (dev ID + CWS ID once published). Replace the hard-coded ID in CI/docs with the real one.
- **AC:** `chrome-devtools list_extensions` shows the documented ID when loaded from any path.

**1.5 Fix reveal/open (F-07, F-13)** — S

- Windows `reveal`: resolve on successful `spawn`, ignore explorer's exit code. `open`/`reveal`: only paths in the task store
  (`outputPath`) and a media-extension allowlist.
- **AC:** tests for `.bat`/`.exe`/non-task paths rejected; Windows reveal returns ok.

**1.6 Don't drop completion events (F-08)** — S

- `chrome.downloads.onChanged` listener must `await init()` (or buffer deltas); `reconcileChromeTasks` should notify tasks
  that finished while the worker was cold.
- **AC:** cold-worker unit test emits exactly one notification.

### Phase 2 — Security hardening (≈4 d, parallelizable with 3 & 4)

| #   | Task (finding)                                                                                                                                                                                                                                                                               | Size | AC                                                                                                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 2.1 | **SSRF (F-12):** resolve with `dns.lookup(all:true)`, deny private/loopback/link-local for every address; pin connect to the vetted IP (undici `Agent` `connect.lookup`) to close rebinding; reject single-label/`.local`/`.lan`/`.internal` when primary is public; re-check each redirect. | M    | Tests with `localtest.me`-style fixture + redirect-to-loopback are blocked; loopback test pages still work when primary is loopback. |
| 2.2 | **Replay (F-11):** only replay **GET**; anchor Mediasite matching to `/PlayerService.svc/json/GetPlayerOptions` / `/api/v1/player/options` on the tab's site or a Mediasite host; drop body/method replay otherwise.                                                                         | S    | Test: `fetch('https://bank/x?playeroptions',{method:'POST'})` is never replayed.                                                     |
| 2.3 | **Cookie policy + copy (F-14):** limit manifest-derived cookie origins to the page's registrable domain (else prompt once, per origin); fix onboarding/PRIVACY wording to "stays on this computer"; verify host strips cookies on cross-origin redirects.                                    | M    | Probe test (`.agents` probe4 equivalent) moved into the suite; copy reviewed.                                                        |
| 2.4 | **Incognito (F-15):** `"incognito": "not_allowed"` (simplest) or `split` + `storeId` plumbing.                                                                                                                                                                                               | S    | Manifest verified; no incognito code path writes to `storage.local`.                                                                 |
| 2.5 | **Scheme validation (F-16):** `isHttpUrl` at item creation and before `chrome.downloads.download`.                                                                                                                                                                                           | S    | `file:`/`data:`/`blob:` direct items rejected.                                                                                       |
| 2.6 | **Surface trim (F-17):** remove `web_accessible_resources`; strip query string from `Referer` for third-party hosts (keep for same-origin); explicit `-protocol_whitelist file,pipe,crypto` in all ffmpeg invocations; drop `tabs` if no API needs it; add `base-uri 'none'`.                | S    | Manifest diff reviewed; `chrome-devtools` probe: `fetch(chrome-extension://<id>/icons/icon-16.png)` from a page fails.               |
| 2.7 | Threat-model refresh in `docs/SECURITY.md` + a `SECURITY.md` disclosure contact that is monitored.                                                                                                                                                                                           | S    | Docs match behavior.                                                                                                                 |

### Phase 3 — Pipeline correctness & reliability (≈6–7 d)

| #    | Task (finding)                                                                                                                                                                                                                                                                                                                                             | Size | AC                                                                                     |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------- |
| 3.1  | **Verification policy (F-25):** fail only on non-zero exit, missing streams, or duration shortfall; downgrade decode warnings to a recorded warning; **always keep the output** and offer "Save anyway" on a soft failure; sample >2 decode windows.                                                                                                       | M    | Discontinuity/ad-stitched TS fixture completes with a warning.                         |
| 3.2  | **Init/period joins (F-25):** split at `EXT-X-MAP`/period/parameter changes and join via concat demuxer (or fail clearly instead of corrupting).                                                                                                                                                                                                           | L    | Two-init fMP4 fixture yields correct frame count; ffprobe clean.                       |
| 3.3  | **Live DASH (F-26):** compute segment numbers from `availabilityStartTime`/`timeShiftBufferDepth`/now; extend `r=-1` to live edge.                                                                                                                                                                                                                         | M    | New dynamic MPD fixtures.                                                              |
| 3.4  | **DASH budget lazily per selected representation (F-27).** HLS cap (~200k segments).                                                                                                                                                                                                                                                                       | S    | 12 h/10-rep fixture passes; 600k-segment playlist rejected quickly.                    |
| 3.5  | **Windows FS resilience (F-28, F-33):** `graceful-fs`-style retry (10×, 50–500 ms) on `EPERM/EBUSY/EACCES` for rename/open, treat as retryable; move work root to `%LOCALAPPDATA%` (migrate or purge `work-v2`); free-space pre-check; delete parts as assembled.                                                                                          | M    | Fault-injected rename test; ENOSPC maps to a clear error.                              |
| 3.6  | **ffmpeg watchdog:** idle/stall timeout in `runFfmpeg`; map ENOSPC; min-version check; `-fflags` applied to all inputs; avoid VP9+Opus in `.mp4` under Auto.                                                                                                                                                                                               | S    | Stalled-child test; container selection tests updated.                                 |
| 3.7  | **Live HLS dedupe by `seq`/byte-range, not URL (F-33).**                                                                                                                                                                                                                                                                                                   | S    | Re-signed-URL live fixture downloads each segment once.                                |
| 3.8  | **Sniffer quality (F-30, F-31):** skip refetch when the dedupe key was seen within a TTL; surface 401/403 manifests as "needs page context" instead of dropping; reject `video/mp2t`/`iso.segment`; parse `Content-Range` total; ignore non-zero-start 206.                                                                                                | M    | Tests for each case from the review.                                                   |
| 3.9  | **SW footprint (F-29):** connect to host lazily (UI open / native task); disconnect when idle; `types` filter on `webRequest`; move `requestBody` to a Mediasite-only listener.                                                                                                                                                                            | M    | Real-Chrome check: SW suspends after ~30 s idle (see 6.3); no host process while idle. |
| 3.10 | Remaining P2 items (F-33–F-35): mislabelled direct extension probe, `pruneWorkDirs` policy + notice, credentialed-URL retry, `REPLY_TOO_LARGE` paging, pause→resume race, reserved-name list, partitioned cookies, remove dead `MEDIA_DETECTED`, content-script mutation filtering, `match_about_blank`, programmatic injection into open tabs on install. | M–L  | Each with a regression test.                                                           |

### Phase 4 — Modern-platform, a11y & UX polish (≈3 d, parallel)

| #   | Task                                                                                                                                                                                                 | AC                                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 4.1 | Delete `unload` listeners (popup, dashboard) — `pagehide` already covers it (F-18).                                                                                                                  | DevTools console shows no "Deprecated feature used" on popup/dashboard.             |
| 4.2 | Replace onboarding `div[role=dialog]` + manual trap with `<dialog>`/`showModal()` (native inert, Esc, top layer) (F-19).                                                                             | Existing onboarding/ui tests updated; focus returns to opener.                      |
| 4.3 | Set `minimum_chrome_version` to **123** (or add `prefers-color-scheme` fallbacks) (F-32).                                                                                                            | Manifest + docs agree.                                                              |
| 4.4 | `forced-colors`: borders/`CanvasText` for progress fill and status dots; reduced-motion: keep indeterminate bar visibly indeterminate (F-20).                                                        | Emulate `forced-colors` + `prefers-reduced-motion` via `chrome-devtools emulate`.   |
| 4.5 | Replace "reason in disabled button" with focusable `aria-disabled` + described-by text; handle `chrome://`/Web-Store pages with a specific empty state; use `openOptionsPage`/focus-existing (F-21). | UI harness assertions.                                                              |
| 4.6 | Render the storage-health warning; add native **folder picker** via host (PowerShell `FolderBrowserDialog` / `osascript` / `zenity`) and allow user-chosen roots (explicit opt-in) (F-10).           | Selecting a folder updates settings; paths outside `~` are accepted only if chosen. |
| 4.7 | Store metadata: `homepage_url`, `author`, descriptions; optional `default_locale`; permission-justification doc re-verified (F-22).                                                                  | `CHROMEWEBSTORE.md` matches manifest.                                               |

### Phase 5 — Distribution: make it install like a real app (≈5–7 d)

**5.1 Zero-prerequisite companion (F-06)** — L

- Build the host as a **single executable** (Node SEA / `postject`, per OS/arch) so users need no Node.
- FFmpeg strategy (decide — see §6): (a) _preferred_ first-run **download with pinned SHA-256** of an official build into
  `%LOCALAPPDATA%\VidDock\bin` with a consent prompt and the license notice, or (b) bundle. Note the layout compositing
  (hstack/PiP) **re-encodes** with libx264, so an LGPL-only build is not enough; a GPL build requires GPL compliance if redistributed.
- **AC:** on a clean Windows 11 VM with no Node/FFmpeg: run installer → Settings shows Connected + FFmpeg OK → HLS download completes.

**5.2 One-click installers** — L

- Windows: Inno Setup/MSIX-less installer (per-user, no admin) that installs the host, registers HKCU for Chrome/Edge/Brave, and ships an uninstaller entry. macOS: signed/notarized `.pkg` (or documented `xattr` fallback if unsigned). Linux: tar + installer script.
- Host/extension **version handshake**: Settings shows "Companion outdated — update" when protocol/semver mismatch.
- **AC:** installer + uninstaller tested on clean VMs.

**5.3 Extension distribution** — M

- Recommended for "self-hosted but friction-free": publish to the **Chrome Web Store as _Unlisted_** (avoids the "Disable developer mode extensions" nag; self-hosted force-install is not viable on non-managed Windows/macOS Chrome). Keep the GitHub zip for Load-unpacked.
- Prepare listing: screenshots (1280×800), privacy URL (host `PRIVACY.md`), monitored contact, single-purpose statement, permission justifications. Add the store ID to host `allowed_origins`.

**5.4 Release pipeline** — M

- Build artifacts only from a tagged clean commit in CI; publish checksums + provenance attestation; code-sign Windows exe/installer if a cert is available.
- Windows CI: run integration + e2e + host handshake with FFmpeg (`choco install ffmpeg`), plus the unzip-install-uninstall test from 1.3.

### Phase 6 — Test-coverage gaps the green suite hides (≈3 d)

| #   | Task                                                                                                                                                                                                                                                                                                                                                 |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6.1 | **Real Chrome ↔ real host E2E** (Playwright persistent context or chrome-devtools-mcp): register a throwaway host manifest (temp HKCU key / temp dir, cleaned up), load the extension, play the fixture HLS page, click Download, assert file in output dir and `ffprobe` OK, assert reveal/notification. This is the single biggest uncovered path. |
| 6.2 | Run `lighthouse_audit` (snapshot mode) and `a11y-debugging` skill checks on popup/dashboard/settings; add `forced-colors` and reduced-motion emulation runs.                                                                                                                                                                                         |
| 6.3 | **MV3 lifetime test:** idle the SW > 30 s with and without an active native download; assert rehydration and watchdog recovery; record SW wake counts under a busy page (chrome-devtools performance trace).                                                                                                                                         |
| 6.4 | Content-script cost on heavy pages (trace + `take_heapsnapshot`/`memory-leak-debugging` skill) — verify no leak across SPA navigations.                                                                                                                                                                                                              |
| 6.5 | Public-stream compatibility matrix (Apple bipbop HLS, Bitmovin/Akamai DASH test vectors, Big Buck Bunny, a Mediasite demo if available) run nightly; record pass/fail in docs.                                                                                                                                                                       |
| 6.6 | Clean-VM smoke script for Windows 11 / macOS / Ubuntu following only the README.                                                                                                                                                                                                                                                                     |

### Phase 7 — Post-release / optional

- Tray companion (only if "downloads continue after closing Chrome" is wanted): small always-on service; native host becomes a thin relay.
- Firefox/Edge/Brave parity (Edge/Brave already via `--all-browsers`; Firefox needs `browser_specific_settings` + different native-messaging registration).
- Real DASH multi-period rewrite (currently explicit `UNSUPPORTED_MULTIPERIOD`), queue reorder, bandwidth limit.
- Out of scope unless you decide otherwise: site-specific extractors (YouTube etc. — a yt-dlp integration would be a different product), DRM (never).

---

## 5. Suggested milestones

| Milestone                              | Contents                                | Exit criteria                                                                                             |
| -------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **M0 — Clean baseline**                | Phase 0                                 | Clean tree, green CI on 3 OSes.                                                                           |
| **M1 — "Works on Windows"** (v1.2)     | Phase 1 + 2.1–2.5 + 4.1                 | A technical user on Windows can install from the zip and complete HLS/DASH downloads; no silent failures. |
| **M2 — "Trustworthy"**                 | Rest of Phase 2, Phase 3, Phase 6.1–6.3 | Security review items closed; real-Chrome↔host E2E in CI.                                                 |
| **M3 — "Installs like an app"** (v2.0) | Phase 5, rest of Phase 4/6              | Clean-VM install with no prerequisites; CWS unlisted listing approved.                                    |

## 6. Decisions needed from you

1. **Distribution channel:** CWS Unlisted (recommended) vs. GitHub zip only (keeps dev-mode nag).
2. **FFmpeg strategy:** download-on-first-run with pinned checksum (recommended) vs. bundle (GPL obligations) vs. require user install (current).
3. **Output folder policy:** keep "inside home only" or allow user-chosen roots via the host's folder picker.
4. **Scope:** stay Mediasite/HLS/DASH/direct-focused (recommended for v2.0), or invest in site extractors.
5. **Browsers:** Chrome-only for 2.0, or commit to Firefox.
6. **Permission to run** the real-host registration test on this machine (writes a temporary HKCU key + `%LOCALAPPDATA%` dir, removed after).

## 7. Housekeeping notes from this review

- Review scratch artifacts live under `.tmp/review/` (gitignored). The host reviewer left `.tmp/review/out/` containing Windows
  reserved-name artifacts (`nul.mp4` etc.) that may need `rd /s /q "\\?\<path>"` to remove.
- The chrome-devtools-mcp daemon and my local test server were stopped after the review.
- Prior reports claim "release-ready"; this review disagrees for the reasons in §3.1/§3.5. The 815-test pass is real,
  but those tests mock Chrome and run the host in-process, so they do not cover F-01, F-02, F-04, F-07 or F-29.
