//! Web notifications as Northstar's own: a page's `Notification` (and a
//! service worker registration's `showNotification`) is replaced in every
//! frame (bridge.rs `NOTIFY`) by a shim that hands the notification here, so
//! the engine never draws its own card. The site's decision is checked again
//! here (never the page's word), and the notification is shown as a Windows
//! toast under the app's name and icon (notify/toast.rs), with the site's host
//! as its attribution and the page's icon (or the tab's favicon) as its image.
//! Clicking it brings up the window and the tab and fires `click` in the page;
//! dismissing it, its timing out and `close()` fire `close`.
//!
//! The smoke run never shows a toast or writes the registry: toasts go to a
//! sink (`State::sink`) and clicks/dismissals are simulated through it.
//!
//! Not covered: a notification from a worker (dedicated, shared or service
//! worker: the page's scripts do not run there), and a click on a
//! `showNotification` one reaching the service worker's `notificationclick`
//! (the tab is brought up instead).

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    app::{post, App, Target},
    event::UserEvent,
    ipc::{emit_script, Call, Reply, ViewKey},
};

#[cfg(windows)]
mod toast;

/// Page → shell: show one; close one; a new document (the last one's go).
const SHOW: &str = "__ns:notify";
const CLOSE: &str = "__ns:notify-close";
const RESET: &str = "__ns:notify-reset";
/// Shell → page: (id, "show" | "click" | "close" | "error").
const BACK: &str = "__ns:notification";

/// Largest image a toast takes from a page (the system's own limit is higher).
const IMAGE_CAP: usize = 1 << 20;

/// What a toast shows.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Toast {
    pub title: String,
    pub body: String,
    /// The site's host, as the toast's attribution line.
    pub site: String,
    pub image: Option<PathBuf>,
    /// The system's tag for it: one site tag maps to one toast, so a newer
    /// notification with the same tag replaces it on screen.
    pub tag: String,
    pub silent: bool,
    /// `requireInteraction`: stays up longer.
    pub long: bool,
}

struct Note {
    key: u64,
    view: ns_engine::ViewId,
    /// The page's own id for it.
    page: String,
    origin: String,
    site_tag: String,
    persistent: bool,
    toast: Toast,
    #[cfg(windows)]
    shown: Option<toast::Shown>,
}

#[derive(Default)]
pub struct State {
    notes: Vec<Note>,
    next: u64,
    registered: bool,
    /// The smoke run's stand-in for the system's toasts: (key, toast, on screen).
    pub sink: Vec<(u64, Toast, bool)>,
}

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    match call.channel.as_str() {
        SHOW => show(app, call),
        CLOSE => close(app, call),
        RESET => reset(app, call),
        _ => return None,
    }
    Some(Ok(Value::Null))
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    let UserEvent::Feature("notify", kind, d) = ev else { return };
    let key = d["key"].as_u64().unwrap_or(0);
    match kind.as_str() {
        "ready" => ready(app, key, d["image"].as_str().map(PathBuf::from)),
        "activated" => activated(app, key),
        "dismissed" => dismissed(app, key, d["reason"].as_str().unwrap_or("user")),
        "failed" => {
            if let Some(n) = take(app, key) {
                emit(app, n.view, &n.page, "error");
            }
        }
        _ => {}
    }
}

/// Roughly once a second: a closed tab's notifications go with it.
pub fn on_tick(app: &mut App, _target: &Target) {
    if app.ext.notify.notes.is_empty() {
        return;
    }
    let gone: Vec<u64> = app.ext.notify.notes.iter().filter(|n| tab_of(app, n.view).is_none()).map(|n| n.key).collect();
    for key in gone {
        if let Some(n) = take(app, key) {
            hide(app, &n);
        }
    }
}

/// The smoke run: what the sink holds.
pub fn sink(app: &App) -> &[(u64, Toast, bool)] {
    &app.ext.notify.sink
}

/// The smoke run: the user clicks (`"activated"`) or dismisses
/// (`"dismissed"`) toast `key`, as the system would report it.
pub fn simulate(app: &App, key: u64, kind: &str) {
    post(&app.proxy, UserEvent::Feature("notify", kind.to_string(), json!({"key": key, "reason": "user"})));
}

/// The tab showing view `view`.
fn tab_of(app: &App, view: ns_engine::ViewId) -> Option<(u32, u32)> {
    app.windows.iter().find_map(|(w, win)| win.tabs.iter().find(|(_, t)| t.view.as_ref().is_some_and(|v| v.id() == view)).map(|(i, _)| (*w, *i)))
}

/// Tell the page showing `view` what became of its notification `page`.
fn emit(app: &App, view: ns_engine::ViewId, page: &str, what: &str) {
    let Some((w, i)) = tab_of(app, view) else { return };
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) {
        if let Err(e) = v.evaluate_script(&emit_script(BACK, &[json!(page), json!(what)])) {
            log::warn!("notify: {e}");
        }
    }
}

fn take(app: &mut App, key: u64) -> Option<Note> {
    let notes = &mut app.ext.notify.notes;
    let at = notes.iter().position(|n| n.key == key)?;
    Some(notes.remove(at))
}

/// Take `n`'s toast off the screen (the caller has already let go of it).
fn hide(app: &mut App, n: &Note) {
    if let Some(s) = app.ext.notify.sink.iter_mut().find(|s| s.0 == n.key) {
        s.2 = false;
    }
    #[cfg(windows)]
    if let Some(s) = &n.shown {
        toast::hide(s);
    }
}

fn clip(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

fn hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)[..8].iter().map(|b| format!("{b:02x}")).collect()
}

/// The host a toast names as its sender.
fn site_of(url: &str) -> String {
    url::Url::parse(url).ok().and_then(|u| u.host_str().map(|h| h.trim_start_matches("www.").to_string())).unwrap_or_else(|| "this page".into())
}

fn show(app: &mut App, call: &Call) {
    let d = call.arg(0);
    let page = clip(d["id"].as_str().unwrap_or(""), 80);
    let ViewKey::Tab(w, i) = call.from else {
        log::debug!("notify: refused from {:?}", call.from);
        return;
    };
    let Some(win) = app.windows.get(&w) else { return };
    let Some(tab) = win.tabs.get(&i) else { return };
    let Some(view) = tab.view.as_ref() else { return };
    let (vid, url) = (view.id(), view.url().unwrap_or_default());
    let private = win.private || tab.private;
    let favicon = tab.favicon.clone().filter(|f| f.starts_with("data:image/"));
    let origin = ns_store::site_permissions::origin_of(&url).filter(|o| o != "null");
    let allowed = origin.as_deref().is_some_and(|o| crate::features::panels::site_allows(app, w, i, o, "notifications", private));
    let Some(origin) = origin.filter(|_| allowed) else {
        log::info!("notify: not allowed for {url}");
        emit(app, vid, &page, "error");
        return;
    };
    let site_tag = clip(d["tag"].as_str().unwrap_or(""), 256);
    let st = &mut app.ext.notify;
    st.next += 1;
    let key = st.next;
    let tag = if site_tag.is_empty() { format!("n{:x}-{key}", std::process::id()) } else { format!("t{}", hex(format!("{origin}\n{site_tag}").as_bytes())) };
    let toast = Toast {
        title: clip(d["title"].as_str().unwrap_or(""), 128),
        body: clip(d["body"].as_str().unwrap_or(""), 512),
        site: site_of(&url),
        image: None,
        tag,
        silent: d["silent"].as_bool().unwrap_or(false),
        long: d["requireInteraction"].as_bool().unwrap_or(false),
    };
    let persistent = d["persistent"].as_bool().unwrap_or(false);
    st.notes.push(Note {
        key,
        view: vid,
        page,
        origin,
        site_tag,
        persistent,
        toast,
        #[cfg(windows)]
        shown: None,
    });
    // The image is fetched and written off the UI thread. Private means
    // silent: a private page's icon is never fetched, nor its host's
    // favicon looked up.
    let icon = d["icon"].as_str().unwrap_or("").to_string();
    let icon = if icon.starts_with("data:image/") || (!private && is_http(&icon)) { icon } else { String::new() };
    let favicon = favicon.or_else(|| (!private).then(|| app.state.store.favicons.get_for_host(&crate::features::library::web_host(&url))).filter(|f| !f.is_empty()));
    let dir = app.state.data_dir.join("notifications");
    let proxy = app.proxy.clone();
    let spawned = std::thread::Builder::new().name("notify-image".into()).spawn(move || {
        let image = [icon.as_str(), favicon.as_deref().unwrap_or("")].iter().find_map(|src| image_file(&dir, src));
        post(&proxy, UserEvent::Feature("notify", "ready".into(), json!({"key": key, "image": image})));
    });
    if let Err(e) = spawned {
        log::warn!("notify: no image thread: {e}");
        ready(app, key, None);
    }
}

fn is_http(url: &str) -> bool {
    let l = url.to_ascii_lowercase();
    l.starts_with("http://") || l.starts_with("https://")
}

/// The image at `src` (http(s) or a data: URL) as a file a toast can show,
/// cached under `dir` by its content. Only PNG, JPEG and GIF.
fn image_file(dir: &Path, src: &str) -> Option<String> {
    if src.is_empty() {
        return None;
    }
    let bytes = if let Some(rest) = src.strip_prefix("data:") {
        let (head, data) = rest.split_once(',')?;
        if !head.ends_with(";base64") {
            return None;
        }
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|e| log::debug!("notify: icon data: {e}")).ok()?
    } else {
        let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(std::time::Duration::from_secs(6))).build().into();
        let mut res = agent.get(src).call().map_err(|e| log::debug!("notify: icon {src}: {e}")).ok()?;
        res.body_mut().with_config().limit(IMAGE_CAP as u64).read_to_vec().map_err(|e| log::debug!("notify: icon {src}: {e}")).ok()?
    };
    let ext = image_kind(&bytes)?;
    if bytes.len() > IMAGE_CAP {
        return None;
    }
    let path = dir.join(format!("{}.{ext}", hex(&bytes)));
    if !path.is_file() {
        if let Err(e) = std::fs::create_dir_all(dir).and_then(|_| std::fs::write(&path, &bytes)) {
            log::warn!("notify: {}: {e}", path.display());
            return None;
        }
    }
    Some(path.to_string_lossy().into_owned())
}

/// The file type of an image a toast can show, by its first bytes.
fn image_kind(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG") {
        Some("png")
    } else if b.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("jpg")
    } else if b.starts_with(b"GIF8") {
        Some("gif")
    } else {
        None
    }
}

/// Notification `key`'s image is ready: show it, unless it was closed
/// meanwhile.
fn ready(app: &mut App, key: u64, image: Option<PathBuf>) {
    let Some(at) = app.ext.notify.notes.iter().position(|n| n.key == key) else { return };
    app.ext.notify.notes[at].toast.image = image;
    // The site's same tag: the newer replaces the older on screen (the same
    // system tag does that), and the older gets no event. Images arrive in
    // any order: one already overtaken by a newer is dropped.
    let (origin, site_tag) = (app.ext.notify.notes[at].origin.clone(), app.ext.notify.notes[at].site_tag.clone());
    if !site_tag.is_empty() {
        let same: Vec<u64> = app.ext.notify.notes.iter().filter(|n| n.key != key && n.origin == origin && n.site_tag == site_tag).map(|n| n.key).collect();
        if same.iter().any(|k| *k > key) {
            take(app, key);
            return;
        }
        for k in same {
            take(app, k);
            if let Some(s) = app.ext.notify.sink.iter_mut().find(|s| s.0 == k) {
                s.2 = false;
            }
        }
    }
    let Some(note) = app.ext.notify.notes.iter().find(|n| n.key == key) else { return };
    let (view, page, toast) = (note.view, note.page.clone(), note.toast.clone());
    if app.smoke {
        app.ext.notify.sink.push((key, toast, true));
        emit(app, view, &page, "show");
        return;
    }
    match present(app, key, &toast) {
        Ok(()) => emit(app, view, &page, "show"),
        Err(e) => {
            log::warn!("notify: {e}");
            take(app, key);
            emit(app, view, &page, "error");
        }
    }
}

#[cfg(windows)]
fn present(app: &mut App, key: u64, t: &Toast) -> Result<(), String> {
    if !app.ext.notify.registered {
        app.ext.notify.registered = true;
        toast::register(&app.state.data_dir.join("notifications"));
    }
    let shown = toast::show(t, key, app.proxy.clone()).map_err(|e| e.to_string())?;
    if let Some(n) = app.ext.notify.notes.iter_mut().find(|n| n.key == key) {
        n.shown = Some(shown);
    }
    Ok(())
}

/// Other systems: not done yet (the page gets `error`).
#[cfg(not(windows))]
fn present(_app: &mut App, _key: u64, _t: &Toast) -> Result<(), String> {
    Err("system notifications are not supported on this platform yet".into())
}

/// The page closed notification `id` (`close()`).
fn close(app: &mut App, call: &Call) {
    let Some(view) = view_of(app, &call.from) else { return };
    let page = call.str(0);
    let Some(key) = app.ext.notify.notes.iter().find(|n| n.view == view && n.page == page).map(|n| n.key) else { return };
    if let Some(n) = take(app, key) {
        hide(app, &n);
    }
}

/// A new document in the main frame: the last one's notifications go, as
/// the engine closes a page's own ones when it unloads (a service worker's
/// stay).
fn reset(app: &mut App, call: &Call) {
    let Some(view) = view_of(app, &call.from) else { return };
    let keys: Vec<u64> = app.ext.notify.notes.iter().filter(|n| n.view == view && !n.persistent).map(|n| n.key).collect();
    for key in keys {
        if let Some(n) = take(app, key) {
            hide(app, &n);
        }
    }
}

fn view_of(app: &App, from: &ViewKey) -> Option<ns_engine::ViewId> {
    let ViewKey::Tab(w, i) = from else { return None };
    app.windows.get(w)?.tabs.get(i)?.view.as_ref().map(|v| v.id())
}

/// The toast was clicked: bring up its window and tab, then tell the page.
fn activated(app: &mut App, key: u64) {
    let Some(n) = take(app, key) else { return };
    hide(app, &n);
    if let Some((w, i)) = tab_of(app, n.view) {
        app.activate(w, i);
        if let Some(win) = app.windows.get(&w) {
            win.window.activate();
        }
    }
    emit(app, n.view, &n.page, "click");
}

/// The toast went: dismissed by the user or timed out (`close`), or hidden
/// by the shell itself (already handled).
fn dismissed(app: &mut App, key: u64, reason: &str) {
    if reason == "app" {
        return;
    }
    if let Some(n) = take(app, key) {
        hide(app, &n);
        emit(app, n.view, &n.page, "close");
    }
}

/// This area's hooks (features/mod.rs `AREAS`).
pub struct Area;

impl super::Feature for Area {
    fn route(&self, app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
        route(app, target, call)
    }

    fn on_event(&self, app: &mut App, target: &Target, ev: &UserEvent) {
        on_event(app, target, ev)
    }

    fn on_tick(&self, app: &mut App, target: &Target) {
        on_tick(app, target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn images_by_their_bytes() {
        assert_eq!(image_kind(b"\x89PNG\r\n"), Some("png"));
        assert_eq!(image_kind(&[0xff, 0xd8, 0xff, 0xe0]), Some("jpg"));
        assert_eq!(image_kind(b"GIF89a"), Some("gif"));
        assert_eq!(image_kind(b"\0\0\x01\0"), None);
    }

    #[test]
    fn data_url_images_are_written_once() {
        let dir = std::env::temp_dir().join(format!("ns-notify-{}", std::process::id()));
        let png = "data:image/png;base64,iVBORw0KGgo=";
        let a = image_file(&dir, png).expect("written");
        assert_eq!(image_file(&dir, png), Some(a.clone()));
        assert!(a.ends_with(".png"));
        assert_eq!(image_file(&dir, "data:image/x-icon;base64,AAABAA=="), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_sender_is_the_host() {
        assert_eq!(site_of("https://www.example.com/a"), "example.com");
        assert_eq!(site_of("http://127.0.0.1:8080/"), "127.0.0.1");
    }
}
