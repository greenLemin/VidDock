$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'install-host.mjs') @args
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
