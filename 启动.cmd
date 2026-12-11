@echo off
setlocal
cd /d "%~dp0"
node src/main.mjs
if errorlevel 1 pause
