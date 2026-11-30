//! Feature area: tools — smaller browser features with no area of their own.
//!
//! - `cosmetic`  — cosmetic ad hiding in web tabs (`cosmetic-filter-state`)
//! - `save_page` — the app menu's "Save page as…"
//! - `spell`     — spell check languages and the custom dictionary
//! - `menubar`   — the Alt menu bar's menus
//! - `clear`     — clearing cache, cookies and site data in the engine
//!
//! And four small channels: the window's pending notice (`notices:pending`,
//! the default-browser offer) and a dismissed one being remembered
//! (`notice-dismissed`), the omnibox's suggestions panel is made ahead of the
//! first keystroke (`suggestions-warm`), and a press on the page closes the
//! chrome's own open menus (`chrome-menu-open` / `-close`).
//!
//! Two channels of the Electron build are answered as unavailable:
//! `google-login` (an OAuth sign-in nothing in the UI calls, which the
//! provider refuses in embedded browsers) and `devtools-panel-open`: the
//! engine's own DevTools window runs extensions' `devtools_page`s and shows
//! their panels, so the Electron build's stand-in host (a panel in the side
//! column) is not needed — `devtools-panels-list` lists none, and
//! `ext:devtools.tabIdSync` (asked only by that build's extension polyfill,
//! which does not exist here) answers -1.

pub mod clear;
pub mod cosmetic;
pub mod menubar;
pub mod save_page;
pub mod spell;

use serde_json::{json, Value};

use crate::{
    app::{App, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
};

#[derive(Default)]
pub struct State {
    pub menubar: menubar::State,
    pub spell: spell::State,
    /// Windows whose chrome has a menu of its own open.
    pub chrome_menu: std::collections::HashSet<u32>,
}

pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    match call.channel.as_str() {
        "google-login" => return Some(Ok(json!({"success": false, "error": "not available in this build"}))),
        "devtools-panel-open" => return Some(Ok(json!({"ok": false, "error": "Extension panels are in DevTools (F12)"}))),
        "ext:devtools.tabIdSync" => return Some(Ok(json!(-1))),
        "notice-dismissed" => {
            let id: String = call.str(0).chars().take(40).collect();
            let mut seen: Vec<Value> = app.state.get("dismissedNotices").as_array().cloned().unwrap_or_default();
            if !id.is_empty() && !seen.iter().any(|v| v.as_str() == Some(id.as_str())) {
                seen.push(json!(id));
                app.state.set("dismissedNotices", Value::Array(seen));
            }
            return Some(Ok(Value::Null));
        }
        // Offer to become the default browser once, where the answer is kept
        // (ipc/user-data.js).
        "notices:pending" => {
            let dismissed = app.state.get("dismissedNotices").as_array().is_some_and(|a| a.iter().any(|v| v.as_str() == Some("default-browser")));
            let offer = !dismissed && crate::features::looks::default_browser::should_offer();
            return Some(Ok(if offer { json!([{"id": "default-browser"}]) } else { json!([]) }));
        }
        "suggestions-warm" => return Some(Ok(json!(app.ensure_overlay(call.from.window(), "suggestions")))),
        "chrome-menu-open" | "chrome-menu-close" => {
            let w = call.from.window();
            if call.channel == "chrome-menu-open" {
                app.ext.tools.chrome_menu.insert(w);
            } else {
                app.ext.tools.chrome_menu.remove(&w);
            }
            return Some(Ok(Value::Null));
        }
        // Observed, not answered: the shell's own arm also runs.
        "content-view-click" => {
            let w = call.from.window();
            if app.ext.tools.chrome_menu.remove(&w) {
                if let Some(win) = app.windows.get(&w) {
                    win.emit("close-chrome-menus", &[]);
                }
            }
        }
        _ => {}
    }
    cosmetic::route(app, call)
        .or_else(|| save_page::route(app, call))
        .or_else(|| spell::route(app, call))
        .or_else(|| menubar::route(app, target, call))
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    match ev {
        UserEvent::Feature("tools", kind, d) => match kind.as_str() {
            "page-saved" => {
                let id = d["id"].as_u64().unwrap_or(0);
                app.answer(id, Value::Bool(d["ok"].as_bool().unwrap_or(false)));
            }
            "menubar" => menubar::on_feature(app, d),
            other => log::debug!("tools: unknown event {other}"),
        },
        UserEvent::LoadFinished(key @ ViewKey::Tab(..), _) => spell::on_tab_loaded(app, key),
        _ => {}
    }
}

pub fn on_window_ready(app: &mut App, _target: &Target, _w: u32) {
    spell::on_window_ready(app);
}

pub fn on_tick(app: &mut App, _target: &Target) {
    menubar::on_tick(app);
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

    fn on_setting(&self, app: &mut App, key: &str, value: &Value) {
        cosmetic::on_setting(app, key, value)
    }
}
