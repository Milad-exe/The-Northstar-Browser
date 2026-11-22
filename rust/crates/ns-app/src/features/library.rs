//! Feature area: library — bookmarks (+ bar menus, prompt, folder dropdown),
//! history and favicons. Port of ipc/bookmarks.js, ipc/folder-dropdown.js,
//! ipc/history.js, the favicon channels of ipc/tabs.js / ipc/suggestions.js
//! and the history/favicon recording in features/tabs.js.
//!
//! See features/mod.rs for the hook contract.

mod bookmarks;
mod dropdown;
mod favicons;
mod history;
mod menu;

pub use bookmarks::add_all_tabs;

use std::{
    collections::{HashMap, HashSet},
    sync::{atomic::AtomicBool, Arc},
};

use serde_json::Value;

use crate::{
    app::{App, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
};

/// Per-process state for this area (lives at `app.ext.library`).
#[derive(Default)]
pub struct State {
    /// Context menus this area opened in the shared ctxmenu overlay, per
    /// window: the action behind each top-level row (separators are `None`).
    menus: HashMap<u32, Vec<Option<menu::Act>>>,
    /// The folder each window's dropdown is showing (toggle on re-click).
    dropdown: HashMap<u32, String>,
    /// favicon-fetch results by icon URL (ipc/tabs.js `_faviconCache`).
    icon_urls: HashMap<String, String>,
    /// Icon URLs being fetched now.
    icon_fetching: HashSet<String>,
    /// Deferred favicon-fetch / favicon-remote calls waiting on a fetch, by
    /// icon URL or store key.
    icon_waiters: HashMap<String, Vec<u64>>,
    /// A bookmark dragged out of a folder dropdown: (window, stop flag).
    drag: Option<(u32, Arc<AtomicBool>)>,
}

/// Answer a channel this area owns, or `None` to let others try.
pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    let ch = call.channel.as_str();
    log::trace!("library: {ch} {:?}", call.args);
    if ch.starts_with("bookmark") || ch == "show-bookmark-bar-context-menu" || ch == "show-bookmark-context-menu" {
        return bookmarks::route(app, target, call);
    }
    if ch.starts_with("folder-dropdown-") || ch == "extern-bookmark-drop" {
        return dropdown::route(app, target, call);
    }
    if ch.starts_with("favicon-") {
        return favicons::route(app, call);
    }
    if ch.starts_with("ctxmenu:") {
        return menu::route(app, target, call);
    }
    history::route(app, call)
}

/// Every non-IPC event, just before the shell handles it.
pub fn on_event(app: &mut App, target: &Target, ev: &UserEvent) {
    match ev {
        UserEvent::Source(ViewKey::Tab(w, i), url) => history::visited(app, *w, *i, url),
        UserEvent::Title(ViewKey::Tab(w, i), title) => history::titled(app, *w, *i, title),
        UserEvent::Favicon(ViewKey::Tab(w, i), data) => favicons::page_icon(app, *w, *i, data),
        UserEvent::Feature("library", kind, data) => match kind.as_str() {
            "favicon" => favicons::fetched(app, data),
            "drag-poll" => dropdown::drag_poll(app, data),
            "drag-timeout" => dropdown::drag_timeout(app),
            "popup-visit" => history::popup_visit(app, data),
            other => log::debug!("library: unknown feature event {other}"),
        },
        _ => {}
    }
    let _ = target;
}

/// A view was just built (tab, chrome or overlay) — attach WebView2 hooks here.
pub fn on_view_created(_app: &mut App, _key: &ViewKey) {}

/// A window's chrome finished loading (before its first tab is made).
pub fn on_window_ready(_app: &mut App, _target: &Target, _w: u32) {}

/// Roughly once a second, on the UI thread. The stores' write-behind runs
/// from `State::tick` in the loop already; this drops state for closed windows.
pub fn on_tick(app: &mut App, _target: &Target) {
    let alive: HashSet<u32> = app.windows.keys().copied().collect();
    let st = &mut app.ext.library;
    st.menus.retain(|w, _| alive.contains(w));
    st.dropdown.retain(|w, _| alive.contains(w));
}

/// The app is quitting: flush anything pending.
pub fn on_quit(app: &mut App) {
    dropdown::stop_drag(app);
    app.state.store.flush();
}

// ── Shared helpers ───────────────────────────────────────────────────────────

/// The Space whose stores a sender reads: a tab's own workspace, else the
/// window's current one (wm.profileOf).
fn space_of(app: &App, from: &ViewKey) -> String {
    let w = from.window();
    let Some(win) = app.windows.get(&w) else { return "1".into() };
    if let ViewKey::Tab(_, i) = from {
        if let Some(t) = win.tabs.get(i) {
            return t.workspace.clone();
        }
    }
    win.workspace.clone()
}

/// Send to every window's chrome (no internal pages / overlays).
fn emit_chromes(app: &App, channel: &str, args: &[Value]) {
    for win in app.windows.values() {
        win.emit(channel, args);
    }
}

/// `bookmarks-changed` to every surface of every window (broadcastBookmarksChanged).
pub fn broadcast_bookmarks(app: &App) {
    for win in app.windows.values() {
        win.emit_all("bookmarks-changed", &[]);
    }
}

/// A page URL's host (with port), for favicon keys; "" when not http(s).
fn web_host(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(u) if u.scheme() == "http" || u.scheme() == "https" => match (u.host_str(), u.port()) {
            (Some(h), Some(p)) => format!("{h}:{p}"),
            (Some(h), None) => h.to_string(),
            _ => String::new(),
        },
        _ => String::new(),
    }
}

/// Is this a page that belongs in history / the favicon cache? Real web
/// pages only — not the app's own pages, about:, data: or file:.
fn is_recordable(url: &str) -> bool {
    !crate::assets::is_internal(url) && !web_host(url).is_empty()
}

/// Is the sender's surface private (a private window, or a private tab)?
fn is_private(app: &App, from: &ViewKey) -> bool {
    let w = from.window();
    let Some(win) = app.windows.get(&w) else { return true };
    if win.private {
        return true;
    }
    let tab = match from {
        ViewKey::Tab(_, i) => Some(*i),
        _ => win.active,
    };
    tab.and_then(|i| win.tabs.get(&i)).map(|t| t.private).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recordable_urls() {
        assert!(is_recordable("https://example.com/a"));
        assert!(is_recordable("http://localhost:8080/"));
        assert!(!is_recordable("about:blank"));
        assert!(!is_recordable("data:text/html,hi"));
        assert!(!is_recordable("file:///C:/x.html"));
        assert!(!is_recordable("northstar://app/renderer/History/index.html"));
        assert!(!is_recordable("newtab"));
    }

    #[test]
    fn hosts_keep_ports() {
        assert_eq!(web_host("https://www.a.com/x"), "www.a.com");
        assert_eq!(web_host("http://127.0.0.1:3000/"), "127.0.0.1:3000");
        assert_eq!(web_host("chrome://x"), "");
    }
}
