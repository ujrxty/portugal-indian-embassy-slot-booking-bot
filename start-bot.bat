@echo off
echo ===============================================
echo   Starting Embassy Booking Bot...
echo ===============================================
echo.

npm start

if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Bot failed to start!
    echo.
    echo Make sure you ran: install.bat first
    echo.
    pause
    exit /b 1
)
