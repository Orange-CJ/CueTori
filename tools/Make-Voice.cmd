@echo off
setlocal
set "ELECTRON_RUN_AS_NODE="
start "" "%~dp0CueTori.exe" --make-voice
