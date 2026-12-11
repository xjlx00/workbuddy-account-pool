@echo off
setlocal
cd /d "%~dp0"
set "POOL_PORT=8893"
set "POOL_API_PORT=8894"
node src/main.mjs
if errorlevel 1 pause
