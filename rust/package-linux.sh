#!/usr/bin/env bash
# Build a Linux release of the native shell (x86_64) — written, never run:
# there is no Linux build machine yet (see ROADMAP "Other operating systems").
#
#   rust/dist/northstar/northstar          the shell (bin northstar-main)
#     + the engine's runtime (libcef.so, paks, icudtl.dat, snapshots,
#       locales/, chrome-sandbox, the GL/Vulkan libraries CEF ships)
#   rust/dist/northstar/resources/{renderer,locales,icons,preload}
#   rust/dist/Northstar-native-linux-x64.zip (+ .sha256)   the updater's package
#   rust/dist/Northstar-native-linux-x64.files.json (+ .sha256) and dist/files/
#                                          the per-file layout for delta updates
#   rust/dist/Northstar-x86_64.AppImage    when appimagetool is on PATH
#
# Needs: cargo, CEF's Linux distribution (cef-dll-sys downloads it into
# $CEF_PATH, default ~/.local/share/cef-dist, on the first build), zip,
# sha256sum, python3 (for the manifest). The AppImage needs appimagetool.
#
# The sandbox: CEF's chrome-sandbox must be owned by root with mode 4755
# for Chromium's setuid sandbox (`sudo chown root:root chrome-sandbox &&
# sudo chmod 4755 chrome-sandbox` after unpacking; a distribution package
# would do it on install). An AppImage cannot carry a setuid file, so it runs
# on the user-namespace sandbox where the kernel allows it. The shell starts
# the engine without the sandbox off Windows today (no sandbox info is handed
# in; ns-engine cef_app.rs `no_sandbox`) — a gap noted in the ROADMAP.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"
export CEF_PATH="${CEF_PATH:-$HOME/.local/share/cef-dist}"

cd "$here"
cargo build --release -p ns-app --bin northstar-main

dist_cef="$(find "$CEF_PATH" -maxdepth 2 -type d -name 'cef_linux_x86_64' | head -n 1)"
if [ -z "$dist_cef" ]; then
    echo "CEF is not downloaded yet: build once so cef-dll-sys fetches it into $CEF_PATH" >&2
    exit 1
fi

out="$here/dist/northstar"
rm -rf "$out"
mkdir -p "$out/resources"
cp "$here/target/release/northstar-main" "$out/northstar"
# The runtime: Release/ has the libraries and snapshots, Resources/ the
# paks, ICU data and locales. (archive.json is download metadata.)
cp -a "$dist_cef/Release/." "$out/"
cp -a "$dist_cef/Resources/." "$out/"
rm -f "$out/archive.json"
cp "$dist_cef/CREDITS.html" "$out/CEF_CREDITS.html" 2>/dev/null || true
for d in renderer locales icons preload; do
    cp -a "$repo/$d" "$out/resources/$d"
done
[ -f "$repo/THIRD_PARTY_NOTICES.txt" ] && cp "$repo/THIRD_PARTY_NOTICES.txt" "$out/"
# libcef.so is found beside the executable.
command -v patchelf >/dev/null && patchelf --set-rpath '$ORIGIN' "$out/northstar"
echo "Packaged to $out"

# The updater's package: the tree's contents at the top of the zip, as in
# the Windows one (symlinks kept as links).
asset="Northstar-native-linux-x64.zip"
rm -f "$here/dist/$asset"
(cd "$out" && zip -qry "../$asset" .)
(cd "$here/dist" && printf '%s  %s' "$(sha256sum "$asset" | cut -d' ' -f1)" "$asset" > "$asset.sha256")
echo "Release assets: dist/$asset (+ .sha256)"

# The per-file layout (delta updates), as package.ps1 writes it.
version="$(sed -n 's/^version *= *"\([^"]*\)".*/\1/p' "$here/Cargo.toml" | head -n 1)"
manifest="Northstar-native-linux-x64.files.json"
python3 - "$out" "$here/dist/files" "$here/dist/$manifest" "$version" "${NORTHSTAR_FILES_BASE:-}" <<'PY'
import hashlib, json, os, shutil, sys
root, files, manifest, version, base = sys.argv[1:6]
shutil.rmtree(files, ignore_errors=True)
os.makedirs(files)
entries = []
for dirpath, _, names in os.walk(root):
    for n in names:
        p = os.path.join(dirpath, n)
        if os.path.islink(p):
            continue
        h = hashlib.sha256(open(p, 'rb').read()).hexdigest()
        dest = os.path.join(files, h)
        if not os.path.exists(dest):
            shutil.copyfile(p, dest)
        entries.append({"path": os.path.relpath(p, root).replace(os.sep, '/'), "sha256": h, "size": os.path.getsize(p)})
entries.sort(key=lambda e: e["path"])
doc = {"version": version, "files": entries}
if base:
    doc["base"] = base
open(manifest, 'w').write(json.dumps(doc, separators=(',', ':')))
PY
(cd "$here/dist" && printf '%s  %s' "$(sha256sum "$manifest" | cut -d' ' -f1)" "$manifest" > "$manifest.sha256")
echo "Delta layout: dist/$manifest (+ .sha256)"

# The AppImage: the tree as the AppDir, started by AppRun.
if command -v appimagetool >/dev/null; then
    appdir="$here/dist/Northstar.AppDir"
    rm -rf "$appdir"
    cp -a "$out" "$appdir"
    cat > "$appdir/AppRun" <<'SH'
#!/bin/sh
here="$(dirname "$(readlink -f "$0")")"
exec "$here/northstar" "$@"
SH
    chmod +x "$appdir/AppRun"
    cat > "$appdir/northstar.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Northstar
Exec=northstar %U
Icon=northstar
Categories=Network;WebBrowser;
MimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;
StartupWMClass=northstar
DESKTOP
    cp "$repo/icons/icon.png" "$appdir/northstar.png" 2>/dev/null || echo "note: icons/icon.png missing; the AppImage has no icon" >&2
    ARCH=x86_64 appimagetool "$appdir" "$here/dist/Northstar-x86_64.AppImage"
    echo "AppImage: dist/Northstar-x86_64.AppImage"
else
    echo "Not making an AppImage (appimagetool is not on PATH)."
fi
