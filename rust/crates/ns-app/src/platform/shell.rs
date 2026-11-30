//! The desktop shell: opening files and folders, the Downloads folder, the
//! default-browser registry reads, and the app id the taskbar and toasts
//! know the process by.

use std::path::{Path, PathBuf};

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


/// The user's Downloads folder.
pub fn downloads_dir() -> PathBuf {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::UI::Shell::{FOLDERID_Downloads, SHGetKnownFolderPath, KNOWN_FOLDER_FLAG};
        if let Ok(p) = SHGetKnownFolderPath(&FOLDERID_Downloads, KNOWN_FOLDER_FLAG(0), None) {
            let s = p.to_string().unwrap_or_default();
            windows::Win32::System::Com::CoTaskMemFree(Some(p.0 as _));
            if !s.is_empty() {
                return PathBuf::from(s);
            }
        }
    }
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    home.map(|h| PathBuf::from(h).join("Downloads")).unwrap_or_else(std::env::temp_dir)
}

/// Run the process under app id `id` (Windows' AppUserModelID: the taskbar
/// groups its windows, and its toasts carry, the identity of the shortcut
/// stamped with the same id). Elsewhere nothing to do.
pub fn set_app_id(id: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::{core::HSTRING, Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID};
        // SAFETY: a plain call with an owned string.
        unsafe { SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(id)) }.map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = id;
        Ok(())
    }
}

/// The app id the process runs under (None when unset or not on Windows).
#[cfg(feature = "dev")]
pub fn app_id() -> Option<String> {
    #[cfg(windows)]
    {
        // SAFETY: the returned string is the caller's to free.
        unsafe {
            let p = windows::Win32::UI::Shell::GetCurrentProcessExplicitAppUserModelID().ok()?;
            let s = p.to_string().ok();
            windows::Win32::System::Com::CoTaskMemFree(Some(p.0 as _));
            s
        }
    }
    #[cfg(not(windows))]
    None
}

/// Name app id `id` for Windows (`HKCU\Software\Classes\AppUserModelId\<id>`:
/// its display name and icon file), for a run without the installer's
/// shortcut. The uninstaller removes the key (ns-setup win.rs).
#[cfg(windows)]
pub fn register_app_id(id: &str, display_name: &str, icon: &Path) {
    use windows::{
        core::HSTRING,
        Win32::System::Registry::{RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ},
    };
    let key = HSTRING::from(format!(r"Software\Classes\AppUserModelId\{id}"));
    for (name, value) in [("DisplayName", display_name.to_string()), ("IconUri", icon.to_string_lossy().into_owned())] {
        let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: a NUL-terminated UTF-16 string, its length in bytes.
        let r = unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, &key, &HSTRING::from(name), REG_SZ.0, Some(wide.as_ptr() as *const _), (wide.len() * 2) as u32) };
        if r.is_err() {
            log::warn!("notify: registry {name}: {r:?}");
        }
    }
}
