//! What the shell asks of the operating system that the engine does not
//! cover: the clipboard and opening files. Windows has native code; the
//! other systems use their standard tools.

use std::path::Path;

#[cfg(windows)]
pub fn clipboard_write(text: &str) -> bool {
    match clipboard_win::set_clipboard_string(text) {
        Ok(()) => true,
        Err(e) => {
            log::warn!("os: clipboard: {e}");
            false
        }
    }
}

#[cfg(not(windows))]
pub fn clipboard_write(text: &str) -> bool {
    use std::io::Write;
    let tools: &[(&str, &[&str])] = if cfg!(target_os = "macos") {
        &[("pbcopy", &[])]
    } else {
        &[("wl-copy", &[]), ("xclip", &["-selection", "clipboard"]), ("xsel", &["--clipboard", "--input"])]
    };
    for (cmd, args) in tools {
        if let Ok(mut child) = std::process::Command::new(cmd).args(*args).stdin(std::process::Stdio::piped()).spawn() {
            if let Some(stdin) = child.stdin.as_mut() {
                let _ = stdin.write_all(text.as_bytes());
            }
            drop(child.stdin.take());
            return child.wait().map(|s| s.success()).unwrap_or(false);
        }
    }
    log::warn!("os: no clipboard tool found");
    false
}

/// Open a file or folder with its default handler.
pub fn open_path(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use windows::{
            core::{HSTRING, PCWSTR},
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
        };
        let r = unsafe { ShellExecuteW(None, &HSTRING::from("open"), &HSTRING::from(path.as_os_str()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
        let ok = r.0 as isize > 32;
        if !ok {
            log::warn!("os: open {}: code {}", path.display(), r.0 as isize);
        }
        ok
    }
    #[cfg(not(windows))]
    {
        let cmd = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        match std::process::Command::new(cmd).arg(path).spawn() {
            Ok(_) => true,
            Err(e) => {
                log::warn!("os: open {}: {e}", path.display());
                false
            }
        }
    }
}

/// Show a file selected in the system file manager.
pub fn show_in_folder(path: &Path) {
    #[cfg(windows)]
    let r = {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer.exe").raw_arg(format!("/select,\"{}\"", path.display())).spawn()
    };
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg("-R").arg(path).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(path.parent().unwrap_or(path)).spawn();
    if let Err(e) = r {
        log::warn!("os: show in folder: {e}");
    }
}
