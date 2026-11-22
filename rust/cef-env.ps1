# Shared by cef-dev.ps1 and package.ps1: the environment the CEF build needs,
# and copying CEF's runtime next to a binary.
#   . (Join-Path $here 'cef-env.ps1')
# CEF itself (~600 MB) is downloaded once into %LOCALAPPDATA%\cef-dist by the
# cef-dll-sys build script; its C++ wrapper builds with CMake + Ninja (Ninja
# is taken from Visual Studio Build Tools when it is not on PATH).
$env:CEF_PATH = Join-Path $env:LOCALAPPDATA 'cef-dist'
if (-not (Get-Command ninja -ErrorAction SilentlyContinue)) {
    $ninja = Get-ChildItem 'C:\Program Files*\Microsoft Visual Studio\*\*\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja\ninja.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $ninja) { throw 'Ninja not found: install it, or the "C++ CMake tools" Visual Studio component.' }
    $env:PATH = "$($ninja.DirectoryName);$env:PATH"
}
$script:cargo = (Get-Command cargo -ErrorAction SilentlyContinue).Source
if (-not $script:cargo) { $script:cargo = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe' }

# The engine's runtime (libcef.dll, paks, ICU data, V8 snapshot, locales)
# must sit next to the executable that loads it.
function Copy-CefRuntime([string]$out) {
    $dist = Get-ChildItem (Join-Path $env:CEF_PATH '*\cef_windows_x86_64') -Directory | Select-Object -First 1
    if (-not $dist) { throw "CEF is not downloaded yet: build once so cef-dll-sys fetches it into $env:CEF_PATH" }
    New-Item -ItemType Directory -Force $out | Out-Null
    # The one JSON file the runtime reads is the software-Vulkan driver's
    # manifest; the distribution's archive.json is download metadata.
    foreach ($pat in '*.dll', '*.pak', '*.dat', '*.bin', 'vk_swiftshader_icd.json') { Copy-Item (Join-Path $dist.FullName $pat) $out -Force }
    Copy-Item (Join-Path $dist.FullName 'locales') $out -Recurse -Force
    return $dist.FullName
}
