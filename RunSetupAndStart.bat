@echo off
setlocal
cd /d "%~dp0"
title Insurance Platform - Setup ^& Start

echo ============================================================
echo  Insurance Platform - Setup ^& Start
echo ============================================================
echo.

:: Check Node.js
where node >nul 2>nul
if errorlevel 1 (
  echo ERROR: Node.js not found. Install from https://nodejs.org then re-run.
  pause & exit /b 1
)

:: Create .env if missing
if not exist ".env" (
  if exist ".env.example" (
    echo Creating .env from .env.example...
    copy /y ".env.example" ".env" >nul
    echo Done.
  ) else (
    echo ERROR: .env.example not found.
    pause & exit /b 1
  )
) else (
  echo .env already exists, skipping.
)

:: npm install (delete node_modules first to ensure Windows-native binaries)
echo.
echo Installing dependencies (Windows-native)...
if exist "node_modules" (
  echo Removing old node_modules...
  rmdir /s /q node_modules
)
call npm install
if errorlevel 1 ( echo npm install failed. & pause & exit /b 1 )

:: prisma generate
echo.
echo Generating Prisma client...
call npx prisma generate
if errorlevel 1 ( echo prisma generate failed. & pause & exit /b 1 )

:: prisma migrate
echo.
echo Running database migrations...
call npx prisma migrate dev --name init
if errorlevel 1 (
  echo.
  echo Migration failed. Make sure PostgreSQL is running and DATABASE_URL in .env is correct.
  echo Default: postgresql://postgres:postgres@localhost:5432/insurance
  pause & exit /b 1
)

:: Start server
echo.
echo ============================================================
echo  All set! Starting server...
echo  Back office: http://localhost:4717/admin
echo  Portal:      http://localhost:4717/portal
echo  Keep this window open. Close it to stop the server.
echo ============================================================
echo.

set CHROME="C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist %CHROME% set CHROME="C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
start "" cmd /c "timeout /t 3 >nul && %CHROME% --app=http://localhost:4717/admin && %CHROME% --app=http://localhost:4717/portal"
call npm run start:server
pause
