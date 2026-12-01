@echo off
chcp 65001 >nul
setlocal

set "TARGET_DIR=%~dp0"
set "ICON_PATH=%TARGET_DIR%assets\icon.png"
set "VBS_SCRIPT=%TARGET_DIR%后台无窗口启动.vbs"

echo 正在为 Kimi 桌宠创建桌面快捷方式...

powershell -NoProfile -Command ^
  "$ws = New-Object -ComObject WScript.Shell; " ^
  "$desktop = [Environment]::GetFolderPath('Desktop'); " ^
  "$s = $ws.CreateShortcut((Join-Path $desktop 'Kimi桌宠.lnk')); " ^
  "$s.TargetPath = 'wscript.exe'; " ^
  "$s.Arguments = '\"'%VBS_SCRIPT%'\"'; " ^
  "$s.WorkingDirectory = '%TARGET_DIR%'; " ^
  "$s.Description = 'Kimi Code 桌面宠物伴侣'; " ^
  "$s.Save();"

echo 桌面快捷方式创建成功！你可以在桌面双击【Kimi桌宠】随时启动。
pause
