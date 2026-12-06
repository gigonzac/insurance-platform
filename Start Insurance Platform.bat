@echo off
setlocal
cd /d "%~dp0"
title Insurance Platform - Back Office ^& Portal

if not exist "node_modules" (
  echo Dependencies aren't installed yet.
  echo Please run Install.bat first.
  pause
  exit /b 1
)

if not exist ".env" (
  echo No .env file found. Please run Install.bat first.
  pause
  exit /b 1
)

echo ============================================================
echo  Starting Insurance Platform...
echo  Back office: http://localhost:4717/admin
echo  Portal:      http://localhost:4717/portal
echo.
echo  Keep this window open while you work. Close it to stop the
echo  server.
echo ============================================================
echo.

start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 5; Start-Process 'http://localhost:4717/admin'; Start-Process 'http://localhost:4717/portal'"

call npm run start:server
pause