# VidDock — Third-Pass Audit, Engineering Optimization & Verification Report

**Date:** 2026-11-03 · **Version shipped in tree:** 1.1.0 · **HEAD:** `42daa54` + uncommitted work (preserved)
**Mission:** independent product/engineering audit → prioritized plan → parallel implementation → independent review → real-browser verification → reassessment.
**Evidence:** `.agents/mission/` (baseline, 5 recon reports, probes, 5 implementation reports, plan critique, this report);
gate logs in `.tmp/final-*`, `.tmp/test-rerun-*`, `.tmp/harness-rerun-*`, `.tmp/ext-e2e-*`.

---

## A. Initial technical & product assessment (verified before changes)

VidDock was already a substantial MV3 product: network sniffer + DOM/Shadow-DOM detectors + popup/dashboard/settings,
a stdio native host that downloads HLS/DASH/direct media, AES-128 clear-key decryption, lossless ffmpeg remux,
verification, and Mediasite dual-stream composition. Two prior missions' work was uncommitted in the tree.

**Independent baseline (Lead-executed, `.tmp/*baseline*.log`):** typecheck/lint/prettier clean; **697/697** unit+integration
tests (41 files); **90/90** E2E + 31 runner checks; **100/100** rendered-UI checks; **57/57** empirical Chromium checks;
**23/23** real-unpacked-extension checks in real Chromium (real SW start, DOM detection, HLS variants, a real
`chrome.downloads` completion at exact byte fidelity, zero page errors). The tree was functional — but the existing
suites encoded old assumptions.

**Confirmed weaknesses found by five independent recon streams (no new P0; 3×P2 correctness, 2×P2 privacy,
1 UX-defect class, measured perf + release gaps):**

1. AES-128 HLS `EXT-X-MAP` init sections were downloaded **undecrypted** → corrupt/failed fMP4 output (reproduced with a probe).
2. `MediasiteDetector` went **permanently silent** after a definitive report (`reset()`/route change never re-armed).
3. Cross-tab item-id collision → a download from the fresh tab could submit the **stale signed URL/wrong Referer** (reproduced).
4. Page-controlled poster URLs were loaded by extension UI with **no scheme/host validation** (tracking pixel / blind localhost GET).
5. Privileged message router and `viddock-ui` port had **no sender validation**; framing did not fail closed; cancel between
   reserve/publish could leak a 0-byte file.
6. **Keyboard focus was destroyed** by live re-renders (dashboard poll / popup media update); "Clear Completed" silently
   deleted failed+cancelled tasks; live captures rendered false progress ("0% • 412 MB of 0 B", dock averaged 21%).
7. Measured WCAG failures: primary hover **4.32:1**, onboarding copy 4.33:1, dark danger-hover 2.82:1, placeholder 4.13:1.
8. Unbounded task history re-serialised the whole map **every ~500 ms** progress tick; 60 s watchdog armed forever;
   release zips shipped unminified code + **1.15 MiB of source maps**.
9. No store paperwork, four independent version literals, CI without Playwright provisioning, stale/overstated docs.

## B. Master improvement plan

`.agents/mission/MASTER_PLAN.md` (findings→workstreams→acceptance→risks→deferred). **Independently critiqued**
(`.agents/mission/plan-critique.md`, verdict _approve-with-changes_); its two blockers and five should-fixes were
adopted as a Round-2 hardening wave. Five implementation workstreams ran in parallel with disjoint write scopes:
release/packaging+docs, core task lifecycle, popup, dashboard+settings, detection+native-host.

## C. Implemented improvements (all in the tree, no commits/pushes)

**Download reliability & correctness**

- AES-128 HLS **encrypted `EXT-X-MAP` init decryption** with explicit-IV support, key/map rotation, and `BAD_PLAYLIST`
  for invalid encrypted-init playlists (byte-identical output proven through the real job pipeline + ffprobe/ffmpeg).
- **Tab-scoped media ids** with legacy migration → no cross-tab stale-URL/Referer downloads.
- **Mediasite re-arm** on reset/SPA route change → late player JSON is detected again.
- Hash-only navigation no longer prunes cards; `dedupeKey` no longer collapses long semantic `t=` values; chunked direct
  media gets a HEAD/Range size probe so `minDirectBytes` applies; large numeric-filename MP4s are accepted; Chrome retry
  reuses the template filename.
- Chrome `USER_CANCELED` → `cancelled` (no failure notification); reserved output files are cleaned on failed publish;
  replacement runs can no longer delete a newer run's work directory; framing fails closed (fatal state, exit 1) and
  oversized replies return a compact `REPLY_TOO_LARGE` instead of silent loss.
- **Bounded task history** (100 terminal tasks, active never evicted) + **30-day age prune**; coalesced persistence
  (progress ≤1 full-map write/s while state/terminal writes stay immediate); **watchdog gated on persisted native work only**
  (no perpetual 60 s wake); native resume de-duplication; 20 s keepalive whose host `hello` payload is memoised so it no
  longer spawns ffmpeg/ffprobe probes every heartbeat; storage write failures retry then surface a warning.

**Security & privacy**

- **First-party poster gate** (http(s) only, no credentials, no private/loopback/localhost, host must match page or media host,
  `no-referrer`/`lazy`/`async`; SVG fallback) applied in content detection, sniffer, popup **and** dashboard.
- **Privileged request + UI-port sender validation** (extension id + extension-page URL; content-script senders rejected).
- **Private/loopback denial** in the native HTTP client (initial request + every redirect) unless the job's primary manifest
  is itself private (keeps self-hosted/E2E valid); credential-like query params are redacted from _persisted terminal_
  task snapshots; `PRIVACY.md`/`SECURITY.md` now state exactly what is stored and for how long.

**UI / UX / accessibility**

- **Focus preservation** across live updates (unchanged-snapshot skip + keyed in-place progress patching + focus/scroll restore
  fallback) in both popup and dashboard.
- **"Clear completed"** now removes only completed tasks and preserves failed diagnostics; a separate confirmed
  **"Clear failed & cancelled (N)"** action exists; status region reports what was removed.
- **Truthful live/unknown-total progress**: indeterminate ARIA (`role=progressbar` without `aria-valuenow`,
  "Live capture — N captured"), no percent averaging in the dock; real VOD percentages stay determinate.
- Measured contrast fixes: primary hover **4.32→6.64**, dark danger hover **2.82→6.47**, placeholder **4.13→5.70**,
  control boundaries **1.20/1.42→3.65/3.27**, onboarding copy **4.33→5.07**; onboarding modal now focus-trapped,
  background inert, focus restored; reduced-motion covers live/pulse animations.
- Dashboard responsive hardening for long unbroken filenames/headers (no horizontal page scroll; actions stay in-card);
  contextual accessible action names; search/filter-specific empty state with clear action; 24 px target for the new
  secondary action (found by the UI harness during integration).
- Settings: platform-aware companion install copy (Windows vs macOS), neutral "system appearance/notifications" wording,
  host-reported default output dir, companion-vs-Chrome download scope clarified, template saves debounced 400 ms,
  roving theme radiogroup, label-in-name fix.
- **New features:** "Download again" for finished downloads (backend + dashboard UI); notification action buttons
  (Open file / Show in folder; Retry / Open dashboard); single-choice/one-item popup simplification.

**Performance**

- 100 rapid progress ticks now cause **1** storage write (was 100); steady state **≤1 write/s** vs `2N/s` for N active tasks.
- Watchdog no longer wakes the service worker while idle; keepalive costs no child processes; popup/dashboard skip redundant
  renders and patch progress in place; store artifact drops from **2,024,154 B to 399,625 B (−80.3%)**.

**Architecture, release & maintainability**

- Version **single-sourced** from `package.json` into built manifest + host (`verify:version` proves all three = 1.1.0);
  dev build keeps source maps, production package is minified with zero `*.map` and is verified by the packager.
- New cross-platform `scripts/package-release.mjs` + dependency-free ZIP writer + release SHA-256; E2E runner derives the
  version and validates platform-appropriate launchers.
- CI: Playwright Chromium provisioning, extension/UI/empirical harness steps, store-ZIP no-map assertion, new Windows job
  (workflows YAML-validated, not executed here).
- `.gitattributes` LF/CRLF normalization; shell scripts LF-clean (`bash -n` passes).
- **`CHROMEWEBSTORE.md`** (listing copy, all permissions + `<all_urls>` justified, privacy disclosure, screenshot plan,
  pre-publish checklist) and **`PRIVACY.md`** created; ARCHITECTURE/DEVELOPMENT/TEST_*/LIMITATIONS/SECURITY/README/
  CHANGELOG/RELEASE_NOTES corrected against code.

## D. Verification results (Lead-executed, integrated tree)

| Gate                                        | Command                                      | Result                                                                                                                                            |
| :------------------------------------------ | :------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------ |
| Typecheck                                   | `npm run typecheck`                          | **PASS** exit 0                                                                                                                                   |
| Lint                                        | `npm run lint`                               | **PASS** exit 0, 0 warnings                                                                                                                       |
| Format                                      | `npm run format:check`                       | **PASS**                                                                                                                                          |
| Unit + integration                          | `npm test`                                   | **PASS**: 46 files, **815/815** tests (was 41/697; +5 files, +118 tests)                                                                          |
| E2E suite                                   | `npm run test:e2e`                           | **PASS**: 90/90 Vitest E2E + **32/32** runner checks (was 31)                                                                                     |
| Real unpacked extension (Chromium)          | `node scripts/verify_extension_e2e.mjs`      | **PASS 23/23** (real SW, DOM detection, HLS variants, real `chrome.downloads` completing 177,546/177,546 B, popup/settings render, 0 page errors) |
| Rendered UI audit (light/dark, 380–1280 px) | `node scripts/verify_ui.mjs`                 | **PASS 102/102** (was 97/100 mid-integration; now includes real-browser focus-survival assertions)                                                |
| Empirical Chromium a11y/stress              | `node scripts/test_m2_empirical_browser.mjs` | **PASS 61/61** (was 57; +4 poster-privacy/live-ARIA checks)                                                                                       |
| Production packaging                        | `npm run package`                            | **PASS**: store build 399,625 B / 16 files / **0 maps**; ZIP 124,178 B; dev build 2,024,154 B (1,361,739 B maps)                                  |
| Version consistency                         | `npm run verify:version`                     | **PASS**: package.json = built manifest = host hello = **1.1.0**                                                                                  |
| Native host build                           | `npm run build`                              | **PASS**; host bundle 285.3 KiB                                                                                                                   |
| Consolidated pipeline                       | `npm run verify`                             | **PASS** exit 0 — format, lint, typecheck, 815 tests, build, E2E, real extension, UI (102), empirical (61) and version checks in one run          |

**Test-infrastructure reliability fix (root-caused by the Lead):** an intermittent vitest
`ERR_IPC_CHANNEL_CLOSED` worker-teardown failure (all assertions still passed, but the process exited 1) was traced to an
incompatible dependency override: `vitest@3.2.7` requires `tinypool ^1.1.1`, while `package.json` overrode it to `^2.2.0`
(an incompatible major). The override was corrected to `^1.1.1` and the lockfile refreshed; **3/3 consecutive isolated runs
were clean (then 809/809; the final tree is 815/815, no IPC errors)** and the full `npm run verify` pipeline has since passed
end-to-end. `npm run verify` runs before/after the fix and after the review fixes are logged in
`.tmp/final-verify-all*.log` and `.tmp/final-verify5-*.log`.

**Independent review:** plan critique (`.agents/mission/plan-critique.md`, approve-with-changes → Round-2 landed) and an
independent post-implementation review was commissioned. See §D.2 for its status.

**Test integrity audit (Lead):** no test files deleted; no `.skip`/`.only`/`.todo` added; no weakened assertions found in the
existing suites that were touched (they were updated for intentionally changed behavior: sender validation, watchdog gating,
hash-route pruning, tab-scoped ids, framing error text, version single-sourcing). Diff proof: `git diff snapshot/pre-audit-20261103`
= 45 files, +3,498/−650; no `console.log` added to `src/`; no new TODO/FIXME; working tree preserved.

### D.1 Known limitations / unverified items (honest)

- **CI workflows were not executed** (no runner here); YAML was parsed/reviewed only.
- **Real MV3 service-worker-lifetime measurement** was not performed; watchdog/keepalive behavior is covered by deterministic
  unit tests over real lifecycle/coordinator code with Chrome mocks. The real-extension harness confirms SW start/restart and
  task rehydration, not a >30 s idle suspension cycle.
- **Toolbar action popup cannot be automated by Playwright** (browser UI); the popup was validated as a real extension page plus
  the 100-check rendered harness (documented pre-existing limitation).
- Source archives from a dirty tree are not reproducible; the packager warns. Committing/tagging is a deliberate user action.
- Cross-process workdir lease (two host processes sharing `workRoot`) remains a documented residual; in-process ownership guard
  was added.
- DNS-based private-address enforcement is literal-host based (no DNS resolution); documented.
- First-party poster policy intentionally drops third-party CDN posters and all thumbnails on localhost pages (SVG fallback).

### D.2 Independent post-implementation review

**One independent post-implementation review completed** (`.agents/mission/independent-review.md`, 145 lines, verdict
_ship-with-fixes_); a second focused core review also completed (`.agents/mission/independent-review-core.md`) and a late-stage
plan critique was delivered (`.agents/mission/plan-critique-late.md`). A separate UI-focused reviewer failed to return output
(same runtime failure seen twice earlier); that gap is stated rather than hidden.

Review findings were **fixed and re-verified**, not just acknowledged:

- **Blockers:** `routeKey` discarded the fragment, so hash-routed SPAs never pruned (fixed with a route-like-fragment rule:
  `#/route` prunes, `#anchor`/`#t=` does not, with tests in both directions); privacy/store docs contradicted the new
  100-task/30-day retention and terminal-URL redaction (PRIVACY/SECURITY/CHROMEWEBSTORE/RELEASE_NOTES corrected).
- **Should-fixes:** IPv4-mapped IPv6 (`[::ffff:7f00:1]`) and embedded-IPv4 IPv6 bypassed private-address denial (fixed +
  tests); a fresh start could be double-submitted while still provisioning (synchronous provisioning guard + race test);
  the watchdog re-armed forever for paused-only work (predicate narrowed to active or interrupted-quarantined work + tests);
  the live map-rotation poller still fell back to the segment key for clear init maps (`job.ts` now matches the planner;
  MAP-before-KEY test); the chunked-size probe made credentialed requests before structural segment filtering (pre-filter
  added + no-probe test); notification action buttons stopped working after service-worker suspension (deterministic
  `viddock_<taskId>` id resolution + test); a pre-fix raw AES init cache could be resumed (work root versioned to `work-v2`);
  Mediasite detection ran observers/rescans on every unrelated page (now only Mediasite-looking documents observe, with an
  SPA re-arm test); the storage-health warning is computed and exposed but **not yet rendered** by the UI (documented below,
  not claimed as done).
- A second reviewer's "red tree" observation was a snapshot taken mid-edit; the final frozen tree passed the full pipeline.

The independent reviewer's verified-sound list: task-history eviction cannot drop active work, persistence ordering, resume
de-dup, sender/port validation, `USER_CANCELED` mapping, scoped clears, AES explicit-IV rejection, framing fail-closed, and
publish/workdir ownership.

### D.3 Known limitations / unverified items (honest)

- **CI workflows were not executed** (no runner here); YAML was parsed/reviewed only.
- **Real MV3 service-worker-lifetime measurement** was not performed; watchdog/keepalive behavior is covered by deterministic
  unit tests over real lifecycle/coordinator code with Chrome mocks. The real-extension harness confirms SW start/restart and
  task rehydration, not a >30 s idle suspension cycle.
- **Toolbar action popup cannot be automated by Playwright** (browser UI); the popup was validated as a real extension page plus
  the 102-check rendered harness (which now asserts focus survival in a real Chromium DOM).
- **Storage-write health warning** is computed and exposed in snapshots, but no popup/dashboard element renders it yet (backlog).
- Source archives from a dirty tree are not reproducible; the packager warns. Committing/tagging is a deliberate user action.
- Cross-process workdir lease (two host processes sharing the work root) remains a documented residual; in-process ownership
  guard and a versioned work root were added.
- Private-address enforcement classifies literal hosts only (no DNS resolution, so `nip.io`-style names are not detected);
  documented.
- Re-downloading a signed URL after a browser restart may require reopening the page (persisted terminal URLs are redacted).
- First-party poster policy intentionally drops third-party CDN posters and all thumbnails on localhost pages (SVG fallback).
- Mediasite detection is now gated to Mediasite-looking documents; a player embedded on an unrelated host without a Mediasite
  URL/iframe marker would be caught only by the initial scan + popup Refresh.

## E. Before / after (measured)

| Dimension                                          | Before (verified)                              | After (verified)                                                    | Delta                          |
| :------------------------------------------------- | :--------------------------------------------- | :------------------------------------------------------------------ | :----------------------------- |
| Automated tests                                    | 697 unit/integration (41 files)                | **815 (46 files)**                                                  | **+118 tests, +5 suites**      |
| E2E / real extension / UI / empirical checks       | 90+31 / 23 / 100 / 57                          | **90+32 / 23 / 102 / 61**                                           | +1 runner, +2 UI, +4 empirical |
| AES-128 fMP4 HLS                                   | init ciphertext → corrupt output               | byte-identical valid output (explicit IV, rotation, live maps)      | defect fixed                   |
| Cross-tab download identity                        | stale signed URL/wrong Referer possible        | tab-scoped ids, migration, verified                                 | defect fixed                   |
| Mediasite late hydration                           | permanently silent                             | re-arms, second report verified                                     | defect fixed                   |
| Poster privacy                                     | any URL loaded (tracker/localhost GET)         | first-party https only, popup+dashboard+detection, negative tests   | defect fixed                   |
| Privileged IPC                                     | no sender validation; framing can desync       | validated senders (messages + ports); fail-closed framing           | hardened                       |
| Focus during live updates                          | activeElement → BODY                           | preserved (skip + patch + restore), proven in real Chromium         | defect fixed                   |
| "Clear completed"                                  | silently deletes completed+failed+cancelled    | completed-only default; separate confirmed action                   | data-loss risk removed         |
| Live progress                                      | "0% • 412 MB of 0 B"; dock "21%"               | indeterminate ARIA + "N captured"; no averaging                     | truthful                       |
| WCAG failures (computed)                           | 4.32 / 4.33 / 2.82 / 4.13 / 1.20               | 6.64 / 5.07 / 6.47 / 5.70 / 3.27                                    | all ≥4.5 text / ≥3 non-text    |
| Storage writes (100 progress ticks / steady state) | 100 / `2N` per second, unbounded history       | **1** / **≤1** per second, cap 100 + 30-day prune                   | ~100× less write amplification |
| Idle watchdog                                      | 60 s wake forever                              | armed only for work it can act on; paused/terminal clear it         | idle wake cost removed         |
| Detection cost on unrelated pages                  | Mediasite observer + 40 s rescans everywhere   | observation only on Mediasite-looking documents (route re-arm)      | background cost removed        |
| Store artifact                                     | dev build, 2,024,154 B incl. 1,361,739 B maps  | **399,625 B, 16 files, 0 maps** (ZIP 124,178 B)                     | **−80.3%**                     |
| Hash-routed SPA pruning                            | never pruned stale media                       | route-like fragments prune; anchors do not (both tested)            | defect fixed                   |
| Notification actions after SW restart              | inert (in-memory map lost)                     | resolved from deterministic notification id (tested)                | defect fixed                   |
| Versions / store docs / CI browsers                | 4 literals, no store docs, no Playwright in CI | single-source 1.1.0 proven, CHROMEWEBSTORE+PRIVACY, CI provisioning | release-ready                  |

## F. Remaining backlog (prioritized, honest)

**P2**

1. **Credentialed cross-origin cookie replay policy** (attacker manifest naming a victim origin; blind CSRF/SSRF, no response
   read, cookies never cross origins). Private/loopback denial and exact-origin isolation are in place; a full product policy
   (explicit cross-origin host confirmation / page-traffic-derived allowlist) remains deferred.
2. **Cross-process workdir lease** for two simultaneously running host instances (REL-D3); current guard is in-process.
3. **Re-download after restart for signed URLs**: terminal persisted snapshots are now redacted, so "Download again" may need
   the page reopened; documented best-effort, clear error surfaced.
4. **Resume validation** when a server changes bytes without ETag/Last-Modified (client-side undetectable).
5. **Live duration trim accuracy** (~one average segment) and **DASH multi-period rewrite** (still explicit `UNSUPPORTED_MULTIPERIOD`).
6. **Content-script cost on very large pages** — video detection is debounced and the Mediasite detector no longer observes
   unrelated pages; a per-host allowlist was deliberately not added to avoid detection blind spots.
7. **Storage-write health UI**: the coordinator computes a `storageHealthy`/warning flag and exposes it in snapshots, but
   neither popup nor dashboard renders it yet; a failed `storage.local` write therefore retries and is logged, not surfaced.

**P3 / release engineering**

8. Real-multi-period DASH timeline rewriting; signed `.pkg`/`.msi` installers with bundled FFmpeg; live
   pause/resume continuity (rejected by design: Stop & Save / Start New).
9. Store submission actions still require the user: live `PRIVACY.md` URL, monitored contact email,
   1280×800/640×400 screenshots, final CWS-ZIP smoke load in a clean Chrome profile, and a clean tagged
   commit for reproducible source archives.
10. Rejected as complexity-without-value: side panel, settings export/import, shortcut remapping UI,
    arbitrary-URL context menu, bandwidth throttling, per-site profiles (F2) and queue reorder/sequential
    mode (F4 — documented workaround: Start Now / per-item cancel), cosmetic re-theme.
