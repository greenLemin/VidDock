@echo off
setlocal
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 20.3 or newer is required.
  exit /b 1
)
node "%~dp0install-host.mjs" %*
