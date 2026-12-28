# VidDock E2E Test Infrastructure & Quality Specification

## 1. Overview & Testing Philosophy

VidDock's End-to-End (E2E) test suite is designed as an **opaque-box, deterministic verification system** that tests the entire video capture and processing pipeline without relying on external network requests, third-party CDNs, or proprietary content.

### Core Principles

1. **Opaque-Box Determinism**: Tests interact with VidDock components strictly through public APIs, HTTP network protocols, standard Chrome Manifest V3 extension messaging, and the Chrome Native Messaging stdio protocol. Internal implementation details are decoupled from test assertions.
2. **Deterministic Media Synthesis**: All media fixtures (Direct MP4/WebM, HLS M3U8 variants/AES-128/fMP4, MPEG-DASH single and multi-period MPDs, and Mediasite multi-feed lectures) are generated locally via FFmpeg and served via an in-process, cross-platform synthetic HTTP server (`E2EMediaServer`).
3. **Strict DRM & Non-Circumvention Boundaries**: The test suite explicitly asserts VidDock's refusal to circumvent DRM (Widevine, FairPlay, PlayReady, Sample-AES). When encountering encrypted content protection schemes, VidDock must detect the scheme, fail gracefully with clear user-facing error feedback, and abort without attempting circumvention.
4. **Adversarial & Fault Resilience**: Boundary conditions—including network socket drops, 401/403 access barriers, missing segments within and beyond fault-tolerance limits, malformed manifests, zero-byte assets, and bidirectional Unicode filenames—are systematically verified.
5. **Cross-Platform Parity**: The test runner, synthetic mock server, native companion host, and test assertions operate identically on Windows (cmd/PowerShell/NTFS) and Unix-like environments (macOS/Linux).

---

## 2. Architecture & Components

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                            Vitest E2E Test Runner                           │
│                 (tests/e2e/**/*.test.ts, tests/e2e/run.mjs)                 │
└──────────────┬───────────────────────────────┬──────────────────────────────┘
               │                               │
               ▼                               ▼
┌──────────────────────────────┐ ┌───────────────────────────────────────────┐
│     E2EMediaServer Helper    │ │            VidDock Application             │
│ (tests/helpers/e2e_media_server.ts)│ │                                           │
├──────────────────────────────┤ │ ┌───────────────────────────────────────┐ │
│ - Static media stream server │ │ │ Chrome MV3 Content / Background Flow  │ │
│ - Dynamic fault injection    │ │ │ - Video tag & DOM detector            │ │
│ - 401/403 auth simulation    │ │ │ - Network sniffer & URL parser        │ │
│ - DRM manifests (Widevine/   │ │ │ - MediaStore state management         │ │
│   FairPlay/PlayReady/CENC)   │ │ └───────────────────┬───────────────────┘ │
│ - Unicode & Bidi file paths  │ │                     │ Stdio Messaging     │
│ - Abrupt socket drop & rate  │ │                     ▼                     │
│   throttling                 │ │ ┌───────────────────────────────────────┐ │
│ - Range requests (206)       │ │ │ Native Host Companion (FFmpeg Engine) │ │
│ - Mediasite JSON API mocks   │ │ │ - TaskCoordinator & Job Manager       │ │
└──────────────────────────────┘ │ │ - AES-128 clear-key decryption        │ │
                                 │ │ - Multi-stream audio/video muxing     │ │
                                 │ │ - Stream integrity verification       │ │
                                 │ └───────────────────────────────────────┘ │
                                 └───────────────────────────────────────────┘
```

### Components

1. **`E2EMediaServer` (`tests/helpers/e2e_media_server.ts`)**:
   - Lightweight, standalone Node.js HTTP server.
   - Cross-platform path resolution with URL-decoding and containment checks.
   - Comprehensive endpoints for Direct media (MP4, WebM), HLS (Master, V120, V240, AES-128, fMP4), DASH (single-period, multi-period), and Mediasite.
   - Specialized endpoints for DRM test fixtures (`/drm/widevine.mpd`, `/drm/sample-aes.m3u8`, `/drm/fairplay.m3u8`, `/drm/playready.mpd`).
   - Fault injection: dynamic HTTP status overrides (401, 403, 404, 500), chunk drops, bandwidth throttling, socket truncation, and range request negation.
   - Internationalization endpoints: Arabic, Hebrew, CJK, Emoji, and path-traversal resilience.

2. **Native Host Companion Handshake & Execution**:
   - Stdio framing: 4-byte little-endian message prefixing.
   - Process lifecycle: Cross-platform launcher execution (handling `.cmd` on Windows, `.sh` on macOS/Linux).
   - Real FFmpeg muxing, verification, and atomic file outputs.

---

## 3. Systematic Five-Tier Test Taxonomy

| Tier       | Name                           | Target Scope                             | Key Verification Focus                                                                                                                     | Tests |
| ---------- | ------------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| **Tier 1** | **Feature Coverage**           | Core protocol support & basic operations | Direct media (MP4/WebM), HLS, DASH, Mediasite, Download lifecycle (start, progress, pause, cancel), and DRM rejection                      | 30    |
| **Tier 2** | **Boundary & Corner Cases**    | Edge conditions & failure handling       | Network drops, 401/403 auth, missing segments, malformed manifests, zero-byte files, Unicode/Bidi filenames                                | 20    |
| **Tier 3** | **Cross-Feature Combinations** | Interacting subsystems & concurrency     | Authenticated stream + pause/resume, multi-period DASH + quality selection, concurrent downloads, dual-stream + subtitles                  | 8     |
| **Tier 4** | **Real-World Scenarios**       | Full end-to-end user workflows           | Complete web video capture pipeline: DOM detection -> Sniffer registration -> Job dispatch -> FFmpeg mux -> Final verified playable media  | 6     |
| **Tier 5** | **Adversarial Hardening**      | Hostile input, fault injection & races   | Manifest fuzzing, transient/terminal transport failures, redirect loops, queue/cancel races, decryption + filesystem security, state races | 26    |

Total: **90** Vitest E2E tests across 5 files, plus **32** validation assertions in `tests/e2e/run.mjs`.

---

## 4. Runner Invocation & Verification Commands

### 1. Dedicated E2E Vitest Suite

```bash
# Run all E2E test tiers via Vitest
npx vitest run -c tests/e2e/vitest.config.ts

# Run specific tier
npx vitest run -c tests/e2e/vitest.config.ts tests/e2e/tier1_features.test.ts
```

### 2. Full Project Verification & Standalone E2E Runner

```bash
# Run complete npm test suite
npm test

# Run standalone E2E validation script (build artifacts + stdio handshake + stream server)
npm run test:e2e
```

---

## 5. Quality Gates & Coverage Thresholds

- **E2E Pass Rate**: 100% of tests must pass cleanly without flaky retries. Fixtures are generated with
  FFmpeg, so the suite requires FFmpeg/ffprobe; it fails rather than silently skipping when they are absent.
- **DRM Non-Circumvention Integrity**: Zero circumvention attempts permitted. All DRM fixtures must trigger immediate, polite refusal with code `'DRM'`.
- **Output Integrity**: Any downloaded media must be valid according to `ffprobe`, verify probe analysis, and contain playable video/audio streams.
- **Resource Cleanup**: All temporary directories, child processes, and mock HTTP servers must be cleanly destroyed in `afterAll` / `afterEach` lifecycle hooks.

---

## 6. Companion Browser Harnesses (not part of the Vitest tiers)

The E2E tiers above exercise the host pipeline in-process. Three Playwright harnesses cover the real
browser surface and are wired into npm scripts and CI:

| Script                   | Checks | What it verifies                                                                                                                                            |
| ------------------------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run test:extension` | 23     | Real unpacked extension in Chromium: content-script detection, HLS sniffing, popup rendering, SW rehydration, real `chrome.downloads` byte-exact completion |
| `npm run test:ui`        | 100    | Rendered popup/dashboard/settings in light and dark themes: layout, target sizes, ARIA, no clipping; writes screenshots to `docs/verification/`             |
| `npm run test:empirical` | 57     | Empirical Chromium accessibility/stress checks (focus, contrast-adjacent states, narrow layouts, dynamic ARIA)                                              |

Install Playwright Chromium once with `npx playwright install chromium` (CI: `--with-deps chromium`).
`test:extension` generates `.tmp/fixtures/` on demand via `ensureFixtures()` if the media fixtures are missing.
