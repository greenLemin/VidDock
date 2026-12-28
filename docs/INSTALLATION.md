# VidDock Installation Guide

This guide provides step-by-step instructions for installing and configuring VidDock on macOS, Linux, and Windows.

---

## Prerequisites

Before installing VidDock, ensure your system meets the following requirements:

1. **Operating System:**
   - **macOS:** macOS 12 (Monterey), 13 (Ventura), 14 (Sonoma), or 15 (Sequoia) on Apple Silicon or Intel.
   - **Linux:** Modern distributions with Node.js >= 20 and FFmpeg.
   - **Windows:** Windows 10 or 11.
2. **Supported Web Browser:**
   - Google Chrome (stable, beta, or dev)
   - Google Chrome Canary (macOS)
   - Brave Browser
   - Microsoft Edge
   - Chromium
3. **Node.js Runtime (>= 20.0.0):**
   VidDock's native messaging companion requires Node.js v20 or higher.
   Verify your version:
   ```bash
   node -v
   ```
   Install or upgrade Node.js via [Homebrew](https://brew.sh) on macOS (`brew install node`), your distribution's package manager on Linux, or [nodejs.org](https://nodejs.org) on Windows.
4. **FFmpeg & ffprobe:**
   Required for probing media streams and lossless remuxing:
   - macOS: `brew install ffmpeg`
   - Linux: `sudo apt-get install ffmpeg` (or your distribution's package manager)
   - Windows: `winget install Gyan.FFmpeg`

   Verify both binaries are available on your system path:

   ```bash
   ffmpeg -version
   ffprobe -version
   ```

---

## Installation Method 1: Pre-Packaged Release (Recommended)

### Step 1: Download Release Bundles

Download the latest release zip archives from [greenLemin/VidDock Releases](https://github.com/greenLemin/VidDock/releases):

- `VidDock-v1.1.0-chrome.zip`: Chrome extension distribution.
- `VidDock-v1.1.0-macos-installer.zip`: Cross-platform native companion host bundle.
- `SHA256SUMS.txt`: Checksum file for verification.

Verify the integrity of downloaded files:

```bash
shasum -a 256 -c SHA256SUMS.txt
```

Extract the archives:

```bash
unzip VidDock-v1.1.0-chrome.zip -d VidDock-chrome
unzip VidDock-v1.1.0-macos-installer.zip -d VidDock-installer
```

### Step 2: Load Extension in Google Chrome

1. Open Google Chrome and enter `chrome://extensions/` in the address bar.
2. In the top-right corner of the Extensions management page, turn **ON** the **Developer mode** toggle.
3. Click the **Load unpacked** button in the top-left toolbar.
4. In the file picker dialog, select the extracted `VidDock-chrome` directory.
5. VidDock will appear in your extensions list. Locate the **ID** field on the VidDock card:
   ```
   ID: pknljchblnkgfmfcfdfkddedjofmjbkj
   ```
   Copy this 32-letter lowercase string.

> [!TIP]
> Pin the VidDock extension icon to your browser toolbar for quick access to detected video streams.

### Step 3: Register the Native Host Companion

Open your terminal, navigate to the extracted `VidDock-installer` directory, and run the installer for your platform:

**Linux (and cross-platform Node CLI):**

```bash
cd VidDock-installer
node scripts/install-host.mjs --extension-id <YOUR_32_CHAR_EXTENSION_ID>
```

To register for all supported Linux Chromium browsers (Chrome, Chromium, Brave, Edge):

```bash
node scripts/install-host.mjs --extension-id <YOUR_32_CHAR_EXTENSION_ID> --all-browsers
```

**macOS:**

```bash
cd VidDock-installer
./scripts/install-macos.sh
```

If the installer does not automatically detect your Extension ID, specify it explicitly:

```bash
./scripts/install-macos.sh --extension-id <YOUR_32_CHAR_EXTENSION_ID>
```

To install the companion for all detected Chromium browsers on macOS (Chrome, Canary, Chromium, Brave, Edge):

```bash
./scripts/install-macos.sh --all-browsers
```

**Windows:**

```powershell
cd VidDock-installer
node scripts/install-host.mjs --extension-id <YOUR_32_CHAR_EXTENSION_ID>
```

(Or run `scripts\install.cmd --extension-id <YOUR_32_CHAR_EXTENSION_ID>`.)

### Step 4: Verify Installation Health

Run the cross-platform diagnostic verification tool to ensure all components are properly configured:

```bash
node scripts/verify-installation.mjs
```

On macOS or Linux, `./scripts/verify-installation.sh` is also available (it delegates to `scripts/verify-installation.mjs` on Linux).

If everything is configured correctly, the verifier confirms:

- Operating system and architecture
- Node.js runtime version (>= 20)
- FFmpeg and ffprobe binaries
- Platform-specific native messaging manifest path(s)
- Host launcher execution permissions
- Live stdio `hello` handshake probe
- Chrome unpacked extension build (checked when running inside a source checkout; skipped in standalone release bundles)

---

## Installation Method 2: From Source (Developers)

If you are modifying or compiling VidDock from the source repository:

```bash
# 1. Clone the repository
git clone https://github.com/greenLemin/VidDock.git
cd VidDock

# 2. Install workspace dependencies
npm install

# 3. Build extension and native host packages
npm run build

# 4. Load extension in Chrome
# In chrome://extensions/, enable Developer mode, click "Load unpacked",
# and select: <repo-path>/apps/extension/dist

# 5. Register native host companion
# Linux / Windows / cross-platform:
node scripts/install-host.mjs --extension-id <YOUR_32_CHAR_EXTENSION_ID>
# Or on macOS:
./scripts/install-macos.sh

# 6. Run verification checklist
node scripts/verify-installation.mjs
```

---

## Installer CLI Options Reference

Both `scripts/install-host.mjs` and `scripts/install-macos.sh` accept the following configuration flags:

| Flag             | Parameter | Description                                                               |
| :--------------- | :-------- | :------------------------------------------------------------------------ |
| `--extension-id` | `<ID>`    | Specify the 32-character Chrome extension ID (letters a–p).               |
| `--launcher`     | `<PATH>`  | Specify a custom absolute path to the host launcher script.               |
| `--all-browsers` | _None_    | Register manifests for Chrome, Chromium, Brave, Edge (and more on macOS). |
| `--dry-run`      | _None_    | Test manifest generation and paths without writing any files to disk.     |
| `--force`        | _None_    | Overwrite existing native messaging manifests without confirmation.       |
| `-h`, `--help`   | _None_    | Print usage documentation.                                                |

### Manifest Registration Targets

**Linux** (`~/.local/share/viddock/host/` for host files):

- **Google Chrome:** `~/.config/google-chrome/NativeMessagingHosts/com.viddock.host.json`
- **Chromium:** `~/.config/chromium/NativeMessagingHosts/com.viddock.host.json`
- **Brave Browser:** `~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/com.viddock.host.json`
- **Microsoft Edge:** `~/.config/microsoft-edge/NativeMessagingHosts/com.viddock.host.json`

**macOS** (`~/Library/Application Support/VidDock/host/` for host files):

- **Google Chrome:** `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.viddock.host.json`
- **Chrome Canary:** `~/Library/Application Support/Google/Chrome Canary/NativeMessagingHosts/com.viddock.host.json`
- **Chromium:** `~/Library/Application Support/Chromium/NativeMessagingHosts/com.viddock.host.json`
- **Brave Browser:** `~/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/com.viddock.host.json`
- **Microsoft Edge:** `~/Library/Application Support/Microsoft Edge/NativeMessagingHosts/com.viddock.host.json`

**Windows** (`%LOCALAPPDATA%\VidDock\host\` for host files and `com.viddock.host.json`):

- **Google Chrome:** `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.viddock.host`
- **Microsoft Edge:** `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.viddock.host`
- **Brave Browser:** `HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.viddock.host`

The registered manifest file links to the installed host launcher and restricts access strictly to the extension ID:

```json
{
  "name": "com.viddock.host",
  "description": "VidDock Native Companion Host",
  "path": "/home/username/.local/share/viddock/host/viddock-host-launcher.sh",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://pknljchblnkgfmfcfdfkddedjofmjbkj/"]
}
```

---

## Uninstallation

To completely remove the native companion host and clean up native messaging registrations (without touching downloaded media files):

**Linux, macOS, and Windows (cross-platform Node CLI):**

```bash
node scripts/uninstall-host.mjs
```

Pass `--dry-run` to preview what would be removed without deleting any files.

Platform-specific wrappers are also preserved:

- **macOS:** `./scripts/uninstall-macos.sh`
- **Windows:** `scripts\uninstall.cmd` (or `scripts\uninstall.ps1`)

To remove the Chrome extension, navigate to `chrome://extensions/` and click **Remove** on the VidDock card.
