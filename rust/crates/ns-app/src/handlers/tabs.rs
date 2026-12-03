//! Tabs, spaces, folders and essentials, and the page behaviours every
//! page reports (clicks, mouse back/forward).

use serde_json::{json, Value};

use super::with_win;
use crate::{
    app::{App, TabOpts, Target},
    ipc::{Call, Reply, ViewKey},
};

pub(super) fn route(app: &mut App, target: &Target, call: &Call, w: u32) -> Option<Reply> {
    let ch = call.channel.as_str();
    Some(match ch {
        // ── Tabs ─────────────────────────────────────────────────────────────
        "tabs:new-page" | "menu-new-tab" => {
            app.hide_overlay(w, "menu");
            Ok(json!(app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })))
        }
        "addTab" => Ok(json!(app.create_tab(w, "newtab", TabOpts { active: true, ..Default::default() }))),
        "addPrivateTab" => {
            app.hide_overlay(w, "menu");
            Ok(json!(app.create_tab(w, "home", TabOpts { active: true, private: true, ..Default::default() })))
        }
        "addTabLazy" => Ok(json!(app.create_tab(w, call.str(0), TabOpts::default()))),
        "tab:openAt" => {
            let after = call.arg(1).as_i64().filter(|v| *v >= 0).map(|v| v as u32);
            let folder = call.arg(2).as_str().map(String::from);
            let active = call.arg(3).as_bool() != Some(false);
            Ok(json!(app.create_tab(w, call.str(0), TabOpts { active, after, folder, ..Default::default() })))
        }
        "open-url-in-new-tab" => {
            let active = call.arg(1).as_bool().unwrap_or(true);
            Ok(json!(app.create_tab(w, call.str(0), TabOpts { active, ..Default::default() })))
        }
        "open-url-in-new-window" => {
            if let Some(nw) = app.open_window(target, false) {
                app.pending_url(nw, call.str(0));
            }
            Ok(Value::Null)
        }
        "removeTab" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            Ok(json!(app.close_tab_by_user(w, i)))
        }
        "switchTab" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            Ok(json!(app.activate(w, i)))
        }
        "loadUrl" | "navigate-active-tab" => {
            let (i, url) = if ch == "loadUrl" {
                (call.idx(0), call.str(1).to_string())
            } else {
                (app.windows.get(&w).and_then(|x| x.active), call.str(0).to_string())
            };
            let Some(i) = i else { return Some(Err("index".into())) };
            app.load_in_tab(w, i, &url);
            // Entered in the address field: the keyboard goes to the page,
            // as in other browsers (Space and Page Down scroll it at once).
            if app.windows.get(&w).and_then(|x| x.active) == Some(i) {
                app.refocus_page(w);
            }
            Ok(json!(true))
        }
        "goBack" | "goForward" | "reload" | "stopTab" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            tab_command(app, w, i, ch);
            Ok(Value::Null)
        }
        "active-tab-go-back" => {
            if let Some(i) = app.windows.get(&w).and_then(|x| x.active) {
                tab_command(app, w, i, "goBack");
            }
            Ok(Value::Null)
        }
        "getTabUrl" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            Ok(json!(app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()).unwrap_or_default()))
        }
        "tab:duplicate" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()).unwrap_or_default();
            Ok(json!(app.create_tab(w, &url, TabOpts { active: true, after: Some(i), ..Default::default() })))
        }
        "pinTab" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            if let Err(e) = with_win(app, w, |win| toggle_pin(win, i)) {
                return Some(Err(e));
            }
            Ok(json!(true))
        }
        "muteTab" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            let mut muted = false;
            if let Err(e) = with_win(app, w, |win| {
                if let Some(t) = win.tabs.get_mut(&i) {
                    t.muted = !t.muted;
                    muted = t.muted;
                    if let Some(v) = &t.view {
                        crate::surface::set_muted(v, t.muted);
                    }
                }
                win.send_media(i);
            }) {
                return Some(Err(e));
            }
            Ok(json!(muted))
        }
        "tab:setLabel" | "tab:setIcon" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            let v = call.arg(1).as_str().filter(|s| !s.is_empty()).map(String::from);
            let label = ch == "tab:setLabel";
            if let Err(e) = with_win(app, w, |win| {
                if let Some(t) = win.tabs.get_mut(&i) {
                    if label { t.label = v.clone() } else { t.icon = v.clone() }
                }
                if label {
                    win.send_tab_update(i);
                } else {
                    win.emit("tab-icon-changed", &[json!({"index": i, "icon": v})]);
                }
            }) {
                return Some(Err(e));
            }
            Ok(json!(true))
        }
        "tab:reopenClosed" => {
            let closed = app.windows.get_mut(&w).and_then(|x| x.closed.pop());
            Ok(match closed {
                Some(c) => json!(app.create_tab(w, &c.url, TabOpts { active: true, workspace: Some(c.workspace), ..Default::default() })),
                None => Value::Null,
            })
        }
        "tab:getHome" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            Ok(json!(app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.home.clone())))
        }
        "tab:setHome" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            let url = call.str(1).to_string();
            with_win(app, w, |win| {
                if let Some(t) = win.tabs.get_mut(&i) {
                    t.home = Some(url);
                }
            })
        }
        "tab:resetPinned" | "tab:closePinnedPage" => {
            let Some(i) = call.idx(0) else { return Some(Err("index".into())) };
            let home = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.home.clone());
            if let Some(h) = home {
                app.load_in_tab(w, i, &h);
            }
            Ok(json!(true))
        }
        "tabs:list-open" => {
            let Some(win) = app.windows.get(&w) else { return Some(Ok(json!([]))) };
            let ws = win.workspace.clone();
            let order = win.drawn_order(&ws, None);
            Ok(Value::Array(order.iter().filter_map(|i| {
                let (url, title) = win.display(*i);
                win.tabs.get(i).map(|_| json!({"index": i, "url": url, "title": title}))
            }).collect()))
        }
        "tabs:search-done" => {
            let pick = call.idx(0);
            let from = if let ViewKey::Tab(_, t) = call.from { Some(t) } else { None };
            if let Some(win) = app.windows.get_mut(&w) {
                if let Some(f) = from {
                    win.remove_tab(f);
                }
                if let Some(p) = pick {
                    win.show_tab(p);
                }
            }
            Ok(Value::Null)
        }
        "tab:unload" | "tab:unloadWorkspace" => Ok(Value::Null),

        // ── Spaces, folders, essentials ──────────────────────────────────────
        "profiles:current" => {
            let ws = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_else(|| "1".into());
            Ok(app.state.profile(&ws))
        }
        "profiles:list" => Ok(Value::Array(app.state.profiles())),
        "workspaces:switch" => {
            let id = call.str(0).to_string();
            app.switch_workspace(w, &id);
            Ok(Value::Null)
        }
        "essentials:list" => Ok(json!([])),
        "folders:list" => Ok(app.folders_payload(w)),
        "containers:listNamed" | "containers:profiles"
        | "downloads-get" | "bookmarks-get" | "history-get" | "history-search"
        | "extensions-list" | "devtools-panels-list" => Ok(json!([])),
        "bookmarks-has" => Ok(json!(false)),
        "favicon-cached" | "favicon-fetch" | "favicon-remote" => Ok(json!("")),
        "getPersistMode" => Ok(json!(app.state.get("persistAllTabs").as_bool().unwrap_or(false))),

        // ── Page behaviours ──────────────────────────────────────────────────
        "content-view-click" => {
            app.dismiss_popups(w, None);
            // The chrome hears about clicks in its pages (it closes its own
            // dropdowns and leaves the address bar) — never about its own:
            // the chrome's page runs the same preload, and echoing its click
            // back blurred the address bar it had just focused (ipc/menu.js).
            if !matches!(call.from, ViewKey::Chrome(_)) {
                if let Some(win) = app.windows.get(&w) {
                    win.emit("content-clicked", &[]);
                }
            }
            Ok(Value::Null)
        }
        "window-click" => {
            app.dismiss_popups(w, None);
            Ok(Value::Null)
        }
        "nav:mouse" => {
            if let ViewKey::Tab(_, i) = call.from {
                tab_command(app, w, i, if call.str(0) == "back" { "goBack" } else { "goForward" });
            }
            Ok(Value::Null)
        }
        "page-dirty" | "page-pip"
        | "hovercard:show" | "hovercard:hide"
        | "folder-dropdown-close" | "overlay:leave-done" => Ok(Value::Null),
        _ => return None,
    })
}

/// Pin or unpin tab `i`; a pin remembers the page it was pinned on.
pub(super) fn toggle_pin(win: &mut crate::window::BrowserWindow, i: u32) {
    if let Some(t) = win.tabs.get_mut(&i) {
        t.pinned = !t.pinned;
        if t.pinned {
            t.home = Some(t.url.clone());
        }
    }
    win.emit("pin-tab", &[json!({"index": i})]);
}

pub(super) fn tab_command(app: &mut App, w: u32, i: u32, cmd: &str) {
    // Back/forward run off the tab's own history tree (features/nav).
    if cmd == "goBack" || cmd == "goForward" {
        crate::features::nav::go(app, w, i, if cmd == "goBack" { -1 } else { 1 });
        return;
    }
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) else { return };
    let r = match cmd {
        "goBack" => v.go_back(),
        "goForward" => v.go_forward(),
        "reload" => v.reload(),
        _ => {
            crate::surface::stop(v);
            Ok(())
        }
    };
    if let Err(e) = r {
        log::warn!("{cmd}: {e}");
    }
}
