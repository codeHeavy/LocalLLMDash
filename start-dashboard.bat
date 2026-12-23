@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
    echo Node.js 18+ is required to run the Local LLM Dashboard.
    echo Install it from https://nodejs.org/ or via: winget install OpenJS.NodeJS.LTS
    pause
    exit /b 1
)

echo Checking for existing dashboard on port 8088...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr /r /c:":8088 .*LISTENING"') do (
    taskkill /PID %%a /F >nul 2>&1
)

echo Starting Local LLM Dashboard on http://127.0.0.1:8088 ...
start "" "http://127.0.0.1:8088"
node server.mjs
pause
