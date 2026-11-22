//! Bookmarks: the bookmarks-* channels (ipc/bookmarks.js), the bookmark
//! prompt overlay and the bar / manager context menus. Every mutation sends
//! `bookmarks-changed` to every surface of every window.

use serde_json::{json, Value};

use super::{
    broadcast_bookmarks,
    menu::{self, Act, Menu},
    space_of,
};
use crate::{
    app::{App, Target},
    ipc::{Call, Reply},
    overlays::{panel_bounds, Anchor, PANEL_RADIUS, W_MD},
};

const PROMPT_W: f64 = W_MD;
const PROMPT_H: f64 = 260.0;

pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    let space = space_of(app, &call.from);
    let w = call.from.window();
    let ch = call.channel.as_str();
    let r = match ch {
        "bookmarks-get" => Ok(Value::Array(app.state.store.bookmarks_for(&space).get_all())),
        "bookmarks-has" => Ok(json!(app.state.store.bookmarks_for(&space).has(call.str(0), None))),
        "bookmarks-add" => {
            let url = ns_core::url_security::sanitize_url(Some(call.str(0)));
            let added = app.state.store.bookmarks_for(&space).add(&url, call.str(1), None);
            changed(app, json!(added))
        }
        "bookmarks-remove" => {
            let ok = app.state.store.bookmarks_for(&space).remove(call.str(0), None);
            changed(app, json!(ok))
        }
        "bookmarks-remove-by-id" => {
            let ok = app.state.store.bookmarks_for(&space).remove_by_id(&id_arg(call.arg(0)));
            changed(app, json!(ok))
        }
        "bookmarks-update-title" => {
            app.state.store.bookmarks_for(&space).update_title(call.str(0), call.str(1));
            changed(app, json!(true))
        }
        "bookmarks-update-by-id" => {
            let updates = call.arg(1).as_object().cloned().unwrap_or_default();
            let ok = app.state.store.bookmarks_for(&space).update_by_id(&id_arg(call.arg(0)), &updates);
            changed(app, json!(ok))
        }
        "bookmarks-add-folder" => {
            let id = app.state.store.bookmarks_for(&space).add_folder(call.str(0));
            changed(app, json!(id))
        }
        "bookmarks-add-divider" => {
            let id = app.state.store.bookmarks_for(&space).add_divider();
            changed(app, json!(id))
        }
        "bookmarks-reorder" => {
            let ids = ids_arg(call.arg(0));
            app.state.store.bookmarks_for(&space).reorder(&ids);
            changed(app, json!(true))
        }
        "bookmarks-reorder-in-folder" => {
            let ok = app.state.store.bookmarks_for(&space).reorder_in_folder(&id_arg(call.arg(0)), &ids_arg(call.arg(1)));
            changed_if(app, ok)
        }
        "bookmarks-move-into-folder" => {
            let before = opt_id(call.arg(2));
            let ok = app.state.store.bookmarks_for(&space).move_into_folder(&id_arg(call.arg(0)), &id_arg(call.arg(1)), before.as_deref());
            changed_if(app, ok)
        }
        "bookmarks-move-out-of-folder" => {
            let before = opt_id(call.arg(2));
            let ok =
                app.state.store.bookmarks_for(&space).move_out_of_folder(&id_arg(call.arg(0)), &id_arg(call.arg(1)), before.as_deref());
            changed_if(app, ok)
        }
        "bookmarks-add-all-tabs" => Ok(add_all_tabs(app, w, &space)),
        "bookmark-prompt-open" => Ok(json!(open_prompt(app, call))),
        "bookmark-prompt-close" => Ok(json!(close_prompt(app, w))),
        "show-bookmark-bar-context-menu" => {
            let m = bar_menu(call.arg(0));
            menu::popup(app, target, w, m);
            Ok(Value::Null)
        }
        "show-bookmark-context-menu" => {
            let m = page_menu(call.str(0));
            menu::popup(app, target, w, m);
            Ok(Value::Null)
        }
        _ => return None,
    };
    Some(r)
}

fn changed(app: &App, v: Value) -> Reply {
    broadcast_bookmarks(app);
    Ok(v)
}

fn changed_if(app: &App, ok: bool) -> Reply {
    if ok {
        broadcast_bookmarks(app);
    }
    Ok(json!(ok))
}

/// Ids are strings, but older stores (and some pages) hand numbers over.
pub fn id_arg(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

fn opt_id(v: &Value) -> Option<String> {
    Some(id_arg(v)).filter(|s| !s.is_empty())
}

fn ids_arg(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().map(id_arg).filter(|s| !s.is_empty()).collect()).unwrap_or_default()
}

/// A node anywhere in the tree by id (findFolderDeep).
pub fn find_deep<'a>(items: &'a [Value], id: &str) -> Option<&'a Value> {
    for it in items {
        if id_arg(&it["id"]) == id {
            return Some(it);
        }
        if let Some(kids) = it["children"].as_array() {
            if let Some(f) = find_deep(kids, id) {
                return Some(f);
            }
        }
    }
    None
}

/// The bookmark URLs directly inside folder `id`.
pub fn folder_urls(app: &mut App, space: &str, id: &str) -> Vec<String> {
    let all = app.state.store.bookmarks_for(space).get_all();
    child_urls(&all, id)
}

pub fn child_urls(all: &[Value], id: &str) -> Vec<String> {
    find_deep(all, id)
        .and_then(|f| f["children"].as_array())
        .map(|kids| {
            kids.iter()
                .filter(|c| c["type"] == "bookmark")
                .filter_map(|c| c["url"].as_str().filter(|u| !u.is_empty()).map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

/// "Bookmark all tabs": a folder of the Space's web tabs (organize.js bookmarkAllTabs).
pub fn add_all_tabs(app: &mut App, w: u32, space: &str) -> Value {
    let Some(win) = app.windows.get(&w) else { return Value::Null };
    let items: Vec<(String, String)> = win
        .tabs_in_workspace(space)
        .iter()
        .filter_map(|i| win.tabs.get(i))
        .filter(|t| !t.private && (t.url.starts_with("http://") || t.url.starts_with("https://")))
        .map(|t| (t.url.clone(), if t.title.is_empty() { t.url.clone() } else { t.title.clone() }))
        .collect();
    if items.is_empty() {
        return Value::Null;
    }
    let name = format!("Tabs {}", local_date(ns_store::util::now_ms()));
    let id = app.state.store.bookmarks_for(space).add_folder_of_links(&name, &items);
    broadcast_bookmarks(app);
    json!(id)
}

/// m/d/yyyy for an epoch-ms instant (toLocaleDateString in en-US, UTC).
pub fn local_date(ms: i64) -> String {
    // Howard Hinnant's civil_from_days.
    let z = ms.div_euclid(86_400_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{m}/{d}/{y}")
}

// ── Bookmark prompt overlay ──────────────────────────────────────────────────

/// bookmark-prompt-open(bounds, url, title, hasObj, id, mode).
fn open_prompt(app: &mut App, call: &Call) -> bool {
    let w = call.from.window();
    let Some((cw, chh)) = app.windows.get(&w).map(|x| x.content_size()) else { return false };
    let b = &call.arg(0);
    let right = b["right"].as_f64().unwrap_or(cw).floor();
    let bottom = b["bottom"].as_f64().unwrap_or(0.0).floor();
    let top = b["top"].as_f64().unwrap_or(bottom).floor();
    let anchor = Anchor { left: right, right, top, bottom };
    let bounds = panel_bounds(cw, chh, Some(anchor), PROMPT_W, PROMPT_H, false);
    let init = json!({
        "url": call.arg(1), "title": call.arg(2), "hasObj": call.arg(3), "id": call.arg(4), "mode": call.arg(5),
    });
    app.dismiss_popups(w, Some("bookmarkprompt"));
    if !app.ensure_overlay(w, "bookmarkprompt") {
        return false;
    }
    // The page wires its buttons on every init, so give it a fresh document
    // each time (ipc/bookmarks.js reloads the view too).
    reload_overlay(app, w, "bookmarkprompt");
    app.show_overlay(w, "bookmarkprompt", bounds, PANEL_RADIUS);
    app.overlay_emit(w, "bookmarkprompt", "init-prompt", vec![init]);
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get("bookmarkprompt")) {
        let _ = o.view.focus();
    }
    true
}

/// Reload an overlay's page; pushes queue until it has loaded again.
fn reload_overlay(app: &mut App, w: u32, name: &str) {
    let Some(o) = app.windows.get_mut(&w).and_then(|x| x.overlays.get_mut(name)) else { return };
    if !o.loaded {
        return; // first load still in flight
    }
    let url = o.view.url().unwrap_or_default();
    if url.is_empty() {
        return;
    }
    o.loaded = false;
    o.pending.clear();
    if let Err(e) = o.view.load_url(&url) {
        log::warn!("library: reload {name}: {e}");
        o.loaded = true;
    }
}

fn close_prompt(app: &mut App, w: u32) -> bool {
    if !app.hide_overlay(w, "bookmarkprompt") {
        return false;
    }
    if let Some(win) = app.windows.get(&w) {
        let _ = win.chrome.focus();
        win.emit("bookmark-prompt-closed", &[]);
    }
    true
}

// ── Context menus ────────────────────────────────────────────────────────────

fn add_items(m: &mut Menu) {
    m.sep()
        .item("Add bookmark…", Act::Chrome("bookmark-add-from-bar", Value::Null))
        .item("Add folder…", Act::Chrome("bookmark-new-folder-prompt", Value::Null))
        .item("Add divider", Act::AddDivider)
        .sep()
        .accel("Open bookmarks manager", "CmdOrCtrl+Shift+O", Act::Manager);
}

/// The bookmark bar's right-click menu (showBookmarkBarContextMenu).
pub fn bar_menu(item: &Value) -> Menu {
    let ty = item["type"].as_str().unwrap_or("");
    let id = id_arg(&item["id"]);
    let url = item["url"].as_str().unwrap_or("").to_string();
    let title = item["title"].as_str().unwrap_or("").to_string();
    let mut m = Menu::default();
    match ty {
        "bookmark" => {
            m.item("Open", Act::Open(url.clone()))
                .item("Open in new tab", Act::NewTab(url.clone(), true))
                .item("Open in background tab", Act::NewTab(url.clone(), false))
                .item("Open in new window", Act::Window(vec![url.clone()], false))
                .item("Open in new private window", Act::Window(vec![url.clone()], true))
                .sep()
                .item("Edit…", Act::Chrome("bookmark-edit-prompt", json!({"id": id, "url": url, "title": title})))
                .item("Copy link address", Act::Copy(url))
                .item("Delete", Act::Remove { id, refresh: None, close: false });
            add_items(&mut m);
        }
        "folder" => {
            m.item("Open all in new window", Act::FolderWindow(id.clone(), false))
                .item("Open all in new private window", Act::FolderWindow(id.clone(), true))
                .item("Open all in new tabs", Act::FolderTabs(id.clone()))
                .sep()
                .item("Rename…", Act::Chrome("bookmark-folder-rename", json!({"id": id, "title": title})))
                .item("Delete", Act::Remove { id, refresh: None, close: false });
            add_items(&mut m);
        }
        "divider" => {
            m.item("Delete divider", Act::Remove { id, refresh: None, close: false });
        }
        _ => {
            let visible = item["bookmarkBarVisible"].as_bool().unwrap_or(false);
            m.item("Add bookmark…", Act::Chrome("bookmark-add-from-bar", Value::Null))
                .item("Add folder…", Act::Chrome("bookmark-new-folder-prompt", Value::Null))
                .item("Add divider", Act::AddDivider)
                .sep()
                .accel("Open bookmarks manager", "CmdOrCtrl+Shift+O", Act::Manager)
                .check("Show bookmarks bar", visible, "CmdOrCtrl+Shift+B", Act::Chrome("toggle-bookmark-bar", Value::Null));
        }
    }
    m
}

/// The bookmarks page's single-bookmark menu (show-bookmark-context-menu).
pub fn page_menu(url: &str) -> Menu {
    let u = url.to_string();
    let mut m = Menu::default();
    m.item("Open in new tab", Act::NewTab(u.clone(), true))
        .item("Open in background tab", Act::NewTab(u.clone(), false))
        .item("Open in new window", Act::Window(vec![u.clone()], false))
        .item("Open in new private window", Act::Window(vec![u.clone()], true))
        .sep()
        .item("Copy link address", Act::Copy(u.clone()))
        .sep()
        .item("Delete", Act::RemoveUrl(u));
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> Vec<Value> {
        vec![
            json!({"type": "bookmark", "id": "a", "url": "https://a/"}),
            json!({"type": "folder", "id": "f", "title": "F", "children": [
                {"type": "bookmark", "id": "b", "url": "https://b/"},
                {"type": "divider", "id": "d"},
                {"type": "folder", "id": "g", "children": [{"type": "bookmark", "id": "c", "url": "https://c/"}]},
            ]}),
        ]
    }

    #[test]
    fn finds_nested_nodes() {
        let t = tree();
        assert_eq!(find_deep(&t, "c").unwrap()["url"], "https://c/");
        assert!(find_deep(&t, "zz").is_none());
        assert_eq!(child_urls(&t, "f"), vec!["https://b/"]);
        assert_eq!(child_urls(&t, "g"), vec!["https://c/"]);
        assert!(child_urls(&t, "a").is_empty());
    }

    #[test]
    fn ids_accept_numbers() {
        assert_eq!(id_arg(&json!(12)), "12");
        assert_eq!(id_arg(&json!("x")), "x");
        assert_eq!(opt_id(&Value::Null), None);
        assert_eq!(ids_arg(&json!(["a", 2, null])), vec!["a", "2"]);
    }

    #[test]
    fn dates() {
        assert_eq!(local_date(0), "1/1/1970");
        assert_eq!(local_date(1_795_219_200_000), "11/21/2026");
        assert_eq!(local_date(951_782_400_000), "2/29/2000");
    }

    #[test]
    fn bar_menus_match_the_electron_rows() {
        let m = bar_menu(&json!({"type": "bookmark", "id": "a", "url": "https://a/", "title": "A"}));
        let labels: Vec<&str> = m.rows.iter().filter_map(|r| r["label"].as_str()).collect();
        assert_eq!(labels[0], "Open");
        assert!(labels.contains(&"Copy link address"));
        assert_eq!(labels.last(), Some(&"Open bookmarks manager"));
        assert_eq!(m.rows.len(), m.acts.len());
        let bg = bar_menu(&json!({"type": "bar-bg", "bookmarkBarVisible": true}));
        assert_eq!(bg.rows.last().unwrap()["checked"], true);
        assert_eq!(bar_menu(&json!({"type": "divider", "id": "d"})).rows.len(), 1);
    }
}
