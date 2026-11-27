//! The executable off Windows (macOS, Linux; untested there): the shell's
//! entry point, for every process — the browser and the engine's helpers
//! (on macOS the helper apps in the bundle are copies of it; see
//! rust/package-mac.sh). On Windows CEF's bootstrap loads northstar.dll
//! instead and this does nothing.

fn main() {
    #[cfg(not(windows))]
    std::process::exit(northstar::run());
    #[cfg(windows)]
    {
        eprintln!("northstar-main: on Windows, run northstar.exe (CEF's bootstrap)");
        std::process::exit(2);
    }
}
