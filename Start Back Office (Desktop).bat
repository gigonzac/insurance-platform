@echo off
setlocal
cd /d "%~dp0"
title Insurance Back Office

if not exist ".env" (
  echo No .env file found. Please run Install.bat first.
  pause
  exit /b 1
)

rem One-time setup after an update: install the desktop app (Electron),
rem refresh the database client and apply any new database tables.
rem The marker name changes whenever a new database migration is added.
set MARKER=node_modules\.desktop-ready-20261127114819
if not exist "%MARKER%" (
  echo ============================================================
  echo  Updating the Insurance back office ^(one time, about a minute^)
  echo ============================================================
  echo.
  echo Installing dependencies ^(needs internet^)...
  call npm install
  if errorlevel 1 goto :error
  echo.
  echo Generating the database client...
  call npx prisma generate
  if errorlevel 1 goto :error
  echo.
  echo Applying database updates...
  call npx prisma migrate deploy
  if errorlevel 1 goto :error
  echo ok> "%MARKER%"
)

rem Opens the back office in its own window. The app starts the server
rem itself and stops it when you close the window.
start "" "node_modules\electron\dist\electron.exe" "%~dp0."
exit /b 0

:error
echo.
echo Update failed - see the error above. Common causes:
echo   - PostgreSQL isn't running, or DATABASE_URL in .env is wrong
echo   - No internet connection
pause
exit /b 1
