# VidDock — Second-Pass Audit, Hardening & Verification Report

**Date:** 2026-11-03
**Baseline commit:** `42daa54`
**Working tree:** uncommitted changes preserved; no commits, pushes, or releases were made
**Final verdict:** **Ship-ready for the verified scope** — all P0/P1 findings closed, all gates green.
**Third-pass note (2026-11-03):** release packaging/versioning, CI browser provisioning, store paperwork, and
documentation truth corrections for the 1.1.0 release are recorded in `docs/RELEASE_NOTES_1.1.0.md`. A few
statements in this report are superseded there (stale artifact sizes, the "0 skipped" phrasing, and
macOS-only platform wording that appears in older companion documents).

---

## 1. Executive summary

The first-pass report (`docs/AUDIT_AND_FINAL_REPORT.md`) was accurate about breadth but wrong about several
specific fixes. Its test suite was green while the product still had:

- a Chrome download progress implementation that read a field the browser never emits,
- a single cookie header persisted to disk and sent to unrelated origins,
- `cmd.exe`-based execution paths on Windows,
- duplicate HLS child-playlist cards,
- stuck/cancel-resurrecting task races,
- live-recording lifecycle paths that could publish a file after Cancel,
- an "Audio Only" option that downloaded full video,
- accessibility/UI states that reported false progress.

This pass independently verified those defects, fixed them, added realistic regression tests, and validated
the result in a real Chromium instance with the unpacked extension loaded.

**Final automated evidence**

| Gate                                        | Result                                           |
| :------------------------------------------ | :----------------------------------------------- |
| TypeScript                                  | `tsc --noEmit` → 0 errors                        |
| ESLint                                      | `eslint .` → 0 errors, 0 warnings                |
| Prettier                                    | `prettier --check .` → pass                      |
| Unit + integration                          | **41 files, 697/697 tests pass**                 |
| E2E (synthetic media server)                | **90/90 Vitest E2E tests + 31/31 runner checks** |
| Real unpacked extension (Chromium)          | **23/23 checks pass**                            |
| Rendered UI audit (light/dark, 380–1280 px) | **100/100 checks pass**                          |
| Empirical Chromium accessibility/stress     | **57/57 checks pass**                            |
| Native host build + installer probe         | pass; live stdio handshake reports protocol 3    |

---

## 2. What was actually broken (verified, not assumed)

Each item below was reproduced by reading the current code and, where possible, by a failing test or a
real-browser check. Severity uses the plan's P0–P3 scale.

### P0 — security / credential handling

1. **Cookie leakage and broken authentication**
   - A single `Cookie` header was collected from the primary URL, written into `chrome.storage.local` with
     the task, broadcast to every extension page, and sent to _every_ track/subtitle origin.
   - Cookies for secondary track/CDN hosts were never collected.
   - HLS key URLs could add sibling domains to the cookie scope via a registrable-suffix heuristic.
   - **Fixed:** per-exact-origin `headers.cookies` map; credentials stripped from storage/UI copies;
     re-collected on retry/resume; legacy cookie scoped only to the primary track origin; key origins must
     be explicitly discovered and receive only their own cookies; protocol v3 handshake rejects old hosts.

2. **Windows command execution**
   - FFmpeg/ffprobe discovery accepted `.cmd`/`.bat` and spawned them with `shell: true`.
   - `file.open` / `file.reveal` used `cmd /c start "" <path>` with page-derived filenames.
   - **Fixed:** batch binaries rejected everywhere; all spawns use argv arrays with `shell: false`;
     Windows open/reveal uses `explorer.exe` with a single argument; installer probes the Node host directly.

### P1 — core reliability

3. **Chrome direct-download progress was fake.** `DownloadDelta` has no `bytesReceived`; the old test
   fabricated it. Progress now comes from `chrome.downloads.search` polling while a UI is open, with early
   delta buffering, restart reconciliation, and final byte reconciliation.
4. **State races.** `TaskCoordinator.init()` marked itself initialized before hydration; concurrent
   `getState`/port calls saw empty state. Persistence writes were unordered. Fixed with a shared init
   promise and a serialized persistence chain.
5. **Quality selection broke HLS/DASH.** DOM/Mediasite quality `ref` equals the manifest URL, which was
   forwarded as a variant/representation id. Fixed at both extension and host boundaries; host treats
   `variantUrl === url` as auto-select.
6. **Cancel/retry races.** Cancel during start could be followed by a real start; retry could be
   overwritten by a late update from the old run. Fixed with per-task operation serialization, generation
   counters, and a host-echoed `runId` on every task update.
7. **Live lifecycle.** Pause/cancel could finalize and publish a partial file; Stop could overwrite
   Cancel; Stop after a natural end could report paused. Fixed; live pause/resume is now explicitly
   unsupported (UI offers Stop & Save / Start New), while VOD pause/resume remains.
8. **Paused-task recovery.** A paused native task whose host had restarted could never resume. Fixed with
   a `download.resume` fallback to a new run (new `runId`) from the persisted request.
9. **Media detection graph.** Every HLS child playlist became a card; `init.mp4`/fragment MP4s could
   become cards; the same URL in two tabs was only detected once. Fixed with parse-before-add, master/
   child suppression, per-tab in-flight keys, header-only direct detection, and `minDirectBytes`.
10. **Store races and deduplication.** Clear-vs-add races, stale signed URLs, over-aggressive dedupe
    (`t`, `e`, `range` stripped), and SPA query/hash over/under-pruning. Fixed with per-tab serialization,
    generation tokens, URL/ref refresh on merge, signature-aware `dedupeKey`, and `routeKey`.
11. **Detector leaks and Mediasite poisoning.** Poster updates were not re-emitted, listeners/observers
    accumulated, and a slides-only scan permanently blocked later real streams. Fixed.

### P2 — correctness, UX, and robustness

- HLS/DASH manifests are capped (5 MB extension-side, streamed cap host-side); DASH segment expansion is
  bounded against `d=0`, huge repeats, and pathological templates.
- Streaming downloads use an inactivity timeout (not an absolute 30-minute kill), validate ETag/
  `Content-Range` on resume, and send `If-Range`.
- Subtitle selection, preferred quality, audio-only intent, `segmentToleranceRate`, `minDirectBytes`, and
  `maxSimultaneous` are actually applied.
- Chrome retry keeps the file extension; cancel cannot downgrade completed; completion backfills late
  metadata.
- UI: failed progress is truthful, loading/error states exist, host status is live, dashboard tabs have a
  complete ARIA pattern, switch off-state contrast is ≥3:1, settings save failures are visible.
- Real-extension harness now asserts DOM-source detection, exact byte fidelity, popup rendering, service-
  worker rehydration, and a real `chrome.downloads` completion.

---

## 3. Before / after

| Dimension         | Before (verified)                                  | After (verified)                                                      |
| :---------------- | :------------------------------------------------- | :-------------------------------------------------------------------- |
| Credentials       | Global cookie persisted + broadcast + cross-origin | Exact-origin map; never persisted/broadcast; rehydrated per run       |
| Windows execution | `.cmd` through `shell:true`; `cmd /c start`        | argv-only; batch rejected; `explorer.exe` argv                        |
| Chrome progress   | Reads non-existent `bytesReceived`; 0%/fake        | `downloads.search` polling; live bytes/speed/ETA                      |
| Cancel/retry      | Races; late updates can resurrect                  | Serialized per task; `runId` isolation; terminal guards               |
| Live recording    | Pause/cancel could publish; stop/cancel conflict   | Pause/resume unsupported for live; Stop saves; Cancel never publishes |
| HLS/DASH quality  | DOM refs forwarded as child IDs → host errors      | Ref validated; auto-select fallback                                   |
| Detection         | Duplicate child cards; two-tab misses              | Master/child graph; per-tab in-flight                                 |
| Store             | Clear/add races; token duplicates; route bugs      | Serialized; signature-aware dedupe; routeKey                          |
| DASH safety       | Unbounded expansion (hang/OOM risk)                | Hard caps + clear rejection                                           |
| Large downloads   | Absolute 30-min kill                               | Inactivity timeout; ETag-safe resume                                  |
| UI truthfulness   | Failed = 100% + static host label                  | Real percent, ARIA, live status, error/loading states                 |
| Tests             | 498 pass but key tests mocked impossible shapes    | 697 unit/integration + 90 E2E + 23 real-browser + 157 UI checks       |

---

## 4. Verification evidence

### 4.1 Commands

```bash
npm run typecheck        # 0 errors
npm run lint             # 0 errors / 0 warnings
npm run format:check     # pass
npm test                 # 41 files, 697 tests
npm run test:e2e         # 31 runner checks + 90 tests
npm run test:extension   # 23 real Chromium extension checks
node scripts/verify_ui.mjs                    # 100 checks
node scripts/test_m2_empirical_browser.mjs    # 57 checks
npm run build            # host + extension
```

### 4.2 Real-browser validation (`scripts/verify_extension_e2e.mjs`)

The unpacked extension is loaded into Chromium with `--load-extension` (new headless). The harness verifies:

- MV3 service worker starts; extension ID is stable across a browser restart.
- A real page with `<video src="/sample.mp4">` is detected by the **content script** (`source: 'dom'`),
  with the page URL preserved.
- A real HLS master playlist is sniffed, fetched, parsed, and exposes 3 variants.
- A media item persists through the real popup page, which renders the card and Download button.
- Restarting the browser rehydrates a persisted task from `chrome.storage.local`.
- Clicking **Retry** in the dashboard starts a real `chrome.downloads` entry; the file completes with the
  **exact fixture size (177,546 / 177,546 bytes)** and the persisted task reaches `completed`.
- Settings page renders against real extension APIs; zero uncaught page errors on page, popup, dashboard.

Screenshots: `docs/verification/popup-real-extension-380.png`,
`docs/verification/dashboard-real-extension.png`, plus the light/dark UI set.

**Environmental limitation:** Playwright cannot attach to Chrome's toolbar action popup (browser UI, not a
page target). The popup was therefore validated as a real extension page with real Chrome APIs, and its
rendering/interaction was separately stress-tested with the 100-check browser harness.

### 4.3 Independent review

Four independent reviewers audited the implementation across the pass, including two final reviews that
re-checked every P1 after fixes. The last review verdict was **ship** with no remaining P0/P1. Findings
that were accepted and fixed include the live-finalization publish race, live resume continuity loss,
paused-resume after host restart, cancel-during-start, cookie key-origin scope, Windows shell paths,
Chrome progress, DASH caps, and UI progress truthfulness.

---

## 5. Remaining backlog (honest, prioritized)

These are known limitations or deferred improvements, not silently "done":

1. **P2 — DASH multi-period** beyond the guarded case is rejected with `UNSUPPORTED_MULTIPERIOD` rather
   than rewritten into a single contiguous timeline. Correct per-period remux/ timestamp rewriting is
   deferred.
2. **P2 — Live pause/resume** is intentionally unsupported. A live DVR window advances while paused, so
   resuming cannot preserve continuity. The UI offers Stop & Save or Start New. Implementing true
   continuity would require a persistent segment plan and timestamp-aware assembly.
3. **P2 — Cross-origin HLS key cookies** are collected only for manifests the extension can fetch
   successfully. If a key is served from an origin the extension cannot inspect before start (for example
   a key URL chosen by a variant playlist that is itself unreachable), the host will not send cookies to
   that origin. This is a safe failure mode; it does not leak the primary cookie.
4. **P2 — Resume validation** relies on ETag/Last-Modified or total size. A server that changes content
   without changing either cannot be detected.
5. **P2 — Live duration trimming** estimates per-segment duration from the playlist average; variable
   duration DVR playlists may trim within roughly one average segment of the exact limit.
6. **P3 — Closed shadow roots / WebRTC / canvas-only streams** remain out of scope by design; network
   sniffing still captures manifests where available.
7. **P3 — Toolbar action popup automation** is not possible with Playwright; manual/browser-harness
   coverage is used instead.
8. **P3 — Native host packaging**: signed/notarized macOS `.pkg` / Windows `.msi` installers bundling a
   static FFmpeg remain a release-engineering task.
9. **P3 — Test suite skips** some FFmpeg-dependent tests on hosts without FFmpeg (`it.skipIf` / early
   returns). On this machine FFmpeg is present and all 697 tests ran; CI without FFmpeg would report
   fewer effective assertions.

No P0 or P1 remains open in the verified scope.

---

## 6. Key files changed

- Extension: `background/{task_coordinator,native_client,index,sniffer,media_store,cookies,lifecycle}.ts`,
  `content/{video_detector,mediasite_detector}.ts`, popup/dashboard/settings, styles.
- Shared: `types.ts`, `protocol.ts` (v3), `state.ts`, `url.ts`, `dash.ts`, `messages.ts`.
- Native host: `http.ts`, `ffmpeg.ts`, `server.ts`, `job.ts`, `manager.ts`, `plans.ts`.
- Tests: 41 unit/integration files, 5 E2E tiers, new `state.test.ts`, real-extension harness,
  UI verification harness.
- Docs: this report, `docs/VIDDOCK_IMPROVEMENT_PLAN.md`, corrected `docs/AUDIT_AND_FINAL_REPORT.md`,
  `docs/verification/*.png`.

---

## 7. Definition of done

- [x] Baseline investigated and documented with evidence.
- [x] P0/P1 defects identified, fixed, and regression-tested.
- [x] Credentials scoped per origin and removed from persistence/UI.
- [x] Windows execution shell-free; batch binaries rejected.
- [x] Chrome download progress and lifecycle truthful.
- [x] Cancel/retry/stop/restart races closed with run generations.
- [x] Media detection/deduplication/store/pruning hardened.
- [x] UI truthful, accessible, responsive; light/dark verified.
- [x] Build, typecheck, lint, format pass.
- [x] 697 unit/integration + 90 E2E + 31 runner + 23 real-extension + 100 UI + 57 empirical checks pass.
- [x] Independent review verdict: ship (no P0/P1).
- [x] Remaining backlog and limitations recorded.
- [x] Existing user work preserved; nothing committed or pushed.
