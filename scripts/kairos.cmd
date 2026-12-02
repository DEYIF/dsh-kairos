@echo off
setlocal
set "SCRIPT=%~dp0kairos.ps1"
set "ARCHIVE=%~dp0kairos-archive.ps1"
if "%~1"=="" goto usage
if /i "%~1"=="archive" goto archive
if /i "%~1"=="restore" goto restore
if /i "%~1"=="verify-archive" goto verify
if /i "%~1"=="status-ui-dev" goto status-ui-dev
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -Action "%~1"
exit /b %errorlevel%

:status-ui-dev
pwsh.exe -NoProfile -File "%~dp0kairos-dev-status.ps1" -Open
exit /b %errorlevel%

:archive
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ARCHIVE%" -Action archive -Label "%~2"
exit /b %errorlevel%

:restore
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ARCHIVE%" -Action restore -Target "%~2"
exit /b %errorlevel%

:verify
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ARCHIVE%" -Action verify -Target "%~2"
exit /b %errorlevel%

:usage
echo Usage:
echo   kairos.cmd install^|uninstall^|start^|stop^|status^|status-ui^|logs
echo   kairos.cmd status-ui-dev
echo   kairos.cmd archive [label]
echo   kairos.cmd verify-archive ^<snapshot^>
echo   kairos.cmd restore ^<snapshot^>
exit /b 2
