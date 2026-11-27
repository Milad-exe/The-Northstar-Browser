#!/usr/bin/env bash
# Build a macOS release of the native shell — written, never run: there is
# no Mac to build on yet (see ROADMAP "Other operating systems").
#
#   rust/dist/Northstar.app
#     Contents/MacOS/Northstar                 the shell (bin northstar-main)
#     Contents/MacOS/resources/{renderer,locales,icons,preload}
#                                              (assets.rs looks beside the exe)
#     Contents/Frameworks/Chromium Embedded Framework.framework
#     Contents/Frameworks/Northstar Helper*.app  CEF's helper apps: copies of
#                                              the shell, which runs as a helper
#                                              when started with --type=
#     Contents/Resources/icon.icns, Contents/Info.plist
#   rust/dist/Northstar-<version>.dmg          the disk image people download
#   rust/dist/Northstar-native-mac-<arch>.zip (+ .sha256)  the release asset the
#                                              updater looks for (it offers the
#                                              release; it does not swap files
#                                              in a signed bundle)
#
# Signing (optional): NORTHSTAR_MAC_SIGN="Developer ID Application: …" signs
# the helpers, the framework and the app (hardened runtime, CEF's
# entitlements); NORTHSTAR_MAC_NOTARY=<keychain profile> (xcrun notarytool
# store-credentials) then notarizes and staples the .dmg.
# Widevine VMP (optional): NORTHSTAR_VMP=1 runs castLabs EVS on the app after
# code signing (`python3 -m castlabs_evs.vmp sign-pkg`), see package.ps1.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"
export CEF_PATH="${CEF_PATH:-$HOME/Library/Caches/cef-dist}"
arch="$(uname -m)"
case "$arch" in
    arm64) cef_name="cef_macos_arm64"; asset_arch="arm64" ;;
    *) cef_name="cef_macos_x86_64"; asset_arch="x64" ;;
esac

cd "$here"
cargo build --release -p ns-app --bin northstar-main

dist_cef="$(find "$CEF_PATH" -maxdepth 2 -type d -name "$cef_name" | head -n 1)"
if [ -z "$dist_cef" ]; then
    echo "CEF is not downloaded yet: build once so cef-dll-sys fetches it into $CEF_PATH" >&2
    exit 1
fi
version="$(sed -n 's/^version *= *"\([^"]*\)".*/\1/p' "$here/Cargo.toml" | head -n 1)"
bundle_id="app.northstar.native"

app="$here/dist/Northstar.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS/resources" "$app/Contents/Frameworks" "$app/Contents/Resources"
cp "$here/target/release/northstar-main" "$app/Contents/MacOS/Northstar"
for d in renderer locales icons preload; do
    cp -R "$repo/$d" "$app/Contents/MacOS/resources/$d"
done
cp "$repo/icons/icon.icns" "$app/Contents/Resources/icon.icns"
cp -R "$dist_cef/Release/Chromium Embedded Framework.framework" "$app/Contents/Frameworks/"
[ -f "$repo/THIRD_PARTY_NOTICES.txt" ] && cp "$repo/THIRD_PARTY_NOTICES.txt" "$app/Contents/Resources/"

# Info.plist for the app (links and HTML files open with it; the camera and
# microphone prompts' wording) and for each helper.
plist() { # $1 file, $2 executable, $3 identifier, $4 extra keys
    cat > "$1" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>$2</string>
  <key>CFBundleIdentifier</key><string>$3</string>
  <key>CFBundleName</key><string>$2</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
$4
</dict>
</plist>
PLIST
}
plist "$app/Contents/Info.plist" "Northstar" "$bundle_id" '
  <key>CFBundleDisplayName</key><string>Northstar</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSCameraUsageDescription</key><string>A site you allow can use your camera.</string>
  <key>NSMicrophoneUsageDescription</key><string>A site you allow can use your microphone.</string>
  <key>CFBundleURLTypes</key>
  <array><dict>
    <key>CFBundleURLName</key><string>Web site URL</string>
    <key>CFBundleURLSchemes</key><array><string>http</string><string>https</string></array>
  </dict></array>
  <key>CFBundleDocumentTypes</key>
  <array><dict>
    <key>CFBundleTypeName</key><string>HTML document</string>
    <key>CFBundleTypeRole</key><string>Viewer</string>
    <key>LSItemContentTypes</key><array><string>public.html</string><string>public.xhtml</string></array>
  </dict></array>'

# CEF's helper apps: one per process kind, each a copy of the shell.
for kind in "" " (GPU)" " (Renderer)" " (Plugin)" " (Alerts)"; do
    name="Northstar Helper$kind"
    suffix="$(printf '%s' "$kind" | tr -d ' ()' | tr '[:upper:]' '[:lower:]')"
    h="$app/Contents/Frameworks/$name.app"
    mkdir -p "$h/Contents/MacOS"
    cp "$here/target/release/northstar-main" "$h/Contents/MacOS/$name"
    plist "$h/Contents/Info.plist" "$name" "$bundle_id.helper${suffix:+.$suffix}" '
  <key>LSUIElement</key><true/>'
done
echo "Packaged to $app"

if [ -n "${NORTHSTAR_MAC_SIGN:-}" ]; then
    ent="$here/dist/entitlements"
    mkdir -p "$ent"
    # CEF's (cefclient's) entitlements: the renderer and GPU need JIT and
    # unsigned executable memory under the hardened runtime.
    cat > "$ent/helper.plist" <<'ENT'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
</dict></plist>
ENT
    cat > "$ent/app.plist" <<'ENT'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.device.camera</key><true/>
  <key>com.apple.security.device.audio-input</key><true/>
</dict></plist>
ENT
    sign() { codesign --force --timestamp --options runtime --sign "$NORTHSTAR_MAC_SIGN" "$@"; }
    sign "$app/Contents/Frameworks/Chromium Embedded Framework.framework"
    for h in "$app/Contents/Frameworks/"*.app; do sign --entitlements "$ent/helper.plist" "$h"; done
    sign --entitlements "$ent/app.plist" "$app"
    codesign --verify --deep --strict "$app"
    echo "Signed with $NORTHSTAR_MAC_SIGN"
else
    echo "Not signing (no NORTHSTAR_MAC_SIGN); Gatekeeper will refuse the app on other Macs."
fi

if [ "${NORTHSTAR_VMP:-}" = "1" ]; then
    py="${NORTHSTAR_VMP_PYTHON:-python3}"
    if ! "$py" -m castlabs_evs.vmp --help >/dev/null 2>&1; then
        echo "NORTHSTAR_VMP=1 but castLabs' EVS tool was not found: $py -m pip install --upgrade castlabs-evs" >&2
        exit 1
    fi
    if [ ! -f "${EVS_CONFIG_FILE:-$HOME/.config/evs/config.json}" ]; then
        echo "NORTHSTAR_VMP=1 but no castLabs EVS account is signed in: $py -m castlabs_evs.account signup (or ... account reauth)" >&2
        exit 1
    fi
    # The framework is what hosts the CDM in CEF (the EVS tool looks for an
    # Electron framework by name, so the binary is signed directly).
    fw="$app/Contents/Frameworks/Chromium Embedded Framework.framework"
    "$py" -m castlabs_evs.vmp sign "$fw/Chromium Embedded Framework" "$fw/Resources/Chromium Embedded Framework.sig"
fi

# The updater's asset: the app, zipped with its links and attributes.
asset="Northstar-native-mac-$asset_arch.zip"
rm -f "$here/dist/$asset"
ditto -c -k --keepParent "$app" "$here/dist/$asset"
(cd "$here/dist" && printf '%s  %s' "$(shasum -a 256 "$asset" | cut -d' ' -f1)" "$asset" > "$asset.sha256")
echo "Release assets: dist/$asset (+ .sha256)"

# The disk image: the app and a link to /Applications.
dmg="$here/dist/Northstar-$version.dmg"
stage="$here/dist/dmg"
rm -rf "$stage" "$dmg"
mkdir -p "$stage"
cp -R "$app" "$stage/"
ln -s /Applications "$stage/Applications"
hdiutil create -volname "Northstar" -srcfolder "$stage" -ov -format UDZO "$dmg" >/dev/null
rm -rf "$stage"
if [ -n "${NORTHSTAR_MAC_SIGN:-}" ]; then
    codesign --force --timestamp --sign "$NORTHSTAR_MAC_SIGN" "$dmg"
    if [ -n "${NORTHSTAR_MAC_NOTARY:-}" ]; then
        xcrun notarytool submit "$dmg" --keychain-profile "$NORTHSTAR_MAC_NOTARY" --wait
        xcrun stapler staple "$dmg"
    fi
fi
echo "Disk image: $dmg"
