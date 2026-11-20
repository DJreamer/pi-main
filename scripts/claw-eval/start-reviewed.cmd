@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0..\.."
if errorlevel 1 goto failed
".artifacts\claw-eval\venv\Scripts\python.exe" -B -X utf8 "scripts\claw-eval\prepare_reviewed.py" --open-folder
if errorlevel 1 goto failed
exit /b 0
:failed
pause
exit /b 1
