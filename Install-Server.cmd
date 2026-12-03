@echo off
setlocal
chcp 65001 >nul
where node.exe >nul 2>nul
if errorlevel 1 (
    echo Node.js was not found. Open the installer on the machine where SillyTavern runs.
    pause
    exit /b 1
)
node "%~dp0install-server.cjs" %*
set "bai_discord_result=%errorlevel%"
pause
exit /b %bai_discord_result%
