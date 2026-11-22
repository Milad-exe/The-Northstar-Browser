//! Northstar's installer (`northstar-setup.exe`).
//!
//! The release package (`Northstar-native-win-x64.zip`, what the built-in
//! updater also downloads) is appended to this program by `package.ps1`,
//! followed by a footer: its length and a magic tag. Running the result
//! installs per user — no administrator prompt — into
//! `%LOCALAPPDATA%\Programs\Northstar`, where the updater can later swap files
//! in place:
//!
//! - the package is unpacked beside the old install and swapped in;
//! - this program, without its payload, is kept as `uninstall.exe`;
//! - a Start menu shortcut, an "Apps & features" entry, and the browser's
//!   registration (so Windows offers it as a default browser) are written
//!   under the current user.
//!
//! `uninstall.exe` takes all of that away again; the browsing profile
//! (`%APPDATA%\Northstar Native`) is kept unless the user asks otherwise.
//!
//! Not silent, a small window (`ui.rs`) asks, shows progress while
//! unpacking, then offers to launch the browser and to add a desktop
//! shortcut; the uninstaller asks and reports in the same window.
//!
//! Flags: `--silent` (no window, no launch), `--desktop-shortcut` (with
//! `--silent`), `--uninstall`, `--dir <folder>`, and for tests
//! `--reg-root <subkey>` (all registry writes under `HKCU\<subkey>`),
//! `--shortcuts <folder>` and `--desktop <folder>` (default: `Desktop`
//! inside the `--shortcuts` folder).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod payload;
#[cfg(windows)]
mod ui;
#[cfg(windows)]
mod win;

use std::path::PathBuf;

#[derive(Debug, Default, Clone)]
pub struct Opts {
    pub silent: bool,
    pub uninstall: bool,
    pub dir: Option<PathBuf>,
    pub reg_root: Option<String>,
    pub shortcuts: Option<PathBuf>,
    pub desktop: Option<PathBuf>,
    /// Add a desktop shortcut (the window asks; this is for `--silent`).
    pub desktop_shortcut: bool,
}

pub fn parse(args: impl Iterator<Item = String>) -> Opts {
    let mut o = Opts::default();
    let mut it = args.skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--silent" | "/S" => o.silent = true,
            "--uninstall" => o.uninstall = true,
            "--dir" => o.dir = it.next().map(PathBuf::from),
            "--reg-root" => o.reg_root = it.next(),
            "--shortcuts" => o.shortcuts = it.next().map(PathBuf::from),
            "--desktop" => o.desktop = it.next().map(PathBuf::from),
            "--desktop-shortcut" => o.desktop_shortcut = true,
            _ => {}
        }
    }
    o
}

#[cfg(windows)]
fn main() {
    let mut o = parse(std::env::args());
    // The uninstaller is a copy of this program; run as `uninstall.exe` it
    // uninstalls without being told — the folder it sits in.
    let me = std::env::current_exe().ok();
    let named_uninstall = me.as_ref().and_then(|p| p.file_stem().map(|s| s.to_string_lossy().eq_ignore_ascii_case("uninstall"))).unwrap_or(false);
    if named_uninstall && o.dir.is_none() {
        o.dir = me.as_ref().and_then(|p| p.parent()).map(PathBuf::from);
    }
    let code = if o.uninstall || named_uninstall { win::run_uninstall(&o) } else { win::run_install(&o) };
    std::process::exit(code);
}

#[cfg(not(windows))]
fn main() {
    eprintln!("northstar-setup installs the Windows build; other systems use their own packages.");
    std::process::exit(1);
}
