//! Installing on Windows: files, the uninstaller, the Start menu shortcut,
//! the "Apps & features" entry and the browser's registration — under the
//! current user, or (`--all-users`) the machine.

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
                RegCloseKey, RegCreateKeyExW, RegDeleteKeyValueW, RegDeleteTreeW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_WRITE,
                REG_DWORD, REG_OPTION_NON_VOLATILE, REG_SZ,
            },
        },
        UI::{
            Shell::{
                FOLDERID_CommonPrograms, FOLDERID_Desktop, FOLDERID_ProgramFiles, FOLDERID_Programs, FOLDERID_PublicDesktop, IShellLinkW, SHChangeNotify, SHGetKnownFolderPath,
                ShellLink, KF_FLAG_DEFAULT, SHCNE_ASSOCCHANGED, SHCNF_IDLIST,
            },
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

/// The native build installs beside the Electron one (its folder, shortcut,
/// uninstall entry and browser registration are "Northstar"), so it goes by
/// its own name everywhere, as its profile folder and app id already do.
/// One name to change once it replaces the Electron build.
const APP: &str = "Northstar Native";
const EXE: &str = "northstar.exe";
const UNINSTALLER: &str = "uninstall.exe";
/// The browser's registered names (Windows' default-apps list, URL and file
/// handlers).
const PROG_ID: &str = "NorthstarNativeHTML";
/// The taskbar identity the shortcut carries, so Windows groups the running
/// browser under it. Must equal ns-app features/process.rs `APP_USER_MODEL_ID`
/// (shipped build).
pub const APP_USER_MODEL_ID: &str = "com.northstar.native";
const CLIENT: &str = r"Software\Clients\StartMenuInternet\NorthstarNative";
const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\NorthstarNative";
const FILE_TYPES: &[&str] = &[".htm", ".html", ".shtml", ".xht", ".xhtml"];
const URL_SCHEMES: &[&str] = &["http", "https"];

/// The last resort when the setup window cannot open.
fn message_box(text: &str) {
    // SAFETY: plain strings, no owner window.
    unsafe { MessageBoxW(Some(HWND::default()), &HSTRING::from(text), &HSTRING::from(format!("{APP} Setup")), MB_OK | MB_ICONERROR) };
}

/// Where the app goes: `--dir`, else `%LOCALAPPDATA%\Programs\Northstar`
/// (for every user, `Program Files\Northstar`).
fn install_dir(o: &Opts) -> Option<PathBuf> {
    o.dir.clone().or_else(|| {
        if o.all_users {
            known_folder(&FOLDERID_ProgramFiles).map(|d| d.join(APP))
        } else {
            std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Programs").join(APP))
        }
    })
}

/// `dir` is inside Program Files (an install for every user).
pub fn in_program_files(dir: &Path) -> bool {
    known_folder(&FOLDERID_ProgramFiles).is_some_and(|pf| dir.to_string_lossy().to_lowercase().starts_with(&format!("{}\\", pf.to_string_lossy().to_lowercase())))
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

/// The Start menu's Programs folder, every user's for `--all-users`
/// (`--shortcuts` for tests).
fn shortcut_dir(o: &Opts) -> Option<PathBuf> {
    o.shortcuts.clone().or_else(|| known_folder(if o.all_users { &FOLDERID_CommonPrograms } else { &FOLDERID_Programs }))
}

/// The desktop (`--desktop`; with only `--shortcuts`, a folder inside it, so
/// a test never touches the real desktop).
fn desktop_dir(o: &Opts) -> Option<PathBuf> {
    o.desktop.clone().or_else(|| o.shortcuts.as_ref().map(|s| s.join("Desktop"))).or_else(|| known_folder(if o.all_users { &FOLDERID_PublicDesktop } else { &FOLDERID_Desktop }))
}

// ── Registry (HKCU or HKLM, or HKCU\<--reg-root> for tests) ─────────────────

struct Reg<'a>(&'a Opts);

impl Reg<'_> {
    /// A test's root is always under the user: a test never writes HKLM.
    fn hive(&self) -> HKEY {
        if self.0.all_users && self.0.reg_root.is_none() {
            HKEY_LOCAL_MACHINE
        } else {
            HKEY_CURRENT_USER
        }
    }

    fn path(&self, key: &str) -> String {
        match &self.0.reg_root {
            Some(root) => format!(r"{root}\{key}"),
            None => key.to_string(),
        }
    }

    fn open(&self, key: &str) -> Result<HKEY, String> {
        let mut h = HKEY::default();
        // SAFETY: valid key path; the handle is closed by the caller.
        let r = unsafe { RegCreateKeyExW(self.hive(), &HSTRING::from(self.path(key)), None, PCWSTR::null(), REG_OPTION_NON_VOLATILE, KEY_WRITE, None, &mut h, None) };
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
            let _ = RegDeleteTreeW(self.hive(), &HSTRING::from(self.path(key)));
            let _ = windows::Win32::System::Registry::RegDeleteKeyW(self.hive(), &HSTRING::from(self.path(key)));
        }
    }

    fn remove_value(&self, key: &str, name: &str) {
        unsafe {
            let _ = RegDeleteKeyValueW(self.hive(), &HSTRING::from(self.path(key)), &HSTRING::from(name));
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
    reg.strings(&class, &[("", "Northstar Native HTML Document"), ("FriendlyTypeName", "Northstar Native HTML Document")])?;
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
    let un = if o.all_users { format!("{} --all-users", quoted(&un)) } else { quoted(&un) };
    let size_kb = folder_size(dir) / 1024;
    reg.strings(
        UNINSTALL_KEY,
        &[
            ("DisplayName", APP),
            ("DisplayVersion", env!("CARGO_PKG_VERSION")),
            ("Publisher", APP),
            ("InstallLocation", &dir.display().to_string()),
            ("DisplayIcon", &format!("{},0", dir.join(EXE).display())),
            ("UninstallString", &un),
            ("QuietUninstallString", &format!("{un} --silent")),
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

/// Let the engine's sandboxed AppContainer processes read the install
/// folder (as Chrome's installer does): `ALL APPLICATION PACKAGES` gets read
/// and execute, inherited. Without it one sandboxed utility cannot start
/// ("Sandbox cannot access executable"). A failure is logged, not fatal.
fn grant_app_containers(dir: &Path) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = Command::new("icacls")
        .arg(dir)
        .args(["/grant", "*S-1-15-2-1:(OI)(CI)(RX)", "/T", "/C", "/Q"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    match out {
        Ok(o) if o.status.success() => {}
        Ok(o) => eprintln!("setup: icacls: {}", String::from_utf8_lossy(&o.stderr).trim()),
        Err(e) => eprintln!("setup: icacls: {e}"),
    }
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
    grant_app_containers(&dir);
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
    remove_notification_id(o);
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
        remove_profile();
    }
    if !runs_from(&dir) {
        let _ = fs::remove_dir_all(&dir);
    }
    Ok(dir)
}

/// The user's browsing data.
fn remove_profile() {
    if let Some(profile) = std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("Northstar Native")) {
        if let Err(e) = fs::remove_dir_all(&profile) {
            eprintln!("setup: {}: {e}", profile.display());
        }
    }
}

/// The desktop shortcut on the user's own desktop (where the setup window
/// puts it for an install for every user, which it makes unelevated).
fn own_desktop(o: &Opts) -> Opts {
    Opts { all_users: false, ..o.clone() }
}

/// The app's id as the browser names it for its notifications (ns-app
/// features/notify/toast.rs `register`), always the user's own.
fn remove_notification_id(o: &Opts) {
    Reg(&own_desktop(o)).remove(&format!(r"Software\Classes\AppUserModelId\{APP_USER_MODEL_ID}"));
}

fn remove_own_desktop_shortcut(o: &Opts) {
    if let Some(lnk) = desktop_dir(&own_desktop(o)).map(|d| d.join(format!("{APP}.lnk"))).filter(|l| l.exists()) {
        if let Err(e) = fs::remove_file(&lnk) {
            eprintln!("setup: {}: {e}", lnk.display());
        }
    }
}

// ── Administrator rights (an install for every user) ────────────────────────

fn is_elevated() -> bool {
    use windows::Win32::{
        Foundation::CloseHandle,
        Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY},
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };
    // SAFETY: this process's own token, closed after one query.
    unsafe {
        let mut token = Default::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return false;
        }
        let mut e = TOKEN_ELEVATION::default();
        let mut len = 0;
        let ok = GetTokenInformation(token, TokenElevation, Some(&mut e as *mut _ as _), std::mem::size_of::<TOKEN_ELEVATION>() as u32, &mut len).is_ok();
        let _ = CloseHandle(token);
        ok && e.TokenIsElevated != 0
    }
}

/// `o` is a machine-wide install this process lacks the rights for (a test,
/// with its own registry root, never is).
fn needs_elevation(o: &Opts) -> bool {
    o.all_users && o.reg_root.is_none() && !is_elevated()
}

/// The silent, machine-wide command line for this program's elevated copy.
fn elevated_args(o: &Opts, uninstall: bool) -> String {
    let mut a = vec!["--silent".to_string(), "--all-users".into()];
    if uninstall {
        a.push("--uninstall".into());
    }
    if let Some(d) = &o.dir {
        a.extend(["--dir".into(), quoted(d)]);
    }
    if let Some(d) = &o.shortcuts {
        a.extend(["--shortcuts".into(), quoted(d)]);
    }
    a.join(" ")
}

/// Run this program again with administrator rights (Windows asks the
/// user) and wait for it: its exit code, or Err when the rights were not
/// given.
fn run_elevated(args: &str) -> Result<u32, String> {
    use windows::Win32::{
        Foundation::{CloseHandle, WAIT_OBJECT_0},
        System::Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE},
        UI::{
            Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW},
            WindowsAndMessaging::SW_HIDE,
        },
    };
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let file = HSTRING::from(me.as_os_str());
    let params = HSTRING::from(args);
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: windows::core::w!("runas"),
        lpFile: PCWSTR(file.as_ptr()),
        lpParameters: PCWSTR(params.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };
    // SAFETY: the strings outlive the call; the process handle is closed.
    unsafe {
        ShellExecuteExW(&mut info).map_err(|e| format!("Administrator rights were not given ({e})."))?;
        if info.hProcess.is_invalid() {
            return Err("The installer did not start.".into());
        }
        let waited = WaitForSingleObject(info.hProcess, INFINITE);
        let mut code = 1;
        let got = GetExitCodeProcess(info.hProcess, &mut code);
        let _ = CloseHandle(info.hProcess);
        if waited != WAIT_OBJECT_0 || got.is_err() {
            return Err("Lost track of the installer.".into());
        }
        Ok(code)
    }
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
    // Until the uninstaller can be deleted (this program and, after an
    // elevated uninstall, the window that started it have exited), for up
    // to two minutes.
    let un = quoted(&dir.join(UNINSTALLER));
    let script = format!("for /l %i in (1,1,120) do @(del /q {un} 2>nul & if not exist {un} (rmdir /s /q {} & exit) else ping 127.0.0.1 -n 2 > nul)", quoted(dir));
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
    if o.silent && needs_elevation(o) {
        return run_elevated(&elevated_args(o, false)).map(|c| c as i32).unwrap_or_else(|e| {
            eprintln!("setup: {e}");
            1
        });
    }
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
    let mut o = o.clone();
    let result = loop {
        let start = Page::new(format!("Install {APP}"), "Northstar is installed for your account only, in your user folder; no administrator rights are needed. Installed for all users, it goes into Program Files and Windows asks for an administrator's permission.")
            .check("Install for all users of this computer", o.all_users)
            .buttons(&["Install", "Cancel"]);
        let a = ui.ask(start);
        if a.button != Some(0) {
            ui.close();
            return 2;
        }
        o.all_users = a.checks.first() == Some(&true);
        if !needs_elevation(&o) {
            ui.show(Page::new(format!("Installing {APP}…"), "Unpacking the browser and its engine.").progress(Progress::Bar));
            // The bar moves in half-percent steps; every write would flood the window.
            let mut last = u64::MAX;
            break install(&o, &me, &mut |done, total| {
                let step = if total == 0 { 0 } else { done * 200 / total };
                if step != last {
                    last = step;
                    ui.progress(done, total);
                }
            });
        }
        // The elevated copy installs silently; the desktop shortcut below
        // is then made here, on the user's own desktop.
        ui.show(Page::new(format!("Installing {APP} for all users…"), "Unpacking the browser and its engine.").progress(Progress::Busy));
        match run_elevated(&elevated_args(&o, false)) {
            Ok(0) => {
                let dir = install_dir(&o).ok_or_else(|| "No folder to install into.".to_string());
                o = own_desktop(&o);
                break dir;
            }
            Ok(code) => break Err(format!("The installer stopped with code {code}.")),
            // Refused at the prompt: back to the choice.
            Err(e) => eprintln!("setup: {e}"),
        }
    };
    let o = &o;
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
    if o.silent && needs_elevation(o) {
        return run_elevated(&elevated_args(o, true)).map(|c| c as i32).unwrap_or_else(|e| {
            eprintln!("setup: {e}");
            1
        });
    }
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
    // For every user, an elevated copy removes it; the user's own browsing
    // data and desktop shortcut are removed here, as the user.
    let removed = if needs_elevation(o) {
        match run_elevated(&elevated_args(o, true)) {
            Ok(0) => {
                remove_own_desktop_shortcut(o);
                remove_notification_id(o);
                if delete_profile {
                    remove_profile();
                }
                install_dir(o).ok_or_else(|| "No install folder.".to_string())
            }
            Ok(code) => Err(format!("The uninstaller stopped with code {code}.")),
            Err(e) => Err(e),
        }
    } else {
        uninstall(o, delete_profile)
    };
    let (code, page, dir) = match removed {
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

    /// For every user, with the test flags: no elevation is asked for (a test
    /// root is under HKCU, the folders are temporary), and the uninstaller
    /// entry remembers the scope.
    #[test]
    fn installs_for_all_users_under_test_roots() {
        let base = std::env::temp_dir().join(format!("ns-setup-all-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        let root = format!(r"Software\NorthstarSetupTestAll-{}", std::process::id());
        let o = Opts { silent: true, all_users: true, dir: Some(base.join("Northstar")), reg_root: Some(root.clone()), shortcuts: Some(base.join("Start")), ..Default::default() };
        assert!(!needs_elevation(&o), "a test never asks for rights");
        assert_eq!(needs_elevation(&Opts { reg_root: None, ..o.clone() }), !is_elevated());
        let args = elevated_args(&o, true);
        assert!(args.starts_with("--silent --all-users --uninstall --dir \"") && args.ends_with("Start\""), "{args}");
        let mut z = std::io::Cursor::new(Vec::new());
        {
            use std::io::Write;
            let mut w = zip::ZipWriter::new(&mut z);
            w.start_file("northstar.exe", zip::write::SimpleFileOptions::default()).unwrap();
            w.write_all(b"exe").unwrap();
            w.finish().unwrap();
        }
        let setup = base.join("setup.exe");
        fs::write(&setup, payload::bundle(b"PROGRAM", &z.into_inner())).unwrap();
        let dir = install(&o, &setup, &mut |_, _| {}).unwrap();
        let acl = Command::new("icacls").arg(&dir).output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        assert!(acl.contains("APPLICATION PACKAGES"), "the sandbox may read the folder: {acl}");
        assert!(base.join("Start").join("Northstar Native.lnk").is_file());
        assert!(read_value(&root, UNINSTALL_KEY, "UninstallString").unwrap().ends_with("uninstall.exe\" --all-users"));
        assert!(read_value(&root, UNINSTALL_KEY, "QuietUninstallString").unwrap().ends_with("--all-users --silent"));
        // The browser names its id for notifications itself; that goes too.
        let id = format!(r"Software\Classes\AppUserModelId\{APP_USER_MODEL_ID}");
        Reg(&o).strings(&id, &[("DisplayName", APP)]).unwrap();
        uninstall(&o, false).unwrap();
        assert!(read_value(&root, &id, "DisplayName").is_none(), "the notification id goes");
        assert!(!dir.exists() && read_value(&root, UNINSTALL_KEY, "DisplayName").is_none());
        unsafe {
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(root.as_str()));
            let _ = windows::Win32::System::Registry::RegDeleteKeyW(HKEY_CURRENT_USER, &HSTRING::from(root.as_str()));
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn program_files_means_all_users() {
        let pf = known_folder(&FOLDERID_ProgramFiles).unwrap();
        assert!(in_program_files(&pf.join("Northstar")));
        assert!(!in_program_files(&std::env::temp_dir().join("Northstar")));
        assert!(!in_program_files(&PathBuf::from(format!("{}Extra", pf.display())).join("Northstar")));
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
        assert!(base.join("Start").join("Northstar Native.lnk").is_file());
        assert_eq!(shortcut_app_id(&base.join("Start").join("Northstar Native.lnk")), APP_USER_MODEL_ID);
        assert_eq!(read_value(&root, UNINSTALL_KEY, "DisplayName").as_deref(), Some(APP));
        assert_eq!(read_value(&root, &format!(r"{CLIENT}\Capabilities\URLAssociations"), "https").as_deref(), Some(PROG_ID));
        assert!(read_value(&root, &format!(r"Software\Classes\{PROG_ID}\shell\open\command"), "").unwrap().ends_with("\"%1\""));
        assert!(read_value(&root, r"Software\RegisteredApplications", APP).is_some());

        // Installing again replaces the files.
        install(&o, &setup, &mut |_, _| {}).unwrap();
        assert!(dir.join(EXE).is_file());
        // The desktop shortcut is the user's choice; a test keeps it in its folder.
        add_desktop_shortcut(&o, &dir).unwrap();
        assert!(base.join("Start").join("Desktop").join("Northstar Native.lnk").is_file());

        uninstall(&o, false).unwrap();
        assert!(!dir.exists() && !base.join("Start").join("Northstar Native.lnk").exists());
        assert!(!base.join("Start").join("Desktop").join("Northstar Native.lnk").exists(), "the desktop shortcut goes too");
        assert!(read_value(&root, UNINSTALL_KEY, "DisplayName").is_none());
        assert!(read_value(&root, r"Software\RegisteredApplications", APP).is_none());

        unsafe {
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(root.as_str()));
            let _ = windows::Win32::System::Registry::RegDeleteKeyW(HKEY_CURRENT_USER, &HSTRING::from(root.as_str()));
        }
        let _ = fs::remove_dir_all(&base);
    }
}
