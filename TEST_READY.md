# TEST_READY — VidDock End-to-End Test Suite Publication

## Executive Summary

The systematic five-tier End-to-End (E2E) test suite and test infrastructure for VidDock are
implemented, verified, and stabilized on Windows and POSIX environments.

- **Status:** **READY** (100% pass across all 5 tiers, 2026-11-03 baseline; requires FFmpeg)
- **Total E2E Test Cases:** **90 automated Vitest tests** (5 files) **+ 32 validation assertions** in `tests/e2e/run.mjs`
- **Pass Rate:** 100% (90/90 Vitest E2E + 32/32 runner checks; 0 failed)
- **Vitest E2E execution time:** ~13.3 s on the 2026-11-03 baseline machine (hardware-dependent)
- **Fixtures:** generated locally on demand by `tests/helpers/fixtures.ts` (`ensureFixtures()`), cached
  under `.tmp/fixtures/`; FFmpeg/ffprobe are required to build them.
- **Companion browser harnesses (separate from the tiers):** 23 real-extension Chromium checks
  (`npm run test:extension`), 100 rendered-UI checks (`npm run test:ui`), 57 empirical browser checks
  (`npm run test:empirical`). See `docs/FINAL_IMPROVEMENT_REPORT.md` and `TEST_INFRA.md`.

---

## Runner Commands

### 1. Primary Full E2E Test Runner

Runs extension build validation, host companion validation, native messaging stdio handshake,
synthetic media stream server checks, and the complete five-tier Vitest suite:

```bash
npm run test:e2e
```

### 2. Standalone Five-Tier Vitest Invocation

Executes all E2E test tiers in isolation with the Node.js test environment:

```bash
npx vitest run -c tests/e2e/vitest.config.ts
```

### 3. Individual Tier Invocations

```bash
# Tier 1 - Core Feature Coverage (30 tests)
npx vitest run -c tests/e2e/vitest.config.ts tests/e2e/tier1_features.test.ts

# Tier 2 - Boundary & Corner Cases (20 tests)
npx vitest run -c tests/e2e/vitest.config.ts tests/e2e/tier2_boundary.test.ts

# Tier 3 - Cross-Feature Combinations (8 tests)
npx vitest run -c tests/e2e/vitest.config.ts tests/e2e/tier3_combinations.test.ts

# Tier 4 - Real-World Application Scenarios (6 tests)
npx vitest run -c tests/e2e/vitest.config.ts tests/e2e/tier4_realworld.test.ts

# Tier 5 - Adversarial Hardening & Race Conditions (26 tests)
npx vitest run -c tests/e2e/vitest.config.ts tests/e2e/tier5_adversarial.test.ts
```

---

## Five-Tier Test Breakdown

### Tier 1: Feature Coverage (30 tests, >=5 per core feature)

- **Direct Media (MP4 / WebM)** (5): byte fidelity, ffprobe codec/container, native resolution
  preservation, explicit container override (MP4 → MKV), byte-range resume.
- **HLS (.m3u8) Streaming** (5): highest-bitrate variant auto-selection, explicit variant selection,
  AES-128 clear-key decryption, fMP4 init + fragment concatenation, demuxed audio/video rendition merge.
- **MPEG-DASH (.mpd) Streaming** (5): single-period assembly, explicit representation selection,
  multi-period stitching, SegmentTimeline `$Number$`/`$Time$` expansion, invalid representation
  rejection with `BAD_MANIFEST`.
- **Mediasite Multi-Feed Presentations** (5): `GetPlayerOptions` parsing, side-by-side 1920x540 layout,
  picture-in-picture layout, multi-track MKV, metadata/audio routing.
- **Download Lifecycle, Progress & Cancellation** (5): queued→downloading, incremental progress,
  in-flight cancellation, scratch cleanup, completion metadata.
- **DRM Detection & Non-Circumvention Boundaries** (5): Widevine, PlayReady, HLS `SAMPLE-AES`,
  FairPlay `KEYFORMAT`, and a zero-chunks-downloaded guarantee for DRM assets.

### Tier 2: Boundary & Corner Cases (20 tests)

Network disconnects/socket drops, 401/403 barriers, missing-segment tolerance (within/above
`segmentToleranceRate`, missing init segment), malformed manifests, zero-byte files, and
Unicode/bidi/path-traversal filenames.

### Tier 3: Cross-Feature Combinations (8 tests)

Authenticated stream + pause/resume, multi-period DASH + quality selection, three concurrent mixed
downloads, selective cancellation isolation, Mediasite dual-stream + subtitles + MKV, AES-128 with
transient 503 key retries, high-concurrency segment fetching, demuxed HLS A/V fallback.

### Tier 4: Real-World Application Scenarios (6 tests)

Full HTML video capture flow, complete Mediasite lecture workflow, multi-quality adaptive capture,
service-worker suspension/rehydration, end-to-end DRM non-circumvention flow, batch multi-select
download workflow.

### Tier 5: Adversarial Hardening & Race Conditions (26 tests)

- **Manifest abuse (6):** garbage HLS, empty/zero-byte playlists, malformed IV + nested master loops,
  malformed/period-less DASH, incompatible multi-period codecs, parser fuzzing (binary garbage, BOM,
  truncated XML/M3U8).
- **Transport failures (6):** transient 500/503 recovery and exhaustion, unrecoverable 403, missing
  fMP4 init even with high tolerance, mid-stream TCP truncation, redirect-loop/protocol-block.
- **Scheduler races (3):** 6 mixed-protocol jobs queued at `maxSimultaneous=2`, rapid cancel during
  segment download (workDir cleanup, no partial output), rapid cancel during FFmpeg (child killed,
  workDir cleaned).
- **Decryption/verification (4):** wrong or non-block-aligned AES-128 key (`DECRYPT`), invalid key
  length from key endpoint (`DRM`), strict vs partial tolerance, corrupted payload rejection.
- **Filesystem/protocol security (4):** path traversal/null bytes/reserved names/bidi controls,
  outputDir escapes outside allowed roots, adversarial title/fileName stays inside outputDir,
  malformed protocol payloads (CRLF header injection, taskId traversal, non-http URLs).
- **Extension state (3):** concurrent cold-cache media-item races, progressive metadata merge under
  concurrent network + DOM reports, stale SPA route pruning across frames.

---

## Infrastructure Artifacts

- **`TEST_INFRA.md`**: Testing philosophy, architecture, opaque-box contracts, and quality specification.
- **`tests/helpers/e2e_media_server.ts`**: Cross-platform HTTP media server simulating direct media, HLS,
  DASH, Mediasite, DRM manifests, fault injection, and Unicode file serving.
- **`tests/helpers/fixtures.ts`**: Deterministic local media fixture generation (`ensureFixtures()`).
- **`tests/e2e/vitest.config.ts`**: Dedicated Vitest configuration for the five-tier E2E test suite.
- **`tests/e2e/run.mjs`**: Cross-platform executable runner verifying extension dist, host dist, native
  messaging stdio handshake (version derived from `package.json`), and the Vitest suite.
- **`tests/e2e/tier1_features.test.ts`** (30), **`tier2_boundary.test.ts`** (20),
  **`tier3_combinations.test.ts`** (8), **`tier4_realworld.test.ts`** (6),
  **`tier5_adversarial.test.ts`** (26).

## Notes on “no skips”

The E2E tiers require FFmpeg to synthesize fixtures; a machine without FFmpeg cannot run them (the
runner fails rather than silently skipping). The separate unit suite contains a few
FFmpeg-dependent tests that use `it.skipIf` when FFmpeg is absent — on the 2026-11-03 baseline
(FFmpeg installed) the full suite reports 697/697 passed. Prior documents claiming “64 tests / 4
tiers” are superseded by this file.
