//! The engine side of the panels area: downloads, permission requests, the
//! page context menu, find in page, previews, cookies and the clipboard.
//!
//! The engine reports each request as an event (view.rs turns it into a
//! `UserEvent::Feature("panels", …)`); the functions here answer them. The
//! state a later decision needs waits in thread-locals keyed by id, touched
//! only on the UI thread.

use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

use serde_json::{json, Value};

use super::util;
use crate::{
    app::{post, Proxy},
    event::UserEvent,
    view::WebView,
};

fn send(p: &Proxy, kind: &str, data: Value) {
    post(p, UserEvent::Feature("panels", kind.to_string(), data));
}

thread_local! {
    /// Tabs whose next download is a "Save … as…": it asks where to save.
    static PROMPT: RefCell<HashSet<(u32, u32)>> = RefCell::new(HashSet::new());
    /// Downloads held while their Save dialog is open: id → (w, i, url, total).
    static SAVE_AS: RefCell<HashMap<u64, (u32, u32, String, i64)>> = RefCell::new(HashMap::new());
    /// The term each view is finding, for next / previous.
    static FINDING: RefCell<HashMap<u64, String>> = RefCell::new(HashMap::new());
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

// ── Tab hooks ────────────────────────────────────────────────────────────────

/// Every view reports its requests through the engine; nothing to attach.
pub fn attach_tab(_view: &WebView, _w: u32, _i: u32, _proxy: Proxy) {}

// ── Downloads ────────────────────────────────────────────────────────────────

/// The next download from tab (w, i) asks where to save (Save link/image/page as…).
pub fn prompt_next(w: u32, i: u32) {
    PROMPT.with(|s| s.borrow_mut().insert((w, i)));
}

/// The engine has a download (`engine-download`): ask where, or start it in
/// the Downloads folder under a name not taken yet.
pub fn engine_download(d: &Value, p: &Proxy) {
    let id = d["id"].as_u64().unwrap_or(0);
    let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
    let url = d["url"].as_str().unwrap_or("").to_string();
    let total = d["total"].as_i64().unwrap_or(0);
    let name = d["name"].as_str().filter(|n| !n.is_empty()).unwrap_or("download").to_string();
    let dir = downloads_dir();
    if PROMPT.with(|s| s.borrow_mut().remove(&(w, i))) {
        SAVE_AS.with(|m| m.borrow_mut().insert(id, (w, i, url, total)));
        send(p, "save-as", json!({"key": id, "w": w, "dir": dir, "name": name}));
        return;
    }
    let path = util::unique_path(&dir, &name, |p| p.exists());
    begin(id, w, i, url, total, path, p);
}

fn begin(id: u64, w: u32, i: u32, url: String, total: i64, path: PathBuf, p: &Proxy) {
    ns_engine::download_continue(id as u32, Some(&path));
    send(p, "dl-start", json!({"id": id, "w": w, "i": i, "url": url, "path": path.to_string_lossy(), "total": total}));
}

/// The Save dialog answered: start the held download there, or cancel it.
pub fn save_as_answer(key: u64, chosen: Option<PathBuf>, p: &Proxy) {
    let Some((w, i, url, total)) = SAVE_AS.with(|m| m.borrow_mut().remove(&key)) else { return };
    match chosen {
        Some(path) => begin(key, w, i, url, total, path, p),
        None => ns_engine::download_continue(key as u32, None),
    }
}

/// cancel | pause | resume a live download. False when it is gone.
pub fn download_op(id: u64, action: &str) -> bool {
    ns_engine::download_op(id as u32, action)
}

pub fn download_forget(_id: u64) {}

// ── Permissions ──────────────────────────────────────────────────────────────

/// Answer a held permission request. False when it was already answered.
pub fn permission_finish(id: u64, allow: bool) -> bool {
    ns_engine::permission_answer(id, allow)
}

// ── Context menu ─────────────────────────────────────────────────────────────

/// Close a held menu request, running engine command `cmd` if given.
pub fn menu_finish(id: u64, cmd: Option<i32>) {
    ns_engine::context_command(id, cmd);
}

// ── Find in page ─────────────────────────────────────────────────────────────

/// The engine's find is always there.
pub fn find_native(_view: &WebView) -> bool {
    true
}

pub fn find_start(view: &WebView, term: &str) -> bool {
    FINDING.with(|f| f.borrow_mut().insert(view.id().0, term.to_string()));
    view.find(term, true, false);
    true
}

/// next | previous | stop.
pub fn find_step(view: &WebView, what: &str) {
    match what {
        "next" | "previous" => {
            let term = FINDING.with(|f| f.borrow().get(&view.id().0).cloned());
            if let Some(t) = term {
                view.find(&t, what == "next", true);
            }
        }
        _ => {
            FINDING.with(|f| f.borrow_mut().remove(&view.id().0));
            view.stop_finding();
        }
    }
}

// ── Previews, cookies, site data ─────────────────────────────────────────────

/// Capture a tab's page as a JPEG data URL → `thumb` {w,i,url,data}.
pub fn capture(view: &WebView, proxy: Proxy, w: u32, i: u32, url: String) {
    view.cdp("Page.captureScreenshot", json!({"format": "jpeg", "quality": 70}), move |r| {
        if let Some(b64) = r.as_ref().and_then(|v| v["data"].as_str()).filter(|s| s.len() > 64) {
            send(&proxy, "thumb", json!({"w": w, "i": i, "url": url, "data": format!("data:image/jpeg;base64,{b64}")}));
        }
    });
}

/// Count the cookies belonging to `site` (eTLD+1) → `site-cookies` {w,count}.
pub fn cookie_count(view: &WebView, site: String, proxy: Proxy, w: u32) {
    view.cdp("Network.getAllCookies", json!({}), move |r| {
        let count = r
            .as_ref()
            .and_then(|v| v["cookies"].as_array())
            .map(|a| {
                a.iter()
                    .filter(|c| {
                        let d = c["domain"].as_str().unwrap_or("").trim_start_matches('.');
                        d == site || d.ends_with(&format!(".{site}"))
                    })
                    .count()
            })
            .unwrap_or(0);
        send(&proxy, "site-cookies", json!({"w": w, "count": count}));
    });
}

/// Clear cookies and storage for one origin (Storage.clearDataForOrigin).
pub fn clear_site_data(view: &WebView, origin: &str) -> bool {
    view.cdp("Storage.clearDataForOrigin", json!({"origin": origin, "storageTypes": "all"}), |r| {
        if r.is_none() {
            log::warn!("panels: clear site data failed");
        }
    });
    true
}

// ── OS helpers ───────────────────────────────────────────────────────────────

pub fn clipboard_write(text: &str) -> bool {
    crate::platform::clipboard::write_text(text)
}

/// Open a file or folder with its default handler.
pub fn open_path(path: &Path) -> bool {
    crate::platform::shell::open_path(path)
}

pub fn show_in_folder(path: &Path) {
    crate::platform::shell::show_in_folder(path)
}
