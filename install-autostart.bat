@echo off
rem Makes LumaLink start by itself every time you sign in to Windows.
cd /d "%~dp0"
schtasks /create /tn "LumaLink" /tr "\"%~dp0start-lumalink.bat\" nobrowser" /sc onlogon /f
if errorlevel 1 (
  echo.
  echo That did not work. Right-click this file and choose Run as administrator, then try again.
) else (
  echo.
  echo Done. LumaLink will start when you sign in to Windows. To undo this, run remove-autostart.bat.
)
pause
