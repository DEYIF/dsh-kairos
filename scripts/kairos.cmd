@echo off
setlocal
set "SCRIPT=%~dp0kairos.ps1"
set "ARCHIVE=%~dp0kairos-archive.ps1"
set "SETUP=%~dp0setup.ps1"
set "DOCTOR=%~dp0doctor.ps1"
if "%~1"=="" goto missing-command
if /i "%~1"=="help" goto help
if /i "%~1"=="init" goto init
if /i "%~1"=="doctor" goto doctor
if /i "%~1"=="archive" goto archive
if /i "%~1"=="restore" goto restore
if /i "%~1"=="verify-archive" goto verify
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -Action "%~1"
exit /b %errorlevel%

:init
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SETUP%" %2 %3 %4 %5 %6 %7 %8 %9
exit /b %errorlevel%

:doctor
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%DOCTOR%" %2 %3 %4 %5 %6 %7 %8 %9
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

:missing-command
call :help
exit /b 2

:help
echo Usage
echo   kairos.cmd ^<command^> [argument]
echo(
echo Onboarding ^& diagnostics
echo   init                         Run the first-time setup wizard (Node, upstream, Python, .env, config).
echo   doctor                       Verify environment, dependencies, config, and service health.
echo(
echo Service management
echo   install                      Install or update the Supervisor scheduled task.
echo   uninstall                    Stop Kairos and remove its scheduled tasks.
echo   start                        Start Kairos and ensure the status monitor is available.
echo   stop                         Stop the Kairos services managed by the Supervisor.
echo   status                       Show service readiness, process IDs, and the profile URL.
echo   status-json                  Print the service status as JSON.
echo   profile-url                  Print the current DSH profile URL with its token.
echo   logs                         Show recent service logs.
echo(
echo Standalone status monitor
echo   status-ui                    Start the monitor and open its page.
echo   status-start                 Start only the monitor.
echo   status-stop                  Stop only the monitor.
echo   status-state                 Show the monitor URL, readiness, task state, and listener PID.
echo(
echo Archives
echo   archive [label]              Stop Kairos, create a snapshot, and start Kairos again.
echo   verify-archive ^<snapshot^>     Verify the snapshot manifest and file hashes.
echo   restore ^<snapshot^>            Stop Kairos, restore the snapshot, and start Kairos again.
echo(
echo Scheduled task entry points
echo   supervise                    Run the Supervisor loop.
echo   status-serve                 Run the standalone status server.
echo(
echo Help
echo   help                         List all commands.
exit /b 0
