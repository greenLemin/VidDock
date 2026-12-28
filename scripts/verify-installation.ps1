$ErrorActionPreference = 'Stop'
$hostDir = Join-Path $env:LOCALAPPDATA 'VidDock\host'
$manifest = Join-Path $hostDir 'com.viddock.host.json'
if (-not (Test-Path $manifest)) { throw "Native host manifest not found: $manifest" }
$data = Get-Content $manifest -Raw | ConvertFrom-Json
if (-not (Test-Path $data.path)) { throw "Launcher not found: $($data.path)" }
Write-Output "VidDock native host installation is valid."
