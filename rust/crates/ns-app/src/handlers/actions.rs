//! Browser shortcuts and menu commands (`run_action`).

use serde_json::json;

use super::{settings::settings_side_effects, tabs::{tab_command, toggle_pin}};
use crate::app::{App, TabOpts, Target};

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
            if let Some(a) = active {
                app.close_tab_by_user(w, a);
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
                win.chrome.take_keyboard();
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
            // As in other browsers, F11 gives the page the whole screen: the
            // sidebar and toolbar go too (they stayed, the window merely
            // grown). F11 again brings them back.
            if let Some(win) = app.windows.get_mut(&w) {
                let on = !win.window.is_fullscreen();
                win.layout.html_fullscreen = on;
                win.window.set_fullscreen(on);
                win.relayout();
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

/// Run `js` in window `w`'s chrome with the keyboard on it (Ctrl+E, Alt+F).
fn in_chrome(app: &App, w: u32, js: &str) {
    if let Some(win) = app.windows.get(&w) {
        let _ = win.chrome.focus();
        if let Err(e) = win.chrome.evaluate_script(js) {
            log::warn!("chrome script: {e}");
        }
    }
}
