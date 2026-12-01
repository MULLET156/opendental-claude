@echo off
rem The DEMO Open Dental (an invented practice) and the gateway on this computer, for building TDC Office modules.
cd /d "%~dp0"
node scripts\demo.js %*
pause
