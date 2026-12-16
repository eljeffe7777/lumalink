@echo off
rem Stops LumaLink starting by itself when you sign in to Windows.
schtasks /delete /tn "LumaLink" /f
echo.
pause
