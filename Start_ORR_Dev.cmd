@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"

echo ==================================================
echo  Orbital Ricochet Rodeo - Local Dev Launcher
echo ==================================================

where npm >nul 2>nul
if errorlevel 1 (
    echo [ERROR] npm was not found on PATH. Install Node.js LTS and retry.
    if /i not "%~1"=="--smoke-check" pause
    exit /b 1
)

if not exist "package-lock.json" (
    echo [ERROR] package-lock.json was not found in repository root.
    if /i not "%~1"=="--smoke-check" pause
    exit /b 1
)

set "LOCK_HASH="
for /f "skip=1 delims=" %%H in ('certutil -hashfile "package-lock.json" SHA256') do (
    if not defined LOCK_HASH set "LOCK_HASH=%%H"
)
if not defined LOCK_HASH (
    echo [ERROR] Failed to compute SHA-256 hash of package-lock.json via certutil.
    if /i not "%~1"=="--smoke-check" pause
    exit /b 1
)
set "LOCK_HASH=%LOCK_HASH: =%"

set "NEED_CI=0"
if not exist "node_modules" set "NEED_CI=1"
if not exist "node_modules\.orr_lock.sha256" set "NEED_CI=1"

if "%NEED_CI%"=="0" (
    set "SAVED_HASH="
    for /f "usebackq delims=" %%S in ("node_modules\.orr_lock.sha256") do (
        if not defined SAVED_HASH set "SAVED_HASH=%%S"
    )
    if defined SAVED_HASH set "SAVED_HASH=!SAVED_HASH: =!"
    if /i not "!LOCK_HASH!"=="!SAVED_HASH!" set "NEED_CI=1"
)

if "%NEED_CI%"=="1" (
    echo [INFO] Synchronizing npm dependencies via npm ci --offline...
    call npm ci --offline
    if errorlevel 1 (
        echo [ERROR] npm ci --offline failed.
        if /i not "%~1"=="--smoke-check" pause
        exit /b 1
    )
    > "node_modules\.orr_lock.sha256" echo %LOCK_HASH%
)

if /i "%~1"=="--smoke-check" (
    echo [SMOKE] Verifying Vite binary...
    call node node_modules\vite\bin\vite.js --version
    if errorlevel 1 (
        echo [ERROR] Vite smoke check failed.
        exit /b 1
    )
    where go >nul 2>nul
    if errorlevel 1 (
        echo [ERROR] go was not found on PATH for backend smoke check.
        exit /b 1
    )
    echo [SMOKE] Verifying pure-Go precompute backend...
    set "SMOKE_OUT=%TEMP%\orr_launcher_smoke.eph"
    if exist "!SMOKE_OUT!" del /f /q "!SMOKE_OUT!" >nul 2>nul
    call go run -C backend/go-precompute . -tles ..\..\public\data\ephemerides\regression.tle -output "!SMOKE_OUT!" -precision float32 -start-time 2020-12-18T12:00:00Z -duration 1 -step 60 -workers 2
    if errorlevel 1 (
        echo [ERROR] Go precompute smoke check failed.
        if exist "!SMOKE_OUT!" del /f /q "!SMOKE_OUT!" >nul 2>nul
        exit /b 1
    )
    if not exist "!SMOKE_OUT!" (
        echo [ERROR] Go precompute smoke check did not produce expected output file.
        exit /b 1
    )
    del /f /q "!SMOKE_OUT!" >nul 2>nul
    echo [SMOKE] All launcher smoke checks passed.
    exit /b 0
)

echo [INFO] Starting Vite dev server at http://127.0.0.1:5173
call npm run dev
if errorlevel 1 (
    echo [ERROR] Dev server exited with an error.
    pause
    exit /b 1
)
