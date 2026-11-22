//! Installing on Windows: files, the uninstaller, the Start menu shortcut,
//! the "Apps & features" entry and the browser's registration — all under
//! the current user.

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use windows::{
    core::{Interface, HSTRING, PCWSTR},
    Win32::{
        Foundation::HWND,
        System::{
            Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED},
            Registry::{
                RegCloseKey, RegCreateKeyExW, RegDeleteKeyValueW, RegDeleteTreeW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
                REG_DWORD, REG_OPTION_NON_VOLATILE, REG_SZ,
            },
        },
        UI::{
            Shell::{FOLDERID_Desktop, FOLDERID_Programs, IShellLinkW, SHChangeNotify, SHGetKnownFolderPath, ShellLink, KF_FLAG_DEFAULT, SHCNE_ASSOCCHANGED, SHCNF_IDLIST},
            WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK},
        },
    },
};

use windows::Win32::{Storage::EnhancedStorage::PKEY_AppUserModel_ID, System::Com::StructuredStorage::PROPVARIANT, UI::Shell::PropertiesSystem::IPropertyStore};

use crate::{
    payload,
    ui::{Page, Progress, Ui},
    Opts,
};

const APP: &str = "Northstar";
const EXE: &str = "northstar.exe";
const UNINSTALLER: &str = "uninstall.exe";
/// The browser's registered names (Windows' default-apps list, URL and file
/// handlers).
const PROG_ID: &str = "NorthstarHTML";
/// The taskbar identity the shortcut carries, so Windows groups the running
/// browser under it. Must equal ns-app features/process.rs `APP_USER_MODEL_ID`
/// (shipped build).
pub const APP_USER_MODEL_ID: &str = "com.northstar.native";
const CLIENT: &str = r"Software\Clients\StartMenuInternet\Northstar";
const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Northstar";
const FILE_TYPES: &[&str] = &[".htm", ".html", ".shtml", ".xht", ".xhtml"];
const URL_SCHEMES: &[&str] = &["http", "https"];

/// The last resort when the setup window cannot open.
fn message_box(text: &str) {
    // SAFETY: plain strings, no owner window.
    unsafe { MessageBoxW(Some(HWND::default()), &HSTRING::from(text), &HSTRING::from(format!("{APP} Setup")), MB_OK | MB_ICONERROR) };
}

/// Where the app goes: `--dir`, else `%LOCALAPPDATA%\Programs\Northstar`.
fn install_dir(o: &Opts) -> Option<PathBuf> {
    o.dir.clone().or_else(|| std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Programs").join(APP)))
}

fn known_folder(id: &windows::core::GUID) -> Option<PathBuf> {
    // SAFETY: the returned buffer is freed once copied.
    unsafe {
        let p = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let s = p.to_string().ok();
        CoTaskMemFree(Some(p.0 as _));
        s.map(PathBuf::from)
    }
}

/// The Start menu's Programs folder (`--shortcuts` for tests).
fn shortcut_dir(o: &Opts) -> Option<PathBuf> {
    o.shortcuts.clone().or_else(|| known_folder(&FOLDERID_Programs))
}

/// The desktop (`--desktop`; with only `--shortcuts`, a folder inside it, so
/// a test never touches the real desktop).
fn desktop_dir(o: &Opts) -> Option<PathBuf> {
    o.desktop.clone().or_else(|| o.shortcuts.as_ref().map(|s| s.join("Desktop"))).or_else(|| known_folder(&FOLDERID_Desktop))
}

// ── Registry (HKCU, or HKCU\<--reg-root> for tests) ─────────────────────────

struct Reg<'a>(&'a Opts);

impl Reg<'_> {
    fn path(&self, key: &str) -> String {
        match &self.0.reg_root {
            Some(root) => format!(r"{root}\{key}"),
            None => key.to_string(),
        }
    }

    fn open(&self, key: &str) -> Result<HKEY, String> {
        let mut h = HKEY::default();
        // SAFETY: valid key path; the handle is closed by the caller.
        let r = unsafe { RegCreateKeyExW(HKEY_CURRENT_USER, &HSTRING::from(self.path(key)), None, PCWSTR::null(), REG_OPTION_NON_VOLATILE, KEY_WRITE, None, &mut h, None) };
        if r.is_err() {
            return Err(format!("registry {key}: {r:?}"));
        }
        Ok(h)
    }

    /// Set string values (`""` = the key's default value).
    fn strings(&self, key: &str, values: &[(&str, &str)]) -> Result<(), String> {
        let h = self.open(key)?;
        let mut out = Ok(());
        for (name, value) in values {
            let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
            // SAFETY: the bytes are the NUL-terminated UTF-16 string.
            let bytes = unsafe { std::slice::from_raw_parts(wide.as_ptr() as *const u8, wide.len() * 2) };
            let name = if name.is_empty() { None } else { Some(HSTRING::from(*name)) };
            let r = unsafe { RegSetValueExW(h, name.as_ref().map(|n| PCWSTR(n.as_ptr())).unwrap_or(PCWSTR::null()), None, REG_SZ, Some(bytes)) };
            if r.is_err() {
                out = Err(format!("registry {key}\\{}: {r:?}", name.map(|n| n.to_string()).unwrap_or_default()));
            }
        }
        unsafe {
            let _ = RegCloseKey(h);
        }
        out
    }

    fn dword(&self, key: &str, name: &str, value: u32) -> Result<(), String> {
        let h = self.open(key)?;
        let r = unsafe { RegSetValueExW(h, &HSTRING::from(name), None, REG_DWORD, Some(&value.to_le_bytes())) };
        unsafe {
            let _ = RegCloseKey(h);
        }
        if r.is_err() {
            return Err(format!("registry {key}\\{name}: {r:?}"));
        }
        Ok(())
    }

    /// Remove a key and everything under it (absent is fine).
    fn remove(&self, key: &str) {
        unsafe {
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(self.path(key)));
            let _ = windows::Win32::System::Registry::RegDeleteKeyW(HKEY_CURRENT_USER, &HSTRING::from(self.path(key)));
        }
    }

    fn remove_value(&self, key: &str, name: &str) {
        unsafe {
            let _ = RegDeleteKeyValueW(HKEY_CURRENT_USER, &HSTRING::from(self.path(key)), &HSTRING::from(name));
        }
    }
}

fn quoted(p: &Path) -> String {
    format!("\"{}\"", p.display())
}

/// The browser as a URL and file handler, and in Windows' default-apps list
/// (choosing it there stays the user's decision).
fn register(o: &Opts, dir: &Path) -> Result<(), String> {
    let reg = Reg(o);
    let exe = dir.join(EXE);
    let open = format!("{} \"%1\"", quoted(&exe));
    let icon = format!("{},0", exe.display());
    let class = format!(r"Software\Classes\{PROG_ID}");
    reg.strings(&class, &[("", "Northstar HTML Document"), ("FriendlyTypeName", "Northstar HTML Document")])?;
    reg.strings(&format!(r"{class}\DefaultIcon"), &[("", &icon)])?;
    reg.strings(&format!(r"{class}\shell\open\command"), &[("", &open)])?;
    reg.strings(CLIENT, &[("", APP)])?;
    reg.strings(&format!(r"{CLIENT}\DefaultIcon"), &[("", &icon)])?;
    reg.strings(&format!(r"{CLIENT}\shell\open\command"), &[("", &quoted(&exe))])?;
    let caps = format!(r"{CLIENT}\Capabilities");
    reg.strings(&caps, &[("ApplicationName", APP), ("ApplicationDescription", "A quiet browser for people with too many tabs."), ("ApplicationIcon", &icon)])?;
    let files: Vec<(&str, &str)> = FILE_TYPES.iter().map(|t| (*t, PROG_ID)).collect();
    reg.strings(&format!(r"{caps}\FileAssociations"), &files)?;
    let urls: Vec<(&str, &str)> = URL_SCHEMES.iter().map(|s| (*s, PROG_ID)).collect();
    reg.strings(&format!(r"{caps}\URLAssociations"), &urls)?;
    reg.strings(r"Software\RegisteredApplications", &[(APP, &caps)])?;
    Ok(())
}

fn unregister(o: &Opts) {
    let reg = Reg(o);
    reg.remove(&format!(r"Software\Classes\{PROG_ID}"));
    reg.remove(CLIENT);
    reg.remove_value(r"Software\RegisteredApplications", APP);
    reg.remove(UNINSTALL_KEY);
}

/// The "Apps & features" entry.
fn add_uninstall_entry(o: &Opts, dir: &Path) -> Result<(), String> {
    let reg = Reg(o);
    let un = dir.join(UNINSTALLER);
    let size_kb = folder_size(dir) / 1024;
    reg.strings(
        UNINSTALL_KEY,
        &[
            ("DisplayName", APP),
            ("DisplayVersion", env!("CARGO_PKG_VERSION")),
            ("Publisher", APP),
            ("InstallLocation", &dir.display().to_string()),
            ("DisplayIcon", &format!("{},0", dir.join(EXE).display())),
            ("UninstallString", &quoted(&un)),
            ("QuietUninstallString", &format!("{} --silent", quoted(&un))),
        ],
    )?;
    reg.dword(UNINSTALL_KEY, "NoModify", 1)?;
    reg.dword(UNINSTALL_KEY, "NoRepair", 1)?;
    reg.dword(UNINSTALL_KEY, "EstimatedSize", size_kb.min(u32::MAX as u64) as u32)?;
    Ok(())
}

fn folder_size(dir: &Path) -> u64 {
    fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| match e.metadata() {
                    Ok(m) if m.is_dir() => folder_size(&e.path()),
                    Ok(m) => m.len(),
                    Err(_) => 0,
                })
                .sum()
        })
        .unwrap_or(0)
}

/// A Start menu shortcut to the browser.
fn make_shortcut(at: &Path, exe: &Path) -> Result<(), String> {
    // SAFETY: COM on this thread; the link object lives for this call.
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
        link.SetPath(&HSTRING::from(exe.as_os_str())).map_err(|e| e.to_string())?;
        if let Some(d) = exe.parent() {
            link.SetWorkingDirectory(&HSTRING::from(d.as_os_str())).map_err(|e| e.to_string())?;
        }
        link.SetDescription(&HSTRING::from(APP)).map_err(|e| e.to_string())?;
        link.SetIconLocation(&HSTRING::from(exe.as_os_str()), 0).map_err(|e| e.to_string())?;
        let props: IPropertyStore = link.cast().map_err(|e| e.to_string())?;
        props.SetValue(&PKEY_AppUserModel_ID, &PROPVARIANT::from(APP_USER_MODEL_ID)).map_err(|e| e.to_string())?;
        props.Commit().map_err(|e| e.to_string())?;
        let file: IPersistFile = link.cast().map_err(|e| e.to_string())?;
        file.Save(&HSTRING::from(at.as_os_str()), true).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn notify_associations() {
    // SAFETY: a broadcast with no items.
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
}

// ── Install / uninstall ──────────────────────────────────────────────────────

/// Install from the package appended to `me`; `progress` hears (bytes
/// unpacked, bytes in all).
pub fn install(o: &Opts, me: &Path, progress: &mut dyn FnMut(u64, u64)) -> Result<PathBuf, String> {
    let dir = install_dir(o).ok_or("No folder to install into (LOCALAPPDATA is not set).")?;
    let package = payload::open(me)?;
    let staged = dir.with_extension("new");
    let _ = fs::remove_dir_all(&staged);
    if let Err(e) = payload::unpack(package, &staged, progress) {
        let _ = fs::remove_dir_all(&staged);
        return Err(e);
    }
    if !staged.join(EXE).is_file() {
        let _ = fs::remove_dir_all(&staged);
        return Err("The package has no northstar.exe.".into());
    }
    fs::write(staged.join(UNINSTALLER), payload::program(me)?).map_err(|e| format!("uninstaller: {e}"))?;
    payload::swap_in(&staged, &dir)?;
    if let Some(sc) = shortcut_dir(o) {
        let _ = fs::create_dir_all(&sc);
        if let Err(e) = make_shortcut(&sc.join(format!("{APP}.lnk")), &dir.join(EXE)) {
            eprintln!("setup: shortcut: {e}");
        }
    }
    register(o, &dir)?;
    add_uninstall_entry(o, &dir)?;
    notify_associations();
    Ok(dir)
}

/// A shortcut to the browser on the desktop.
pub fn add_desktop_shortcut(o: &Opts, dir: &Path) -> Result<(), String> {
    let desk = desktop_dir(o).ok_or("no desktop folder")?;
    fs::create_dir_all(&desk).map_err(|e| e.to_string())?;
    make_shortcut(&desk.join(format!("{APP}.lnk")), &dir.join(EXE))
}

/// Take Northstar away. The folder holding this running uninstaller is left
/// for [`remove_later`].
pub fn uninstall(o: &Opts, delete_profile: bool) -> Result<PathBuf, String> {
    let dir = install_dir(o).ok_or("No install folder (LOCALAPPDATA is not set).")?;
    for folder in [shortcut_dir(o), desktop_dir(o)].into_iter().flatten() {
        let lnk = folder.join(format!("{APP}.lnk"));
        if lnk.exists() {
            if let Err(e) = fs::remove_file(&lnk) {
                eprintln!("setup: {}: {e}", lnk.display());
            }
        }
    }
    unregister(o);
    notify_associations();
    // The running uninstaller cannot delete itself: everything else goes
    // now, the folder after this program exits.
    let me = std::env::current_exe().ok();
    if let Ok(rd) = fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if Some(&p) == me.as_ref() {
                continue;
            }
            let r = if p.is_dir() { fs::remove_dir_all(&p) } else { fs::remove_file(&p) };
            if let Err(err) = r {
                return Err(format!("Northstar seems to be running — close it and try again. ({}: {err})", p.display()));
            }
        }
    }
    if delete_profile {
        if let Some(profile) = std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("Northstar Native")) {
            if let Err(e) = fs::remove_dir_all(&profile) {
                eprintln!("setup: {}: {e}", profile.display());
            }
        }
    }
    if !runs_from(&dir) {
        let _ = fs::remove_dir_all(&dir);
    }
    Ok(dir)
}

fn runs_from(dir: &Path) -> bool {
    std::env::current_exe().ok().is_some_and(|m| m.parent() == Some(dir))
}

/// Remove the install folder a moment after this program (inside it) exits.
fn remove_later(dir: &Path) {
    if !runs_from(dir) {
        return;
    }
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let script = format!("ping 127.0.0.1 -n 3 > nul & rmdir /s /q {}", quoted(dir));
    // Started outside the folder: a folder that is some process's working
    // directory cannot be removed. Passed as written: cmd does not read the
    // escaped quotes Rust would put around an argument holding quotes.
    if let Err(e) = Command::new("cmd").raw_arg(format!("/c \"{script}\"")).current_dir(std::env::temp_dir()).creation_flags(CREATE_NO_WINDOW).spawn() {
        eprintln!("setup: removing {}: {e}", dir.display());
    }
}

fn launch(dir: &Path) -> Result<(), String> {
    Command::new(dir.join(EXE)).current_dir(dir).spawn().map(|_| ()).map_err(|e| e.to_string())
}

fn open_window() -> Option<Ui> {
    match Ui::open(&format!("{APP} Setup")) {
        Ok(ui) => Some(ui),
        Err(e) => {
            eprintln!("setup: window: {e}");
            message_box(&format!("{APP} Setup could not open its window: {e}"));
            None
        }
    }
}

pub fn run_install(o: &Opts) -> i32 {
    let Ok(me) = std::env::current_exe() else { return 1 };
    if o.silent {
        return match install(o, &me, &mut |_, _| {}) {
            Ok(dir) => {
                if o.desktop_shortcut {
                    if let Err(e) = add_desktop_shortcut(o, &dir) {
                        eprintln!("setup: desktop shortcut: {e}");
                    }
                }
                0
            }
            Err(e) => {
                eprintln!("setup: {e}");
                1
            }
        };
    }
    let Some(ui) = open_window() else { return 1 };
    let start = Page::new(format!("Install {APP}"), "Northstar is installed for your account only, in your user folder. No administrator rights are needed.").buttons(&["Install", "Cancel"]);
    if ui.ask(start).button != Some(0) {
        ui.close();
        return 2;
    }
    ui.show(Page::new(format!("Installing {APP}…"), "Unpacking the browser and its engine.").progress(Progress::Bar));
    // The bar moves in half-percent steps; every write would flood the window.
    let mut last = u64::MAX;
    let result = install(o, &me, &mut |done, total| {
        let step = if total == 0 { 0 } else { done * 200 / total };
        if step != last {
            last = step;
            ui.progress(done, total);
        }
    });
    let code = match result {
        Ok(dir) => {
            let done = Page::new(format!("{APP} is installed"), "You'll find it in the Start menu.").check("Launch Northstar", true).check("Create a desktop shortcut", false).buttons(&["Finish"]);
            let a = ui.ask(done);
            let mut problems = Vec::new();
            if a.button == Some(0) {
                if a.checks.get(1) == Some(&true) {
                    if let Err(e) = add_desktop_shortcut(o, &dir) {
                        problems.push(format!("The desktop shortcut could not be made: {e}"));
                    }
                }
                if a.checks.first() == Some(&true) {
                    if let Err(e) = launch(&dir) {
                        problems.push(format!("Northstar did not start: {e}"));
                    }
                }
            }
            if !problems.is_empty() {
                ui.ask(Page::new(format!("{APP} is installed"), problems.join("\n")).buttons(&["Close"]));
            }
            0
        }
        Err(e) => {
            ui.ask(Page::new(format!("{APP} could not be installed"), e).buttons(&["Close"]));
            1
        }
    };
    ui.close();
    code
}

pub fn run_uninstall(o: &Opts) -> i32 {
    if o.silent {
        return match uninstall(o, false) {
            Ok(dir) => {
                remove_later(&dir);
                0
            }
            Err(e) => {
                eprintln!("setup: {e}");
                1
            }
        };
    }
    let Some(ui) = open_window() else { return 1 };
    let ask = Page::new(format!("Remove {APP}"), "Northstar, its shortcuts and its place among your browsers are removed from this computer.")
        .check("Also delete browsing data (history, passwords, settings)", false)
        .buttons(&["Remove", "Cancel"]);
    let a = ui.ask(ask);
    if a.button != Some(0) {
        ui.close();
        return 2;
    }
    let delete_profile = a.checks.first() == Some(&true);
    ui.show(Page::new(format!("Removing {APP}…"), "").progress(Progress::Busy));
    let (code, page, dir) = match uninstall(o, delete_profile) {
        Ok(dir) => {
            let kept = if delete_profile { "Your browsing data was deleted too." } else { "Your browsing data stays in your user folder, should you install it again." };
            (0, Page::new(format!("{APP} has been removed"), kept), Some(dir))
        }
        Err(e) => (1, Page::new(format!("{APP} could not be removed"), e), None),
    };
    ui.ask(page.buttons(&["Close"]));
    ui.close();
    if let Some(dir) = dir {
        remove_later(&dir);
    }
    code
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Registry::{RegGetValueW, RRF_RT_REG_SZ};

    fn read_value(root: &str, key: &str, name: &str) -> Option<String> {
        let mut buf = vec![0u16; 1024];
        let mut len = (buf.len() * 2) as u32;
        let r = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                &HSTRING::from(format!(r"{root}\{key}")),
                &HSTRING::from(name),
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr() as _),
                Some(&mut len),
            )
        };
        r.is_ok().then(|| String::from_utf16_lossy(&buf[..(len as usize / 2).saturating_sub(1)]))
    }

    /// The taskbar identity stamped on a shortcut.
    fn shortcut_app_id(lnk: &Path) -> String {
        // SAFETY: COM on this thread; the objects live for this call.
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).unwrap();
            let file: IPersistFile = link.cast().unwrap();
            file.Load(&HSTRING::from(lnk.as_os_str()), windows::Win32::System::Com::STGM_READ).unwrap();
            let props: IPropertyStore = link.cast().unwrap();
            props.GetValue(&PKEY_AppUserModel_ID).unwrap().to_string()
        }
    }

    /// The whole round trip into a temporary folder, with the registry under
    /// a throwaway key of its own (removed at the end).
    #[test]
    fn installs_and_uninstalls() {
        let base = std::env::temp_dir().join(format!("ns-setup-win-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let root = format!(r"Software\NorthstarSetupTest-{}", std::process::id());
        let o = Opts { silent: true, dir: Some(base.join("Northstar")), reg_root: Some(root.clone()), shortcuts: Some(base.join("Start")), ..Default::default() };
        let mut z = std::io::Cursor::new(Vec::new());
        {
            use std::io::Write;
            let mut w = zip::ZipWriter::new(&mut z);
            for (n, d) in [("northstar.exe", &b"exe"[..]), ("resources/renderer/ui.txt", &b"ui"[..])] {
                w.start_file(n, zip::write::SimpleFileOptions::default()).unwrap();
                w.write_all(d).unwrap();
            }
            w.finish().unwrap();
        }
        let setup = base.join("setup.exe");
        fs::write(&setup, payload::bundle(b"PROGRAM", &z.into_inner())).unwrap();

        let mut seen = (0, 0);
        let dir = install(&o, &setup, &mut |done, total| seen = (done, total)).unwrap();
        assert_eq!(seen, (5, 5), "progress reaches every byte");
        assert!(dir.join(EXE).is_file() && dir.join("resources").join("renderer").join("ui.txt").is_file());
        assert_eq!(fs::read(dir.join(UNINSTALLER)).unwrap(), b"PROGRAM");
        assert!(base.join("Start").join("Northstar.lnk").is_file());
        assert_eq!(shortcut_app_id(&base.join("Start").join("Northstar.lnk")), APP_USER_MODEL_ID);
        assert_eq!(read_value(&root, UNINSTALL_KEY, "DisplayName").as_deref(), Some(APP));
        assert_eq!(read_value(&root, &format!(r"{CLIENT}\Capabilities\URLAssociations"), "https").as_deref(), Some(PROG_ID));
        assert!(read_value(&root, &format!(r"Software\Classes\{PROG_ID}\shell\open\command"), "").unwrap().ends_with("\"%1\""));
        assert!(read_value(&root, r"Software\RegisteredApplications", APP).is_some());

        // Installing again replaces the files.
        install(&o, &setup, &mut |_, _| {}).unwrap();
        assert!(dir.join(EXE).is_file());
        // The desktop shortcut is the user's choice; a test keeps it in its folder.
        add_desktop_shortcut(&o, &dir).unwrap();
        assert!(base.join("Start").join("Desktop").join("Northstar.lnk").is_file());

        uninstall(&o, false).unwrap();
        assert!(!dir.exists() && !base.join("Start").join("Northstar.lnk").exists());
        assert!(!base.join("Start").join("Desktop").join("Northstar.lnk").exists(), "the desktop shortcut goes too");
        assert!(read_value(&root, UNINSTALL_KEY, "DisplayName").is_none());
        assert!(read_value(&root, r"Software\RegisteredApplications", APP).is_none());

        unsafe {
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(root.as_str()));
            let _ = windows::Win32::System::Registry::RegDeleteKeyW(HKEY_CURRENT_USER, &HSTRING::from(root.as_str()));
        }
        let _ = fs::remove_dir_all(&base);
    }
}
