@echo off
setlocal
set "TWITCH_ACCESS_TOKEN="
set "CUETORI_EVENT_TOKEN="
set "ELECTRON_RUN_AS_NODE="
start "" "%~dp0CueTori.exe" --playground
