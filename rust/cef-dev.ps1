# Build and run the CEF shell on Windows.
#   powershell -File rust/cef-dev.ps1 [-Run]
# CEF itself (~600 MB) is downloaded once into %LOCALAPPDATA%\cef-dist by the
# cef-dll-sys build script; its wrapper is built with CMake + Ninja (Ninja is
# taken from Visual Studio Build Tools when it is not on PATH). The runtime
# files (libcef.dll, paks, locales, …) are copied next to the binary.
param([switch]$Run)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$env:CEF_PATH = Join-Path $env:LOCALAPPDATA 'cef-dist'
if (-not (Get-Command ninja -ErrorAction SilentlyContinue)) {
    $ninja = Get-ChildItem 'C:\Program Files*\Microsoft Visual Studio\*\*\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $ninja) { throw 'Ninja not found: install it, or the "C++ CMake tools" Visual Studio component.' }
    $env:PATH = "$($ninja.DirectoryName);$env:PATH"
}
$cargo = (Get-Command cargo -ErrorAction SilentlyContinue).Source
if (-not $cargo) { $cargo = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe' }
Push-Location $here
try {
    $ErrorActionPreference = 'Continue'
    & $cargo build -p ns-cef-spike 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw 'cargo build failed' }
    $ErrorActionPreference = 'Stop'
    $dist = Get-ChildItem (Join-Path $env:CEF_PATH '*\cef_windows_x86_64') -Directory | Select-Object -First 1
    $out = Join-Path $here 'target\debug'
    foreach ($pat in '*.dll', '*.pak', '*.dat', '*.bin', '*.json') { Copy-Item (Join-Path $dist.FullName $pat) $out -Force }
    Copy-Item (Join-Path $dist.FullName 'locales') $out -Recurse -Force
    if ($Run) { & (Join-Path $out 'ns-cef-spike.exe') }
}
finally { Pop-Location }
