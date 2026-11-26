@echo off
setlocal
set "SCRIPT=%~dp0kairos.ps1"
if "%~1"=="" goto usage
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -Action "%~1"
exit /b %errorlevel%
:usage
echo Usage: kairos.cmd install^|uninstall^|start^|stop^|status^|logs
exit /b 2
