@echo off
title Embassy Appointment Bot - Web UI

echo.
echo ========================================
echo   Embassy Appointment Bot - Web UI
echo ========================================
echo.

:: Check if node_modules exists
if not exist "node_modules" (
    echo Installing dependencies...
    call npm install
    echo.
)

:: Check if express and ws are installed
node -e "require('express'); require('ws');" 2>nul
if errorlevel 1 (
    echo Installing new dependencies...
    call npm install express ws
    echo.
)

echo Starting Web UI server...
echo.
echo Open your browser and go to:
echo.
echo     http://localhost:3000
echo.
echo ========================================
echo.

node server.js

pause
