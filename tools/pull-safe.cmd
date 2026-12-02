@echo off
rem pull-safe.cmd - git pull; direct first, fall back to the fixed local node proxy.
setlocal
set "GIT=C:\Program Files\Git\cmd\git.exe"
set "PROXY=http://127.0.0.1:12334"

"%GIT%" pull --rebase %* 2>nul
if %ERRORLEVEL%==0 (
  echo [pull] direct ok
  exit /b 0
)

echo [pull] direct failed, retry via proxy %PROXY%
set "HTTPS_PROXY=%PROXY%"
set "HTTP_PROXY=%PROXY%"
"%GIT%" pull --rebase %*
exit /b %ERRORLEVEL%