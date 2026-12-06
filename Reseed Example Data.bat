@echo off
setlocal
cd /d "%~dp0"
echo This will erase and reload the example Auto/Home tenant data.
set /p CONFIRM="Continue? [y/N] "
if /i not "%CONFIRM%"=="y" exit /b 0
call npx prisma migrate reset --force
call npm run seed
pause
