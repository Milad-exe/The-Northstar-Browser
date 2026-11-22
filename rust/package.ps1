# Build a portable release of the native shell:
#   rust/dist/Northstar/northstar.exe + the engine's runtime (libcef.dll, paks, locales/, …)
#   rust/dist/Northstar/resources/{renderer,locales,icons,preload}  (DOMPurify is built in)
#   rust/dist/Northstar-native-win-x64.zip (+ .sha256)  — the release assets the
#   built-in updater looks for (ns-app/src/features/update.rs)
#   rust/dist/Northstar-Setup-x64.exe  — the installer: ns-setup with that zip
#   appended (per user, no administrator prompt; see crates/ns-setup)
# The exe finds its UI in resources/ next to itself (see ns-app/src/assets.rs).
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here
. (Join-Path $here 'cef-env.ps1')
Push-Location $here
try {
    # Cargo reports progress on stderr; let it through as plain output.
    & $cargo build --release -p ns-app -p ns-setup 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed" }
    $ErrorActionPreference = 'Stop'
    $out = Join-Path $here 'dist\Northstar'
    if (Test-Path $out) { Remove-Item -Recurse -Force $out }
    $res = Join-Path $out 'resources'
    New-Item -ItemType Directory -Force $res | Out-Null
    Copy-Item (Join-Path $here 'target\release\northstar.exe') $out
    $cef = Copy-CefRuntime $out
    # The engine's own third-party notices.
    Copy-Item (Join-Path $cef 'CREDITS.html') (Join-Path $out 'CEF_CREDITS.html')
    foreach ($dir in 'renderer', 'locales', 'icons', 'preload') {
        Copy-Item -Recurse (Join-Path $repo $dir) (Join-Path $res $dir)
    }
    $notices = Join-Path $repo 'THIRD_PARTY_NOTICES.txt'
    if (Test-Path $notices) { Copy-Item $notices $out }
    Write-Host "Packaged to $out"
    # Release assets for the updater: the package and its SHA-256.
    $zip = Join-Path $here 'dist\Northstar-native-win-x64.zip'
    if (Test-Path $zip) { Remove-Item -Force $zip }
    Compress-Archive -Path (Join-Path $out '*') -DestinationPath $zip
    $hash = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
    Set-Content -Encoding ascii -NoNewline -Path "$zip.sha256" -Value "$hash  Northstar-native-win-x64.zip"
    Write-Host "Release assets: $zip (+ .sha256)"
    # The installer: the setup program, the package, then its length and tag
    # (crates/ns-setup/src/payload.rs).
    $setup = Join-Path $here 'dist\Northstar-Setup-x64.exe'
    $program = [IO.File]::ReadAllBytes((Join-Path $here 'target\release\northstar-setup.exe'))
    $package = [IO.File]::ReadAllBytes($zip)
    $stream = [IO.File]::Create($setup)
    try {
        $stream.Write($program, 0, $program.Length)
        $stream.Write($package, 0, $package.Length)
        $len = [BitConverter]::GetBytes([UInt64]$package.Length)
        $stream.Write($len, 0, 8)
        $tag = [Text.Encoding]::ASCII.GetBytes('NSSETUP1')
        $stream.Write($tag, 0, 8)
    }
    finally { $stream.Dispose() }
    Write-Host "Installer: $setup"
}
finally { Pop-Location }
