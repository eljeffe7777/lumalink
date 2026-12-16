@echo off
cd /d "%~dp0"
title LumaLink server
if "%PORT%"=="" set PORT=3000
echo Starting LumaLink... leave this window open (you can minimize it).
if /i "%~1"=="nobrowser" goto run
rem Open your default browser at the app after giving the server 2 seconds to start
start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://localhost:%PORT%'"
:run
node server.js
set CODE=%errorlevel%
rem 0 = you stopped it on purpose, 2 = the port is already in use. Anything else is a crash: start it again.
if "%CODE%"=="0" goto stopped
if "%CODE%"=="2" goto busy
echo.
echo LumaLink stopped unexpectedly (code %CODE%). Starting it again in 5 seconds. Close this window to stop it.
ping -n 6 127.0.0.1 >nul
goto run
:busy
echo.
pause
exit /b 2
:stopped
pause
