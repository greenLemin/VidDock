# VidDock — Second-Pass Improvement Plan (Verified Defects & Hardening)

**Date:** 2026-11-03
**Baseline commit:** `42daa54`
**Working tree:** dirty (prior mission's changes + new test files preserved; nothing reverted)
**Author:** Lead architect (orchestrator)

---

## 1. Executive assessment

VidDock is a substantial, well-structured MV3 extension + native messaging host. The prior engineering
pass added real features (Shadow DOM detection, poster thumbnails, selective batch download, WCAG token
work, Windows launcher, broad test coverage). All baseline gates are green:

| Gate               | Command             | Baseline result                         |
| :----------------- | :------------------ | :-------------------------------------- |
| Typecheck          | `npm run typecheck` | PASS (exit 0)                           |
| Lint               | `npm run lint`      | PASS (exit 0)                           |
| Unit + integration | `npm test`          | 35 files, **498/498 pass**              |
| E2E                | `npm run test:e2e`  | 31/31 runner checks, **90/90 E2E pass** |

However, independent audits found that several defects explicitly claimed as fixed in
`docs/AUDIT_AND_FINAL_REPORT.md` are still present, and some tests give false confidence by mocking APIs
with a shape the browser never emits. The product is therefore **green but not as safe as documented**.
The highest-risk issues are credential handling, a Windows shell-injection surface, stuck download
progress, and state-machine races that can permanently strand downloads.

This plan fixes verified defects first (P0/P1), then applies targeted UX/polish, then re-verifies with
real browser rendering and independent review.

---

## 2. Current architecture (verified)

- `apps/extension` — MV3 service worker (`background/`), content detectors (`content/`), popup,
  dashboard, settings, shared CSS tokens.
- `packages/native-host` — stdio native messaging host: task manager, HTTP engine, HLS/DASH planning,
  AES-128 clear-key decrypt, FFmpeg remux/verify.
- `packages/shared` — protocol types + validators, HLS/DASH/Mediasite parsers, URL and filename utils.
- `tests` — Vitest unit/integration + 5-tier E2E against a synthetic media server.

Key flows: network sniffer + DOM detectors → `TabMediaStore` → popup/`TaskCoordinator` → either Chrome
`downloads` (direct files) or native host (HLS/DASH/Mediasite) → FFmpeg remux → verification.

---

## 3. Confirmed defects (evidence-based)

Each item below was verified against the current working tree; file:line references are from this audit.

| ID      |  Sev   | Defect                                                                                                                                                                                                                                                                   | Evidence                                                                                               |
| :------ | :----: | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| SEC-1   | **P0** | One `Cookie` header is persisted in `chrome.storage.local`, broadcast to every extension page, and sent to **every** track/subtitle origin in `cookieOrigins`. Cookies for secondary track/CDN hosts are never collected.                                                | `task_coordinator.ts:208-214, 432-438, 977-985`; `http.ts:55-68`; contradictory comment `types.ts:167` |
| SEC-2   | **P0** | Windows FFmpeg/ffprobe discovery accepts `.cmd`/`.bat`, then spawns them with `shell: true`. Arguments are concatenated unescaped (Node emits `DEP0190` during tests), and titles/labels are page-controlled.                                                            | `ffmpeg.ts:48, 72-73, 88-89`                                                                           |
| REL-1   | **P1** | Chrome direct-download progress reads `delta.bytesReceived`, which does not exist on `DownloadDelta`. Progress stays at 0 / jumps; the test fabricates the field.                                                                                                        | `task_coordinator.ts:853-875`; `node_modules/@types/chrome` `DownloadDelta`                            |
| REL-2   | **P1** | `TaskCoordinator.init()` sets `initialized = true` before awaiting storage. Concurrent callers see empty tasks/default settings; port snapshot is empty; queued native tasks are not resumed until the next alarm.                                                       | `task_coordinator.ts:57-99, 109-112`                                                                   |
| REL-3   | **P1** | `chrome.downloads.onChanged` is registered inside async `init()`, not at module top level. Tasks are inserted **after** `downloads.download()` resolves. Persisted Chrome tasks are never reconciled on startup.                                                         | `task_coordinator.ts:96-98, 403-428, 754-787`                                                          |
| REL-4   | **P1** | Download quality `ref` equals the manifest URL for DOM/Mediasite items; it is forwarded as `variantUrl`/`videoRepId`, causing host rejection for HLS masters ("Expected a media playlist…") and DASH.                                                                    | `sniffer.ts:332-343, 388-401`; `task_coordinator.ts:470-485, 245-267`; `plans.ts:145-149, 284-290`     |
| REL-5   | **P1** | A user-cancelled Chrome download turns into `failed` + failure notification when Chrome emits `interrupted`; native terminal states can also be overwritten by late updates.                                                                                             | `task_coordinator.ts:828-850, 789-816`; `state.ts:4-14`                                                |
| REL-6   | **P2** | Native client handshake failure/timeout leaves `port` non-null and schedules no reconnect; the client can stay "disconnected" forever.                                                                                                                                   | `native_client.ts:46-84, 121-131`                                                                      |
| REL-7   | **P2** | Popup sets `uiPort = null` on disconnect without reconnecting; dashboard has no `onDisconnect` and no polling. After SW suspension progress freezes.                                                                                                                     | `popup/index.ts:176-221`; `dashboard/index.ts:188-211`                                                 |
| STORE-1 | **P2** | Media store `addMediaItem` vs `clearTabMedia` is unserialized; a navigation can erase a fresh item or a stale add can resurrect one. Phantom blob deletion emits no removal event.                                                                                       | `media_store.ts:56-157`                                                                                |
| STORE-2 | **P2** | SPA route prune compares origin+pathname only (ignores query/hash); `frameId` is never written by production code; items with empty `pageUrl` are never pruned.                                                                                                          | `media_store.ts:169-185`                                                                               |
| STORE-3 | **P2** | `dedupeKey` strips `t`, `e`, `exp`, `range`, `cb` unconditionally (can collapse distinct clips) while leaving `access_token`/`auth_key`/`jwt` (token rotation duplicates). Merge never refreshes `url`/`ref` to the newest signed URL.                                   | `url.ts:14-37, 159-167`; `media_store.ts:75-123`                                                       |
| SNIFF-1 | **P1** | Every HLS child/media playlist is added as its own card; `init.mp4` / `chunk-*.mp4` pass `IS_DIRECT` before the Content-Length filter can reject them.                                                                                                                   | `sniffer.ts:26-33, 57-96, 122-137`                                                                     |
| SNIFF-2 | **P2** | `processingUrls` is global, so the same stream opened in two tabs is only detected in one; manifest fetch has no timeout.                                                                                                                                                | `sniffer.ts:36, 113-116`                                                                               |
| DET-1   | **P2** | Detector re-emission signature excludes poster/title; listeners are re-added on every scan; shadow observers accumulate on detached hosts.                                                                                                                               | `video_detector.ts:214, 262, 355-386`                                                                  |
| DET-2   | **P2** | Mediasite slide-only fallback permanently sets `reported = true`, blocking real stream JSON inserted later; network fallback refetches with GET, losing POST body.                                                                                                       | `mediasite_detector.ts:58-60, 116-158`; `sniffer.ts:211-230`                                           |
| UX-1    | **P2** | Subtitle selection (`subtitleIds`) is sent but ignored; direct "Audio Only" downloads full video; `preferredQuality` is not used as the default; `minDirectBytes`/`segmentToleranceRate` are not applied; host `maxSimultaneous` config is only sent on settings change. | `popup/index.ts:558-574, 1214-1246`; `task_coordinator.ts:245-267, 494-519, 135-143`; `sniffer.ts:90`  |
| HOST-1  | **P2** | Host shutdown does not wait for in-flight jobs/FFmpeg; abort reasons can persist across runs; live stop/pause semantics can mis-handle partial output.                                                                                                                   | `manager.ts`, `job.ts`, `server.ts` (see review notes)                                                 |
| HOST-2  | **P2** | Multi-period DASH is raw-concatenated; only fixture-compatible manifests are safe. Distinct init/timestamp periods can produce invalid output.                                                                                                                           | `plans.ts` / `job.ts` multi-period path; fixture uses identical init                                   |

Assumptions that are **not** counted as defects: closed shadow roots, WebRTC/canvas-only streams, DRM
circumvention (all documented boundaries).

---

## 4. Fix contracts

### 4.1 Credentials (SEC-1)

- `RequestHeaders` gains `cookies?: Record<string, string>` mapping **origin** → `Cookie` header value.
  Legacy `cookie` remains accepted by the host for compatibility but the extension stops sending it.
- The extension collects cookies **per origin** for: manifest URL, every HLS variant/audio ref, every
  DASH track URL, every subtitle URL, and the page origin. Each origin gets only its own cookies.
- `persistTasks()` and every UI broadcast strip `request.headers.cookie` / `request.headers.cookies`.
  An in-memory copy retains them for the current SW lifetime. On retry/resume after SW restart,
  credentials are re-collected from `task.request` URLs before submission.
- Host builds an origin→cookie map, applies it only to matching origins (and redirect hops of the same
  origin), and never sends the primary site's cookie to a different track origin.
- Protocol validation caps entries and validates keys as http(s) origins and values as safe header values.

### 4.2 Process execution (SEC-2)

- Windows discovery accepts only real executables (`.exe`, or an explicit file with no batch extension).
- `.cmd`/`.bat` binaries are rejected with a clear diagnostic; **all** spawns use `shell: false`.
- Do not pass page-controlled metadata to any shell.

### 4.3 Chrome download tracking (REL-1/3)

- Register `chrome.downloads.onChanged` synchronously at module load.
- While a Chrome task is active, poll `chrome.downloads.search({ id })` every ~750 ms; map
  `bytesReceived`/`totalBytes`/`fileSize` to progress. `onChanged` handles state/pause/filename only.
- Insert the task before or immediately after `download()`, buffer early deltas by download id, and
  reconcile persisted Chrome tasks with `downloads.search()` at init.

### 4.4 State machine (REL-2/5)

- `init()` caches and returns one promise; all entry points await it.
- `cancelled` is terminal unless the user explicitly starts/retries; late Chrome/native events may not
  overwrite it. Add a `cancelledByUser` guard.
- Copy host `warnings` into the persisted task; re-send host config (`maxSimultaneous`) after reconnect.

### 4.5 Media detection (REL-4/SNIFF-1/2/STORE-*)

- Only pass `variantUrl`/`videoRepId` when the ref is a genuine child identifier (not the manifest URL).
  Host also treats `variantUrl === url` as "auto".
- HLS: parse before adding; if the manifest is a media playlist and a master already exists for that tab,
  suppress it. When a master is added, evict child items that are its variants. Do not add direct media
  on `onBeforeRequest`; wait for headers and enforce `minDirectBytes` plus segment/init patterns.
- Serialize per-tab store mutations with a per-tab generation token; on merge refresh URLs/refs and emit
  removal events for pruned items.
- Route key includes normalized query + hash; persist `frameId` on detected items; prune items with no
  page URL on navigation.
- `dedupeKey` strips a parameter only when its name is volatile **and** its value looks like a signature
  or expiry; preserve short semantic values. Add `access_token`, `auth_key`, `jwt`, `hdnts`, `X-Amz-*`.

### 4.6 Detectors (DET-1/2)

- Signature includes poster/title/currentSrc; hook elements via `WeakSet`; prune observers for detached
  hosts; include a source/index in the signature for duplicate `<video>` elements on one URL.
- Mediasite: slides-only report is provisional; keep observing/rescanning until streams arrive; use the
  observed request method/body for `GetPlayerOptions` when available; verify derived HLS before adding.

### 4.7 UX (UX-1)

- Apply `settings.preferredQuality` when preselecting quality.
- Filter subtitles by `subtitleIds`; honour "none".
- Offer "Audio Only" only when a real audio track exists (or for audio-only media).
- Apply `minDirectBytes` and `segmentToleranceRate`; send all settings to the host on every connect.
- Reconnect UI ports with backoff and re-fetch state; dashboard polls while active.

### 4.8 Native host (HOST-1/2)

- Track running jobs/child processes; on stdin EOF/shutdown, drain or kill deterministically, flush
  stdout, then exit with a bounded timeout.
- Reset abort reason/stopped flags per run; distinguish pause from stop/cancel.
- Multi-period DASH: if periods have incompatible init segments/timelines that cannot be safely joined,
  fail with a clear `UNSUPPORTED_MULTIPERIOD` error instead of emitting corrupt output (unless a correct
  per-period remux is implemented and verified).

---

## 5. Task graph & ownership

All work preserves the dirty working tree; no resets, no commits, no pushes.

| Task                         | Priority | Depends on | Files (owner)                                                                                 | Acceptance                                                                                             |
| :--------------------------- | :------: | :--------- | :-------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| T1 Credentials protocol      |    P0    | —          | `shared/types.ts`, `shared/protocol.ts`, `native-host/http.ts`, `background/cookies.ts` (new) | Per-origin cookies only; persisted tasks contain no credentials; tests prove cross-origin isolation    |
| T2 Windows exec hardening    |    P0    | —          | `native-host/ffmpeg.ts`                                                                       | No `shell: true`; `.cmd/.bat` rejected; tests pass with `DEP0190` gone                                 |
| T3 Chrome download tracking  |    P1    | —          | `background/task_coordinator.ts`, `background/index.ts`                                       | Live progress from `downloads.search`; early events buffered; restart reconciliation                   |
| T4 Coordinator state machine |    P1    | T3         | `background/task_coordinator.ts`, `shared/state.ts`                                           | One init promise; cancel is terminal; warnings surfaced; config re-sent                                |
| T5 Quality ref correctness   |    P1    | —          | `background/task_coordinator.ts`, `sniffer.ts`, `native-host/plans.ts`                        | DOM/Mediasite HLS/DASH downloads succeed when ref === manifest URL                                     |
| T6 Media store + URL dedupe  |    P1    | —          | `background/media_store.ts`, `shared/url.ts`                                                  | Serialized per-tab writes; query/hash route pruning; semantic params preserved; fresh signed URLs used |
| T7 Sniffer stream graph      |    P1    | T6         | `background/sniffer.ts`                                                                       | No child-playlist/init-segment cards; no direct add before header threshold; per-tab in-flight         |
| T8 Detector correctness      |    P2    | —          | `content/video_detector.ts`, `content/mediasite_detector.ts`                                  | Poster updates emitted once; no listener/observer leaks; Mediasite recovers after slides-only          |
| T9 UI ports + settings       |    P2    | T4         | `popup/index.ts`, `dashboard/index.ts`, `background/index.ts`                                 | Reconnect + refresh; preferred quality/subtitles/audio-only/min bytes applied                          |
| T10 Host lifecycle           |    P2    | T1/T2      | `native-host/job.ts`, `manager.ts`, `server.ts`, `plans.ts`                                   | Shutdown drains; abort state reset; unsafe multi-period rejected clearly                               |
| T11 Regression tests         |    P1    | T1–T10     | `apps/extension/tests`, `packages/*/tests`, `tests/`                                          | Each fixed defect has a failing-before/passing-after test with realistic API shapes                    |
| T12 Browser verification     |    P1    | T9         | `scripts/` + Playwright                                                                       | Screenshots + computed styles + keyboard/ARIA checks on all 3 pages, light/dark, 380px                 |
| T13 Independent review       |    P1    | T1–T12     | —                                                                                             | Reviewer finds no unresolved P0/P1; evidence recorded                                                  |

### Parallel execution strategy

- **Wave 1 (parallel):** T1, T2, T5, T6, T8.
- **Wave 2 (parallel, after T1/T6 interfaces settle):** T3, T4, T7, T10.
- **Wave 3:** T9 (needs T4), T11 throughout, T12 after T9.
- **Wave 4:** T13 independent review + fix cycle + full gates.

Writers must not touch files outside their ownership without orchestrator approval. Shared interface
files (`types.ts`, `protocol.ts`) are changed once, in T1, before dependent work starts.

---

## 6. Verification requirements

1. `npm run typecheck`, `npm run lint`, `npm test`, `npm run test:e2e` all pass.
2. New regression tests fail against the old behavior (or assert the previously-untested realistic shape).
3. Playwright renders popup/dashboard/settings at 380px and desktop, light/dark; no clipping, no contrast
   regressions; screenshots archived under `docs/verification/`.
4. Native host E2E: real `.mjs`/launcher handshake, cookie-isolation integration test with two origins,
   resume/abort/shutdown tests.
5. Independent reviewer inspects the diff and records findings; all P0/P1 findings resolved.

---

## 7. Risks & mitigations

- **Protocol change ripple:** keep `cookie` backward-compatible in the validator/host; extension and host
  ship together, but old persisted tasks must still load.
- **Download progress polling timer:** use one timer per active Chrome task, clear on terminal state and
  on service-worker suspend; do not wake the worker needlessly.
- **Store serialization deadlocks:** use a simple promise chain per tab with `finally` cleanup.
- **Test flakiness:** avoid time-based assertions; inject clocks/intervals.
- **Scope creep:** do not rewrite parsers or the mux engine; only guard unsafe cases.

---

## 8. Deferred / rejected

- Closed shadow roots, WebRTC/canvas-only capture, DRM bypass — out of scope by design.
- Full per-period DASH timestamp rewrite — defer; reject clearly unless evidence justifies the rewrite.
- New downloader protocols (e.g. arbitrary DRM-free DASH live with period transitions) — defer.
- Cosmetic re-theming — only targeted polish tied to observed issues.

---

## 9. Progress tracking

| Task                      | Status   | Notes                                                                               |
| :------------------------ | :------- | :---------------------------------------------------------------------------------- |
| Baseline audit            | Complete | 498 + 90 + 31 green; defects verified                                               |
| T1 Credentials            | Queued   |                                                                                     |
| T2 Windows exec           | Queued   |                                                                                     |
| T3 Chrome tracking        | Queued   |                                                                                     |
| T4 State machine          | Queued   |                                                                                     |
| T5 Quality refs           | Queued   |                                                                                     |
| T6 Store/URL              | Queued   |                                                                                     |
| T7 Sniffer graph          | Queued   |                                                                                     |
| T8 Detectors              | Queued   |                                                                                     |
| T9 UI/settings            | Queued   |                                                                                     |
| T10 Host lifecycle        | Queued   |                                                                                     |
| T11 Regression tests      | Complete | 697 unit/integration tests; realistic Chrome/protocol mocks                         |
| T12 Browser verification  | Complete | 100 UI checks + 57 empirical + 23 real-extension checks                             |
| T13 Independent review    | Complete | Final verdict: ship; no P0/P1                                                       |
| T14 Live lifecycle safety | Complete | Stop/Cancel/Pause precedence; live pause/resume unsupported; no post-cancel publish |
| T15 UI truthfulness       | Complete | Failed percent, loading/error, ARIA tabs, live host status, switch contrast         |

## 10. Final execution addendum

All T1–T15 work is implemented and verified. Final gate results:

- `npm run typecheck` → 0 errors
- `npm run lint` → 0 errors/warnings
- `npm run format:check` → pass
- `npm test` → 41 files, **697/697** tests
- `npm run test:e2e` → **31/31** runner checks + **90/90** Vitest E2E
- `npm run test:extension` → **23/23** real Chromium extension checks
- `node scripts/verify_ui.mjs` → **100/100**
- `node scripts/test_m2_empirical_browser.mjs` → **57/57**
- `npm run build` + native installer live probe → pass (protocol 3)

Deliberate product decisions made during the pass:

1. Live pause/resume is unsupported. The host rejects it, the dashboard offers **Stop & Save** or
   **Start New**, and resume can never silently continue from an advanced DVR window.
2. Cancel is terminal: Stop & Save after Cancel is ignored and cannot publish a partial file.
3. Unsafe multi-period DASH joins fail with `UNSUPPORTED_MULTIPERIOD` rather than producing corrupt output.
4. Per-origin cookies are the only credential model; the legacy single cookie is accepted only for the
   primary track origin and is never emitted by the extension.

Deferred work is recorded in `docs/FINAL_IMPROVEMENT_REPORT.md` §5. The prior first-pass report has been
annotated with corrections where its claims were disproven.
