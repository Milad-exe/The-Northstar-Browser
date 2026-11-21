//! Feature area: update — the browser updating itself (features/updates.js).
//!
//! Shortly after launch and every four hours (while "Update automatically" is
//! on), the latest GitHub release is read. A release carries the native build
//! as `Northstar-native-win-x64.zip` with its SHA-256 beside it
//! (`….zip.sha256`, both written by `package.ps1`); a release without them is
//! an Electron-only release and offers this build nothing. A newer native
//! build downloads in the background, is checked against its hash, and is
//! unpacked next to the app (`.update/<version>`). Settings › About then
//! offers Relaunch; if it is never pressed, the update goes in when the app
//! quits, so the next launch is new either way.
//!
//! Installing swaps files in place: Windows lets a running program's file be
//! renamed, so the current `northstar.exe` and `resources/` become `*.old`,
//! the new ones move in, and the next start deletes the leftovers. Any
//! failure part-way puts the old files back.
//!
//! Only a packaged build (its UI in `resources/` beside the exe) installs; a
//! source run reads the feed and points at the release page instead.
//! `NORTHSTAR_UPDATE_FEED` names a stand-in release JSON (the smoke run serves
//! one locally) and `NORTHSTAR_UPDATE_DIR` a stand-in install folder.

use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    app::{post, App, Proxy, Target},
    event::UserEvent,
    ipc::{Call, Reply},
};

pub const REPO: &str = "Milad-exe/The-Northstar-Browser";
pub const ASSET: &str = "Northstar-native-win-x64.zip";
const FIRST_CHECK: Duration = Duration::from_secs(15);
const CHECK_EVERY: Duration = Duration::from_secs(4 * 60 * 60);
const TIMEOUT: Duration = Duration::from_secs(8);
const STAGING: &str = ".update";

pub fn current() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

// ── Versions and the release feed ────────────────────────────────────────────

/// "v1.2.10" / "1.2.10-beta.1" → [1, 2, 10] (pre-release suffix ignored).
pub fn parse_version(v: &str) -> Option<[u64; 3]> {
    let start = v.find(|c: char| c.is_ascii_digit())?;
    let mut parts = v[start..].split(|c: char| !c.is_ascii_digit());
    let mut out = [0u64; 3];
    for slot in &mut out {
        *slot = parts.next()?.parse().ok()?;
    }
    Some(out)
}

/// `a` is newer than `b` (unparseable → no).
pub fn is_newer(a: &str, b: &str) -> bool {
    matches!((parse_version(a), parse_version(b)), (Some(x), Some(y)) if x > y)
}

/// What a release offers this build.
#[derive(Debug, PartialEq)]
pub struct Offer {
    pub version: String,
    pub page: String,
    pub notes: String,
    /// The package and its hash file, when the release carries the native build.
    pub package: Option<(String, String)>,
}

pub fn read_release(r: &Value) -> Option<Offer> {
    let tag = r["tag_name"].as_str().or_else(|| r["name"].as_str()).unwrap_or("");
    let version = tag.trim_start_matches(['v', 'V']).to_string();
    parse_version(&version)?;
    let url_of = |name: &str| {
        r["assets"].as_array().and_then(|a| a.iter().find(|x| x["name"] == name)).and_then(|x| x["browser_download_url"].as_str()).map(String::from)
    };
    let package = match (url_of(ASSET), url_of(&format!("{ASSET}.sha256"))) {
        (Some(z), Some(h)) => Some((z, h)),
        _ => None,
    };
    Some(Offer {
        version,
        page: r["html_url"].as_str().map(String::from).unwrap_or_else(|| format!("https://github.com/{REPO}/releases")),
        notes: r["body"].as_str().unwrap_or("").chars().take(2000).collect(),
        package,
    })
}

/// The hash out of a `.sha256` file (`<hex>` or `<hex>  <name>`).
pub fn parse_sha256(text: &str) -> Option<String> {
    let h = text.split_whitespace().next()?.to_ascii_lowercase();
    (h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit())).then_some(h)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ── Install location ─────────────────────────────────────────────────────────

/// Where the running app lives, if it can replace itself there.
pub fn install_dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("NORTHSTAR_UPDATE_DIR") {
        return Some(PathBuf::from(d));
    }
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    dir.join("resources").join("renderer").is_dir().then_some(dir)
}

fn can_install() -> bool {
    install_dir().is_some()
}

/// Unpack a package into `dest`. A single top folder in the archive is
/// stripped; entries that would escape `dest` are refused.
pub fn extract(zip_bytes: &[u8], dest: &Path) -> Result<(), String> {
    let mut z = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)).map_err(|e| e.to_string())?;
    let names: Vec<PathBuf> = (0..z.len())
        .map(|i| z.by_index(i).map_err(|e| e.to_string()).and_then(|f| f.enclosed_name().ok_or_else(|| format!("unsafe path {}", f.name()))))
        .collect::<Result<_, _>>()?;
    let first = |p: &PathBuf| p.components().next().map(|c| c.as_os_str().to_owned());
    let prefix = names.first().and_then(first).filter(|top| names.iter().all(|n| first(n).as_ref() == Some(top)) && !names.iter().any(|n| n.as_os_str() == top.as_os_str() && n.extension().is_some()));
    for (i, name) in names.iter().enumerate() {
        let rel = match &prefix {
            Some(p) => name.strip_prefix(p).map(Path::to_path_buf).unwrap_or_default(),
            None => name.clone(),
        };
        if rel.as_os_str().is_empty() {
            continue;
        }
        let mut f = z.by_index(i).map_err(|e| e.to_string())?;
        let out = dest.join(&rel);
        if f.is_dir() {
            fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut buf = Vec::with_capacity(f.size() as usize);
        f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        fs::write(&out, buf).map_err(|e| format!("write {}: {e}", out.display()))?;
    }
    if !dest.join("northstar.exe").is_file() {
        return Err("the package has no northstar.exe".into());
    }
    Ok(())
}

fn old_name(p: &Path) -> PathBuf {
    let mut s = p.as_os_str().to_owned();
    s.push(".old");
    PathBuf::from(s)
}

fn remove_any(p: &Path) -> std::io::Result<()> {
    if p.is_dir() {
        fs::remove_dir_all(p)
    } else {
        fs::remove_file(p)
    }
}

/// Swap the unpacked update in `staged` into `dir`. Everything replaced is
/// kept as `*.old` (the running exe cannot be deleted, only renamed) until
/// [`cleanup`] runs on the next start; a failure restores what was there.
pub fn apply(staged: &Path, dir: &Path) -> Result<(), String> {
    let entries: Vec<PathBuf> = fs::read_dir(staged).map_err(|e| e.to_string())?.flatten().map(|e| e.path()).collect();
    let mut done: Vec<(PathBuf, bool)> = Vec::new(); // (target, had an old one)
    let undo = |done: &[(PathBuf, bool)]| {
        for (target, had_old) in done.iter().rev() {
            let _ = remove_any(target);
            if *had_old {
                let _ = fs::rename(old_name(target), target);
            }
        }
    };
    for src in &entries {
        let Some(name) = src.file_name() else { continue };
        let target = dir.join(name);
        let old = old_name(&target);
        if old.exists() {
            if let Err(e) = remove_any(&old) {
                log::debug!("update: leftover {}: {e}", old.display());
            }
        }
        let had_old = target.exists();
        if had_old {
            if let Err(e) = fs::rename(&target, &old) {
                undo(&done);
                return Err(format!("move aside {}: {e}", target.display()));
            }
        }
        if let Err(e) = fs::rename(src, &target) {
            if had_old {
                let _ = fs::rename(&old, &target);
            }
            undo(&done);
            return Err(format!("move in {}: {e}", target.display()));
        }
        done.push((target, had_old));
    }
    Ok(())
}

/// Delete what an earlier install left behind (`*.old`, spent staging).
pub fn cleanup(dir: &Path) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().map(|x| x == "old").unwrap_or(false) {
            if let Err(err) = remove_any(&p) {
                log::debug!("update: cleanup {}: {err}", p.display());
            }
        }
    }
}

// ── Checking and downloading (background thread) ────────────────────────────

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(timeout)).build().into()
}

fn feed_url() -> String {
    std::env::var("NORTHSTAR_UPDATE_FEED").unwrap_or_else(|_| format!("https://api.github.com/repos/{REPO}/releases/latest"))
}

fn get_bytes(url: &str, timeout: Duration, mut progress: impl FnMut(u64, u64)) -> Result<Vec<u8>, String> {
    let mut res = agent(timeout)
        .get(url)
        .header("Accept", "application/vnd.github+json, application/octet-stream")
        .header("User-Agent", &format!("Northstar/{}", current()))
        .call()
        .map_err(|e| e.to_string())?;
    let total = res.body().content_length().unwrap_or(0);
    let mut reader = res.body_mut().with_config().limit(512 * 1024 * 1024).reader();
    let mut out = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        out.extend_from_slice(&chunk[..n]);
        progress(out.len() as u64, total);
    }
    Ok(out)
}

fn send(proxy: &Proxy, kind: &str, d: Value) {
    post(proxy, UserEvent::Feature("update", kind.into(), d));
}

fn run_check(proxy: Proxy, install: Option<PathBuf>) {
    let fail = |msg: &str| send(&proxy, "error", json!({"error": msg}));
    let release: Value = match get_bytes(&feed_url(), TIMEOUT, |_, _| {}).and_then(|b| serde_json::from_slice(&b).map_err(|e| e.to_string())) {
        Ok(v) => v,
        Err(e) => {
            log::warn!("update: check failed: {e}");
            return fail("Could not reach the update server. Check your connection and try again.");
        }
    };
    let Some(offer) = read_release(&release) else { return fail("Could not read the latest version.") };
    log::info!("update: running {}, latest {}{}", current(), offer.version, if offer.package.is_some() { "" } else { " (no native build)" });
    let Some((zip_url, sha_url)) = offer.package.clone().filter(|_| is_newer(&offer.version, current())) else {
        return send(&proxy, "current", json!({}));
    };
    let Some(dir) = install else {
        return send(&proxy, "available", json!({"latest": offer.version, "url": offer.page, "notes": offer.notes}));
    };
    send(&proxy, "downloading", json!({"latest": offer.version, "notes": offer.notes, "percent": 0}));
    let want = match get_bytes(&sha_url, TIMEOUT, |_, _| {}).map(|b| parse_sha256(&String::from_utf8_lossy(&b))) {
        Ok(Some(h)) => h,
        other => {
            log::warn!("update: hash file: {other:?}");
            return fail("The update could not be downloaded. Try again later.");
        }
    };
    let mut last = 0;
    let bytes = match get_bytes(&zip_url, Duration::from_secs(30 * 60), |got, total| {
        let pct = if total > 0 { got * 100 / total } else { 0 };
        if pct >= last + 5 {
            last = pct;
            send(&proxy, "progress", json!({"percent": pct}));
        }
    }) {
        Ok(b) => b,
        Err(e) => {
            log::warn!("update: download: {e}");
            return fail("The update could not be downloaded. Try again later.");
        }
    };
    let got = hex(&Sha256::digest(&bytes));
    if got != want {
        log::warn!("update: hash mismatch: expected {want}, got {got}");
        return fail("The downloaded update was damaged. Try again later.");
    }
    let staged = dir.join(STAGING).join(&offer.version);
    let _ = fs::remove_dir_all(&staged);
    if let Err(e) = fs::create_dir_all(&staged).map_err(|e| e.to_string()).and_then(|_| extract(&bytes, &staged)) {
        log::warn!("update: unpack: {e}");
        let _ = fs::remove_dir_all(&staged);
        return fail("The update could not be unpacked.");
    }
    send(&proxy, "ready", json!({"latest": offer.version, "notes": offer.notes, "staged": staged}));
}

// ── State, hooks ─────────────────────────────────────────────────────────────

#[derive(Default)]
pub struct State {
    /// The status the pages see (features/updates.js `state`).
    status: Value,
    staged: Option<PathBuf>,
    last_check: Option<Instant>,
    booted: Option<Instant>,
    cleaned: bool,
}

pub fn snapshot(app: &mut App) -> Value {
    let auto = app.state.get("autoUpdate").as_bool() != Some(false);
    let mut s = if app.ext.update.status.is_object() { app.ext.update.status.clone() } else { json!({"status": "idle"}) };
    s["current"] = json!(current());
    s["canInstall"] = json!(can_install());
    s["auto"] = json!(auto);
    s
}

fn set(app: &mut App, status: Value) {
    app.ext.update.status = status;
    let s = snapshot(app);
    for win in app.windows.values() {
        win.emit_all("update-state", &[s.clone()]);
    }
}

fn busy(app: &App) -> bool {
    matches!(app.ext.update.status["status"].as_str(), Some("checking" | "downloading" | "ready"))
}

pub fn check(app: &mut App) -> Value {
    if !busy(app) {
        app.ext.update.last_check = Some(Instant::now());
        set(app, json!({"status": "checking"}));
        let (proxy, dir) = (app.proxy.clone(), install_dir());
        std::thread::spawn(move || run_check(proxy, dir));
    }
    snapshot(app)
}

/// Relaunch into the downloaded update.
fn install(app: &mut App) -> bool {
    if app.ext.update.status["status"] != "ready" {
        return false;
    }
    let Some(dir) = install_dir() else { return false };
    // Taken now, so the quit hooks below do not install it a second time.
    let Some(staged) = app.ext.update.staged.take() else { return false };
    log::info!("update: relaunching to install {}", app.ext.update.status["latest"]);
    // Every tab comes back after the relaunch, whatever the startup setting.
    app.state.set("restoreAfterUpdate", json!(true));
    crate::features::on_quit(app);
    app.state.flush();
    if let Err(e) = apply(&staged, &dir) {
        log::error!("update: install failed: {e}");
        set(app, json!({"status": "error", "error": "The update could not be installed."}));
        return false;
    }
    let _ = fs::remove_dir_all(dir.join(STAGING));
    match std::process::Command::new(dir.join("northstar.exe")).spawn() {
        Ok(_) => std::process::exit(0),
        Err(e) => log::error!("update: relaunch: {e}"),
    }
    true
}

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    Some(match call.channel.as_str() {
        "app:update-state" => Ok(snapshot(app)),
        "app:check-update" => Ok(check(app)),
        "app:install-update" => Ok(json!(install(app))),
        _ => return None,
    })
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    let UserEvent::Feature("update", kind, d) = ev else { return };
    match kind.as_str() {
        "current" => set(app, json!({"status": "current", "checkedAt": crate::features::session::now_ms()})),
        "available" => set(app, json!({"status": "available", "latest": d["latest"], "url": d["url"], "notes": d["notes"]})),
        "downloading" => set(app, json!({"status": "downloading", "latest": d["latest"], "notes": d["notes"], "percent": 0})),
        "progress" => {
            let mut s = app.ext.update.status.clone();
            s["percent"] = d["percent"].clone();
            set(app, s);
        }
        "ready" => {
            app.ext.update.staged = d["staged"].as_str().map(PathBuf::from);
            log::info!("update: downloaded {}; installs on relaunch or quit", d["latest"]);
            set(app, json!({"status": "ready", "latest": d["latest"], "notes": d["notes"]}));
        }
        "error" => set(app, json!({"status": "error", "error": d["error"]})),
        other => log::debug!("update: unknown event {other}"),
    }
}

/// Background checks while "Update automatically" is on; first start-up
/// cleans up after an earlier install.
pub fn on_tick(app: &mut App, _target: &Target) {
    if !app.ext.update.cleaned {
        app.ext.update.cleaned = true;
        app.ext.update.booted = Some(Instant::now());
        if let Some(dir) = install_dir() {
            cleanup(&dir);
        }
    }
    if app.smoke || app.state.get("autoUpdate").as_bool() == Some(false) || busy(app) {
        return;
    }
    let due = match app.ext.update.last_check {
        None => app.ext.update.booted.map(|b| b.elapsed() >= FIRST_CHECK).unwrap_or(false),
        Some(t) => t.elapsed() >= CHECK_EVERY,
    };
    if due {
        check(app);
    }
}

/// Never pressed Relaunch: the update goes in on quit, so the next launch is new.
pub fn on_quit(app: &mut App) {
    let (Some(staged), Some(dir)) = (app.ext.update.staged.take(), install_dir()) else { return };
    match apply(&staged, &dir) {
        Ok(()) => {
            let _ = fs::remove_dir_all(dir.join(STAGING));
            log::info!("update: installed on quit");
        }
        Err(e) => log::error!("update: install on quit failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ns-update-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    pub fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut out);
            for (name, data) in files {
                z.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut z, data).unwrap();
            }
            z.finish().unwrap();
        }
        out.into_inner()
    }

    #[test]
    fn versions() {
        assert_eq!(parse_version("v1.2.10"), Some([1, 2, 10]));
        assert_eq!(parse_version("1.3.0-beta.1"), Some([1, 3, 0]));
        assert_eq!(parse_version("nightly"), None);
        assert!(is_newer("1.2.10", "1.2.9"));
        assert!(!is_newer("1.2.2", "1.2.2"));
        assert!(!is_newer("junk", "1.0.0"));
    }

    #[test]
    fn releases_without_the_native_build_offer_no_package() {
        let r = json!({"tag_name": "v1.3.0", "html_url": "https://example.com/r", "body": "notes", "assets": [
            {"name": "Northstar-Setup-1.3.0.exe", "browser_download_url": "https://example.com/setup.exe"}
        ]});
        let o = read_release(&r).unwrap();
        assert_eq!((o.version.as_str(), o.package), ("1.3.0", None));
        let r = json!({"tag_name": "v1.3.0", "assets": [
            {"name": ASSET, "browser_download_url": "https://example.com/n.zip"},
            {"name": format!("{ASSET}.sha256"), "browser_download_url": "https://example.com/n.zip.sha256"}
        ]});
        assert_eq!(read_release(&r).unwrap().package, Some(("https://example.com/n.zip".into(), "https://example.com/n.zip.sha256".into())));
        assert!(read_release(&json!({"tag_name": "latest"})).is_none());
    }

    #[test]
    fn hash_files() {
        let h = "a".repeat(64);
        assert_eq!(parse_sha256(&format!("{h}  {ASSET}\n")), Some(h.clone()));
        assert_eq!(parse_sha256(&h.to_uppercase()), Some(h));
        assert_eq!(parse_sha256("nope"), None);
    }

    #[test]
    fn extract_strips_a_top_folder_and_refuses_escapes() {
        let d = tmp("extract");
        let z = zip_of(&[("Northstar/northstar.exe", b"new"), ("Northstar/resources/renderer/a.txt", b"ui")]);
        extract(&z, &d.join("a")).unwrap();
        assert_eq!(fs::read(d.join("a").join("northstar.exe")).unwrap(), b"new");
        assert!(d.join("a").join("resources").join("renderer").join("a.txt").is_file());
        let bad = zip_of(&[("../evil.exe", b"x"), ("northstar.exe", b"x")]);
        assert!(extract(&bad, &d.join("b")).is_err());
        let empty = zip_of(&[("readme.txt", b"x")]);
        assert!(extract(&empty, &d.join("c")).is_err(), "a package must carry the exe");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn apply_swaps_in_and_cleanup_removes_the_old() {
        let d = tmp("apply");
        let (dir, staged) = (d.join("app"), d.join("staged"));
        fs::create_dir_all(dir.join("resources")).unwrap();
        fs::write(dir.join("northstar.exe"), b"old").unwrap();
        fs::write(dir.join("resources").join("ui.txt"), b"old ui").unwrap();
        fs::create_dir_all(staged.join("resources")).unwrap();
        fs::write(staged.join("northstar.exe"), b"new").unwrap();
        fs::write(staged.join("resources").join("ui.txt"), b"new ui").unwrap();
        apply(&staged, &dir).unwrap();
        assert_eq!(fs::read(dir.join("northstar.exe")).unwrap(), b"new");
        assert_eq!(fs::read(dir.join("resources").join("ui.txt")).unwrap(), b"new ui");
        assert!(dir.join("northstar.exe.old").exists() && dir.join("resources.old").exists());
        cleanup(&dir);
        assert!(!dir.join("northstar.exe.old").exists() && !dir.join("resources.old").exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_failed_apply_restores_the_old_files() {
        let d = tmp("rollback");
        let (dir, staged) = (d.join("app"), d.join("staged"));
        fs::create_dir_all(dir.join("resources")).unwrap();
        fs::write(dir.join("northstar.exe"), b"old").unwrap();
        fs::write(dir.join("resources").join("ui.txt"), b"old ui").unwrap();
        // A leftover resources.old with a file held open can be neither
        // cleared nor replaced, so moving resources aside fails.
        fs::create_dir_all(dir.join("resources.old")).unwrap();
        let _held = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new().write(true).create(true).share_mode(0).open(dir.join("resources.old").join("held.txt")).unwrap()
        };
        fs::create_dir_all(staged.join("resources")).unwrap();
        fs::write(staged.join("northstar.exe"), b"new").unwrap();
        fs::write(staged.join("resources").join("ui.txt"), b"new ui").unwrap();
        assert!(apply(&staged, &dir).is_err());
        assert_eq!(fs::read(dir.join("northstar.exe")).unwrap(), b"old", "the exe is put back");
        assert_eq!(fs::read(dir.join("resources").join("ui.txt")).unwrap(), b"old ui");
        drop(_held);
        let _ = fs::remove_dir_all(&d);
    }
}
