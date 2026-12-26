@echo off
setlocal DisableDelayedExpansion
set "ELECTRON_RUN_AS_NODE=1"
pushd "%~dp0resources\app" || exit /b 1
"%~dp0CueTori.exe" --import tsx tools\vts-bridge\portable.mjs %*
set "rc=%errorlevel%"
popd
exit /b %rc%
