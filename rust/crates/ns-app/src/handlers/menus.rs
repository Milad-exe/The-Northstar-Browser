//! The app menu and the context menu overlays.

use serde_json::{json, Value};

use super::actions::run_action;
use crate::{
    app::{App, TabOpts, Target},
    ipc::{Call, Reply},
    overlays::{panel_bounds, Anchor, PANEL_RADIUS, W_MD},
    window::Bounds,
};

pub(super) fn route(app: &mut App, target: &Target, call: &Call, w: u32) -> Option<Reply> {
    let ch = call.channel.as_str();
    Some(match ch {
        // ── App menu overlay ─────────────────────────────────────────────────
        "open" => {
            if app.overlay_visible(w, "menu") {
                app.hide_overlay(w, "menu");
                if let Some(win) = app.windows.get(&w) {
                    win.emit("menu-closed", &[]);
                }
                return Some(Ok(Value::Null));
            }
            app.dismiss_popups(w, Some("menu"));
            let Some((cw, chh)) = app.windows.get(&w).map(|x| x.content_size()) else { return Some(Err("window".into())) };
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
            app.menu_closed(w, "menu");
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
            let Some((cw, chh)) = app.windows.get(&w).map(|x| x.content_size()) else { return Some(Err("window".into())) };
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
        _ => return None,
    })
}
