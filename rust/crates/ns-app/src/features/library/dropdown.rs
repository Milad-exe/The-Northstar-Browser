//! The bookmark bar's folder dropdown overlay ("folderdropdown"), its context
//! menu and dragging a bookmark out of it onto the bar (ipc/folder-dropdown.js).

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use serde_json::{json, Value};

use super::{
    bookmarks::{find_deep, id_arg},
    menu::{self, Act, Menu},
    space_of,
};
use crate::{
    app::{post, App, TabOpts, Target},
    event::UserEvent,
    ipc::{Call, Reply},
    overlays::{panel_bounds, Anchor, PANEL_RADIUS, W_SM},
    surface,
};

const NAME: &str = "folderdropdown";
const MAX_H: f64 = 500.0;
/// Cursor poll while a bookmark is dragged out of the dropdown.
const DRAG_POLL: Duration = Duration::from_millis(30);
/// Backstop for a drag whose end never reaches us.
const DRAG_MAX: Duration = Duration::from_secs(20);

pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    Some(match call.channel.as_str() {
        "folder-dropdown-open" => Ok(json!(open(app, w, call.arg(0), call.arg(1)))),
        "folder-dropdown-close" => {
            close(app, w);
            focus_chrome(app, w);
            Ok(Value::Null)
        }
        "folder-dropdown-raise" => {
            if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get(NAME)) {
                surface::raise(&o.view);
            }
            Ok(Value::Null)
        }
        "folder-dropdown-update-bounds" => {
            update_bounds(app, w, call.arg(0).as_f64().unwrap_or(W_SM), call.arg(1).as_f64().unwrap_or(MAX_H));
            Ok(Value::Null)
        }
        "folder-dropdown-navigate" | "folder-dropdown-new-tab" => {
            close(app, w);
            focus_chrome(app, w);
            let url = ns_core::url_security::sanitize_url(Some(call.str(0)));
            let active = app.windows.get(&w).and_then(|x| x.active);
            match (call.channel.as_str(), active) {
                ("folder-dropdown-navigate", Some(a)) => app.load_in_tab(w, a, &url),
                ("folder-dropdown-navigate", None) => {
                    app.create_tab(w, &url, TabOpts { active: true, ..Default::default() });
                }
                _ => {
                    app.create_tab(w, &url, TabOpts { active: false, opener: active, ..Default::default() });
                }
            }
            Ok(Value::Null)
        }
        "folder-dropdown-ctx-menu" => {
            let m = ctx_menu(call.arg(0));
            menu::popup(app, target, w, m);
            Ok(Value::Null)
        }
        "folder-dropdown-drag-start" => {
            drag_start(app, w, call.arg(0).clone(), call.arg(1).clone());
            Ok(Value::Null)
        }
        "folder-dropdown-drag-end" | "extern-bookmark-drop" => {
            let dw = app.ext.library.drag.as_ref().map(|(dw, _)| *dw).unwrap_or(w);
            stop_drag(app);
            if let Some(win) = app.windows.get(&dw) {
                win.emit("extern-bookmark-drag-end", &[]);
            }
            Ok(Value::Null)
        }
        _ => return None,
    })
}

fn focus_chrome(app: &App, w: u32) {
    if let Some(win) = app.windows.get(&w) {
        let _ = win.chrome.focus();
    }
}

/// Open (or, for the folder already open, toggle closed) the dropdown.
fn open(app: &mut App, w: u32, anchor: &Value, folder: &Value) -> bool {
    let id = id_arg(&folder["id"]);
    let showing = app.overlay_visible(w, NAME);
    if showing && app.ext.library.dropdown.get(&w) == Some(&id) {
        close(app, w);
        focus_chrome(app, w);
        return true;
    }
    close(app, w);
    let Some((cw, chh)) = app.windows.get(&w).map(|x| x.content_size()) else { return false };
    let children = folder["children"].as_array().cloned().unwrap_or_default();
    let b = panel_bounds(cw, chh, Anchor::from(anchor), W_SM, initial_height(&children), true);
    app.dismiss_popups(w, Some(NAME));
    app.show_overlay(w, NAME, b, PANEL_RADIUS);
    if !app.overlay_visible(w, NAME) {
        return false;
    }
    app.ext.library.dropdown.insert(w, id.clone());
    let title = folder["title"].as_str().filter(|t| !t.is_empty()).unwrap_or("Folder");
    app.overlay_emit(w, NAME, "folder-dropdown-init", vec![json!({"children": children, "folderId": folder["id"], "title": title})]);
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get(NAME)) {
        let _ = o.view.focus();
    }
    true
}

/// First-frame height estimate; the page measures itself and reports back.
pub fn initial_height(children: &[Value]) -> f64 {
    let dividers = children.iter().filter(|c| c["type"] == "divider").count();
    let items = (children.len() - dividers).max(1);
    ((items * 32 + dividers * 9 + 8) as f64).min(480.0)
}

pub fn close(app: &mut App, w: u32) {
    app.ext.library.dropdown.remove(&w);
    app.hide_overlay(w, NAME);
}

fn update_bounds(app: &mut App, w: u32, width: f64, height: f64) {
    let Some(win) = app.windows.get_mut(&w) else { return };
    let (cw, _) = win.content_size();
    let scale = win.scale();
    let Some(o) = win.overlays.get_mut(NAME) else { return };
    o.bounds.w = width;
    o.bounds.h = height.min(MAX_H);
    if o.bounds.x + o.bounds.w > cw {
        o.bounds.x = (cw - o.bounds.w).max(0.0);
    }
    let _ = o.view.set_bounds(o.bounds.rect());
    surface::round(&o.view, o.bounds.w as i32, o.bounds.h as i32, PANEL_RADIUS, scale);
}

/// Re-send one folder's children to the open dropdown (refreshPanel).
pub fn refresh_panel(app: &mut App, w: u32, folder_id: &str, rename_id: Option<&str>) {
    if !app.overlay_visible(w, NAME) {
        return;
    }
    let space = space_of(app, &crate::ipc::ViewKey::Chrome(w));
    let all = app.state.store.bookmarks_for(&space).get_all();
    let Some(folder) = find_deep(&all, folder_id) else { return };
    let data = json!({"folderId": folder["id"], "children": folder["children"].as_array().cloned().unwrap_or_default(), "renameId": rename_id});
    app.overlay_emit(w, NAME, "folder-dropdown-refresh-panel", vec![data]);
}

/// The dropdown's right-click menu (showFolderDropdownContextMenu).
pub fn ctx_menu(item: &Value) -> Menu {
    let ty = item["type"].as_str().unwrap_or("");
    let id = id_arg(&item["id"]);
    let url = item["url"].as_str().unwrap_or("").to_string();
    let title = item["title"].as_str().unwrap_or("").to_string();
    let parent = Some(id_arg(&item["parentFolderId"])).filter(|s| !s.is_empty());
    let add_here = |m: &mut Menu| {
        if let Some(p) = &parent {
            m.sep().item("New Folder Here", Act::AddFolderInto(p.clone())).item("New Divider Here", Act::AddDividerInto(p.clone()));
        }
    };
    let mut m = Menu::default();
    match ty {
        "bookmark" => {
            m.item("Open", Act::CloseDropdown(Box::new(Act::Open(url.clone()))))
                .item("Open in New Tab", Act::CloseDropdown(Box::new(Act::NewTab(url.clone(), true))))
                .item("Open in Background", Act::NewTab(url.clone(), false))
                .sep()
                .item(
                    "Edit",
                    Act::CloseDropdown(Box::new(Act::Chrome("bookmark-edit-prompt", json!({"id": id, "url": url, "title": title})))),
                )
                .item("Delete", Act::Remove { id, refresh: parent.clone(), close: false });
            add_here(&mut m);
        }
        "folder" => {
            m.item("Open All in New Tabs", Act::FolderTabs(id.clone()))
                .sep()
                .item("Rename", Act::StartRename(id.clone(), title))
                .item("Delete", Act::Remove { id, refresh: parent.clone(), close: parent.is_none() });
            add_here(&mut m);
        }
        "folder-bg" => {
            m.item("New Folder Here", Act::AddFolderInto(id.clone()))
                .item("New Divider Here", Act::AddDividerInto(id.clone()))
                .sep()
                .item("Rename", Act::StartRename(id.clone(), title))
                .item("Delete", Act::Remove { id, refresh: None, close: true });
        }
        "divider" => {
            m.item("Delete Divider", Act::Remove { id, refresh: parent.clone(), close: false });
            add_here(&mut m);
        }
        _ => {}
    }
    m
}

// ── Dragging a bookmark out onto the bar ─────────────────────────────────────

/// HTML drag events don't cross views, so the bar is told where the pointer
/// is from here while the drag lasts.
fn drag_start(app: &mut App, w: u32, id: Value, folder_id: Value) {
    stop_drag(app);
    // Out of the way, but the page stays alive: it reports the drag's end.
    app.ext.library.dropdown.remove(&w);
    app.hide_overlay(w, NAME);
    if let Some(win) = app.windows.get(&w) {
        win.emit("extern-bookmark-drag-start", &[id, folder_id]);
    }
    let stop = Arc::new(AtomicBool::new(false));
    app.ext.library.drag = Some((w, stop.clone()));
    let proxy = app.proxy.clone();
    let started = std::thread::Builder::new().name("bookmark-drag".into()).spawn(move || {
        let t0 = Instant::now();
        while !stop.load(Ordering::Relaxed) {
            if t0.elapsed() > DRAG_MAX {
                post(&proxy, UserEvent::Feature("library", "drag-timeout".into(), json!(w)));
                return;
            }
            post(&proxy, UserEvent::Feature("library", "drag-poll".into(), json!(w)));
            std::thread::sleep(DRAG_POLL);
        }
    });
    if let Err(e) = started {
        log::warn!("library: drag poll thread: {e}");
    }
}

pub fn stop_drag(app: &mut App) {
    if let Some((_, stop)) = app.ext.library.drag.take() {
        stop.store(true, Ordering::Relaxed);
    }
}

pub fn drag_poll(app: &mut App, data: &Value) {
    let Some(w) = data.as_u64().map(|v| v as u32) else { return };
    if app.ext.library.drag.as_ref().map(|(dw, _)| *dw) != Some(w) {
        return;
    }
    let Some(win) = app.windows.get(&w) else {
        stop_drag(app);
        return;
    };
    let mut p = windows::Win32::Foundation::POINT::default();
    // SAFETY: GetCursorPos only writes the POINT we pass.
    if unsafe { windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut p) }.is_err() {
        return;
    }
    let Ok(o) = win.window.inner_position() else { return };
    let s = win.scale();
    let (x, y) = (((p.x - o.x) as f64 / s).round(), ((p.y - o.y) as f64 / s).round());
    win.emit("extern-bookmark-drag-position", &[json!(x), json!(y)]);
}

pub fn drag_timeout(app: &mut App) {
    let w = app.ext.library.drag.as_ref().map(|(w, _)| *w);
    log::debug!("library: bookmark drag never reported its end; stopping");
    stop_drag(app);
    if let Some(win) = w.and_then(|w| app.windows.get(&w)) {
        win.emit("extern-bookmark-drag-end", &[]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn height_estimate() {
        assert_eq!(initial_height(&[]), 40.0);
        let kids = vec![json!({"type": "bookmark"}), json!({"type": "divider"}), json!({"type": "folder"})];
        assert_eq!(initial_height(&kids), (2 * 32 + 9 + 8) as f64);
        let many: Vec<Value> = (0..40).map(|_| json!({"type": "bookmark"})).collect();
        assert_eq!(initial_height(&many), 480.0);
    }

    #[test]
    fn ctx_menu_scopes_add_here_to_the_parent() {
        let m = ctx_menu(&json!({"type": "bookmark", "id": "b", "url": "https://b/", "parentFolderId": "f"}));
        assert!(m.acts.contains(&Some(Act::AddFolderInto("f".into()))));
        assert!(m.acts.contains(&Some(Act::Remove { id: "b".into(), refresh: Some("f".into()), close: false })));
        let top = ctx_menu(&json!({"type": "folder", "id": "g"}));
        assert!(top.acts.contains(&Some(Act::Remove { id: "g".into(), refresh: None, close: true })));
        assert!(ctx_menu(&json!({"type": "nope"})).rows.is_empty());
    }
}
