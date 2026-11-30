//! Opening files and folders with the system, and what the system says about
//! Northstar as a browser (the registry on Windows).

use std::path::Path;

/// A string value under HKEY_CURRENT_USER, `None` when missing.
#[cfg(windows)]
fn hkcu_string(key: &str, name: &str) -> Option<String> {
    use windows::{
        core::HSTRING,
        Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ},
    };
    let mut buf = vec![0u16; 512];
    let mut len = (buf.len() * 2) as u32;
    // SAFETY: the buffer outlives the call and its size is passed in bytes.
    let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, &HSTRING::from(key), &HSTRING::from(name), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as _), Some(&mut len)) };
    r.is_ok().then(|| String::from_utf16_lossy(&buf[..(len as usize / 2).saturating_sub(1)]))
}

/// The ProgId Windows opens https links with (the user's choice in Default
/// Apps), `None` when none was chosen.
pub fn https_handler() -> Option<String> {
    #[cfg(windows)]
    return hkcu_string(r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice", "ProgId");
    #[cfg(not(windows))]
    None
}

/// Whether the installer listed `app` among Windows' registered browsers.
pub fn registered_browser(app: &str) -> bool {
    #[cfg(windows)]
    return hkcu_string(r"Software\RegisteredApplications", app).is_some();
    #[cfg(not(windows))]
    {
        let _ = app;
        false
    }
}

/// Open a file, folder or URI (`ms-settings:…`) with its default handler.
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

