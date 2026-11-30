# Build a portable release of the native shell:
#   rust/dist/Northstar/northstar.exe (CEF's bootstrap, which starts the sandbox)
#   + northstar.dll (the shell) + the engine's runtime (libcef.dll, paks, locales/, …)
#   rust/dist/Northstar/resources/{renderer,locales,icons,preload}  (DOMPurify is built in)
#   rust/dist/Northstar-native-win-x64.zip (+ .sha256)  — the release assets the
#   built-in updater looks for (ns-app/src/features/update.rs)
#   rust/dist/Northstar-native-win-x64.files.json (+ .sha256) and rust/dist/files/
#   — the per-file layout for delta updates: the manifest lists every file of
#   the package (path, SHA-256, size) and files/ holds each one named by its
#   hash. Upload them as release assets too (or host files/ elsewhere and set
#   NORTHSTAR_FILES_BASE to its URL, ending in /); the updater then downloads
#   only the files that changed. A release without them updates from the zip.
#   rust/dist/Northstar-Setup-x64.exe  — the installer: ns-setup with that zip
#   appended (per user, no administrator prompt; see crates/ns-setup)
# The exe finds its UI in resources/ next to itself (see ns-app/src/assets.rs).
#
# Code signing (optional; skipped when nothing is configured):
#   NORTHSTAR_SIGN_CERT        a .pfx file, with NORTHSTAR_SIGN_PASSWORD
#   NORTHSTAR_SIGN_THUMBPRINT  or a certificate in the Windows certificate store
#   NORTHSTAR_SIGN_TIMESTAMP   RFC 3161 timestamp server (default DigiCert's;
#                              "none" signs without a timestamp)
#   NORTHSTAR_SIGNTOOL         signtool.exe, when it is not on PATH or in the Windows SDK
# northstar.exe and northstar.dll are signed with the same certificate before
# they are zipped; the setup program is signed on its own (it becomes uninstall.exe), then the whole installer is signed last.
#
# Widevine VMP signing (optional; only with NORTHSTAR_VMP=1):
#   castLabs EVS signs the binaries that host the Widevine CDM, writing a
#   `<file>.sig` beside each (northstar.exe, northstar.dll, libcef.dll) —
#   streaming services that insist on Verified Media Path (Netflix) refuse
#   unsigned builds. Needs Python with castLabs' tool (`pip install --upgrade
#   castlabs-evs`) and an EVS account signed in once on this machine
#   (`python -m castlabs_evs.account signup`, later `... account reauth`).
#   Runs after code signing (a .sig covers the signed file), before zipping.
#   NORTHSTAR_VMP_PYTHON       the Python to use (default: python, else py)
#   NORTHSTAR_VMP_PERSISTENT=1 also allow persistent (offline) licences
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $here
. (Join-Path $here 'cef-env.ps1')

function Get-SignArgs {
    if ($env:NORTHSTAR_SIGN_CERT) {
        if (-not (Test-Path $env:NORTHSTAR_SIGN_CERT)) { throw "NORTHSTAR_SIGN_CERT: no such file: $env:NORTHSTAR_SIGN_CERT" }
        $a = @('/f', $env:NORTHSTAR_SIGN_CERT)
        if ($env:NORTHSTAR_SIGN_PASSWORD) { $a += @('/p', $env:NORTHSTAR_SIGN_PASSWORD) }
    }
    elseif ($env:NORTHSTAR_SIGN_THUMBPRINT) { $a = @('/sha1', $env:NORTHSTAR_SIGN_THUMBPRINT) }
    else { return $null }
    $ts = if ($env:NORTHSTAR_SIGN_TIMESTAMP) { $env:NORTHSTAR_SIGN_TIMESTAMP } else { 'http://timestamp.digicert.com' }
    if ($ts -ne 'none') { $a += @('/tr', $ts, '/td', 'SHA256') }
    return @('sign', '/fd', 'SHA256', '/d', 'Northstar') + $a
}

function Find-SignTool {
    if ($env:NORTHSTAR_SIGNTOOL) { return $env:NORTHSTAR_SIGNTOOL }
    $onPath = Get-Command signtool.exe -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }
    $sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue | Sort-Object FullName | Select-Object -Last 1
    if (-not $sdk) { throw 'Signing is configured but signtool.exe was not found: install the Windows SDK or set NORTHSTAR_SIGNTOOL.' }
    return $sdk.FullName
}

$script:signArgs = Get-SignArgs
if ($script:signArgs) { $script:signtool = Find-SignTool }

function Invoke-Sign([string]$file) {
    if (-not $script:signArgs) { return }
    & $script:signtool @script:signArgs $file | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw "signing $file failed" }
}

# The Python that has castLabs' EVS tool, or a clear reason why not.
function Find-EvsPython {
    $candidates = if ($env:NORTHSTAR_VMP_PYTHON) { @($env:NORTHSTAR_VMP_PYTHON) } else { @('python', 'py') }
    foreach ($c in $candidates) {
        if (-not (Get-Command $c -ErrorAction SilentlyContinue)) { continue }
        & $c -m castlabs_evs.vmp --help *> $null
        if ($LASTEXITCODE -eq 0) { return $c }
    }
    throw "NORTHSTAR_VMP=1 but castLabs' EVS tool was not found (tried: $($candidates -join ', ')). Install it with 'python -m pip install --upgrade castlabs-evs', or set NORTHSTAR_VMP_PYTHON to a Python that has it."
}

# VMP-sign the binaries that host the Widevine CDM, in $dir (after code signing).
function Invoke-VmpSign([string]$dir) {
    $py = Find-EvsPython
    # The tool keeps its sign-in here; without it, it would ask for the
    # account's password mid-build.
    $config = if ($env:EVS_CONFIG_FILE) { $env:EVS_CONFIG_FILE } else { Join-Path $env:USERPROFILE '.config\evs\config.json' }
    if (-not (Test-Path $config)) {
        throw "NORTHSTAR_VMP=1 but no castLabs EVS account is signed in on this machine ($config is missing). Run '$py -m castlabs_evs.account signup' once (or '... account reauth' for an existing account), then package again."
    }
    $kind = if ($env:NORTHSTAR_VMP_PERSISTENT -eq '1') { '-p' } else { '-s' }
    foreach ($f in 'northstar.exe', 'northstar.dll', 'libcef.dll') {
        $bin = Join-Path $dir $f
        Write-Host "VMP-signing $f"
        & $py -m castlabs_evs.vmp sign $kind $bin "$bin.sig" 2>&1 | ForEach-Object { "$_" }
        if ($LASTEXITCODE -ne 0) { throw "VMP signing failed for $f (castLabs EVS: see its output above; an expired sign-in needs '$py -m castlabs_evs.account reauth')." }
    }
}

# The PE's security directory (Authenticode's certificate table): the byte
# offset of its entry in the header, and the table's (file offset, size).
function Get-SecurityDir([byte[]]$pe) {
    $opt = [BitConverter]::ToInt32($pe, 0x3C) + 24
    $entry = $opt + $(if ([BitConverter]::ToUInt16($pe, $opt) -eq 0x20B) { 144 } else { 128 })
    return @($entry, [BitConverter]::ToUInt32($pe, $entry), [BitConverter]::ToUInt32($pe, $entry + 4))
}

# Nothing of development or testing may ship: fail the build if the binary
# carries the smoke run (its markers below are strings only it contains) or
# the package carries developer files.
function Assert-NoDevContent([string]$dir) {
    $dll = [System.Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes((Join-Path $dir 'northstar.dll')))
    $found = @('smoke: chrome booted', '__ns/fixtures/', 'crashwatch: exception', 'NORTHSTAR_SMOKE_FROM') | Where-Object { $dll.Contains($_) }
    $files = Get-ChildItem -Recurse -File -Path $dir | Where-Object {
        $_.Extension -in '.md', '.map', '.pdb' -or $_.FullName -match '\\(StyleGuide|fixtures|tests?)\\'
    } | ForEach-Object { $_.FullName.Substring($dir.Length + 1) }
    if ($found -or $files) {
        throw "Development content in the release: $(@($found) + @($files) -join ', ')"
    }
    Write-Host 'No development or test content in the package.'
}

Push-Location $here
try {
    # Cargo reports progress on stderr; let it through as plain output.
    # No default features: the release leaves out the smoke run, its fixtures
    # and the engine's test hooks (ns-app's and ns-engine's `dev` feature).
    & $cargo build --release --no-default-features -p ns-app -p ns-setup 2>&1 | ForEach-Object { "$_" }
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed" }
    $ErrorActionPreference = 'Stop'
    if ($script:signArgs) { Write-Host "Signing with $script:signtool" } else { Write-Host 'Not signing (no NORTHSTAR_SIGN_CERT or NORTHSTAR_SIGN_THUMBPRINT).' }
    $out = Join-Path $here 'dist\Northstar'
    if (Test-Path $out) { Remove-Item -Recurse -Force $out }
    $res = Join-Path $out 'resources'
    New-Item -ItemType Directory -Force $res | Out-Null
    foreach ($f in 'northstar.exe', 'northstar.dll') {
        Copy-Item (Join-Path $here "target\release\$f") $out
        Invoke-Sign (Join-Path $out $f)
    }
    $cef = Copy-CefRuntime $out
    # The engine's own third-party notices.
    Copy-Item (Join-Path $cef 'CREDITS.html') (Join-Path $out 'CEF_CREDITS.html')
    foreach ($dir in 'renderer', 'locales', 'icons', 'preload') {
        Copy-Item -Recurse (Join-Path $repo $dir) (Join-Path $res $dir)
    }
    # Developer material that rides along in those folders: the Style Guide
    # page and the notes beside the code (*.md). Licences (*.txt) stay.
    Remove-Item -Recurse -Force (Join-Path $res 'renderer\StyleGuide')
    Get-ChildItem -Recurse -File -Path $res -Filter '*.md' | Remove-Item -Force
    Assert-NoDevContent $out
    $notices = Join-Path $repo 'THIRD_PARTY_NOTICES.txt'
    if (Test-Path $notices) { Copy-Item $notices $out }
    if ($env:NORTHSTAR_VMP -eq '1') { Invoke-VmpSign $out } else { Write-Host 'Not VMP-signing (set NORTHSTAR_VMP=1 to sign for Widevine VMP with castLabs EVS).' }
    Write-Host "Packaged to $out"
    # Release assets for the updater: the package and its SHA-256.
    $zip = Join-Path $here 'dist\Northstar-native-win-x64.zip'
    if (Test-Path $zip) { Remove-Item -Force $zip }
    Compress-Archive -Path (Join-Path $out '*') -DestinationPath $zip
    $hash = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
    Set-Content -Encoding ascii -NoNewline -Path "$zip.sha256" -Value "$hash  Northstar-native-win-x64.zip"
    Write-Host "Release assets: $zip (+ .sha256)"
    # The per-file layout (delta updates): content-addressed, so a file that
    # did not change keeps its asset name from release to release.
    $filesDir = Join-Path $here 'dist\files'
    if (Test-Path $filesDir) { Remove-Item -Recurse -Force $filesDir }
    New-Item -ItemType Directory -Force $filesDir | Out-Null
    $root = (Resolve-Path $out).Path.TrimEnd('\') + '\'
    $entries = foreach ($f in Get-ChildItem -Recurse -File $out | Sort-Object FullName) {
        $h = (Get-FileHash -Algorithm SHA256 $f.FullName).Hash.ToLower()
        $dest = Join-Path $filesDir $h
        if (-not (Test-Path $dest)) { Copy-Item $f.FullName $dest }
        [ordered]@{ path = $f.FullName.Substring($root.Length).Replace('\', '/'); sha256 = $h; size = $f.Length }
    }
    $version = (Select-String -Path (Join-Path $here 'Cargo.toml') -Pattern '^version\s*=\s*"([^"]+)"' | Select-Object -First 1).Matches[0].Groups[1].Value
    $manifestObj = [ordered]@{ version = $version; files = @($entries) }
    if ($env:NORTHSTAR_FILES_BASE) { $manifestObj.base = $env:NORTHSTAR_FILES_BASE }
    $manifest = Join-Path $here 'dist\Northstar-native-win-x64.files.json'
    [IO.File]::WriteAllText($manifest, ($manifestObj | ConvertTo-Json -Depth 4 -Compress))
    $mhash = (Get-FileHash -Algorithm SHA256 $manifest).Hash.ToLower()
    Set-Content -Encoding ascii -NoNewline -Path "$manifest.sha256" -Value "$mhash  Northstar-native-win-x64.files.json"
    Write-Host "Delta layout: $manifest (+ .sha256), $(@(Get-ChildItem $filesDir).Count) files in $filesDir"
    # The installer (crates/ns-setup/src/payload.rs): the setup program, the
    # package, then a footer — the setup program's own certificate table
    # size, the package's length, and a tag. The setup program is signed
    # first (it is kept as uninstall.exe); its header's pointer to that
    # signature is cleared in the bundle, so the bundle signs as one file,
    # and the installer puts the pointer back when it writes uninstall.exe.
    $programFile = Join-Path $here 'dist\northstar-setup.exe'
    Copy-Item (Join-Path $here 'target\release\northstar-setup.exe') $programFile -Force
    Invoke-Sign $programFile
    $program = [IO.File]::ReadAllBytes($programFile)
    Remove-Item $programFile
    $entry, $certAt, $certLen = Get-SecurityDir $program
    if ($certLen -gt 0) {
        if ($certAt + $certLen -ne $program.Length) { throw 'the setup program has data after its signature' }
        [Array]::Clear($program, $entry, 8)
    }
    $setup = Join-Path $here 'dist\Northstar-Setup-x64.exe'
    $package = [IO.File]::ReadAllBytes($zip)
    $stream = [IO.File]::Create($setup)
    try {
        $stream.Write($program, 0, $program.Length)
        $stream.Write($package, 0, $package.Length)
        foreach ($n in [UInt64]$certLen, [UInt64]$package.Length) { $stream.Write([BitConverter]::GetBytes($n), 0, 8) }
        $tag = [Text.Encoding]::ASCII.GetBytes('NSSETUP2')
        $stream.Write($tag, 0, 8)
    }
    finally { $stream.Dispose() }
    # Signed last: the signature's table goes after the footer, which the
    # installer's reader skips.
    Invoke-Sign $setup
    Write-Host "Installer: $setup"
}
finally { Pop-Location }
