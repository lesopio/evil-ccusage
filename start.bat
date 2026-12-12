@echo off
rem ============================================================
rem  evil-ccusage - Windows launcher
rem  Starts the local Node server and opens the dashboard.
rem  Closing this window stops the server.
rem ============================================================
title evil-ccusage
cd /d "%~dp0"

rem --- ensure Node is on PATH (common install locations) ---
where node >nul 2>nul
if errorlevel 1 (
  if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
  if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "PATH=%ProgramFiles(x86)%\nodejs;%PATH%"
)

rem --- dashboard URL (honours the PORT environment variable) ---
if "%PORT%"=="" (set "URL=http://localhost:7842") else (set "URL=http://localhost:%PORT%")

rem --- open the dashboard (server boots in ~1s; page retries) ---
start "" "%URL%"

rem --- run server (foreground so this window = the server) ---
node server.js

echo.
echo evil-ccusage has stopped.
timeout /t 3 /nobreak >nul
