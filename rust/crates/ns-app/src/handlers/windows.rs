//! The window's controls and frame, and its layout (sidebar, chrome height,
//! focus between chrome and page, the drawn tab order).

use serde_json::{json, Value};

use super::with_win;
use crate::{
    app::{App, Target},
    ipc::{Call, Reply},
};

pub(super) fn route(app: &mut App, target: &Target, call: &Call, w: u32) -> Option<Reply> {
    let ch = call.channel.as_str();
    Some(match ch {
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
            let win_w = app.windows.get(&w).map(|x| x.window.content_size().0).unwrap_or(0.0);
            let width = clamp_sidebar(call.arg(0).as_f64().unwrap_or(256.0), win_w);
            let commit = ch == "sidebar:resize-commit";
            if let Err(e) = with_win(app, w, |win| {
                win.layout.sidebar_width = width;
                win.relayout();
                win.emit("sidebar-width-changed", &[json!(width)]);
                if commit {
                    win.emit("sidebar-resize-ended", &[json!(width)]);
                }
            }) {
                return Some(Err(e));
            }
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
        _ => return None,
    })
}

pub(super) fn maximize_changed(app: &mut App, w: u32) {
    if let Some(win) = app.windows.get(&w) {
        let m = win.window.is_maximized();
        win.emit("window-maximize-changed", &[json!(m)]);
        let _ = win.chrome.evaluate_script(&format!("document.documentElement.dataset.maximized = '{m}';"));
    }
}

/// renderer/lib/util.js clampSidebarWidth: the sidebar's width for `px` in
/// a window `win_w` CSS pixels wide. The chrome draws its sidebar by this
/// rule, so the page is placed by it too — a fixed 200–480 here put the page
/// over the sidebar's edge in a wide window (the chrome's minimum is a share
/// of the window's width).
pub fn clamp_sidebar(px: f64, win_w: f64) -> f64 {
    let (min, max) = if win_w > 0.0 { (178f64.max((win_w * 0.105).round()), 320f64.max((win_w * 0.296).round())) } else { (180.0, 460.0) };
    let w = if px.is_finite() && px > 0.0 { px.round() } else { min };
    w.clamp(min, max)
}

#[cfg(test)]
mod clamp_tests {
    use super::clamp_sidebar;

    #[test]
    fn follows_the_chromes_rule() {
        // util.js sidebarLimits: min max(178, 10.5%), max max(320, 29.6%).
        assert_eq!(clamp_sidebar(256.0, 1280.0), 256.0);
        assert_eq!(clamp_sidebar(256.0, 2560.0), 269.0);
        assert_eq!(clamp_sidebar(900.0, 2560.0), 758.0);
        assert_eq!(clamp_sidebar(100.0, 800.0), 178.0);
        assert_eq!(clamp_sidebar(500.0, 800.0), 320.0);
        assert_eq!(clamp_sidebar(f64::NAN, 0.0), 180.0);
    }
}
