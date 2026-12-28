# VidDock Installation Guide

This guide provides step-by-step instructions for installing, verifying, and uninstalling VidDock on **macOS**, **Windows**, and **Linux**.

---

## Prerequisites

Before installing VidDock, ensure your system meets the following requirements:

1. **Operating System:**
   - **macOS:** macOS 12 (Monterey) or newer (Apple Silicon and Intel).
   - **Windows:** Windows 10 or Windows 11.
   - **Linux:** Modern 64-bit Linux distribution (x86_64 or arm64).
2. **Minimum Browser Version:**
   - **Chrome 123 or newer** (or an equivalent Chromium-based browser), matching `"minimum_chrome_version": "123"` in `apps/extension/manifest.json`.
3. **Node.js Runtime:**
   - **Running the native companion:** **Node.js >= 20.3.0** (enforced at startup by `packages/native-host/src/main.ts`).
   - **Building and testing from source:** **Node.js >= 22.18.0** (enforced by `package.json` `engines.node`).
   - Verify your version:
     ```bash
     node -v
     ```
   - Install or upgrade:
     - **macOS:** `brew install node`
     - **Windows:** Download from [nodejs.org](https://nodejs.org) or run `winget install OpenJS.NodeJS.LTS`
     - **Linux:** Install Node.js `>= 20.3.0` via your distribution package manager or [nvm](https://github.com/nvm-sh/nvm)
4. **FFmpeg & ffprobe:**
   - Required for probing media streams, lossless remuxing, and Mediasite dual-stream assembly.
   - **macOS:** `brew install ffmpeg`
   - **Windows:** `winget install Gyan.FFmpeg` (or place `ffmpeg.exe` and `ffprobe.exe` in `%LOCALAPPDATA%\VidDock\bin` or `%ProgramFiles%\ffmpeg\bin`)
   - **Linux:** `sudo apt install ffmpeg` (Debian/Ubuntu) or your distribution's package manager
   - Verify both binaries are available:
     ```bash
     ffmpeg -version
     ffprobe -version
     ```

### Supported Browsers

Each OS installer registers `com.viddock.host` for the following Chromium browsers:

- **macOS** (`scripts/install-macos.sh` and `scripts/install-host.mjs`):
  - Google Chrome
  - Google Chrome Canary
  - Chromium
  - Brave Browser
  - Microsoft Edge
  - Vivaldi
  - Arc
- **Windows** (`scripts\install.cmd` / `scripts/install-host.mjs`):
  - Google Chrome (default)
  - Microsoft Edge (with `--all-browsers`)
  - Brave Browser (with `--all-browsers`)
- **Linux** (`scripts/install-host.mjs`):
  - Google Chrome (default)
  - Chromium (with `--all-browsers`)
  - Brave Browser (with `--all-browsers`)
  - Microsoft Edge (with `--all-browsers`)

---

## Installation Method 1: Pre-Packaged Release (Recommended)

### Step 1: Download Release Bundles

Download the latest release archives from [greenLemin/VidDock Releases](https://github.com/greenLemin/VidDock/releases):

- `VidDock-v1.1.0-chrome.zip`: Chrome extension distribution (minified production build, no source maps).
- `VidDock-v1.1.0-companion-installer.zip`: Cross-platform native companion host bundle (macOS, Windows, and Linux).
- `SHA256SUMS.txt`: SHA-256 checksums for verification.

Verify the integrity of downloaded files:

- **macOS / Linux:**
  ```bash
  shasum -a 256 -c SHA256SUMS.txt
  # Or on Linux:
  sha256sum -c SHA256SUMS.txt
  ```
- **Windows (PowerShell):**
  ```powershell
  Get-FileHash VidDock-v1.1.0-chrome.zip -Algorithm SHA256
  Get-FileHash VidDock-v1.1.0-companion-installer.zip -Algorithm SHA256
  ```

Extract the archives:

- **macOS / Linux:**
  ```bash
  unzip VidDock-v1.1.0-chrome.zip -d VidDock-chrome
  unzip VidDock-v1.1.0-companion-installer.zip -d VidDock-companion-installer
  ```
- **Windows (PowerShell):**
  ```powershell
  Expand-Archive VidDock-v1.1.0-chrome.zip -DestinationPath VidDock-chrome
  Expand-Archive VidDock-v1.1.0-companion-installer.zip -DestinationPath VidDock-companion-installer
  ```

### Step 2: Load Extension in Chrome (123+)

1. Open Google Chrome (version 123 or newer) and enter `chrome://extensions/` in the address bar.
2. In the top-right corner of the Extensions management page, turn **ON** the **Developer mode** toggle.
3. Click the **Load unpacked** button in the top-left toolbar.
4. Select the extracted `VidDock-chrome` directory.
5. VidDock will appear in your extensions list. Locate the **ID** field on the VidDock card:
   ```text
   ID: pknljchblnkgfmfcfdfkddedjofmjbkj
   ```
   Copy this 32-letter lowercase string.

> [!TIP]
> Pin the VidDock extension icon to your browser toolbar for quick access to detected video streams.

### Step 3: Register the Native Host Companion

Open a terminal inside the extracted `VidDock-companion-installer` directory and run the command for your operating system:

#### macOS

```bash
cd VidDock-companion-installer
./scripts/install-macos.sh --extension-id <YOUR_32_CHAR_EXTENSION_ID>
```

To omit `--extension-id` and let the script attempt auto-detection, run `./scripts/install-macos.sh`. To register all supported macOS browsers (Chrome, Chrome Canary, Chromium, Brave, Edge, Vivaldi, and Arc), add `--all-browsers`:

```bash
./scripts/install-macos.sh --extension-id <YOUR_32_CHAR_EXTENSION_ID> --all-browsers
```

#### Windows

In Command Prompt or PowerShell:

```powershell
cd VidDock-companion-installer
scripts\install.cmd --extension-id <YOUR_32_CHAR_EXTENSION_ID>
```

Or invoke Node directly (add `--all-browsers` to also register Edge and Brave, and `--force` to overwrite an existing manifest):

```powershell
node scripts/install-host.mjs --extension-id <YOUR_32_CHAR_EXTENSION_ID> --all-browsers
```

#### Linux

```bash
cd VidDock-companion-installer
node scripts/install-host.mjs --extension-id <YOUR_32_CHAR_EXTENSION_ID>
```

Add `--all-browsers` to also register Chromium, Brave Browser, and Microsoft Edge:

```bash
node scripts/install-host.mjs --extension-id <YOUR_32_CHAR_EXTENSION_ID> --all-browsers
```

### Step 4: Verify Installation Health

- **macOS:**
  ```bash
  ./scripts/verify-installation.sh
  ```
  Displays checkmarks for OS architecture, Node.js runtime (`>= 20.3.0`), FFmpeg/ffprobe binaries, native messaging manifest path, launcher permissions, and a live stdio handshake probe (`PROBE_OK`).
- **Windows (PowerShell):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts\verify-installation.ps1
  ```
  Verifies that `%LOCALAPPDATA%\VidDock\host\com.viddock.host.json` exists and points to a valid launcher script. You can also run `node scripts/install-host.mjs --dry-run --extension-id <YOUR_32_CHAR_EXTENSION_ID>` to test the live stdio handshake without modifying files or registry keys.
- **Linux:**
  ```bash
  node scripts/install-host.mjs --dry-run --extension-id <YOUR_32_CHAR_EXTENSION_ID>
  ```
  Confirms Node.js (`>= 20.3.0`), FFmpeg/ffprobe detection, manifest target paths, and a live stdio handshake probe without modifying files.

---

## Installation Method 2: From Source (Developers)

Building and testing VidDock from source requires **Node.js >= 22.18.0** (matching `package.json` `engines.node`):

```bash
# 1. Clone the repository
git clone https://github.com/greenLemin/VidDock.git
cd VidDock

# 2. Install workspace dependencies
npm install

# 3. Build extension and native host packages
npm run build

# 4. Load extension in Chrome 123+
# In chrome://extensions/, enable Developer mode, click "Load unpacked",
# and select: <repo-path>/apps/extension/dist

# 5. Register native host companion
# macOS:
./scripts/install-macos.sh --extension-id <YOUR_32_CHAR_EXTENSION_ID>
# Windows:
scripts\install.cmd --extension-id <YOUR_32_CHAR_EXTENSION_ID>
# Linux:
node scripts/install-host.mjs --extension-id <YOUR_32_CHAR_EXTENSION_ID>
```

---

## Installer CLI Options Reference

Both `scripts/install-macos.sh` (macOS) and `scripts/install-host.mjs` (macOS, Windows, Linux) accept the same CLI flags:

| Flag             | Parameter | Description                                                            |
| :--------------- | :-------- | :--------------------------------------------------------------------- |
| `--extension-id` | `<ID>`    | Specify the 32-character Chrome extension ID (letters a–p).            |
| `--launcher`     | `<PATH>`  | Specify a custom absolute path to the host launcher (`.sh` or `.cmd`). |
| `--all-browsers` | _None_    | Register manifests/keys for all supported browsers on your OS.         |
| `--dry-run`      | _None_    | Test manifest generation and handshake without writing any files.      |
| `--force`        | _None_    | Overwrite existing native messaging manifests without confirmation.    |
| `-h`, `--help`   | _None_    | Print usage documentation.                                             |

### Installed Companion Directories & Manifest Registration Targets

#### macOS

- **Installed companion files:** `~/Library/Application Support/VidDock/host/`
- **NativeMessagingHosts manifest targets (`com.viddock.host.json`):**
  - **Google Chrome:** `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`
  - **Google Chrome Canary:** `~/Library/Application Support/Google/Chrome Canary/NativeMessagingHosts/`
  - **Chromium:** `~/Library/Application Support/Chromium/NativeMessagingHosts/`
  - **Brave Browser:** `~/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/`
  - **Microsoft Edge:** `~/Library/Application Support/Microsoft Edge/NativeMessagingHosts/`
  - **Vivaldi:** `~/Library/Application Support/Vivaldi/NativeMessagingHosts/`
  - **Arc:** `~/Library/Application Support/Arc/User Data/NativeMessagingHosts/`

#### Windows

- **Installed companion files & manifest:** `%LOCALAPPDATA%\VidDock\host\` (`viddock-host-launcher.cmd`, `viddock-host.mjs`, `host.json`, `com.viddock.host.json`)
- **Windows Registry targets (`HKCU` default value points to `com.viddock.host.json`):**
  - **Google Chrome:** `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.viddock.host`
  - **Microsoft Edge (`--all-browsers`):** `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.viddock.host`
  - **Brave Browser (`--all-browsers`):** `HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.viddock.host`

#### Linux

- **Installed companion files:** `~/.local/share/viddock/host/`
- **NativeMessagingHosts manifest targets (`com.viddock.host.json`):**
  - **Google Chrome:** `~/.config/google-chrome/NativeMessagingHosts/`
  - **Chromium (`--all-browsers`):** `~/.config/chromium/NativeMessagingHosts/`
  - **Brave Browser (`--all-browsers`):** `~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/`
  - **Microsoft Edge (`--all-browsers`):** `~/.config/microsoft-edge/NativeMessagingHosts/`

Example registered `com.viddock.host.json`:

```json
{
  "name": "com.viddock.host",
  "description": "VidDock Native Companion Host",
  "path": "/Users/username/Library/Application Support/VidDock/host/viddock-host-launcher.sh",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://pknljchblnkgfmfcfdfkddedjofmjbkj/"]
}
```

---

## Uninstallation

Remove the native companion host and its browser registrations (user downloads are preserved):

- **macOS:**
  ```bash
  ./scripts/uninstall-macos.sh
  ```
- **Windows:**
  ```powershell
  scripts\uninstall.cmd
  # Or invoke Node directly:
  node scripts/uninstall-host.mjs
  ```
- **Linux:**
  ```bash
  rm -rf "$HOME/.local/share/viddock/host"
  rm -f \
    "$HOME/.config/google-chrome/NativeMessagingHosts/com.viddock.host.json" \
    "$HOME/.config/chromium/NativeMessagingHosts/com.viddock.host.json" \
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/com.viddock.host.json" \
    "$HOME/.config/microsoft-edge/NativeMessagingHosts/com.viddock.host.json"
  ```

To remove the Chrome extension, navigate to `chrome://extensions/` and click **Remove** on the VidDock card.
