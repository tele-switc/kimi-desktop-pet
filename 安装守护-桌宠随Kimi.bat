@echo off
chcp 65001 >nul
title Install Kimi Pet Watchdog (pet follows Kimi Code Desktop)

set "APPDIR=%~dp0"
if "%APPDIR:~-1%"=="\" set "APPDIR=%APPDIR:~0,-1%"
set "VBS=%APPDIR%\pet-watchdog.vbs"
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "LINK=%STARTUP%\KimiPetWatchdog.vbs"

if not exist "%VBS%" (
  echo Watchdog script not found: %VBS%
  pause
  exit /b 1
)

powershell.exe -NoProfile -WindowStyle Hidden -Command ^
  "$c=@('Set sh = CreateObject(\"WScript.Shell\")','sh.Run \"wscript.exe //b //nologo \"\"%VBS%\"\" \"\"%APPDIR%\"\"\", 0, False'); [System.IO.File]::WriteAllLines('%LINK%',$c,[System.Text.Encoding]::ASCII)"

echo Installed: %LINK%
echo Behavior: when Kimi Code Desktop runs, the pet auto-starts (checked every 3s, hidden).

start "" wscript.exe //b //nologo "%VBS%" "%APPDIR%"
echo Watchdog started.

echo.
echo To disable: delete Startup\KimiPetWatchdog.vbs, or set "petFollowDesktop": false
echo   in %%APPDATA%%\kimi-desktop-pet\settings.json
exit /b 0
