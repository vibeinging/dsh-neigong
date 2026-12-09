@echo off
setlocal DisableDelayedExpansion
if defined DSH_NEIGONG_HOME (
  set "DSH_HOME=%DSH_NEIGONG_HOME%"
) else if not defined DSH_HOME (
  set "DSH_HOME=%USERPROFILE%\.dsh-neigong"
)
set "DSH_NEIGONG_DESKTOP=1"
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0..\..\..\..\dsh-neigong.exe" --expose-internals "%~dp0..\..\..\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js" %*
exit /b %errorlevel%
