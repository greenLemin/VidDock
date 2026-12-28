# VidDock Privacy Policy

**Last updated:** 2026-11-03 · **Applies to:** VidDock extension 1.1.0 and the VidDock native companion host

VidDock is a free, open-source browser extension that detects video and lecture streams on web pages
you visit and saves the streams you choose to your own computer. This policy describes exactly what
VidDock stores, where it goes, and how to remove it. It is written to match what the code actually
does — no telemetry, no accounts, and no developer-operated servers.

## Summary

- **No data is sent to the VidDock developers.** There are no servers, analytics, crash reports, ads,
  or third-party SDKs.
- **No account, email, or personal details are required.**
- **All processing happens on your device.** Network requests are made only to the media URLs you
  choose to download (plus the HLS manifests needed to read them).
- **Cookies are used to replay your existing sign-in to the same site you are already signed in to.**
  They are never saved to disk, never logged, and never shared.

## What VidDock Stores, and Where

Everything below is stored locally on your device, inside your browser profile or in the local
companion app's scratch directory. Nothing is transmitted off your device by VidDock.

### 1. Extension settings (`chrome.storage.local`)

Your preferences: preferred quality, container (Auto/MP4/MKV), output folder, subtitle mode, audio
only, minimum direct-download size, segment tolerance, concurrency, filename template, theme, and the
"onboarding seen" flag. Retained until you change them, clear the extension's data, or uninstall.

### 2. Download history (`chrome.storage.local`)

For each download task, VidDock keeps the item title, page URL, media/segment URLs (which may contain
time-limited access tokens issued by the site), chosen options, output file path, status, progress,
and error message. This is what lets the dashboard show your tasks after the browser restarts and lets
you retry or open a finished file.

- Retained **until you remove the task** with the dashboard's remove action, or until you clear the
  extension's data / uninstall it. To bound storage, finished tasks are also pruned automatically:
  at most the 100 most recent finished tasks are kept, and finished tasks older than **30 days** are
  removed. When a Chrome-backed finished task is pruned, VidDock also erases its Chrome download
  history record (`chrome.downloads.erase`) without deleting the saved media file. Active, queued,
  and paused downloads are never pruned.
- When a task finishes, credential-like query parameters (`token`, `access_token`, `jwt`, `sig`,
  `signature`, `expires`, `expire`, `exp`, `auth`, `auth_key`, `key`, `key-pair-id`, `policy`,
  `hdnts`, `hmac`, `__gda__`, `X-Amz-*`, `X-Goog-*`), URL userinfo, and URL fragments are removed
  from the copy saved to disk across `sourceUrl`, `pageUrl`, `thumbnail`, track/subtitle URLs,
  `referer`, and any URLs embedded in `error` or `warnings` messages. The current session keeps the
  full URLs in memory so you can use “Download again”; after a browser restart, a re-download of a
  signed URL may require you to reopen the page so fresh URLs can be detected.
- Cookies are **not** part of this record: cookie headers are stripped before anything is written to
  storage (see “Cookies” below).
- Saved files themselves live in the output folder you chose (default `~/Downloads/VidDock`), outside
  the extension's storage. Delete them like any other file.

### 3. Detected media for open tabs (`chrome.storage.session`)

While you browse, VidDock keeps the detected media list for each open tab in session storage, which
lives only in the current browser session's memory. It is cleared automatically when the tab closes,
when the browser closes, or when the extension's background worker prunes orphaned entries.

### 4. Local companion app data

The optional native companion is a local process started by Chrome. It:

- downloads media segments into a per-task scratch directory under the app data folder
  (`~/Library/Application Support/VidDock/work-v2` on macOS, `%APPDATA%\VidDock\\work-v2` on Windows,
  `~/.local/share/VidDock/work-v2` on Linux), storing only a SHA-256 hash (`urlHash`) of each
  request URL—never raw signed URLs—in `.meta` integrity sidecar files;
- keeps that scratch data while a download is paused or interrupted so it can resume, removes it
  immediately when the task finishes, fails, or is cancelled, and prunes stale orphaned scratch
  directories both at startup and periodically while running (preserving active and paused jobs);
- writes the finished media file to your chosen output folder.

The companion logs diagnostic error summaries to standard error only; logs do not include cookie values
or request headers. The companion does not read files outside your home directory and does not write
anywhere else.

## Cookies

VidDock uses the `cookies` permission for one purpose: to let downloads of media you already have
access to (for example a university lecture portal you are signed in to) reuse your existing browser
session.

- Cookies are read for the **exact origins of the media requests being downloaded** via
  `chrome.cookies.getAll`. They are grouped per origin, and each origin receives only its own cookies.
- Cookies are held in memory for the duration of the request and passed to the local companion over
  the local browser-to-companion channel. They are **not** written to `chrome.storage`, not written to
  disk, not logged, and not sent to any server other than the media origin they belong to.
- Cookies are re-collected on retry/resume rather than persisted.
- This is standard request authentication, equivalent to your browser loading the same media. VidDock
  cannot read cookies for sites you have not authenticated with, and does not use cookies for
  tracking, profiling, or advertising.

## Network Requests

VidDock makes HTTP(S) requests only to:

1. media URLs, segments, keys, and manifests on sites where you start a download;
2. HLS/DASH manifests that must be fetched to discover the segment URLs for a stream you selected;
3. **first-party** poster/thumbnail images for detected media, and only when the image host is the same
   host as the page or media URL (https only, or http only on an http page). Cross-origin, private,
   loopback, and `data:`/`file:` poster URLs are never loaded — a built-in placeholder is shown instead.

There are no requests to VidDock developer servers, analytics endpoints, CDNs, or update services. The
extension does not use `chrome.storage.sync` (no Google-account upload of settings). It has no remote
code: all JavaScript is bundled inside the extension package.

## Third Parties, Sharing, and Sale

VidDock does not use any third-party analytics, advertising, crash-reporting, or data-broker services.
It does not sell, rent, trade, or share user data. The only network endpoints contacted are the media
hosts you choose to download from, which naturally see the same request metadata (IP address, user
agent, cookies) they would see if you played the media in the browser.

## Your Controls

- **Remove a download record:** use the remove action on a task in the dashboard.
- **Delete everything the extension stores:** remove the extension in `chrome://extensions` (this
  clears `chrome.storage` for the extension) or use the browser's site-data/extension-data controls.
- **Remove companion data:** delete the app data folder listed above, or run the companion uninstaller
  (`scripts/uninstall-macos.sh` on macOS/Linux). Completed media files are not deleted automatically.
- **Stop using cookies:** downloads of sites that require sign-in will then fail with an authentication
  error; no other feature changes.

## Children

VidDock is a general-purpose utility and is not directed at children. It collects no personal data
from anyone.

## Changes to This Policy

If VidDock's data handling changes, this file and the Chrome Web Store data-use disclosure will be
updated together, and the change will be noted in `CHANGELOG.md` with the release that introduces it.

## Contact

Privacy questions: open an issue at <https://github.com/greenLemin/VidDock/issues> or use the support
contact shown on the Chrome Web Store listing.
