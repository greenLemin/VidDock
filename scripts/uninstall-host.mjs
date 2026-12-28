#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dryRun = process.argv.includes('--dry-run');
const home = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const hostDir = path.join(home, 'VidDock', 'host');
const keys = [
  'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.viddock.host',
  'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.viddock.host',
  'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\com.viddock.host',
];
for (const key of keys) {
  if (dryRun) console.log(`[DRY-RUN] Would remove ${key}`);
  else {
    try {
      execFileSync('reg.exe', ['delete', key, '/f'], { stdio: 'ignore', windowsHide: true });
    } catch {}
  }
}
if (dryRun) console.log(`[DRY-RUN] Would remove ${hostDir}`);
else fs.rmSync(hostDir, { recursive: true, force: true });
console.log(dryRun ? 'Dry-run complete.' : 'VidDock Windows companion uninstalled.');
