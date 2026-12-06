@echo off
setlocal
cd /d "%~dp0"

echo ============================================================
echo  Insurance Platform - First-time setup
echo ============================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found on this computer.
  echo Please install it from https://nodejs.org (LTS version) and run this file again.
  pause
  exit /b 1
)

if not exist ".env" (
  echo Creating .env from .env.example ...
  copy /y ".env.example" ".env" >nul
  echo.
  echo IMPORTANT: open the .env file in this folder and set DATABASE_URL to
  echo point at your PostgreSQL server before continuing. Press any key once
  echo you've saved it, or close this window to do it later and re-run Install.bat.
  pause
)

echo.
echo Installing dependencies (this can take a minute)...
call npm install
if errorlevel 1 goto :error

echo.
echo Generating the database client...
call npx prisma generate
if errorlevel 1 goto :error

echo.
echo Creating database tables...
call npx prisma migrate dev --name init
if errorlevel 1 goto :error

echo.
set /p SEEDIT="Load example Auto/Home policy data now? [Y/n] "
if /i not "%SEEDIT%"=="n" (
  call npm run seed
)

echo.
echo ============================================================
echo  Setup complete. Run "Start Insurance Platform.bat" to launch.
echo ============================================================
pause
exit /b 0

:error
echo.
echo Setup failed - see the error above. Common causes:
echo   - PostgreSQL isn't running, or DATABASE_URL in .env is wrong
echo   - No internet connection (needed the first time only)
pause
exit /b 1
