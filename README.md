# VidDock

<div align="center">

**Your videos. Your device. No limits.**

_A 100% free, privacy-first, open-source Chrome extension and cross-platform companion host for high-fidelity media capture, lecture recording archiving, and lossless stream remuxing._

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: macOS | Windows | Linux](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey.svg)](#requirements)
[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-success.svg)](apps/extension/manifest.json)
[![Node.js: >=20.3.0](https://img.shields.io/badge/Node.js-%3E%3D20.3.0-green.svg)](package.json)
[![FFmpeg: Required](https://img.shields.io/badge/FFmpeg-Lossless%20Remuxing-orange.svg)](https://ffmpeg.org)

[Quickstart](#quickstart) •
[Features](#features) •
[Architecture](#architecture-overview) •
[Mediasite Dual-Stream](#mediasite-dual-stream-capture) •
[Documentation](#documentation-index) •
[Security & Privacy](#privacy--security-model)

</div>

---

## Overview

**VidDock** is built to solve a modern web frustration: downloading online video content—especially multi-stream university lectures and fragmented HTTP adaptive streams—without paying for subscription downloader services, enduring cloud transcoding queues, or compromising your privacy.

Commercial downloader extensions often inject adware, cap download speeds, charge monthly subscriptions, or upload stream URLs to remote cloud infrastructure. VidDock is the antithesis:

- **100% Free & Open Source:** Licensed under the MIT License with zero paywalls, tiers, or artificial limits.
- **Privacy-First:** Zero telemetry, zero analytics, zero external dependencies at runtime, and zero accounts. All network traffic originates directly from your browser or native companion host to the media CDN.
- **Dual-Stream Mediasite Archiving:** Purpose-built engine for university lectures recorded via Mediasite, automatically capturing both the presenter camera feed and high-resolution presentation slides into synchronized Side-by-Side or Picture-in-Picture compositions.
- **Lossless Native Remuxing:** Powered by a local native messaging host (`com.viddock.host`, macOS/Windows/Linux) driving local FFmpeg/ffprobe to assemble HLS transport streams and DASH segments without generational quality loss.

---

## Features

| Feature                   |             VidDock             |   Typical Browser Downloaders    |      Cloud SaaS Downloaders       |
| :------------------------ | :-----------------------------: | :------------------------------: | :-------------------------------: |
| **Pricing & Limits**      |    **100% Free, Unlimited**     | Free tier capped (e.g. 720p/1hr) | Monthly subscription ($10–$30/mo) |
| **Telemetry & Tracking**  |     **Zero (0 bytes sent)**     |  Common analytics & ad trackers  |   Full account & query logging    |
| **Cloud Processing**      |      **None (100% Local)**      |    Partial server offloading     |   100% cloud processed & stored   |
| **Mediasite Dual-Stream** | **Native (Side-by-Side & PiP)** | Unsupported (single stream only) |            Unsupported            |
| **HLS (RFC 8216) & DASH** |  **Master & media manifests**   |       Often behind paywall       |  Supported with file size limits  |
| **Lossless Remuxing**     |     **FFmpeg stream copy**      |    Re-encoding (quality loss)    |      Server-side transcoding      |
| **Manifest V3 Compliant** |   **Yes (declarative & SW)**    |   Struggling legacy extensions   |           N/A (Web UI)            |
| **Local File Management** | **Reveal in Finder / Explorer** |     Default Chrome Downloads     |      Manual browser download      |

---

## Architecture Overview

VidDock consists of two tightly integrated components:

```mermaid
graph TD
    subgraph Browser ["Google Chrome (Manifest V3)"]
        UI["Popup & Dashboard UI<br/>(Lit-inspired Vanilla Components)"]
        CS["Content Scripts<br/>(Mediasite & Video Detectors)"]
        SW["Background Service Worker<br/>(Stream Sniffer & Coordinator)"]

        CS -->|DOM Video Detection| SW
        UI -->|Message Protocol| SW
    end

    subgraph NativeCompanion ["Native Host (macOS / Windows / Linux)"]
        Framing["Stdio Framing Engine<br/>(32-bit LE JSON Protocol)"]
        TM["Task Manager & HTTP Client<br/>(Multi-chunk Resumable Engine)"]
        Mux["FFmpeg Lossless Muxer<br/>(Remux / hstack / overlay)"]
        Verifier["Quality & Duration Probe<br/>(ffprobe Validation)"]

        Framing --> TM
        TM --> Mux
        Mux --> Verifier
    end

    subgraph OS ["Local Environment"]
        FS["User Downloads Directory<br/>(Path Traversal Sanitized)"]
        Finder["Finder / Explorer<br/>(reveal / open)"]
    end

    SW <==>|"Native Messaging (stdio)"| Framing
    Verifier --> FS
    TM -->|"file.reveal"| Finder
```

1. **Chrome Extension (Manifest V3):** Sniffs network requests via declarative and runtime listeners, parses HLS (`.m3u8`) and DASH (`.mpd`) manifests in memory, extracts Mediasite metadata via internal JSON APIs, and coordinates downloads through a glassmorphism popup and dashboard.
2. **Native Companion Host (`com.viddock.host`):** A lightweight Node.js native messaging host registered with Chromium browsers on macOS, Windows, and Linux. Communicates over standard input/output using length-prefixed 32-bit JSON framing, streams chunks directly to disk, and delegates lossless packaging to local FFmpeg.

---

## Mediasite Dual-Stream Capture

Universities and educational institutions worldwide rely on Mediasite for capturing lectures. Mediasite broadcasts two simultaneous high-definition video feeds:

1. **Camera Feed:** Video of the professor, presenter, or chalkboard.
2. **Presentation Feed:** Real-time capture of presentation slides, digital whiteboards, or screencasts.

VidDock automatically detects dual-feed Mediasite presentations and provides three instant compositing options:

```
+-----------------------------------------------------------------------------+
|                               SIDE-BY-SIDE                                  |
|  +-----------------------------------+  +--------------------------------+  |
|  |                                   |  |                                |  |
|  |          Presenter Feed           |  |       Presentation Feed        |  |
|  |             (960x540)             |  |           (960x540)            |  |
|  |                                   |  |                                |  |
|  +-----------------------------------+  +--------------------------------+  |
|                                1920 x 540                                   |
+-----------------------------------------------------------------------------+
|                            PICTURE-IN-PICTURE                               |
|  +-----------------------------------------------------------------------+  |
|  |                                                                       |  |
|  |                       Presentation Slide Feed                         |  |
|  |                             (Full HD)                                 |  |
|  |                                         +--------------------------+  |  |
|  |                                         |   Presenter (1/3.5 scale)|  |  |
|  |                                         |  trunc(iw/2)*2 normalized|  |  |
|  |                                         +--------------------------+  |  |
|  +-----------------------------------------------------------------------+  |
+-----------------------------------------------------------------------------+
|                           SEPARATE VIDEO FILES                              |
|  [Lecture-Camera.mp4] (Full HD)       [Lecture-Slides.mp4] (Full HD)         |
+-----------------------------------------------------------------------------+
```

---

## Supported Formats & Protocols

- **HLS (HTTP Live Streaming, RFC 8216):** Master playlists, media playlists, variant bitrate selection (1080p, 720p, 480p, audio-only), AES-128 segment decryption, and byte-range addressing (`#EXT-X-BYTERANGE`).
- **MPEG-DASH (ISO/IEC 23009-1):** Static and dynamic MPD manifests, multi-Period parsing, `SegmentTemplate` (with `$Number$` and `$Time$`), `SegmentList`, and separate audio/video representation merging.
- **Mediasite Presentations:** Automatic conversion of Microsoft Smooth Streaming (`.ism/manifest`) to Apple HLS (`(format=m3u8-aapl)`), slide image timelines, and dual-camera video feeds.
- **Direct HTTP Media:** Progressive MP4, WebM, M4V, MOV, MKV, MP3, AAC, FLAC, and OGG streams.
- **Lossless Containers:** Automated container selection matching stream codecs without re-encoding (MP4 for H.264/AAC, WebM for VP9/Opus, MKV for complex or multi-track media).

---

## Quickstart

### Prerequisites

- **macOS 12+ / Windows 10+ / Linux:** macOS is tested on Apple Silicon and Intel; Windows uses the native `.cmd` launcher and Registry registration (`scripts\install.cmd` or `node scripts/install-host.mjs`); Linux uses the POSIX launcher and manifest (`node scripts/install-host.mjs`).
- **Google Chrome >= 123** (`minimum_chrome_version: "123"` in `apps/extension/manifest.json`) or a supported Chromium-based browser (see [Installation Guide](docs/INSTALLATION.md#supported-browsers)).
- **Node.js >= 20.3.0 to run the native companion** (macOS: `brew install node`; Windows: [nodejs.org](https://nodejs.org); Linux: your package manager). **Building and testing from source requires Node.js >= 22.18.0** (see `package.json` `engines`).
- **FFmpeg & ffprobe** (macOS: `brew install ffmpeg`; Windows: `winget install Gyan.FFmpeg` or place binaries in `%LOCALAPPDATA%\VidDock\bin`; Linux: your package manager).

### 1. Download Release Bundle

Download the latest release zip archives from [greenLemin/VidDock Releases](https://github.com/greenLemin/VidDock/releases):

- `VidDock-v1.1.0-chrome.zip`: Chrome extension bundle (minified production build, no source maps).
- `VidDock-v1.1.0-companion-installer.zip`: Cross-platform native companion installer bundle (macOS, Windows, and Linux).

Or build from source (requires **Node.js >= 22.18.0**):

```bash
git clone https://github.com/greenLemin/VidDock.git
cd VidDock
npm install
npm run build
```

### 2. Install the Chrome Extension

1. Open Google Chrome (version 123 or newer) and navigate to `chrome://extensions/`.
2. Enable the **Developer mode** toggle in the top-right corner.
3. Click **Load unpacked**.
4. Select the `VidDock/apps/extension/dist` directory (or unzipped `VidDock-v1.1.0-chrome` folder).
5. Note the 32-letter **Extension ID** generated by Chrome (e.g., `pknljchblnkgfmfcfdfkddedjofmjbkj`).

### 3. Register the Native Companion Host

From the extracted `VidDock-v1.1.0-companion-installer` directory (or repository root):

**macOS:**

```bash
./scripts/install-macos.sh --extension-id <YOUR_EXTENSION_ID>
```

**Windows (Command Prompt or PowerShell):**

```powershell
scripts\install.cmd --extension-id <YOUR_EXTENSION_ID>
# Or invoke Node directly:
node scripts/install-host.mjs --extension-id <YOUR_EXTENSION_ID>
```

**Linux:**

```bash
node scripts/install-host.mjs --extension-id <YOUR_EXTENSION_ID>
```

_Tip: add `--all-browsers` to register all supported Chromium browsers on your OS, or `--dry-run` to validate Node.js, FFmpeg, and the live stdio handshake without writing any files or registry keys._

### 4. Verify & Uninstall

Verify that dependencies, manifests, and the companion launcher are configured:

- **macOS:** `./scripts/verify-installation.sh`
- **Windows:** `powershell -ExecutionPolicy Bypass -File scripts\verify-installation.ps1`
- **Linux:** `node scripts/install-host.mjs --dry-run --extension-id <YOUR_EXTENSION_ID>`

To uninstall the native companion host:

- **macOS:** `./scripts/uninstall-macos.sh`
- **Windows:** `scripts\uninstall.cmd`
- **Linux:** `rm -rf ~/.local/share/viddock/host ~/.config/google-chrome/NativeMessagingHosts/com.viddock.host.json` (plus any other browser manifest files registered with `--all-browsers`)

---

## User Interface Overview

VidDock features a clean, native-feeling glassmorphism user interface:

- **Browser Action Badge:** Displays the number of active video streams detected on the current tab. Turns vibrant violet/indigo when Mediasite dual-stream lectures are active.
- **Quick Popup (`popup/index.html`):** Lists detected video streams with resolution badges (e.g. `1080p`, `720p`), estimated file size, audio bitrates, and a single-click download trigger. For Mediasite, displays the stream layout selector.
- **Download Dashboard (`dashboard/index.html`):** Real-time monitoring of all active, queued, and completed downloads. Shows instant download speeds, percentage completion, byte counters, ETA, pause/resume/cancel controls, **Stop & Save** for live recordings, and **Reveal in Finder / Explorer**.
- **Preferences (`settings/index.html`):** Configures default download folder, concurrent download limits (1–10), preferred media container (Auto / MP4 / MKV), and custom filename naming templates (`{title} - {quality} ({date})`).

---

## Documentation Index

Comprehensive technical documentation is located in the [`docs/`](docs/) directory:

- [**Architecture & Protocol**](docs/ARCHITECTURE.md): Deep dive into MV3 Service Worker lifecycle, WebRequest sniffers, 32-bit binary stdio framing, and the FFmpeg remuxing pipeline.
- [**Installation Guide**](docs/INSTALLATION.md): Detailed walkthrough for unpacked extension loading, companion script options, and multi-browser support.
- [**User Guide**](docs/USER_GUIDE.md): End-to-end instructions for capturing streams, configuring quality, and managing downloads.
- [**Mediasite Architecture Guide**](docs/MEDIASITE.md): In-depth guide to Mediasite APIs, dual-stream detection, side-by-side vs PiP layout math, and cookie handling.
- [**Development & Testing**](docs/DEVELOPMENT.md): Guide for contributors, covering npm workspaces, Vitest unit/integration testing, and synthetic stream E2E tests.
- [**Troubleshooting & FAQ**](docs/TROUBLESHOOTING.md): Solutions for native host disconnection, PATH issues, FFmpeg missing, and permission errors.
- [**Supported Formats & Codecs**](docs/SUPPORTED_FORMATS.md): Detailed compatibility matrix for HLS, DASH, MP4, WebM, and audio stream combinations.
- [**Security & Threat Model**](docs/SECURITY.md): Threat vectors, path traversal prevention, command injection defense, and sandbox boundaries.
- [**Limitations & Non-Goals**](docs/LIMITATIONS.md): Transparent explanation of DRM restrictions (Widevine/FairPlay/PlayReady), live stream scope, and browser boundaries.

---

## Privacy & Security Model

VidDock is designed according to strict privacy and local-first computing principles:

1. **No External Network Calls:** The extension and native host make HTTP requests _exclusively_ to media stream endpoints requested by the user. There are no telemetry pings, crash reporting endpoints, or remote feature-flag servers.
2. **Strict Native Messaging Boundary:** The native host (`com.viddock.host`) communicates strictly over standard input/output (`stdio`). It rejects requests from any Chrome extension origin other than the explicitly whitelisted ID in `com.viddock.host.json`.
3. **Path Traversal Containment:** Output paths and filenames are aggressively sanitized (`sanitizeFilename`), resolving real canonical filesystem paths to guarantee downloads remain strictly within user-designated directories inside `~` (`$HOME`). NUL bytes, `..` traversals, and symlink escapes are rejected with `PathError`.
4. **Command Injection Immunity:** All external processes (`ffmpeg`, `ffprobe`, `open`) are spawned using Node.js `execFile` with explicit argument vectors. Shell invocation (`child_process.exec` or `sh -c`) is strictly forbidden throughout the codebase.
5. **DRM Compliance:** VidDock does not crack, decrypt, or bypass DRM systems (Google Widevine, Apple FairPlay, Microsoft PlayReady, ClearKey). Encrypted streams are flagged and skipped.

See [PRIVACY.md](PRIVACY.md) for the complete local-data inventory, cookie usage, and retention rules, and [CHROMEWEBSTORE.md](CHROMEWEBSTORE.md) for store permission justifications.

---

## Contributing

We welcome contributions from developers, researchers, and students!

- Read our [Contributing Guidelines](CONTRIBUTING.md) for branch conventions, coding standards, and testing expectations.
- Adhere to our [Code of Conduct](CODE_OF_CONDUCT.md).
- To report security vulnerabilities, review our [Security Policy](SECURITY.md).

Run all validation checks before submitting a Pull Request:

```bash
npm run verify
```

---

## Release Verification

Release artifacts are cryptographically hashed and published in `SHA256SUMS.txt`:

```bash
# Verify download integrity (POSIX; on Windows use Get-FileHash)
shasum -a 256 -c release/SHA256SUMS.txt
```

---

## License

VidDock is licensed under the [MIT License](LICENSE).  
Copyright (c) 2026 Jake / greenLemin.
