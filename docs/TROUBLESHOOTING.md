# VidDock Troubleshooting & FAQ

This guide addresses common issues, diagnostic procedures, and recovery steps for VidDock on **macOS**, **Windows**, and **Linux**.

---

## 1. Quick Diagnostic Checklist

Whenever you encounter an issue, run the verification command for your operating system from the extracted `VidDock-v1.1.0-companion-installer` folder (or repository root):

- **macOS:**
  ```bash
  ./scripts/verify-installation.sh
  ```
- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts\verify-installation.ps1
  node scripts/install-host.mjs --dry-run --extension-id <YOUR_EXTENSION_ID>
  ```
- **Linux:**
  ```bash
  node scripts/install-host.mjs --dry-run --extension-id <YOUR_EXTENSION_ID>
  ```

These checks validate:

- Node.js runtime presence and version (`>= 20.3.0` required for the companion).
- FFmpeg and ffprobe binary availability.
- Native Messaging manifest (and Windows Registry key) registration.
- Executable permissions on POSIX launcher scripts.
- Live stdio communication handshake with `com.viddock.host`.

---

## 2. Native Companion Host Disconnected

### Symptom

In the VidDock popup, the companion status pill displays **`Offline`** (hovering shows `Native Companion Disconnected: <error>`) and the warning banner displays:

> _"Install the VidDock companion to download HLS, DASH, and Mediasite streams."_

### Cause A: Extension ID Mismatch

When loading an unpacked extension in Chrome, Chrome assigns a 32-letter ID based on the absolute path of the extension folder. If you move the folder or reload it from a different path, the Extension ID changes.

**Fix:**

1. Open `chrome://extensions/` and locate the VidDock card.
2. Copy the 32-letter **ID** (e.g., `pknljchblnkgfmfcfdfkddedjofmjbkj`).
3. Re-run the installer with your active Extension ID:
   - **macOS:**
     ```bash
     ./scripts/install-macos.sh --extension-id <YOUR_EXTENSION_ID>
     ```
   - **Windows:**
     ```powershell
     scripts\install.cmd --extension-id <YOUR_EXTENSION_ID> --force
     ```
   - **Linux:**
     ```bash
     node scripts/install-host.mjs --extension-id <YOUR_EXTENSION_ID>
     ```
4. Reload the extension in `chrome://extensions/`.

### Cause B: Missing Native Messaging Manifest or Registry Entry

Chrome cannot find `com.viddock.host.json` (or on Windows, the registry key pointing to it).

**Fix:**

- **macOS:** Verify that the manifest exists in Chrome's native messaging directory:
  ```bash
  ls -la "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.viddock.host.json"
  ```
  If missing, run `./scripts/install-macos.sh --extension-id <YOUR_EXTENSION_ID>` (add `--all-browsers` for Chrome Canary, Chromium, Brave, Edge, Vivaldi, and Arc).
- **Windows (PowerShell):** Verify both the manifest file and registry key:
  ```powershell
  Test-Path "$env:LOCALAPPDATA\VidDock\host\com.viddock.host.json"
  reg query "HKCU\Software\Google\Chrome\NativeMessagingHosts\com.viddock.host"
  ```
  If missing, run `scripts\install.cmd --extension-id <YOUR_EXTENSION_ID> --all-browsers --force`.
- **Linux:** Verify that the manifest exists:
  ```bash
  ls -la "$HOME/.config/google-chrome/NativeMessagingHosts/com.viddock.host.json"
  ```
  If missing, run `node scripts/install-host.mjs --extension-id <YOUR_EXTENSION_ID> --all-browsers`.

### Cause C: Launcher Missing Executable Permission (macOS & Linux)

Chrome spawns the companion using `viddock-host-launcher.sh` from the installed companion directory. If file permissions were stripped, Chrome fails to launch the host.

**Fix:**

- **macOS:**
  ```bash
  chmod +x "$HOME/Library/Application Support/VidDock/host/viddock-host-launcher.sh"
  chmod +x "$HOME/Library/Application Support/VidDock/host/viddock-host.mjs"
  ```
- **Linux:**
  ```bash
  chmod +x "$HOME/.local/share/viddock/host/viddock-host-launcher.sh"
  chmod +x "$HOME/.local/share/viddock/host/viddock-host.mjs"
  ```

---

## 3. FFmpeg / ffprobe Not Found

### Symptom

- In the VidDock popup, the status pill displays **`FFmpeg Missing`** and the warning banner displays:
  > _"FFmpeg is missing. Stream remuxing requires the companion setup."_
- In the dashboard, a failed task with error code `NO_FFMPEG` displays:
  > _"FFmpeg is required for muxing but was not found."_

### Cause & Fixes by Operating System

#### macOS

When Chrome launches a native messaging host as a GUI subprocess, it does not execute shell profiles (`~/.zshrc` or `~/.bashrc`), so Homebrew paths may be absent from the default `PATH`. VidDock's `viddock-host-launcher.sh` automatically prepends `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, and common Node manager paths, and reads detected binary paths from `~/Library/Application Support/VidDock/host/host.json`.

**Fix:**

```bash
brew install ffmpeg
which ffmpeg ffprobe
# Re-run the installer so host.json records the detected paths:
./scripts/install-macos.sh --extension-id <YOUR_EXTENSION_ID>
```

#### Windows

VidDock's `viddock-host-launcher.cmd` checks `%LOCALAPPDATA%\VidDock\host\host.json`, `%LOCALAPPDATA%\VidDock\bin`, `%ProgramFiles%\ffmpeg\bin`, and your system `PATH`.

**Fix:**

```powershell
winget install Gyan.FFmpeg
# Verify ffmpeg is discoverable in a new terminal:
where.exe ffmpeg
# Re-run the installer so host.json records the detected paths:
scripts\install.cmd --extension-id <YOUR_EXTENSION_ID> --force
```

Alternatively, place `ffmpeg.exe` and `ffprobe.exe` in `%LOCALAPPDATA%\VidDock\bin`.

#### Linux

**Fix:**

```bash
# Debian / Ubuntu:
sudo apt update && sudo apt install -y ffmpeg
which ffmpeg ffprobe
# Re-run the installer so ~/.local/share/viddock/host/host.json records the detected paths:
node scripts/install-host.mjs --extension-id <YOUR_EXTENSION_ID>
```

---

## 4. "Path Outside Allowed Folders" (`PATH_ERROR`)

### Symptom

A download fails immediately with error:

> _"PathError: Output directory must be inside your home folder"_

### Cause: Security Containment

VidDock's security model strictly restricts file operations to subdirectories within the current user's home folder (`~` / `/Users/<user>/` on macOS, `%USERPROFILE%` / `C:\Users\<user>\` on Windows, `/home/<user>/` on Linux). Attempting to save directly to system directories or paths outside your home folder triggers this safeguard.

**Fix:**

1. Open the VidDock **Settings** page (gear icon in the popup).
2. Set your download destination directory to a location inside your user profile:
   - **macOS / Linux:** `~/Downloads/VidDock` (default), `~/Movies/VidDock`, or `~/Desktop/Lectures`
   - **Windows:** `C:\Users\<your-name>\Downloads\VidDock` (default) or `C:\Users\<your-name>\Videos\VidDock`

---

## 5. Mediasite Lecture Not Detected or 403 Forbidden

### Symptom A: Video Stream Not Listed in Popup

You are on a Mediasite lecture page, but the VidDock popup says no video was detected.

**Fix:**

1. Click **Play** on the lecture video player and let it run for 3–5 seconds. Many players do not request stream playlists until playback starts.
2. If the presentation is inside an iframe, ensure the iframe has finished loading.
3. Refresh the page (`Cmd + R` on macOS, `Ctrl + R` on Windows/Linux) with the VidDock extension already enabled.

### Symptom B: HTTP 403 Forbidden During Download

The download starts but fails with `HTTP_403` (_"Access forbidden (HTTP 403). Session may have expired."_).

**Cause:**
Your university SSO (Single Sign-On) session has expired, or the media CDN requires refreshed session cookies.

**Fix:**

1. Refresh the lecture page in Chrome and confirm video playback works.
2. Click the VidDock popup again to capture fresh session cookies.
3. Retry the download from the popup.

---

## 6. Audio/Video Sync Warnings or Duration Mismatch

### Symptom

The dashboard task displays a warning icon with a tooltip:

> _"Audio and video lengths differ by 3.2s"_ or _"Audio/video start offset is 0.8s"_

### Explanation

In some adaptive streaming platforms (particularly dual-feed lecture recordings), video streams are spun up independently of audio feeds. A slight start offset (0.5s to 2s) is common in university lecture capture systems.

**Resolution:**

- VidDock's FFmpeg pipeline automatically passes `-avoid_negative_ts make_zero` and `-fflags +genpts+discardcorrupt` to realign presentation timestamps.
- If the warning does not fail the verification check, the output video file is playable and audio remains synchronized during playback in VLC, QuickTime, or Windows Media Player.

---

## 7. Chrome "Disable Developer Mode Extensions" Warning

### Symptom

Chrome occasionally displays a popup warning: _"Disable developer mode extensions"_.

### Explanation

This is a standard security warning Google Chrome displays for any unpacked extension loaded via **Developer mode** rather than the Chrome Web Store.

**Resolution:**

- You can safely dismiss the prompt by clicking the **Cancel** button or pressing `Esc`.
- The warning does not affect extension functionality or security.
