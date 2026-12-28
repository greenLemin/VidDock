# Chrome Web Store Listing — VidDock

> Last updated: 2026-11-03 · Manifest version: 1.1.0
> Source of truth for the Chrome Developer Dashboard. Copy-paste each field from here and keep it
> in sync with `apps/extension/manifest.json` and `PRIVACY.md` whenever either changes.

## Store Listing

**Extension Name** (must match manifest `name`; max 75 characters)

VidDock - Video Stream & Lecture Downloader

**Short Description** (max 132 characters; mirrors manifest `description`, 129 characters)

Free, privacy-first downloader for HLS, DASH, direct streams, and Mediasite lectures, with a local companion for lossless saving.

**Detailed Description** (plain text; the store strips markdown)

VidDock saves video and lecture streams from the pages you visit so you can watch them later, offline.

DETECT AND DOWNLOAD
• Works with HLS (.m3u8), MPEG-DASH (.mpd), and direct MP4/WebM media.
• Detects available streams as you browse and lists them for the current tab.
• Supports Mediasite lecture recordings, including presenter-plus-slides layouts.

SAVE EXACTLY WHAT YOU WANT
• Pick the quality, audio track, and subtitles before starting.
• Pause, resume, retry, or cancel downloads from the dashboard.
• Save a live session that is still in progress with Stop & Save.
• Lossless saving keeps the original video and audio quality.

PRIVATE BY DESIGN
• No account, no sign-up, no analytics, no ads.
• Nothing is uploaded to a server. All processing happens on your computer.
• The optional local companion app performs lossless saving and only talks to the browser over a local connection.
• VidDock does not bypass DRM. Protected commercial streaming services are detected and skipped.

GETTING STARTED

1. Open a page with a video or lecture stream and click the VidDock icon.
2. Choose the stream, quality, and options, then press Download.
3. Follow progress in the dashboard and open the finished file from there.

Category: Productivity
Primary language: English (United States)

**Single Purpose**

Detects video and lecture streams on web pages the user visits and saves the streams the user chooses to disk.

## Graphics & Assets

| Asset                                     | Dimensions          | Status         | Filename                              |
| ----------------------------------------- | ------------------- | -------------- | ------------------------------------- |
| Store icon (ready: real 128×128 PNG)      | 128×128 PNG         | ✅ Ready       | apps/extension/icons/icon-128.png     |
| Screenshot 1 — popup with detected stream | 1280×800 or 640×400 | ⬜ Not created | store-assets/screenshot-popup.png     |
| Screenshot 2 — dashboard, active download | 1280×800 or 640×400 | ⬜ Not created | store-assets/screenshot-dashboard.png |
| Screenshot 3 — settings / quality options | 1280×800 or 640×400 | ⬜ Not created | store-assets/screenshot-settings.png  |
| Screenshot 4 — Mediasite layout picker    | 1280×800 or 640×400 | ⬜ Not created | store-assets/screenshot-mediasite.png |
| Small promo tile (recommended)            | 440×280 PNG/JPEG    | ⬜ Not created | store-assets/promo-small.png          |

> The QA screenshots in `docs/verification/` are evidence artifacts at QA sizes (380 px popups,
> 1280×1162 dashboards) and are **not** store-compliant dimensions. Capture fresh 1280×800 (dashboard)
> and 640×400 (popup/settings) PNGs after the final build; no phone/tablet mockups.

## Permissions Justification

Every entry in the shipped `manifest.json` is listed. The review team reads these; keep them specific.

| Permission                             | Type             | Plain-English justification                                                                                                                                                                                                                                |
| -------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage`                              | permissions      | Saves your preferences and your download list on your device so the dashboard still shows your tasks after the browser restarts.                                                                                                                           |
| `webRequest`                           | permissions      | Watches network requests to spot media playlists and files (HLS `.m3u8`, DASH `.mpd`, MP4/WebM) so VidDock can offer them for download. Only media request metadata is inspected.                                                                          |
| `tabs`                                 | permissions      | Shows which streams were detected on the tab you are viewing, opens the dashboard/settings in a new tab, and shows the active page title/URL in the detected-media list.                                                                                   |
| `cookies`                              | permissions      | Reuses your existing sign-in for lecture portals and other protected media by attaching that site's own cookies to the media requests VidDock makes for you. Cookies are scoped to the exact originating site, never stored, and never sent anywhere else. |
| `scripting`                            | permissions      | Powers the Refresh button: it re-runs the page detector on the tab you are viewing without reloading the page.                                                                                                                                             |
| `nativeMessaging`                      | permissions      | Connects to the optional local companion app installed on the same computer, which performs lossless saving and multi-track lecture assembly. The connection is local; nothing is sent to the internet.                                                    |
| `downloads`                            | permissions      | Saves direct media files through Chrome's download manager and lets the dashboard show, pause, resume, and cancel them.                                                                                                                                    |
| `alarms`                               | permissions      | Wakes VidDock about once a minute so it can reconnect the companion and resume interrupted downloads after the browser's background worker sleeps.                                                                                                         |
| `notifications`                        | permissions      | Shows a notification when a download completes or fails, so you know when to come back.                                                                                                                                                                    |
| `contextMenus`                         | permissions      | Adds right-click menu actions on videos, audio, media links, and pages so you can start a local download directly without opening the toolbar popup. Triggers only on user click and stores or transmits no new data.                                      |
| `<all_urls>`                           | host_permissions | VidDock works on the site you are watching, so supported domains cannot be pre-listed. Access is used only to detect media on pages you open and to download media you explicitly request; page content is never uploaded anywhere.                        |
| `content_scripts` (`<all_urls>`)       | manifest         | Runs a small detector on pages you visit so video players and Mediasite presentations can be found without you starting a download. It does not modify page content.                                                                                       |
| `web_accessible_resources` (`icons/*`) | manifest         | Allows the static VidDock icon images to be referenced by page-level UI (for example the player overlay/badge) without exposing any code or data.                                                                                                          |

## Privacy & Data Use

**Does the extension collect user data?** No. VidDock does not transmit personal data, browsing
history, media URLs, or cookies off your device. There are no developer servers, no analytics, and no
crash reporting.

Locally stored on the user's own device (not collected/transmitted):

| Data                                                                | Where                                             | Retention                                                                           |
| ------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Settings (quality, container, output folder, concurrency, template) | `chrome.storage.local`                            | Until the user changes them or removes the extension                                |
| Download history (title, page URL, media URL, file path, status)    | `chrome.storage.local`                            | Until removed by the user; finished tasks auto-pruned (max 100, older than 30 days) |
| Detected media for open tabs                                        | `chrome.storage.session`                          | Until the tab/browser closes; never written to disk                                 |
| Onboarding flag                                                     | `chrome.storage.local`                            | Until extension data is cleared                                                     |
| Session cookies for requested media                                 | Memory only (extension + local companion process) | Used for the active request; never persisted, logged, or transmitted anywhere else  |

Data use certification (select all):

- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL:** `https://github.com/greenLemin/VidDock/blob/main/PRIVACY.md`

> ⬜ Action before submission: host `PRIVACY.md` at a stable public URL (GitHub blob/raw URL works)
> and verify it returns a live policy, not a 404. The URL in the dashboard must match this file.

## Distribution

**Visibility:** Public
**Regions:** All regions

## Developer Info

**Publisher Name:** greenLemin (GitHub project owner)

**Contact Email:** ⬜ Add the monitored support address in the dashboard (required; not stored in this repo).

**Support URL:** `https://github.com/greenLemin/VidDock/issues`
**Homepage URL:** `https://github.com/greenLemin/VidDock`

## Version History

| Version | Date       | Changes                                                                                                                                                                                                                          | Status |
| ------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1.1.0   | 2026-11-03 | Hardening release: per-origin credentials, safer Windows process execution, protocol v3, live Stop & Save, bounded manifests, resume validation, UI/error-state fixes. Store builds are production-minified without source maps. | Draft  |
| 1.0.0   | 2026-10-21 | Initial release.                                                                                                                                                                                                                 | Tagged |

## Review Notes

### Known Issues / Limitations (disclose in listing where relevant)

- VidDock does not download DRM-protected streams; it detects Widevine/FairPlay/PlayReady/SAMPLE-AES
  and refuses politely with an explanation. This is intentional, not a defect.
- Live streams are supported with Stop & Save; continuous DVR-style recording is out of scope.
- Lossless remuxing and multi-track lecture layouts require the optional local companion host. The
  browser extension works for direct downloads without it.
- `<all_urls>` is required because the product detects media on arbitrary sites; it is not used to
  read or collect page content beyond media discovery.

### Pre-Publish Checklist

- [x] Manifest V3; no remote code; no inline scripts; strict CSP.
- [x] Version bumped to 1.1.0 (store rejects re-uploading the published version).
- [x] Store ZIP contains only runtime files, minified, **no `*.map`**; verified by `npm run package`
      and the CI store-package check.
- [x] Name/short description match the manifest within limits (name 43 chars, description 129 chars).
- [x] Every permission and host permission justified above.
- [ ] Store screenshots captured at 1280×800 / 640×400.
- [ ] Privacy policy URL live and matching `PRIVACY.md`.
- [ ] Contact email and support URL verified in the dashboard.
- [ ] Store ZIP smoke-tested by loading it unpacked in a clean profile; dashboard/popup/settings open
      without console errors.
- [ ] `SHA256SUMS.txt` regenerated for the submitted ZIP and archived with the release.

### Rejection History

None recorded.
