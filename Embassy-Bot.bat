@echo off
title Embassy Appointment Bot
color 0A

:: Hide command window briefly while starting
echo.
echo   Starting Embassy Appointment Bot...
echo.

:: Find Chrome path
set CHROME_PATH=
if exist "C:\Program Files\Google\Chrome\Application\chrome.exe" (
    set "CHROME_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe"
)
if exist "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe" (
    set "CHROME_PATH=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
)
if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" (
    set "CHROME_PATH=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
)

if "%CHROME_PATH%"=="" (
    echo   ERROR: Google Chrome not found!
    echo   Please install Chrome first.
    pause
    exit /b 1
)

:: Check if Chrome is already running with debugging
netstat -ano 2>nul | findstr ":9222" >nul
if %errorlevel% neq 0 (
    echo   Starting Chrome with remote debugging...
    start "" "%CHROME_PATH%" --remote-debugging-port=9222 --user-data-dir="%TEMP%\embassy-bot-chrome"
    timeout /t 2 /nobreak >nul
)

:: Install dependencies if needed
if not exist "node_modules\express" (
    echo   Installing dependencies first time...
    call npm install --silent 2>nul
)

:: Kill any existing server on port 3000
for /f "tokens=5" %%a in ('netstat -ano 2^>nul ^| findstr ":3000" ^| findstr "LISTENING"') do (
    taskkill /PID %%a /F >nul 2>&1
)

:: Start server in background
echo   Starting web server...
start /b node server.js >nul 2>&1

:: Wait for server to start
timeout /t 2 /nobreak >nul

:: Open browser to the UI
echo   Opening browser...
start "" "http://localhost:3000"

echo.
echo   ========================================
echo   Embassy Bot is running!
echo
echo   Browser should open automatically.
echo   If not, go to: http://localhost:3000
echo
echo   Press any key to STOP the bot...
echo   ========================================
echo.

pause >nul

:: Cleanup - kill the server
echo   Shutting down...
for /f "tokens=5" %%a in ('netstat -ano 2^>nul ^| findstr ":3000" ^| findstr "LISTENING"') do (
    taskkill /PID %%a /F >nul 2>&1
)

echo   Goodbye!
timeout /t 1 /nobreak >nul
