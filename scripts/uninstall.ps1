$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'uninstall-host.mjs') @args
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
