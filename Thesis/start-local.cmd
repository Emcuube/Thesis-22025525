@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Can cai Node.js 24 LTS, sau do mo lai Terminal.
  pause
  exit /b 1
)
node scripts/start-local.cjs
if errorlevel 1 pause
