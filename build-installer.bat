@echo off
rem Build the native Northstar installer on Windows: double-click this file,
rem or run it from a terminal. Same as `npm run native:dist`.
rem
rem Needs: Rust (https://rustup.rs) and Visual Studio Build Tools with the
rem "Desktop development with C++" workload (it brings CMake and Ninja).
rem The first build downloads CEF (~600 MB) once into %LOCALAPPDATA%\cef-dist.
rem Result: rust\dist\Northstar-Setup-x64.exe (plus the portable zip).
setlocal
cd /d "%~dp0"
set "rc=0"

where cargo >nul 2>nul
if errorlevel 1 if not exist "%USERPROFILE%\.cargo\bin\cargo.exe" (
    echo Rust is not installed. Get it from https://rustup.rs, then run this again.
    set "rc=1"
    goto :end
)

echo Building the Northstar installer. The first build takes a while.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0rust\package.ps1"
if errorlevel 1 (
    echo.
    echo The build failed: see the messages above.
    set "rc=1"
    goto :end
)

echo.
echo Done: %~dp0rust\dist\Northstar-Setup-x64.exe

:end
rem Keep the window open when the file was double-clicked (not when a
rem script such as `npm run native:dist` ran it).
if not defined NORTHSTAR_NO_PAUSE echo %cmdcmdline% | find /i "%~nx0" >nul && pause
rem A failed build exits 1, for whatever ran this.
endlocal & exit /b %rc%
