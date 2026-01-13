@echo off
echo Starting Chrome with remote debugging...
echo.

REM Create profile directory if it doesn't exist
if not exist "C:\selenium\ChromeProfile" mkdir "C:\selenium\ChromeProfile"

REM Start Chrome
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\selenium\ChromeProfile"

echo Chrome started on port 9222
echo Keep this window open!
pause