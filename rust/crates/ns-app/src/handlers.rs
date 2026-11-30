//! IPC channel router: the native ipc/*.js.
//!
//! Each arm answers one channel the preloads use. Channels that change
//! settings, read stores or drive other surfaces require a trusted sender
//! (an app-origin page) — the same rule as features/ipc-guard.js.

use serde_json::{json, Value};

use crate::{
    app::{App, TabOpts, Target},
    ipc::{Call, Kind, Reply, ViewKey},
    overlays::{panel_bounds, Anchor, PANEL_RADIUS, W_MD},
    window::Bounds,
};

/// Channels any page may use (the inert page behaviours in preload.js).
const PUBLIC: &[&str] = &[
    "ipc-guard:is-internal", "nav:mouse", "glance:from-page", "content-view-click", "link-preconnect",
    "page:scroll", "page-dirty", "page-pip", "passwords-get-for-origin", "passwords-offer",
    "hovercard:show", "hovercard:hide", "log:write",
    // An extension's popup page closing itself when it loses focus, and
    // reporting its size (features/extensions/toolbar.rs).
    "extensions-close-action-popup", "extensions-popup-size", "cosmetic-filter-state",
    // An extension's action state, read in its hidden page (features/extensions/live.rs).
    "extensions-live-state", "extensions-gone", "ext:devtools.tabIdSync",
    // Our helper extension's hidden page answering (features/extensions/helper.rs).
    "extensions-helper",
    // The store's own buttons; store.rs answers only a tab showing the store.
    "webstore:version", "webstore:status", "webstore:begin-install", "webstore:get-all", "webstore:set-enabled", "webstore:uninstall",
    // A web page's notifications (features/notify.rs checks the site's decision).
    "__ns:notify", "__ns:notify-close", "__ns:notify-reset",
];

pub fn route(app: &mut App, target: &Target, call: &Call) -> Reply {
    let r = route_inner(app, target, call);
    app.ensure_active_view(call.from.window());
    r
}

fn route_inner(app: &mut App, target: &Target, call: &Call) -> Reply {
    if !call.trusted && !PUBLIC.contains(&call.channel.as_str()) {
        log::warn!("ipc: refused {} from untrusted {:?}", call.channel, call.from);
        return Err("untrusted sender".into());
    }
    if let Some(r) = crate::features::route(app, target, call) {
        return r;
    }
    let w = call.from.window();
    let ch = call.channel.as_str();
    match ch {
        // ── Trust, settings, language ────────────────────────────────────────
        "ipc-guard:is-internal" => Ok(json!(call.trusted)),
        "settings-get-sync" => Ok(app.state.settings_payload()),
        "settings-get" => {
            let mut s = app.state.settings_payload();
            s["_version"] = json!(env!("CARGO_PKG_VERSION"));
            Ok(s)
        }
        "i18n-sync" => Ok(app.state.i18n()),
        "i18n:locales" => Ok(app.state.locales()),
        "settings-set" => {
            let key = call.str(0).to_string();
            let val = call.arg(1).clone();
            app.state.set(&key, val.clone());
            settings_side_effects(app, &key, &val);
            Ok(json!(true))
        }
        "is-private-window-sync" | "isPrivateWindow" => Ok(json!(app.windows.get(&w).map(|x| x.private).unwrap_or(false))),
        // A screen reader is on: the downloads panel must not close by itself.
        "downloads-a11y" => Ok(json!(screen_reader_on())),
        "log:write" => {
            log::debug!("[page] {} {}: {}", call.str(0), call.str(1), call.str(2));
            Ok(Value::Null)
        }

        // ── Window controls / frame ─────────────────────────────────────────
        "window-minimize" => with_win(app, w, |win| win.window.set_minimized(true)),
        "window-maximize" | "__ns:toggle-maximize" => {
            let r = with_win(app, w, |win| {
                let m = !win.window.is_maximized();
                win.window.set_maximized(m);
            });
            maximize_changed(app, w);
            r
        }
        "window-close" => {
            app.close_window(w);
            Ok(Value::Null)
        }
        "window-is-maximized" => Ok(json!(app.windows.get(&w).map(|x| x.window.is_maximized()).unwrap_or(false))),
        // The engine moves and resizes the frameless window itself.
        "__ns:drag" | "__ns:resize" => Ok(Value::Null),
        "newWindow" => {
            app.open_window(target, false);
            app.hide_overlay(w, "menu");
            Ok(Value::Null)
        }
        "newPrivateWindow" => {
            app.open_window(target, true);
            app.hide_overlay(w, "menu");
            Ok(Value::Null)
        }

        // ── Layout ───────────────────────────────────────────────────────────
        "chrome-height-changed" => {
            let h = call.arg(0).as_f64().unwrap_or(0.0).max(0.0);
            with_win(app, w, |win| {
                win.layout.chrome_extra_h = h;
                win.relayout();
            })
        }
        "sidebar:resize" | "sidebar:resize-commit" => {
            let width = clamp_sidebar(call.arg(0).as_f64().unwrap_or(256.0));
            let commit = ch == "sidebar:resize-commit";
            with_win(app, w, |win| {
                win.layout.sidebar_width = width;
                win.relayout();
                win.emit("sidebar-width-changed", &[json!(width)]);
                if commit {
                    win.emit("sidebar-resize-ended", &[json!(width)]);
                }
            })?;
            if commit {
                app.state.set("sidebarWidth", json!(width));
            }
            Ok(json!(width))
        }
        "sidebar:toggleCompact" => {
            let r = with_win(app, w, |win| {
                win.layout.compact = !win.layout.compact;
                win.relayout();
                win.emit("sidebar-compact-changed", &[json!(win.layout.compact)]);
            });
            r.map(|_| json!(app.windows.get(&w).map(|x| x.layout.compact).unwrap_or(false)))
        }
        // An inline input in the chrome (folder rename, space name) gets no
        // keystrokes until the chrome itself has focus.
        "chrome:focus" => {
            if let Some(win) = app.windows.get(&w) {
                let _ = win.chrome.focus();
            }
            Ok(Value::Null)
        }
        "page:focus" => with_win(app, w, |win| {
            if let Some(v) = win.active.and_then(|a| win.tabs.get(&a)).and_then(|t| t.view.as_ref()) {
                let _ = v.focus();
            }
        }),
        "tabs:visual-order" => {
            let order: Vec<u32> = call.arg(0).as_array().map(|a| a.iter().filter_map(|v| v.as_u64().map(|n| n as u32)).collect()).unwrap_or_default();
            with_win(app, w, |win| win.visual = order)
        }
        "reorderTabs" => {
            let order: Vec<u32> = call.arg(0).as_array().map(|a| a.iter().filter_map(|v| v.as_u64().map(|n| n as u32)).collect()).unwrap_or_default();
            with_win(app, w, |win| {
                let mut seen: Vec<u32> = order.into_iter().filter(|i| win.tabs.contains_key(i)).collect();
                for i in &win.order {
                    if !seen.contains(i) {
                        seen.push(*i);
                    }
                }
                win.order = seen;
            })
        }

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
            let i = call.idx(0).ok_or("index")?;
            Ok(json!(app.windows.get_mut(&w).map(|win| win.remove_tab(i)).unwrap_or(false)))
        }
        "switchTab" => {
            let i = call.idx(0).ok_or("index")?;
            Ok(json!(app.activate(w, i)))
        }
        "loadUrl" | "navigate-active-tab" => {
            let (i, url) = if ch == "loadUrl" {
                (call.idx(0), call.str(1).to_string())
            } else {
                (app.windows.get(&w).and_then(|x| x.active), call.str(0).to_string())
            };
            let i = i.ok_or("index")?;
            app.load_in_tab(w, i, &url);
            Ok(json!(true))
        }
        "goBack" | "goForward" | "reload" | "stopTab" => {
            let i = call.idx(0).ok_or("index")?;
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
            let i = call.idx(0).ok_or("index")?;
            Ok(json!(app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()).unwrap_or_default()))
        }
        "tab:duplicate" => {
            let i = call.idx(0).ok_or("index")?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()).unwrap_or_default();
            Ok(json!(app.create_tab(w, &url, TabOpts { active: true, after: Some(i), ..Default::default() })))
        }
        "pinTab" => {
            let i = call.idx(0).ok_or("index")?;
            with_win(app, w, |win| toggle_pin(win, i))?;
            Ok(json!(true))
        }
        "muteTab" => {
            let i = call.idx(0).ok_or("index")?;
            let mut muted = false;
            with_win(app, w, |win| {
                if let Some(t) = win.tabs.get_mut(&i) {
                    t.muted = !t.muted;
                    muted = t.muted;
                    if let Some(v) = &t.view {
                        crate::surface::set_muted(v, t.muted);
                    }
                }
                win.send_media(i);
            })?;
            Ok(json!(muted))
        }
        "tab:setLabel" | "tab:setIcon" => {
            let i = call.idx(0).ok_or("index")?;
            let v = call.arg(1).as_str().filter(|s| !s.is_empty()).map(String::from);
            let label = ch == "tab:setLabel";
            with_win(app, w, |win| {
                if let Some(t) = win.tabs.get_mut(&i) {
                    if label { t.label = v.clone() } else { t.icon = v.clone() }
                }
                if label {
                    win.send_tab_update(i);
                } else {
                    win.emit("tab-icon-changed", &[json!({"index": i, "icon": v})]);
                }
            })?;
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
            let i = call.idx(0).ok_or("index")?;
            Ok(json!(app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.home.clone())))
        }
        "tab:setHome" => {
            let i = call.idx(0).ok_or("index")?;
            let url = call.str(1).to_string();
            with_win(app, w, |win| {
                if let Some(t) = win.tabs.get_mut(&i) {
                    t.home = Some(url);
                }
            })
        }
        "tab:resetPinned" | "tab:closePinnedPage" => {
            let i = call.idx(0).ok_or("index")?;
            let home = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.home.clone());
            if let Some(h) = home {
                app.load_in_tab(w, i, &h);
            }
            Ok(json!(true))
        }
        "tabs:list-open" => {
            let Some(win) = app.windows.get(&w) else { return Ok(json!([])) };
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

        // ── App menu overlay ─────────────────────────────────────────────────
        "open" => {
            if app.overlay_visible(w, "menu") {
                app.hide_overlay(w, "menu");
                if let Some(win) = app.windows.get(&w) {
                    win.emit("menu-closed", &[]);
                }
                return Ok(Value::Null);
            }
            app.dismiss_popups(w, Some("menu"));
            let (cw, chh) = app.windows.get(&w).map(|x| x.content_size()).ok_or("window")?;
            let b = panel_bounds(cw, chh, Anchor::from(call.arg(0)), W_MD, 520.0, false);
            app.show_overlay(w, "menu", b, PANEL_RADIUS);
            if let Some(win) = app.windows.get(&w) {
                win.emit("menu-capture", &[json!(true)]);
            }
            Ok(Value::Null)
        }
        "menu-report-height" => {
            let h = call.arg(0).as_f64().unwrap_or(520.0);
            app.resize_overlay(w, "menu", h);
            Ok(Value::Null)
        }
        "close-menu" => {
            app.hide_overlay(w, "menu");
            if let Some(win) = app.windows.get(&w) {
                win.emit("menu-closed", &[]);
            }
            Ok(Value::Null)
        }
        "open-history-tab" | "open-bookmarks-tab" | "open-settings-tab" => {
            app.hide_overlay(w, "menu");
            let token = match ch {
                "open-history-tab" => "history".to_string(),
                "open-bookmarks-tab" => "bookmarks".to_string(),
                _ => match call.arg(0).as_str() {
                    Some(s) if !s.is_empty() => format!("settings/{s}"),
                    _ => "settings".to_string(),
                },
            };
            Ok(json!(app.create_tab(w, &token, TabOpts { active: true, ..Default::default() })))
        }
        "menu-zoom" => {
            let dir = call.str(0).to_string();
            run_action(app, target, w, match dir.as_str() { "in" => "zoom-in", "out" => "zoom-out", _ => "zoom-reset" });
            Ok(Value::Null)
        }
        "menu-find" => {
            app.hide_overlay(w, "menu");
            run_action(app, target, w, "find");
            Ok(Value::Null)
        }
        "menu-print" => {
            app.hide_overlay(w, "menu");
            run_action(app, target, w, "print");
            Ok(Value::Null)
        }

        // ── Context menu overlay ─────────────────────────────────────────────
        "ctxmenu:open" => {
            let mut data = call.arg(0).clone();
            let seq = app.next_seq();
            data["seq"] = json!(seq);
            let (cw, chh) = app.windows.get(&w).map(|x| x.content_size()).ok_or("window")?;
            app.ensure_overlay(w, "ctxmenu");
            if let Some(o) = app.windows.get_mut(&w).and_then(|x| x.overlays.get_mut("ctxmenu")) {
                o.state = data.clone();
            }
            app.show_overlay(w, "ctxmenu", Bounds { x: 0.0, y: 0.0, w: cw, h: chh }, 0);
            if let Some(win) = app.windows.get(&w) {
                win.emit("menu-capture", &[json!(true)]);
                win.emit_overlay("ctxmenu", "ctxmenu:data", &[data]);
                if let Some(o) = win.overlays.get("ctxmenu") {
                    let _ = o.view.focus();
                }
            }
            Ok(json!(true))
        }
        "ctxmenu:ready" => Ok(app.windows.get(&w).and_then(|x| x.overlays.get("ctxmenu")).map(|o| o.state.clone()).unwrap_or(Value::Null)),
        "ctxmenu:pick" | "ctxmenu:dismiss" => {
            let result = if ch == "ctxmenu:pick" { call.arg(0).clone() } else { Value::Null };
            app.hide_overlay(w, "ctxmenu");
            if let Some(win) = app.windows.get_mut(&w) {
                if let Some(o) = win.overlays.get_mut("ctxmenu") {
                    o.state = Value::Null;
                }
                win.emit("menu-capture", &[json!(false)]);
                win.emit("ctxmenu:picked", &[result]);
            }
            Ok(Value::Null)
        }

        // ── Omnibox suggestions overlay ──────────────────────────────────────
        "suggestions-open" | "suggestions-update" => {
            let p = call.arg(0);
            let bounds = &p["bounds"];
            let (l, t, wd) = (bounds["left"].as_f64().unwrap_or(0.0), bounds["top"].as_f64().unwrap_or(0.0), bounds["width"].as_f64().unwrap_or(400.0));
            const PAD_X: f64 = 20.0;
            const PANEL_H: f64 = 8.0 * 38.0 + 26.0 + 8.0;
            let b = Bounds { x: (l - PAD_X).floor(), y: t.floor().max(0.0), w: (wd + PAD_X * 2.0).floor(), h: PANEL_H };
            let data = json!({"items": p["items"], "activeIndex": p["activeIndex"], "query": p["query"], "engine": p["engine"]});
            let first = !app.overlay_visible(w, "suggestions");
            if first {
                app.show_overlay(w, "suggestions", b, 0);
                if let Some(win) = app.windows.get(&w) {
                    win.emit("suggestions-created", &[]);
                }
            }
            app.overlay_emit(w, "suggestions", "suggestions-data", vec![data]);
            Ok(json!(true))
        }
        "suggestions-close" => {
            app.hide_overlay(w, "suggestions");
            Ok(Value::Null)
        }
        "suggestions-select" => forward(app, w, "suggestion-selected", call.args.clone()),
        "suggestions-hover" => forward(app, w, "suggestion-hover", call.args.clone()),
        "suggestions-pointer-down" => forward(app, w, "suggestions-pointer-down", vec![]),

        _ => {
            if call.kind != Kind::Send {
                log::info!("ipc: unhandled {ch} {:?}", call.args);
            }
            Ok(Value::Null)
        }
    }
}

fn forward(app: &mut App, w: u32, channel: &str, args: Vec<Value>) -> Reply {
    if let Some(win) = app.windows.get(&w) {
        win.emit(channel, &args);
    }
    Ok(Value::Null)
}

fn with_win(app: &mut App, w: u32, f: impl FnOnce(&mut crate::window::BrowserWindow)) -> Reply {
    match app.windows.get_mut(&w) {
        Some(win) => {
            f(win);
            Ok(Value::Null)
        }
        None => Err("no window".into()),
    }
}

fn maximize_changed(app: &mut App, w: u32) {
    if let Some(win) = app.windows.get(&w) {
        let m = win.window.is_maximized();
        win.emit("window-maximize-changed", &[json!(m)]);
        let _ = win.chrome.evaluate_script(&format!("document.documentElement.dataset.maximized = '{m}';"));
    }
}

/// renderer/lib/util.js clampSidebarWidth.
fn screen_reader_on() -> bool {
    use windows::{
        core::BOOL,
        Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETSCREENREADER, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS},
    };
    let mut on = BOOL::default();
    let ok = unsafe { SystemParametersInfoW(SPI_GETSCREENREADER, 0, Some(&mut on as *mut BOOL as _), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) };
    ok.is_ok() && on.as_bool()
}

pub fn clamp_sidebar(w: f64) -> f64 {
    w.round().clamp(200.0, 480.0)
}

/// Pin or unpin tab `i`; a pin remembers the page it was pinned on.
fn toggle_pin(win: &mut crate::window::BrowserWindow, i: u32) {
    if let Some(t) = win.tabs.get_mut(&i) {
        t.pinned = !t.pinned;
        if t.pinned {
            t.home = Some(t.url.clone());
        }
    }
    win.emit("pin-tab", &[json!({"index": i})]);
}

/// Run `js` in window `w`'s chrome with the keyboard on it (Ctrl+E, Alt+F).
fn in_chrome(app: &App, w: u32, js: &str) {
    if let Some(win) = app.windows.get(&w) {
        let _ = win.chrome.focus();
        if let Err(e) = win.chrome.evaluate_script(js) {
            log::warn!("chrome script: {e}");
        }
    }
}

fn tab_command(app: &mut App, w: u32, i: u32, cmd: &str) {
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

fn settings_side_effects(app: &mut App, key: &str, val: &Value) {
    let ids: Vec<u32> = app.windows.keys().copied().collect();
    for w in ids {
        let Some(win) = app.windows.get_mut(&w) else { continue };
        match key {
            "tabBarSide" => {
                win.layout.top_strip = val.as_str() == Some("top");
                win.relayout();
                win.emit("tabbar-side-changed", &[val.clone()]);
            }
            "theme" => win.emit_all("theme-changed", &[val.clone()]),
            "utilityBar" => win.emit("utility-bar-changed", &[val.clone()]),
            "searchSuggestions" => win.emit("search-suggestions-changed", &[val.clone()]),
            _ => {}
        }
    }
}

/// A browser shortcut or menu command.
pub fn run_action(app: &mut App, target: &Target, w: u32, action: &str) {
    run_action_inner(app, target, w, action);
    app.ensure_active_view(w);
}

fn run_action_inner(app: &mut App, target: &Target, w: u32, action: &str) {
    let active = app.windows.get(&w).and_then(|x| x.active);
    match action {
        "new-tab" => {
            app.create_tab(w, "home", TabOpts { active: true, ..Default::default() });
        }
        "close-tab" => {
            if let (Some(a), Some(win)) = (active, app.windows.get_mut(&w)) {
                win.remove_tab(a);
            }
        }
        "reopen-closed" => {
            let c = app.windows.get_mut(&w).and_then(|x| x.closed.pop());
            if let Some(c) = c {
                app.create_tab(w, &c.url, TabOpts { active: true, workspace: Some(c.workspace), ..Default::default() });
            }
        }
        "new-window" => {
            app.open_window(target, false);
        }
        "new-private-window" => {
            app.open_window(target, true);
        }
        "focus-address" => {
            if let Some(win) = app.windows.get(&w) {
                let _ = win.chrome.focus();
                win.emit("focus-address-bar", &[]);
            }
        }
        "next-tab" | "prev-tab" => {
            let Some(win) = app.windows.get_mut(&w) else { return };
            let ws = win.workspace.clone();
            let order = win.drawn_order(&ws, active);
            if order.is_empty() {
                return;
            }
            let pos = active.and_then(|a| order.iter().position(|i| *i == a)).unwrap_or(0);
            let n = order.len();
            let next = if action == "next-tab" { (pos + 1) % n } else { (pos + n - 1) % n };
            win.show_tab(order[next]);
        }
        a if a.starts_with("select-") => {
            let Some(win) = app.windows.get_mut(&w) else { return };
            let ws = win.workspace.clone();
            let order = win.drawn_order(&ws, active);
            let pick = if a == "select-last" { order.last().copied() } else { a[7..].parse::<usize>().ok().and_then(|n| order.get(n - 1).copied()) };
            if let Some(p) = pick {
                win.show_tab(p);
            }
        }
        a if a.starts_with("space-") => {
            let n: usize = a[6..].parse().unwrap_or(1);
            if let Some(id) = app.state.profiles().get(n - 1).and_then(|p| p["id"].as_str()).map(String::from) {
                app.switch_workspace(w, &id);
            }
        }
        "reload" | "hard-reload" | "back" | "forward" => {
            if let Some(a) = active {
                tab_command(app, w, a, match action { "back" => "goBack", "forward" => "goForward", _ => "reload" });
            }
        }
        "downloads" => {
            if let Some(win) = app.windows.get(&w) {
                win.emit("downloads:shortcut-open", &[]);
            }
        }
        "history" => {
            app.create_tab(w, "history", TabOpts { active: true, ..Default::default() });
        }
        "settings" => {
            app.create_tab(w, "settings", TabOpts { active: true, ..Default::default() });
        }
        "tab-search" => {
            app.create_tab(w, "home", TabOpts { active: true, ..Default::default() });
        }
        "toggle-tab-bar-side" => {
            let next = if app.state.get("tabBarSide").as_str() == Some("top") { "side" } else { "top" };
            app.state.set("tabBarSide", json!(next));
            settings_side_effects(app, "tabBarSide", &json!(next));
        }
        "toggle-sidebar" => {
            if let Some(win) = app.windows.get_mut(&w) {
                win.layout.compact = !win.layout.compact;
                win.relayout();
                win.emit("sidebar-compact-changed", &[json!(win.layout.compact)]);
            }
        }
        "fullscreen" => {
            if let Some(win) = app.windows.get(&w) {
                let on = !win.window.is_fullscreen();
                win.window.set_fullscreen(on);
            }
        }
        "devtools" => {
            if let Some(v) = active.and_then(|a| app.windows.get(&w)?.tabs.get(&a)?.view.as_ref()) {
                v.open_devtools();
            }
        }
        "zoom-in" | "zoom-out" | "zoom-reset" => {
            app.zoom_active(w, action);
        }
        "print" => {
            if let Some(v) = active.and_then(|a| app.windows.get(&w)?.tabs.get(&a)?.view.as_ref()) {
                let _ = v.print();
            }
        }
        "split" => crate::features::layout::split::toggle(app, w),
        "new-private-tab" => {
            app.create_tab(w, "home", TabOpts { active: true, private: true, ..Default::default() });
        }
        // The current site in a fresh isolated container; a blank one when
        // the tab is not a web page.
        "isolated-instance" => {
            let url = active.and_then(|a| app.windows.get(&w)?.tabs.get(&a)).map(|t| t.url.clone()).filter(|u| u.starts_with("http://") || u.starts_with("https://"));
            let space = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_else(|| "1".into());
            let c = app.state.store.containers.create_for_url(url.as_deref().unwrap_or(""), &space);
            let profile = Some(crate::features::session::container_profile(&c.id));
            app.create_tab(w, url.as_deref().unwrap_or("home"), TabOpts { active: true, opener: active, profile, container: Some(c.id), ..Default::default() });
        }
        "close-window" => app.close_window(w),
        "minimize" => {
            if let Some(win) = app.windows.get(&w) {
                win.window.set_minimized(true);
            }
        }
        "duplicate-tab" => {
            let url = active.and_then(|a| app.windows.get(&w)?.tabs.get(&a)).map(|t| t.url.clone()).filter(|u| u != "newtab");
            if let Some(url) = url {
                app.create_tab(w, &url, TabOpts { active: true, after: active, ..Default::default() });
            }
        }
        "pin-tab" => {
            if let (Some(a), Some(win)) = (active, app.windows.get_mut(&w)) {
                toggle_pin(win, a);
            }
        }
        "space-prev" | "space-next" => {
            let ids: Vec<String> = app.state.profiles().iter().filter_map(|p| p["id"].as_str().map(String::from)).collect();
            let cur = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_default();
            if ids.len() > 1 {
                let i = ids.iter().position(|id| *id == cur).unwrap_or(0);
                let n = ids.len();
                let next = if action == "space-next" { (i + 1) % n } else { (i + n - 1) % n };
                app.switch_workspace(w, &ids[next]);
            }
        }
        "space-switcher" | "toggle-bookmark-bar" | "bookmark" => {
            if let Some(win) = app.windows.get(&w) {
                win.emit(
                    match action {
                        "space-switcher" => "open-space-switcher",
                        "bookmark" => "bookmark-add-from-bar",
                        a => a,
                    },
                    &[],
                );
            }
        }
        "clear-data" => {
            app.create_tab(w, "settings/privacy", TabOpts { active: true, ..Default::default() });
        }
        "bookmarks" | "home" => {
            app.create_tab(w, action, TabOpts { active: true, ..Default::default() });
        }
        // The address bar in search mode: a leading "?" makes the rest a search.
        "search-mode" => in_chrome(
            app,
            w,
            r#"try { const el = document.getElementById("searchBar"); if (el) { el.focus(); el.value = "?"; el.setSelectionRange(1, 1); el.dispatchEvent(new Event("input", { bubbles: true })); } } catch {}"#,
        ),
        "app-menu" => in_chrome(app, w, r#"document.getElementById("menu-btn")?.click()"#),
        "find-next" => crate::features::panels::find_step(app, w, "next"),
        "find-prev" => crate::features::panels::find_step(app, w, "previous"),
        // The page's source, in a new tab beside it.
        "view-source" => {
            let url = active.and_then(|a| app.windows.get(&w)?.tabs.get(&a)).map(|t| t.url.clone()).filter(|u| u.starts_with("http://") || u.starts_with("https://"));
            if let Some(url) = url {
                app.create_tab(w, &format!("view-source:{url}"), TabOpts { active: true, opener: active, ..Default::default() });
            }
        }
        "save-page" => {
            if let Err(e) = crate::features::tools::save_page::save(app, w) {
                log::warn!("save page: {e}");
            }
        }
        "bookmark-all" => {
            let space = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_else(|| "1".into());
            crate::features::library::add_all_tabs(app, w, &space);
        }
        "chrome-devtools" => {
            if let Some(win) = app.windows.get(&w) {
                win.chrome.open_devtools();
            }
        }
        // Handled where the key arrived (features/nav: F6).
        "cycle-focus" => {}
        other => log::debug!("action not implemented yet: {other}"),
    }
}
