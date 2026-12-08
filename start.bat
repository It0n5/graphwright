@echo off
rem Graphwright launcher for Windows: double-click it, then use the browser tab it opens.
rem Options are passed to the proxy, for example:  start.bat --port 8788   or   start.bat --token
setlocal
cd /d "%~dp0"
title Graphwright
chcp 65001 >nul 2>&1

where node >nul 2>&1
if errorlevel 1 goto nonode
set "NODE_MAJOR=0"
for /f "tokens=1 delims=v." %%v in ('node -v') do set "NODE_MAJOR=%%v"
if %NODE_MAJOR% LSS 18 goto oldnode
for /f %%v in ('node -v') do echo Using Node.js %%v
if %NODE_MAJOR% LSS 22 echo Note: Graphwright is tested on Node.js 22 and newer.
if not exist "proxy\server.js" goto notfound

echo Building the app...
node build.js
if errorlevel 1 goto failed

echo.
echo Starting Graphwright. Your browser opens as soon as it is ready.
echo Keep this window open while you work. To stop, close it or press Ctrl+C.
echo.
node proxy\server.js --open %*
if errorlevel 1 goto failed
exit /b 0

:nonode
echo.
echo Graphwright needs Node.js (version 22 or newer), and it is not installed.
echo The download page is opening: install the LTS version, then double-click start.bat again.
start "" "https://nodejs.org/en/download"
echo.
pause
exit /b 1

:oldnode
echo.
echo Graphwright needs Node.js 18 or newer (22 or newer recommended). This computer has:
node -v
echo Install the current LTS version from https://nodejs.org/ and try again.
echo.
pause
exit /b 1

:notfound
echo.
echo start.bat has to stay in the Graphwright folder, next to the app, engine and proxy folders.
echo.
pause
exit /b 1

:failed
echo.
echo Graphwright stopped with an error; the messages above say why.
echo.
pause
exit /b 1
