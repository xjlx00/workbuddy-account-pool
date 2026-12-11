@echo off
setlocal
cd /d "%~dp0"
node scripts/restart-pool.mjs
pause
