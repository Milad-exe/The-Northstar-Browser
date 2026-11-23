# Build the shell on the CEF engine (Windows) and, optionally, run it.
#   powershell -File rust/cef-dev.ps1           build ns-app and the engine examples
#   powershell -File rust/cef-dev.ps1 -Run      … and start the browser (its own profile)
#   powershell -File rust/cef-dev.ps1 -Smoke    … and run the smoke suite (temporary profile)
#   powershell -File rust/cef-dev.ps1 -Test     … and run ns-app's and ns-engine's unit tests
param([switch]$Run, [switch]$Smoke, [switch]$Test)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $here 'cef-env.ps1')
Push-Location $here
try {
    # Cargo reports progress on stderr; let it through as plain output.
    $ErrorActionPreference = 'Continue'
    & $cargo build -p ns-app -p ns-engine --lib --bins --examples 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw 'cargo build failed' }
    $ErrorActionPreference = 'Stop'
    $out = Join-Path $here 'target\debug'
    Copy-CefRuntime $out | Out-Null
    Copy-CefRuntime (Join-Path $out 'examples') | Out-Null
    if ($Test) {
        $ErrorActionPreference = 'Continue'
        & $cargo test -p ns-app -p ns-engine 2>&1 | ForEach-Object { "$_" }
        if ($LASTEXITCODE -ne 0) { throw 'unit tests failed' }
    }
    if ($Smoke) {
        & (Join-Path $out 'northstar.exe') --smoke
        if ($LASTEXITCODE -ne 0) { throw "smoke run failed ($LASTEXITCODE)" }
    }
    if ($Run) { & (Join-Path $out 'northstar.exe') }
}
finally { Pop-Location }
