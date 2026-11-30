#!/usr/bin/env bash
# Build the native Northstar release on macOS or Linux (the .dmg / AppImage).
# Same as `npm run native:dist`. Windows: use build-installer.bat.
#
# Needs: Rust (https://rustup.rs). macOS: Xcode command line tools.
# Linux: a C/C++ toolchain, CMake, Ninja, zip, python3 (appimagetool for
# the AppImage). The first build downloads CEF once.
#
# The macOS and Linux builds have not been run yet (see rust/ROADMAP.md,
# "Other operating systems").
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v cargo >/dev/null 2>&1 && [ ! -x "$HOME/.cargo/bin/cargo" ]; then
    echo "Rust is not installed. Get it from https://rustup.rs, then run this again." >&2
    exit 1
fi

case "$(uname -s)" in
    Darwin) exec bash rust/package-mac.sh "$@" ;;
    Linux) exec bash rust/package-linux.sh "$@" ;;
    *) echo "Unsupported system: $(uname -s). On Windows, run build-installer.bat." >&2; exit 1 ;;
esac
