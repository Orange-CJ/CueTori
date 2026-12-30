@echo off
setlocal DisableDelayedExpansion
set "TWITCH_ACCESS_TOKEN="
set "CUETORI_EVENT_TOKEN="
set "ELECTRON_RUN_AS_NODE=1"
pushd "%~dp0resources\app" || exit /b 1
"%~dp0CueTori.exe" --import tsx tools\vts-bridge\portable.mjs %*
set "rc=%errorlevel%"
popd
exit /b %rc%
