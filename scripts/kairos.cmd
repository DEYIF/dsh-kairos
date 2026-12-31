@echo off
setlocal
if /i "%~1"=="init" goto init
if /i "%~1"=="doctor" goto doctor
if "%~1"=="" goto help
if /i "%~1"=="help" goto help
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0duplex.ps1" %*
exit /b %errorlevel%
:init
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %2 %3 %4 %5 %6 %7 %8 %9
exit /b %errorlevel%
:doctor
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0doctor.ps1" %2 %3 %4 %5 %6 %7 %8 %9
exit /b %errorlevel%
:help
echo Usage: scripts\kairos.cmd init ^| doctor ^| host ^| start ^| status ^| stop
echo Use scripts\duplex.ps1 for transport and profile options.
exit /b 0
