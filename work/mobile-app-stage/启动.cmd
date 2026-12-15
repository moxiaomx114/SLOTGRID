@echo off
setlocal
cd /d "%~dp0"
where python >nul 2>&1
if errorlevel 1 goto launcher
python -B app.py
goto finished
:launcher
py -3 -B app.py
:finished
if errorlevel 1 pause
