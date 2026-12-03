//! Feature area: nav — each tab's back/forward history (features/tabs/navigation.js,
//! features/navigation-history.js; CLAUDE.md invariant 9).
//!
//! The tab's own history tree (ns-core `TabHistory`) is the truth, not the
//! engine's: that is what lets a restored tab still go Back to pages from
//! before the restart, which a WebView2 view cannot be given. Back/Forward
//! step the tree and then use the engine's own step when its neighbouring
//! entry is the same page (so bfcache, scroll and SPA state survive), else
//! load the entry.
//!
//! The tree follows the page by reconciling with the engine's list after
//! every committed navigation (`Page.getNavigationHistory`): a new native
//! entry is a new step, the same slot is a replace (replaceState, a JS
//! redirect), and a native step back/forward the page took by itself moves
//! the cursor.

use std::collections::HashMap;

use ns_core::nav_history::{RestoreEntry, TabHistory, NEWTAB};
use serde_json::{json, Value};

use crate::{
    app::{post, token_for, App, TabOpts, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
};

/// Entries kept per tab in the saved session.
const SAVE_MAX: usize = 50;

#[derive(Clone, Debug, PartialEq)]
struct Native {
    urls: Vec<String>,
    idx: usize,
}

struct Nav {
    tree: TabHistory,
    native: Option<Native>,
    /// We started the navigation the next native report shows (a step or a
    /// load of a tree entry): the tree has already moved.
    pending: bool,
    /// A title the page reported before the tree reached its entry (the
    /// engine can name a page before its history report arrives): (page in
    /// tree form, title), applied once the tree stands on that page.
    title: Option<(String, String)>,
    /// The tab adopted another view's page (an expanded glance): the next
    /// native report brings that page's own history into the tree.
    adopt: bool,
}

#[derive(Default)]
pub struct State {
    tabs: HashMap<(u32, u32), Nav>,
}

/// What a native URL stands for in the tree (internal pages by token).
fn tree_form(url: &str) -> String {
    token_for(url).unwrap_or_else(|| if url == "about:blank" || url.is_empty() { NEWTAB.into() } else { url.to_string() })
}

fn same_page(a: &str, b: &str) -> bool {
    a == b || ns_core::nav_history::is_similar_url(a, b)
}

/// Can/could the tab go back/forward (None: the area does not know the tab).
pub fn state(app: &App, w: u32, i: u32) -> Option<(bool, bool)> {
    app.ext.nav.tabs.get(&(w, i)).map(|n| (n.tree.can_go_back(), n.tree.can_go_forward()))
}

/// A restored tab's saved history (session restore).
pub fn restore(app: &mut App, w: u32, i: u32, entries: &[(String, Option<String>)], index: usize) {
    let list: Vec<RestoreEntry> = entries.iter().map(|(u, t)| RestoreEntry { url: u.clone(), title: t.clone() }).collect();
    if let Some(tree) = TabHistory::restore(&list, index as i64) {
        app.ext.nav.tabs.insert((w, i), Nav { tree, native: None, pending: false, title: None, adopt: false });
        send_state(app, w, i);
    }
}

/// A tab's history for the saved session: (entries, current index), at most
/// [`SAVE_MAX`] entries around the current one.
pub fn saved(app: &App, w: u32, i: u32) -> Option<(Vec<(String, Option<String>)>, usize)> {
    let n = app.ext.nav.tabs.get(&(w, i))?;
    let h = n.tree.get_history();
    if h.size <= 1 {
        return None;
    }
    let start = h.current_index.saturating_sub(SAVE_MAX - 1).min(h.size.saturating_sub(SAVE_MAX));
    let end = (start + SAVE_MAX).min(h.size);
    let entries = h.entries[start..end].iter().map(|e| (e.data.clone(), e.title.clone())).collect();
    Some((entries, h.current_index - start))
}

fn send_state(app: &mut App, w: u32, i: u32) {
    let Some((b, f)) = state(app, w, i) else { return };
    if let Some(win) = app.windows.get_mut(&w) {
        if let Some(t) = win.tabs.get_mut(&i) {
            t.can_back = b;
            t.can_forward = f;
        }
        win.send_nav_state(i);
    }
}

/// Back (-1) or Forward (+1). False when there is nowhere to go.
pub fn go(app: &mut App, w: u32, i: u32, dir: i32) -> bool {
    // A tab never reported on yet starts its tree at what it shows.
    if !app.ext.nav.tabs.contains_key(&(w, i)) {
        let Some(url) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()) else { return false };
        app.ext.nav.tabs.insert((w, i), Nav { tree: TabHistory::new(&url), native: None, pending: false, title: None, adopt: false });
    }
    let nav = app.ext.nav.tabs.get_mut(&(w, i)).unwrap();
    let target = if dir < 0 { nav.tree.go_back() } else { nav.tree.go_forward() };
    let Some(target) = target else { return false };
    if target == NEWTAB {
        // The blank root is never a destination; undo the step.
        if dir < 0 {
            nav.tree.go_forward();
        } else {
            nav.tree.go_back();
        }
        return false;
    }
    nav.pending = true;
    // The engine's own step, when its neighbour is this very entry.
    let native_ok = nav.native.as_ref().is_some_and(|n| {
        let j = n.idx as i64 + dir as i64;
        j >= 0 && (j as usize) < n.urls.len() && same_page(&tree_form(&n.urls[j as usize]), &target)
    });
    let view = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref());
    match view {
        Some(v) if native_ok => {
            let r = if dir < 0 { v.go_back() } else { v.go_forward() };
            if let Err(e) = r {
                log::warn!("nav: native step: {e}");
            }
        }
        _ => app.load_in_tab(w, i, &target),
    }
    send_state(app, w, i);
    true
}

/// The tab's history (entries, titles, current index), for the long-press list.
pub fn history(app: &App, w: u32, i: u32) -> Option<ns_core::nav_history::HistorySnapshot> {
    app.ext.nav.tabs.get(&(w, i)).map(|n| n.tree.get_history())
}

/// Jump straight to entry `index` (the long-press list): the engine's own
/// step when it is the adjacent native entry, else a load.
pub fn go_to_index(app: &mut App, w: u32, i: u32, index: usize) -> bool {
    let Some(nav) = app.ext.nav.tabs.get_mut(&(w, i)) else { return false };
    let from = nav.tree.current_index();
    if index == from {
        return false;
    }
    let Some(target) = nav.tree.go_to_index(index).filter(|t| t != NEWTAB) else {
        nav.tree.go_to_index(from);
        return false;
    };
    let dir: i64 = if index < from { -1 } else { 1 };
    let adjacent = (index as i64 - from as i64).abs() == 1;
    nav.pending = true;
    let native_ok = adjacent
        && nav.native.as_ref().is_some_and(|n| {
            let j = n.idx as i64 + dir;
            j >= 0 && (j as usize) < n.urls.len() && same_page(&tree_form(&n.urls[j as usize]), &target)
        });
    let view = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref());
    match view {
        Some(v) if native_ok => {
            let r = if dir < 0 { v.go_back() } else { v.go_forward() };
            if let Err(e) = r {
                log::warn!("nav: native step: {e}");
            }
        }
        _ => app.load_in_tab(w, i, &target),
    }
    send_state(app, w, i);
    true
}

/// Ask the engine for its list; the answer reconciles the tree.
fn query_native(app: &App, w: u32, i: u32) {
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) else { return };
    let proxy = app.proxy.clone();
    v.cdp("Page.getNavigationHistory", json!({}), move |r| {
        let Some(v) = r else { return };
        let urls: Vec<String> = v["entries"].as_array().map(|a| a.iter().map(|e| e["url"].as_str().unwrap_or("").to_string()).collect()).unwrap_or_default();
        let idx = v["currentIndex"].as_u64().unwrap_or(0) as usize;
        if !urls.is_empty() {
            post(&proxy, UserEvent::Feature("nav", "native".into(), json!({"w": w, "i": i, "urls": urls, "idx": idx})));
        }
    });
}

/// How the tree moves when the engine's list goes from `prev` to `now`.
#[derive(Debug, PartialEq)]
enum Step {
    Baseline,
    Replace,
    Push,
    Back,
    Forward,
}

fn classify(prev: Option<&Native>, now: &Native) -> Step {
    let Some(p) = prev else { return Step::Baseline };
    if now.idx == p.idx && now.urls.len() == p.urls.len() {
        Step::Replace
    } else if now.idx + 1 == p.idx && now.urls.len() == p.urls.len() {
        Step::Back
    } else if now.idx == p.idx + 1 && now.urls.len() == p.urls.len() && now.urls.get(now.idx) == p.urls.get(now.idx) {
        Step::Forward
    } else {
        Step::Push
    }
}

fn reconcile(app: &mut App, d: &Value) {
    let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
    let Some(shown) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()) else { return };
    let now = Native {
        urls: d["urls"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default(),
        idx: d["idx"].as_u64().unwrap_or(0) as usize,
    };
    let nav = app.ext.nav.tabs.entry((w, i)).or_insert_with(|| Nav { tree: TabHistory::new(&shown), native: None, pending: false, title: None, adopt: false });
    let step = classify(nav.native.as_ref(), &now);
    if nav.adopt {
        // An adopted page: its own steps follow the tab's, up to where it stands.
        nav.adopt = false;
        nav.pending = false;
        for u in &now.urls[..=now.idx.min(now.urls.len() - 1)] {
            let f = tree_form(u);
            if f != NEWTAB {
                nav.tree.add_entry(&f, false);
            }
        }
    } else if nav.pending {
        // Our own step or load; a redirect on the way is the same entry.
        nav.pending = false;
        if nav.tree.current_url() != shown && shown != NEWTAB {
            nav.tree.replace_current_entry(&shown);
        }
    } else {
        match step {
            Step::Baseline => {
                if nav.tree.current_url() != shown && !(shown == NEWTAB && nav.tree.len() > 1) {
                    nav.tree.add_entry(&shown, false);
                }
            }
            Step::Replace => {
                if nav.tree.current_url() != shown {
                    nav.tree.replace_current_entry(&shown);
                }
            }
            Step::Back => {
                nav.tree.go_back();
            }
            Step::Forward => {
                nav.tree.go_forward();
            }
            Step::Push => nav.tree.add_entry(&shown, true),
        }
    }
    nav.native = Some(now);
    if let Some((page, title)) = nav.title.take() {
        if nav.tree.current_url() == page {
            nav.tree.set_current_title(&title);
        } else {
            nav.title = Some((page, title));
        }
    }
    send_state(app, w, i);
}

/// Tab `i` took over another view's page (reading::promote_glance); `prev`
/// is the address it showed before. That page's history joins the tree once
/// the engine reports it.
pub fn adopt(app: &mut App, w: u32, i: u32, prev: &str) {
    let nav = app.ext.nav.tabs.entry((w, i)).or_insert_with(|| Nav { tree: TabHistory::new(prev), native: None, pending: false, title: None, adopt: false });
    nav.native = None;
    nav.adopt = true;
    query_native(app, w, i);
}

/// Middle-click Back/Forward: that entry in a new background tab right after
/// this one, carrying a copy of this tab's history standing on it.
fn open_in_new_tab(app: &mut App, w: u32, i: u32, which: &str) {
    let Some(nav) = app.ext.nav.tabs.get(&(w, i)) else { return };
    let mut tree = nav.tree.clone();
    let target = if which == "back" { tree.go_back() } else { tree.go_forward() };
    let Some(target) = target.filter(|t| t != NEWTAB) else { return };
    if let Some(n) = app.create_tab(w, &target, TabOpts { opener: Some(i), ..Default::default() }) {
        app.ext.nav.tabs.insert((w, n), Nav { tree, native: None, pending: true, title: None, adopt: false });
        send_state(app, w, n);
    }
}

// ── Hooks ────────────────────────────────────────────────────────────────────

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    match call.channel.as_str() {
        "tab:openHistoryInNewTab" => {
            if let Some(i) = call.idx(0) {
                open_in_new_tab(app, w, i, call.str(1));
            }
            Some(Ok(Value::Null))
        }
        _ => None,
    }
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    match ev {
        // Escape while a page loads (view.rs claims it only then) stops it.
        UserEvent::Shortcut(ViewKey::Tab(w, i), c) if crate::shortcuts::is_stop(c) => {
            if let Some(v) = app.windows.get(w).and_then(|x| x.tabs.get(i)).and_then(|t| t.view.as_ref()) {
                crate::surface::stop(v);
            }
        }
        // F6 moves between the page and the chrome: from the page into the
        // address bar, from the chrome back to the page.
        UserEvent::Shortcut(from, c) if crate::shortcuts::action_for(c) == Some("cycle-focus") => {
            let w = from.window();
            let Some(win) = app.windows.get(&w) else { return };
            let page = win.active.and_then(|a| win.tabs.get(&a)).and_then(|t| t.view.as_ref());
            match (from, page) {
                (ViewKey::Chrome(_), Some(p)) => {
                    let _ = p.focus();
                }
                _ => {
                    win.chrome.take_keyboard();
                    win.emit("focus-address-bar", &[]);
                }
            }
        }
        UserEvent::Feature("nav", kind, d) if kind == "native" => reconcile(app, d),
        // An internal page navigated to the web: load it in a view on the
        // tab's own profile (app.rs UI_PROFILE).
        UserEvent::Feature("nav", kind, d) if kind == "leave-ui" => {
            if let (Some(ViewKey::Tab(w, i)), Some(url)) = (d["key"].as_str().and_then(ViewKey::decode), d["url"].as_str()) {
                app.load_in_tab(w, i, url);
            }
        }
        // After the shell has recorded the new address (this hook runs first,
        // but the answer comes back as its own event, after the shell's turn).
        UserEvent::Source(ViewKey::Tab(w, i), _) => query_native(app, *w, *i),
        UserEvent::Title(ViewKey::Tab(w, i), title) => {
            // The page the title belongs to is the one the view shows now.
            let live = app.windows.get(w).and_then(|x| x.tabs.get(i)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).map(|u| tree_form(&u));
            if let Some(n) = app.ext.nav.tabs.get_mut(&(*w, *i)) {
                match live {
                    Some(page) if page != n.tree.current_url() => n.title = Some((page, title.clone())),
                    _ => n.tree.set_current_title(title),
                }
            }
        }
        _ => {}
    }
}

/// A view was (re)built: its engine history starts over, so the next report
/// is a fresh baseline, not a step.
pub fn on_view_created(app: &mut App, key: &ViewKey) {
    if let ViewKey::Tab(w, i) = key {
        if let Some(n) = app.ext.nav.tabs.get_mut(&(*w, *i)) {
            n.native = None;
        }
    }
}

pub fn after_event(app: &mut App) {
    let gone: Vec<(u32, u32)> = app.ext.nav.tabs.keys().filter(|(w, i)| !app.windows.get(w).map(|x| x.tabs.contains_key(i)).unwrap_or(false)).copied().collect();
    for k in gone {
        app.ext.nav.tabs.remove(&k);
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

    fn after_event(&self, app: &mut App) {
        after_event(app)
    }

    fn on_view_created(&self, app: &mut App, key: &ViewKey) {
        on_view_created(app, key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn n(urls: &[&str], idx: usize) -> Native {
        Native { urls: urls.iter().map(|s| s.to_string()).collect(), idx }
    }
    #[test]
    fn native_steps() {
        assert_eq!(classify(None, &n(&["a"], 0)), Step::Baseline);
        assert_eq!(classify(Some(&n(&["a"], 0)), &n(&["a", "b"], 1)), Step::Push);
        assert_eq!(classify(Some(&n(&["a", "b"], 1)), &n(&["a", "c"], 1)), Step::Replace);
        assert_eq!(classify(Some(&n(&["a", "b"], 1)), &n(&["a", "b"], 0)), Step::Back);
        assert_eq!(classify(Some(&n(&["a", "b"], 0)), &n(&["a", "b"], 1)), Step::Forward);
        // Back then a new page: the forward branch is replaced.
        assert_eq!(classify(Some(&n(&["a", "b"], 0)), &n(&["a", "c"], 1)), Step::Push);
    }
    #[test]
    fn internal_pages_compare_by_token() {
        assert_eq!(tree_form("northstar://app/renderer/NewTab/index.html"), "home");
        assert_eq!(tree_form("about:blank"), NEWTAB);
        assert!(same_page("https://example.com/", "https://example.com/index.html"));
    }
}
