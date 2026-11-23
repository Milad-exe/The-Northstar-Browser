//! Makes northstar.exe: CEF's bootstrap executable (it starts Chromium's
//! sandbox, then loads northstar.dll — this crate — and calls its
//! `RunWinMain` / `RunConsoleMain`), copied next to the DLL and given the
//! app's icon and version information, which Explorer, Task Manager, the
//! installer's shortcuts and Windows' default-apps list show. Debug builds
//! take the console bootstrap, so the smoke run's output reaches the terminal.
//!
//! The copy is made when this script runs (CEF, the icon or the profile
//! changed); deleting northstar.exe alone does not bring it back — touch
//! build.rs.

use std::path::{Path, PathBuf};

#[allow(dead_code)]
mod winres {
    include!("../ns-setup/winres.rs");
}

fn main() {
    println!("cargo:rerun-if-changed=../ns-setup/winres.rs");
    println!("cargo:rerun-if-env-changed=CEF_PATH");
    let icon = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../icons/icon.ico");
    println!("cargo:rerun-if-changed={}", icon.display());
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") || std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }
    let console = std::env::var("PROFILE").as_deref() != Ok("release");
    let bootstrap = cef_dist().join(if console { "bootstrapc.exe" } else { "bootstrap.exe" });
    println!("cargo:rerun-if-changed={}", bootstrap.display());
    // OUT_DIR is target/<profile>/build/ns-app-<hash>/out, or
    // …/build/ns-app/<hash>/out in cargo's newer layout.
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let profile_dir = out_dir.ancestors().find(|p| p.file_name().is_some_and(|n| n == "build")).and_then(Path::parent).expect("target directory");
    let exe = profile_dir.join("northstar.exe");
    std::fs::copy(&bootstrap, &exe).unwrap_or_else(|e| panic!("copy {} to {}: {e}", bootstrap.display(), exe.display()));
    let ico = std::fs::read(&icon).expect("icons/icon.ico");
    let version = std::env::var("CARGO_PKG_VERSION").unwrap();
    rebrand(&exe, &ico, &version).unwrap_or_else(|e| panic!("rebrand {}: {e}", exe.display()));
}

/// The CEF distribution cef-dll-sys builds against (cef-env.ps1 sets CEF_PATH).
fn cef_dist() -> PathBuf {
    let root = std::env::var_os("CEF_PATH").map(PathBuf::from).expect("CEF_PATH is not set: northstar.exe is CEF's bootstrap executable (run through cef-env.ps1)");
    if root.join("bootstrap.exe").is_file() {
        return root;
    }
    std::fs::read_dir(&root)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path().join("cef_windows_x86_64"))
        .find(|d| d.join("bootstrap.exe").is_file())
        .unwrap_or_else(|| panic!("no CEF distribution with bootstrap.exe under {}", root.display()))
}

// ── Resources of the copied executable ───────────────────────────────────────

const RT_ICON: usize = 3;
const RT_GROUP_ICON: usize = 14;
const RT_VERSION: usize = 16;
const LANG_EN_US: u16 = 0x0409;

type Handle = *mut std::ffi::c_void;
type EnumNames = unsafe extern "system" fn(Handle, *const u16, *const u16, isize) -> i32;
type EnumLangs = unsafe extern "system" fn(Handle, *const u16, *const u16, u16, isize) -> i32;

#[link(name = "kernel32")]
extern "system" {
    fn LoadLibraryExW(name: *const u16, file: Handle, flags: u32) -> Handle;
    fn FreeLibrary(module: Handle) -> i32;
    fn EnumResourceNamesW(module: Handle, kind: *const u16, f: EnumNames, param: isize) -> i32;
    fn EnumResourceLanguagesW(module: Handle, kind: *const u16, name: *const u16, f: EnumLangs, param: isize) -> i32;
    fn BeginUpdateResourceW(file: *const u16, delete_existing: i32) -> Handle;
    fn UpdateResourceW(update: Handle, kind: *const u16, name: *const u16, lang: u16, data: *const u8, size: u32) -> i32;
    fn EndUpdateResourceW(update: Handle, discard: i32) -> i32;
}

/// A resource name: a number, or a string (UTF-16 with its nul).
#[derive(Clone)]
enum Name {
    Id(usize),
    Str(Vec<u16>),
}

impl Name {
    fn ptr(&self) -> *const u16 {
        match self {
            Name::Id(n) => *n as *const u16,
            Name::Str(s) => s.as_ptr(),
        }
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

/// Every (name, language) of resource type `kind` in `module`.
fn existing(module: Handle, kind: usize) -> Vec<(Name, u16)> {
    unsafe extern "system" fn on_lang(_: Handle, _: *const u16, _: *const u16, lang: u16, param: isize) -> i32 {
        (*(param as *mut Vec<u16>)).push(lang);
        1
    }
    unsafe extern "system" fn on_name(_: Handle, _: *const u16, name: *const u16, param: isize) -> i32 {
        let name = if (name as usize) >> 16 == 0 {
            Name::Id(name as usize)
        } else {
            let len = (0..).take_while(|&i| *name.add(i) != 0).count();
            Name::Str(std::slice::from_raw_parts(name, len + 1).to_vec())
        };
        (*(param as *mut Vec<Name>)).push(name);
        1
    }
    let mut names: Vec<Name> = Vec::new();
    unsafe { EnumResourceNamesW(module, kind as *const u16, on_name, &mut names as *mut _ as isize) };
    let mut out = Vec::new();
    for name in names {
        let mut langs: Vec<u16> = Vec::new();
        unsafe { EnumResourceLanguagesW(module, kind as *const u16, name.ptr(), on_lang, &mut langs as *mut _ as isize) };
        out.extend(langs.into_iter().map(|l| (name.clone(), l)));
    }
    out
}

/// Replaces the bootstrap's icons and version information with the app's.
fn rebrand(exe: &Path, ico: &[u8], version: &str) -> std::io::Result<()> {
    let path = wide(&exe.to_string_lossy());
    // LOAD_LIBRARY_AS_DATAFILE | LOAD_LIBRARY_AS_IMAGE_RESOURCE
    let module = unsafe { LoadLibraryExW(path.as_ptr(), std::ptr::null_mut(), 0x2 | 0x20) };
    if module.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    let old: Vec<(usize, Name, u16)> = [RT_ICON, RT_GROUP_ICON, RT_VERSION].into_iter().flat_map(|k| existing(module, k).into_iter().map(move |(n, l)| (k, n, l))).collect();
    unsafe { FreeLibrary(module) };

    let (images, group) = winres::icon_resources(ico)?;
    let info = version_info(version);
    let update = unsafe { BeginUpdateResourceW(path.as_ptr(), 0) };
    if update.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    let put = |kind: usize, name: *const u16, lang: u16, data: &[u8]| -> std::io::Result<()> {
        let ptr = if data.is_empty() { std::ptr::null() } else { data.as_ptr() };
        match unsafe { UpdateResourceW(update, kind as *const u16, name, lang, ptr, data.len() as u32) } {
            0 => Err(std::io::Error::last_os_error()),
            _ => Ok(()),
        }
    };
    let result = (|| {
        for (kind, name, lang) in &old {
            put(*kind, name.ptr(), *lang, &[])?;
        }
        for (id, image) in &images {
            put(RT_ICON, *id as usize as *const u16, LANG_EN_US, image)?;
        }
        put(RT_GROUP_ICON, 1 as *const u16, LANG_EN_US, &group)?;
        put(RT_VERSION, 1 as *const u16, LANG_EN_US, &info)
    })();
    let ended = unsafe { EndUpdateResourceW(update, result.is_err() as i32) };
    result?;
    if ended == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// One node of a version resource: header, key, value, children, each
/// 32-bit aligned.
fn node(key: &str, value: &[u8], value_len: u16, text: bool, children: &[Vec<u8>]) -> Vec<u8> {
    let pad = |v: &mut Vec<u8>| {
        while v.len() % 4 != 0 {
            v.push(0);
        }
    };
    let mut v = vec![0, 0];
    v.extend_from_slice(&value_len.to_le_bytes());
    v.extend_from_slice(&(text as u16).to_le_bytes());
    for c in key.encode_utf16().chain(Some(0)) {
        v.extend_from_slice(&c.to_le_bytes());
    }
    pad(&mut v);
    v.extend_from_slice(value);
    for c in children {
        pad(&mut v);
        v.extend_from_slice(c);
    }
    let len = v.len() as u16;
    v[0..2].copy_from_slice(&len.to_le_bytes());
    v
}

fn string(key: &str, value: &str) -> Vec<u8> {
    let w: Vec<u8> = value.encode_utf16().chain(Some(0)).flat_map(u16::to_le_bytes).collect();
    node(key, &w, (w.len() / 2) as u16, true, &[])
}

/// `VS_VERSIONINFO` naming the app (Task Manager shows FileDescription).
fn version_info(version: &str) -> Vec<u8> {
    let n: Vec<u32> = version.split('.').map(|p| p.parse().unwrap_or(0)).chain(std::iter::repeat(0)).take(4).collect();
    let (ms, ls) = ((n[0] << 16) | n[1], (n[2] << 16) | n[3]);
    let mut fixed = Vec::new();
    // signature, struct version, file and product version, flags mask,
    // flags, OS (VOS_NT_WINDOWS32), type (VFT_APP), subtype, date
    for v in [0xFEEF04BDu32, 0x0001_0000, ms, ls, ms, ls, 0x3F, 0, 0x0004_0004, 1, 0, 0, 0] {
        fixed.extend_from_slice(&v.to_le_bytes());
    }
    let table = node(
        "040904B0",
        &[],
        0,
        true,
        &[
            string("CompanyName", "Northstar"),
            string("FileDescription", "Northstar"),
            string("FileVersion", version),
            string("InternalName", "northstar"),
            string("OriginalFilename", "northstar.exe"),
            string("ProductName", "Northstar"),
            string("ProductVersion", version),
        ],
    );
    let strings = node("StringFileInfo", &[], 0, true, &[table]);
    let translation = node("Translation", &[0x09, 0x04, 0xB0, 0x04], 4, false, &[]);
    let vars = node("VarFileInfo", &[], 0, true, &[translation]);
    node("VS_VERSION_INFO", &fixed, fixed.len() as u16, false, &[strings, vars])
}
