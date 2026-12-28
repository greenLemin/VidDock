# VidDock Installation & Health Verification Tool (Windows)
# Checks Node.js (>= 20.3.0), FFmpeg/ffprobe, HKCU Native Messaging registry keys,
# manifest/launcher files, and live length-prefixed stdio handshake.

$ErrorActionPreference = 'Continue'

$Passed = 0
$Warnings = 0
$Failed = 0

function Check-Pass {
  param([string]$Message)
  Write-Host "  [PASS] $Message" -ForegroundColor Green
  $script:Passed++
}

function Check-Warn {
  param([string]$Message)
  Write-Host "  [WARN] $Message" -ForegroundColor Yellow
  $script:Warnings++
}

function Check-Fail {
  param([string]$Message)
  Write-Host "  [FAIL] $Message" -ForegroundColor Red
  $script:Failed++
}

function Find-ToolExecutable {
  param(
    [string]$Name,
    [string]$ConfiguredPath
  )

  if ($ConfiguredPath -and (Test-Path -LiteralPath $ConfiguredPath -PathType Leaf)) {
    return $ConfiguredPath
  }

  $cmd = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
    return $cmd.Source
  }

  $localAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
  $programData = if ($env:ProgramData) { $env:ProgramData } else { 'C:\ProgramData' }
  $programFiles = if ($env:ProgramFiles) { $env:ProgramFiles } else { 'C:\Program Files' }
  $userProfile = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }

  $candidates = @(
    (Join-Path $localAppData "VidDock\bin\$Name.exe"),
    (Join-Path $localAppData "Microsoft\WinGet\Links\$Name.exe"),
    (Join-Path $programData "chocolatey\bin\$Name.exe"),
    (Join-Path $userProfile "scoop\shims\$Name.exe"),
    (Join-Path $programFiles "ffmpeg\bin\$Name.exe")
  )

  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
      return $candidate
    }
  }

  $wingetPackages = Join-Path $localAppData 'Microsoft\WinGet\Packages'
  if (Test-Path -LiteralPath $wingetPackages -PathType Container) {
    $found = Get-ChildItem -LiteralPath $wingetPackages -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match 'ffmpeg' } |
      ForEach-Object {
        Get-ChildItem -LiteralPath $_.FullName -Filter "$Name.exe" -File -Recurse -ErrorAction SilentlyContinue
      } |
      Select-Object -First 1
    if ($found) {
      return $found.FullName
    }
  }

  return $null
}

Write-Host '=== VidDock Installation & Verification Checklist (Windows) ===' -ForegroundColor Cyan
Write-Host ''

# 1. Operating System & Architecture
$osArch = if ($env:PROCESSOR_ARCHITECTURE) { $env:PROCESSOR_ARCHITECTURE } else { 'unknown' }
Check-Pass "Operating system: Windows ($osArch)"

$localAppDataDir = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
$hostDir = Join-Path $localAppDataDir 'VidDock\host'
$hostConfigPath = Join-Path $hostDir 'host.json'
$hostConfig = $null
if (Test-Path -LiteralPath $hostConfigPath -PathType Leaf) {
  try {
    $hostConfig = Get-Content -LiteralPath $hostConfigPath -Raw | ConvertFrom-Json
  } catch {
    Check-Warn "Could not parse host.json at $hostConfigPath : $($_.Exception.Message)"
  }
}

# 2. Node.js Environment (>= 20.3.0 required)
$minNodeVersion = [version]'20.3.0'
$nodeExe = $null
if ($hostConfig -and $hostConfig.node -and (Test-Path -LiteralPath $hostConfig.node -PathType Leaf)) {
  $nodeExe = $hostConfig.node
} else {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($nodeCmd -and $nodeCmd.Source) {
    $nodeExe = $nodeCmd.Source
  } else {
    $nodeCandidates = @(
      (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
      (Join-Path $localAppDataDir 'Programs\node\node.exe')
    )
    foreach ($candidate in $nodeCandidates) {
      if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
        $nodeExe = $candidate
        break
      }
    }
  }
}

if ($nodeExe) {
  $nodeVerRaw = (& $nodeExe -v 2>$null)
  if ($nodeVerRaw) {
    $nodeVerText = $nodeVerRaw.Trim()
    $versionMatch = [regex]::Match($nodeVerText, '^v?(\d+\.\d+\.\d+)')
    if ($versionMatch.Success) {
      $parsedNodeVer = [version]$versionMatch.Groups[1].Value
      if ($parsedNodeVer -ge $minNodeVersion) {
        Check-Pass "Node.js runtime: $nodeVerText at $nodeExe (>= v20.3.0 required)"
      } else {
        Check-Fail "Node.js runtime: $nodeVerText at $nodeExe (Node >= v20.3.0 required)"
      }
    } else {
      Check-Warn "Node.js runtime version could not be parsed: $nodeVerText"
    }
  } else {
    Check-Fail "Node.js binary at $nodeExe failed to report its version"
  }
} else {
  Check-Fail 'Node.js runtime is NOT found on PATH or standard install locations'
}

# 3. FFmpeg and ffprobe discovery
$configuredFfmpeg = if ($hostConfig -and $hostConfig.ffmpeg) { [string]$hostConfig.ffmpeg } else { $null }
$configuredFfprobe = if ($hostConfig -and $hostConfig.ffprobe) { [string]$hostConfig.ffprobe } else { $null }

$ffmpegPath = Find-ToolExecutable -Name 'ffmpeg' -ConfiguredPath $configuredFfmpeg
if ($ffmpegPath) {
  Check-Pass "FFmpeg installed: $ffmpegPath"
} else {
  Check-Fail 'FFmpeg NOT found on PATH or standard locations. Install via: winget install Gyan.FFmpeg'
}

$ffprobePath = Find-ToolExecutable -Name 'ffprobe' -ConfiguredPath $configuredFfprobe
if ($ffprobePath) {
  Check-Pass "ffprobe installed: $ffprobePath"
} else {
  Check-Fail 'ffprobe NOT found on PATH or standard locations. Install via: winget install Gyan.FFmpeg'
}

# 4. HKCU Native Messaging Host Registry Keys & Manifest
$chromeRegKey = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.viddock.host'
$optionalRegKeys = @(
  'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.viddock.host',
  'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.viddock.host'
)

$manifestPath = Join-Path $hostDir 'com.viddock.host.json'
$registeredManifestPath = $null

if (Test-Path -LiteralPath $chromeRegKey) {
  try {
    $regProps = Get-ItemProperty -LiteralPath $chromeRegKey -ErrorAction Stop
    $registeredManifestPath = $regProps.'(default)'
    if ($registeredManifestPath) {
      Check-Pass "Chrome HKCU NativeMessaging registry key found: $chromeRegKey -> $registeredManifestPath"
      $manifestPath = $registeredManifestPath
    } else {
      Check-Fail "Chrome HKCU NativeMessaging registry key has empty default value: $chromeRegKey"
    }
  } catch {
    Check-Fail "Failed reading Chrome HKCU registry key $chromeRegKey : $($_.Exception.Message)"
  }
} else {
  Check-Fail "Chrome HKCU NativeMessaging registry key not found: $chromeRegKey"
}

foreach ($optKey in $optionalRegKeys) {
  if (Test-Path -LiteralPath $optKey) {
    $optVal = (Get-ItemProperty -LiteralPath $optKey -ErrorAction SilentlyContinue).'(default)'
    if ($optVal) {
      Check-Pass "Additional browser HKCU registry key found: $optKey -> $optVal"
    }
  }
}

$launcherPath = $null
if ($manifestPath -and (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
  Check-Pass "NativeMessaging manifest found: $manifestPath"
  try {
    $data = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    if ($data.path -and (Test-Path -LiteralPath $data.path -PathType Leaf)) {
      $launcherPath = [string]$data.path
      Check-Pass "Host launcher exists: $launcherPath"
    } else {
      Check-Fail "Launcher path declared in manifest does not exist: $($data.path)"
    }
  } catch {
    Check-Fail "NativeMessaging manifest is invalid JSON ($manifestPath): $($_.Exception.Message)"
  }
} else {
  Check-Fail "NativeMessaging manifest not found: $manifestPath"
}

# 5. Live length-prefixed stdio hello handshake against viddock-host-launcher.cmd
if ($launcherPath -and $nodeExe) {
  $handshakeScript = @'
const { spawn } = require('child_process');
const launcher = process.argv[1];
const comspec = process.env.ComSpec || 'cmd.exe';
const p = spawn(comspec, ['/d', '/c', launcher], { stdio: ['pipe', 'pipe', 'pipe'] });
const msg = Buffer.from(JSON.stringify({ id: 'verify-1', type: 'hello' }));
const lenBuf = Buffer.alloc(4);
lenBuf.writeUInt32LE(msg.length, 0);
p.stdin.write(lenBuf);
p.stdin.write(msg);
p.stdin.end();

let buf = Buffer.alloc(0);
let done = false;
const finish = (code, out) => {
  if (done) return;
  done = true;
  clearTimeout(timer);
  if (out) process.stdout.write(out);
  try { p.kill(); } catch {}
  process.exit(code);
};

p.stdout.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (buf.length >= 4) {
    const resLen = buf.readUInt32LE(0);
    if (resLen > 0 && resLen <= 1024 * 1024 && buf.length >= 4 + resLen) {
      try {
        const resJson = JSON.parse(buf.slice(4, 4 + resLen).toString('utf8'));
        finish(0, JSON.stringify(resJson));
      } catch {
        finish(1, '');
      }
    }
  }
});
p.on('error', () => finish(1, ''));
p.on('exit', () => {
  if (!done) finish(1, '');
});
const timer = setTimeout(() => finish(1, ''), 5000);
'@

  $response = (& $nodeExe -e $handshakeScript $launcherPath 2>$null)
  if ($response -and ($response -match '"ok"\s*:\s*true')) {
    Check-Pass "Live stdio handshake successful: $response"
  } else {
    Check-Fail "Live stdio handshake failed or returned unexpected output: $response"
  }
} elseif ($launcherPath) {
  Check-Fail 'Cannot run live stdio handshake because Node.js was not found'
}

Write-Host ''
Write-Host "=== Summary: $Passed Passed, $Warnings Warnings, $Failed Failed ===" -ForegroundColor Cyan

if ($Failed -eq 0) {
  Write-Host 'All critical installation checks passed! VidDock is ready for use.' -ForegroundColor Green
  exit 0
} else {
  Write-Host 'One or more critical checks failed. Please address the errors above.' -ForegroundColor Red
  exit 1
}
