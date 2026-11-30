//! Feature area: session. See features/mod.rs for the hook contract.
//!
//! - session save (debounced to the tick) and restore (first window, then the
//!   rest of last session's windows), per-space WebView2 profiles
//! - spaces (create/delete/reorder/switch, profile edits)  → `spaces.rs`
//! - folders                                               → `folders.rs` (pure) + here
//! - Essentials and their live tab bindings                → `essentials.rs`
//! - recently closed tabs/windows, the space menu          → `closed.rs`
//! - persist mode, unloading and sleeping tabs             → `sleep.rs`

mod closed;
mod essentials;

pub use spaces::container_profile;

/// The page the Essential owning tab `i` of window `w` belongs to, if any.
pub fn essential_home(app: &mut App, w: u32, i: u32) -> Option<String> {
    essentials::homes_of_tabs(app, w).remove(&i)
}
pub mod folders;
pub(crate) mod sleep;
pub mod snapshot;
mod spaces;

use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    rc::Rc,
    time::Instant,
};

use ns_core::recently_closed::RecentlyClosed;
use ns_store::session::WindowState;
use serde_json::{json, Value};

use crate::{
    app::{App, TabOpts, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
};

/// Per-process state for this area (lives at `app.ext.session`).
#[derive(Default)]
pub struct State {
    /// Re-entrancy guard: while set, `route` steps aside so the shell (and the
    /// other areas) handle a call this area forwarded to them.
    passthrough: bool,
    /// Something a snapshot captures changed; saved on the next tick.
    dirty: bool,
    /// The first window has taken last session's state (or there was none).
    restored: bool,
    /// Windows whose chrome is up and whose tabs are real (safe to snapshot).
    ready: HashSet<u32>,
    /// A window opened to bring back a saved window.
    restore_for: HashMap<u32, WindowState>,
    /// A window opened from "Recently closed": its pages, first one showing.
    reopen_for: HashMap<u32, Vec<String>>,
    /// A window opened onto a given space ("Open in new window").
    space_for: HashMap<u32, String>,
    /// Space id → WebView2 profile name, read by `app.space_profile`.
    profile_map: Rc<RefCell<HashMap<String, Option<String>>>>,
    /// Next folder sequence number per window.
    folder_seq: HashMap<u32, u64>,
    /// Essential bindings per window: binding key → tab index.
    bindings: HashMap<u32, HashMap<String, u32>>,
    /// The last `essential-tabs` payload sent to each window.
    live_sent: HashMap<u32, Value>,
    /// When each entry of a window's closed-tab stack was closed (ms), kept
    /// aligned with `BrowserWindow::closed`.
    closed_stamps: HashMap<u32, Vec<(String, u64)>>,
    recently: RecentlyClosed,
    /// The ctxmenu overlay is showing one of this area's menus.
    menu: Option<closed::OwnedMenu>,
    /// Pages with unsent user edits / in picture-in-picture (never slept).
    dirty_pages: HashSet<(u32, u32)>,
    pip: HashSet<(u32, u32)>,
    /// Pages using the camera, microphone or screen now (never slept).
    capturing: HashSet<(u32, u32)>,
    last_audible: HashMap<(u32, u32), Instant>,
    /// Reading positions pages reported (`page:scroll`): the address the
    /// position belongs to, and scrollY. Saved with the session.
    scroll: HashMap<(u32, u32), (String, u32)>,
    /// Tabs whose next finished load scrolls back there (restored or woken).
    scroll_restore: HashSet<(u32, u32)>,
    last_sleep_scan: Option<Instant>,
}

/// Channels whose effect a session snapshot captures.
const SAVE_ON: &[&str] = &[
    "addTab", "addPrivateTab", "addTabLazy", "removeTab", "switchTab", "loadUrl", "navigate-active-tab", "pinTab",
    "reorderTabs", "open-url-in-new-tab", "tabs:new-page", "menu-new-tab", "glance:open", "glance:from-page", "glance:bar-promote",
    "open-history-tab", "open-bookmarks-tab", "open-settings-tab", "tabs:search-done",
];

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// A string argument that may arrive as a number, `null` or `""` (→ None).
pub(crate) fn opt_str(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// Answer a channel this area owns, or `None` to let others try.
pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    if app.ext.session.passthrough {
        return None;
    }
    sync(app);
    let ch = call.channel.as_str();
    if SAVE_ON.contains(&ch) || ch.starts_with("tab:") {
        app.ext.session.dirty = true;
    }
    let w = call.from.window();
    if let Some(r) = spaces::route(app, target, call, w) {
        app.ext.session.dirty = true;
        return Some(r);
    }
    if let Some(r) = folder_route(app, call, w) {
        app.ext.session.dirty = true;
        return Some(r);
    }
    if let Some(r) = essentials::route(app, call, w) {
        app.ext.session.dirty = true;
        return Some(r);
    }
    if let Some(r) = closed::route(app, target, call, w) {
        app.ext.session.dirty = true;
        return Some(r);
    }
    if let Some(r) = sleep::route(app, call, w) {
        return Some(r);
    }
    match ch {
        "page:scroll" => {
            note_scroll(app, call);
            Some(Ok(Value::Null))
        }
        // Switching and closing change which Essential tile is live, which the
        // chrome needs to hear at once: let the shell do it, then sync.
        "switchTab" | "removeTab" => Some(forward(app, target, call)),
        _ => None,
    }
}

/// Run `call` through the rest of the router (the other areas and the shell)
/// and bring this area's derived state up to date afterwards.
pub(crate) fn forward(app: &mut App, target: &Target, call: &Call) -> Reply {
    app.ext.session.passthrough = true;
    let r = crate::handlers::route(app, target, call);
    app.ext.session.passthrough = false;
    sync(app);
    r
}

/// Every non-IPC event, just before the shell handles it.
/// Whether tab `i` is using the camera, microphone or screen (never slept).
#[cfg(feature = "dev")]
pub fn is_capturing(app: &App, w: u32, i: u32) -> bool {
    app.ext.session.capturing.contains(&(w, i))
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    match ev {
        UserEvent::Source(ViewKey::Tab(..), _) | UserEvent::Title(ViewKey::Tab(..), _) | UserEvent::NewWindow(..) => {
            app.ext.session.dirty = true;
        }
        UserEvent::Capturing(ViewKey::Tab(w, i), on) => {
            if *on {
                app.ext.session.capturing.insert((*w, *i));
            } else {
                app.ext.session.capturing.remove(&(*w, *i));
            }
        }
        UserEvent::LoadStarted(ViewKey::Tab(w, i)) => {
            // A fresh document has no edits yet (its preload re-arms the flag).
            app.ext.session.dirty_pages.remove(&(*w, *i));
        }
        UserEvent::LoadFinished(ViewKey::Tab(w, i), _) => restore_scroll(app, *w, *i),
        UserEvent::Audio(ViewKey::Tab(w, i), _) => {
            app.ext.session.last_audible.insert((*w, *i), Instant::now());
        }
        _ => {}
    }
    sync(app);
}

/// A window's chrome finished loading (before its first tab is made).
pub fn on_window_ready(app: &mut App, target: &Target, w: u32) {
    spaces::install_profiles(app);
    let private = app.windows.get(&w).map(|x| x.private).unwrap_or(true);
    if let Some(st) = app.ext.session.restore_for.remove(&w) {
        restore_into(app, w, st);
    } else if let Some(urls) = app.ext.session.reopen_for.remove(&w) {
        for (n, u) in urls.iter().enumerate() {
            app.create_tab(w, u, TabOpts { active: n == 0, ..Default::default() });
        }
    } else if let Some(ws) = app.ext.session.space_for.remove(&w) {
        spaces::switch(app, w, &ws);
    } else if !private && !app.ext.session.restored {
        app.ext.session.restored = true;
        let mut saved = app.state.store.session.load_all_window_states();
        if !saved.is_empty() {
            let first = saved.remove(0);
            log::info!("session: restoring {} tab(s), {} more window(s)", first.tabs.len(), saved.len());
            restore_into(app, w, first);
            if app.state.get("restoreAllWindows").as_bool() != Some(false) {
                for st in saved {
                    if let Some(nw) = app.open_window(target, false) {
                        app.ext.session.restore_for.insert(nw, st);
                    }
                }
            }
        }
    }
    app.ext.session.ready.insert(w);
    app.ext.session.dirty = true;
}

/// Roughly once a second, on the UI thread.
pub fn on_tick(app: &mut App, _target: &Target) {
    sync(app);
    if app.ext.session.dirty {
        app.ext.session.dirty = false;
        save_all(app);
    }
    sleep::scan(app);
}

/// The app is quitting: flush anything pending.
pub fn on_quit(app: &mut App) {
    if !app.state.store.session.is_frozen() {
        save_all(app);
    }
    app.state.store.session.flush_state_sync();
}

/// A window is about to close (called by `App::close_window` while its tabs
/// still exist). The last window IS the end of the session: snapshot it now
/// and freeze. One of several, closed by hand, is thrown away — but can come
/// back from "Recently closed" for the rest of this run.
pub fn on_window_closing(app: &mut App, w: u32) {
    let Some(win) = app.windows.get(&w) else { return };
    let ready = app.ext.session.ready.contains(&w);
    let (private, empty, last) = (win.private, win.tabs.is_empty(), app.windows.len() == 1);
    if ready && !private && !app.state.store.session.is_frozen() {
        if last {
            if !empty {
                let st = snapshot_of(app, w);
                log::info!("session: saving {} tab(s) on the last window's close", st.tabs.len());
                app.state.store.session.save_window_state(w as u64, Some(st));
                app.state.store.session.flush_state_sync();
                app.state.store.session.freeze();
            }
        } else {
            closed::record_window(app, w);
            app.state.store.session.forget_window_state(w as u64, false);
        }
    }
    let s = &mut app.ext.session;
    s.ready.remove(&w);
    s.folder_seq.remove(&w);
    s.bindings.remove(&w);
    s.live_sent.remove(&w);
    s.closed_stamps.remove(&w);
    s.dirty_pages.retain(|(x, _)| *x != w);
    s.pip.retain(|(x, _)| *x != w);
    s.capturing.retain(|(x, _)| *x != w);
    s.last_audible.retain(|(x, _), _| *x != w);
    s.scroll.retain(|(x, _), _| *x != w);
    s.scroll_restore.retain(|(x, _)| *x != w);
    if matches!(&s.menu, Some(m) if m.window == w) {
        s.menu = None;
    }
}

/// Bring derived state in line with the windows: closed-tab timestamps and
/// the live Essential bindings each chrome shows.
// ── Reading position ─────────────────────────────────────────────────────────

/// A page's preload reported where it is scrolled to (throttled there; web
/// pages only).
fn note_scroll(app: &mut App, call: &Call) {
    let ViewKey::Tab(w, i) = call.from else { return };
    let Some(y) = call.arg(0).as_f64().filter(|y| y.is_finite()) else { return };
    let Some(url) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()) else { return };
    app.ext.session.scroll.insert((w, i), (url, y.max(0.0).round() as u32));
    app.ext.session.dirty = true;
}

/// The position tab `i` was left at, if it is still on that page.
pub(crate) fn scroll_of(app: &App, w: u32, i: u32) -> u32 {
    let url = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.as_str());
    match app.ext.session.scroll.get(&(w, i)) {
        Some((u, y)) if Some(u.as_str()) == url => *y,
        _ => 0,
    }
}

/// Arm a tab to return to its saved position when its page next loads.
pub(crate) fn arm_scroll(app: &mut App, w: u32, i: u32) {
    if scroll_of(app, w, i) > 0 {
        app.ext.session.scroll_restore.insert((w, i));
    }
}

/// A restored or woken tab finished loading: once only, and a beat later so
/// a page still laying out does not snap back to the top.
fn restore_scroll(app: &mut App, w: u32, i: u32) {
    if !app.ext.session.scroll_restore.remove(&(w, i)) {
        return;
    }
    let y = scroll_of(app, w, i);
    let Some(view) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) else { return };
    if y > 0 {
        if let Err(e) = view.evaluate_script(&format!("setTimeout(function(){{window.scrollTo(0,{y});}},220);")) {
            log::warn!("session: restore scroll: {e}");
        }
    }
}

fn sync(app: &mut App) {
    closed::sync_stamps(app);
    essentials::sync_live(app);
}

// ── Save ─────────────────────────────────────────────────────────────────────

fn snapshot_of(app: &mut App, w: u32) -> WindowState {
    let persist_all = app.state.store.settings.get_persist_mode();
    let homes = essentials::homes_of_tabs(app, w);
    let Some(win) = app.windows.get(&w) else { return WindowState::default() };
    let mut order: Vec<u32> = win.order.iter().copied().filter(|i| win.tabs.contains_key(i)).collect();
    for i in win.tabs.keys() {
        if !order.contains(i) {
            order.push(*i);
        }
    }
    let tabs: Vec<snapshot::SnapTab> = order
        .iter()
        .filter_map(|i| {
            let t = win.tabs.get(i)?;
            let (_, title) = win.display(*i);
            Some(snapshot::SnapTab {
                idx: *i,
                url: t.url.clone(),
                title,
                pinned: t.pinned,
                private: t.private,
                workspace: t.workspace.clone(),
                folder: t.folder.clone(),
                label: t.label.clone(),
                icon: t.icon.clone(),
                home: t.home.clone(),
                essential_home: homes.get(i).cloned(),
                history: crate::features::nav::saved(app, w, *i),
                scroll: scroll_of(app, w, *i),
                container: t.container.clone(),
            })
        })
        .collect();
    snapshot::build(&tabs, win.active, persist_all, &win.workspace, &win.folders)
}

fn save_all(app: &mut App) {
    if app.state.store.session.is_frozen() {
        return;
    }
    // Closed tabs' positions go with them.
    let windows = &app.windows;
    let live = |(w, i): &(u32, u32)| windows.get(w).is_some_and(|x| x.tabs.contains_key(i));
    app.ext.session.scroll.retain(|k, _| live(k));
    app.ext.session.scroll_restore.retain(|k| live(k));
    let ids: Vec<u32> = app
        .windows
        .iter()
        .filter(|(id, x)| !x.private && app.ext.session.ready.contains(id))
        .map(|(id, _)| *id)
        .collect();
    for w in ids {
        let st = snapshot_of(app, w);
        app.state.store.session.save_window_state(w as u64, Some(st));
    }
}

// ── Restore ──────────────────────────────────────────────────────────────────

fn restore_into(app: &mut App, w: u32, st: WindowState) {
    let tabs = snapshot::restorable(&st);
    if tabs.is_empty() {
        return;
    }
    let known: HashSet<String> = app.state.store.profiles.list().into_iter().map(|p| p.id).collect();
    let space = |id: &str| if known.contains(id) { id.to_string() } else { "1".to_string() };
    let saved_folders: Vec<Value> = st.folders.iter().filter_map(|f| serde_json::to_value(f).ok()).collect();
    if let Some(win) = app.windows.get_mut(&w) {
        win.folders = saved_folders;
        app.ext.session.folder_seq.insert(w, folders::next_seq(&win.folders));
    }
    let mut created = Vec::new();
    let mut spaces = Vec::new();
    for t in &tabs {
        let folder = snapshot::folder_of(t).filter(|f| app.windows.get(&w).map(|x| folders::exists(&x.folders, f)).unwrap_or(false));
        let ws = space(&t.workspace);
        let title = Some(t.title.clone()).filter(|s| !s.is_empty());
        // A container tab comes back on its container's jar (if it still exists).
        let container = t.container.clone().filter(|c| app.state.store.containers.meta(c).is_some());
        let profile = container.as_ref().map(|c| spaces::container_profile(c));
        let idx = app.create_tab(w, &t.url, TabOpts { lazy: true, title, workspace: Some(ws.clone()), folder, container, profile, ..Default::default() });
        if let (Some(i), Some(h)) = (idx, &t.history) {
            let entries: Vec<(String, Option<String>)> = h.iter().map(|e| (e.url.clone(), e.title.clone())).collect();
            crate::features::nav::restore(app, w, i, &entries, t.history_index.unwrap_or(entries.len().saturating_sub(1)));
        }
        if let (Some(i), y) = (idx, t.scroll) {
            if y > 0.0 && y.is_finite() {
                app.ext.session.scroll.insert((w, i), (t.url.clone(), y.round() as u32));
                app.ext.session.scroll_restore.insert((w, i));
            }
        }
        if let (Some(i), Some(win)) = (idx, app.windows.get_mut(&w)) {
            if let Some(tab) = win.tabs.get_mut(&i) {
                tab.pinned = t.pinned;
                tab.label = t.label.clone().filter(|s| !s.is_empty());
                tab.icon = t.icon.clone().filter(|s| !s.is_empty());
                tab.home = t.home.clone().filter(|s| !s.is_empty()).or_else(|| t.pinned.then(|| t.url.clone()));
            }
            if t.pinned {
                win.emit("pin-tab", &[json!({"index": i})]);
            }
            if t.label.is_some() {
                win.send_tab_update(i);
            }
            if let Some(ic) = &t.icon {
                win.emit("tab-icon-changed", &[json!({"index": i, "icon": ic})]);
            }
        }
        created.push(idx);
        spaces.push(ws);
    }
    let ws = space(&st.space());
    if let Some(win) = app.windows.get_mut(&w) {
        if win.workspace != ws {
            win.workspace = ws.clone();
            win.emit("workspace-switched", &[json!(ws)]);
        }
    }
    match snapshot::focus(&created, &spaces, st.active_index, &ws) {
        Some(f) => {
            app.activate(w, f);
        }
        None => {
            if let Some(win) = app.windows.get(&w) {
                win.emit("tab-switched", &[json!({"index": -1})]);
            }
        }
    }
    app.emit_folders(w);
    essentials::rebind_restored(app, w);
}

// ── Folders ──────────────────────────────────────────────────────────────────

fn folder_route(app: &mut App, call: &Call, w: u32) -> Option<Reply> {
    let ch = call.channel.as_str();
    if !ch.starts_with("folders:") {
        return None;
    }
    if ch == "folders:list" {
        return Some(Ok(app.folders_payload(w)));
    }
    let id = opt_str(call.arg(0)).unwrap_or_default();
    let seq_init = app.windows.get(&w).map(|x| folders::next_seq(&x.folders)).unwrap_or(1);
    let Some(win) = app.windows.get_mut(&w) else { return Some(Err("no window".into())) };
    let ws = win.workspace.clone();
    let mut changed = true;
    let mut reply = Value::Null;
    let mut show_after = None;
    match ch {
        "folders:create" => {
            let seq = app.ext.session.folder_seq.entry(w).or_insert(seq_init);
            *seq = (*seq).max(seq_init);
            let parent = opt_str(call.arg(1));
            reply = json!(folders::create(&mut win.folders, seq, call.arg(0).as_str(), &ws, parent.as_deref()));
        }
        "folders:rename" => changed = folders::rename(&mut win.folders, &id, call.str(1)),
        "folders:icon" => changed = folders::set_icon(&mut win.folders, &id, call.str(1)),
        "folders:toggle" => changed = folders::toggle(&mut win.folders, &id, call.arg(1).as_bool()),
        "folders:reorder" => {
            let ids: Vec<String> = call.arg(0).as_array().map(|a| a.iter().filter_map(opt_str).collect()).unwrap_or_default();
            changed = folders::reorder(&mut win.folders, &ws, &ids);
        }
        "folders:reparent" => changed = folders::reparent(&mut win.folders, &id, opt_str(call.arg(1)).as_deref()),
        "folders:delete" => {
            changed = folders::delete(&mut win.folders, &id);
            for t in win.tabs.values_mut() {
                if t.folder.as_deref() == Some(id.as_str()) {
                    t.folder = None;
                }
            }
        }
        "folders:assign" => {
            let fid = opt_str(call.arg(1)).filter(|f| folders::exists(&win.folders, f));
            match call.idx(0).and_then(|i| win.tabs.get_mut(&i)) {
                Some(t) => t.folder = fid,
                None => changed = false,
            }
        }
        "folders:move" => {
            let to = opt_str(call.arg(1)).unwrap_or_else(|| "1".into());
            changed = folders::set_workspace(&mut win.folders, &id, &to);
            if changed {
                let mut moved = Vec::new();
                for (i, t) in win.tabs.iter_mut() {
                    if t.folder.as_deref() == Some(id.as_str()) {
                        t.workspace = to.clone();
                        moved.push(*i);
                    }
                }
                if !moved.is_empty() {
                    win.emit("tabs-workspace-changed", &[json!({"indices": moved, "workspace": to})]);
                    // A moved-away tab must not stay on screen in the old space.
                    if win.active.map(|a| moved.contains(&a)).unwrap_or(false) {
                        show_after = win.tabs_in_workspace(&ws).first().copied();
                    }
                }
            }
        }
        _ => return None,
    }
    if let Some(s) = show_after {
        app.activate(w, s);
    }
    if changed {
        app.emit_folders(w);
    }
    Some(Ok(reply))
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

    fn on_window_ready(&self, app: &mut App, target: &Target, w: u32) {
        on_window_ready(app, target, w)
    }

    fn on_tick(&self, app: &mut App, target: &Target) {
        on_tick(app, target)
    }

    fn on_quit(&self, app: &mut App) {
        on_quit(app)
    }

    /// A snapshot depends on settings (`persistAllTabs`): save after any.
    fn on_setting(&self, app: &mut App, _key: &str, _value: &Value) {
        app.ext.session.dirty = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opt_str_forms() {
        assert_eq!(opt_str(&json!("a")).as_deref(), Some("a"));
        assert_eq!(opt_str(&json!(3)).as_deref(), Some("3"));
        assert_eq!(opt_str(&json!("")), None);
        assert_eq!(opt_str(&Value::Null), None);
    }
}
