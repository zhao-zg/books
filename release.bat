@echo off
setlocal
cd /d "%~dp0"
set "PYTHONIOENCODING=utf-8"
python "%~dp0scripts\release.py" %*
set "EXITCODE=%ERRORLEVEL%"
echo.
pause
exit /b %EXITCODE%
