@echo off
title Embassy Appointment Bot - Complete Setup

echo.
echo ============================================================
echo   Embassy Appointment Bot - Complete Setup
echo ============================================================
echo.

:: Check if node_modules exists
if not exist "node_modules" (
    echo [1/3] Installing dependencies...
    call npm install
    echo.
) else (
    echo [1/3] Dependencies already installed
)

:: Install express and ws if needed
echo [2/3] Checking GUI dependencies...
node -e "require('express'); require('ws');" 2>nul
if errorlevel 1 (
    echo Installing express and ws...
    call npm install express ws
)
echo.

:: Start Chrome with remote debugging
echo [3/3] Starting Chrome with remote debugging...
echo.

:: Find Chrome path
set CHROME_PATH=
if exist "C:\Program Files\Google\Chrome\Application\chrome.exe" (
    set CHROME_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
) else if exist "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe" (
    set CHROME_PATH=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe
) else if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" (
    set CHROME_PATH=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe
)

if "%CHROME_PATH%"=="" (
    echo ERROR: Chrome not found!
    echo Please install Google Chrome or start it manually with:
    echo   chrome.exe --remote-debugging-port=9222
    pause
    exit /b 1
)

:: Start Chrome in background
echo Starting Chrome...
start "" "%CHROME_PATH%" --remote-debugging-port=9222 --user-data-dir="%TEMP%\chrome-bot-profile"

:: Wait for Chrome to start
echo Waiting for Chrome to start...
timeout /t 3 /nobreak >nul

echo.
echo ============================================================
echo.
echo   Chrome is running with remote debugging enabled
echo.
echo   Starting Web UI server...
echo.
echo   Open your browser and go to:
echo.
echo       http://localhost:3000
echo.
echo ============================================================
echo.

:: Start the GUI server
node server.js

pause
