//! Smoke steps for the page card's rounded corners: the tab's own window is
//! clipped to a rounded shape (ns-engine native.rs) — nothing is painted
//! over its corners — in the sidebar layout; square in the top strip, as in
//! Electron. Ends with no popup window left on screen.

use super::{schedule, shot, Smoke};
use crate::app::{App, Target};

pub const FIRST: usize = 350;
pub const LAST: usize = 399;

fn active_view(app: &App, w: u32) -> Option<ns_engine::ViewId> {
    let win = app.windows.get(&w)?;
    win.active.and_then(|a| win.tabs.get(&a)).and_then(|t| t.view.as_ref()).map(|v| v.id())
}

fn rounded(app: &App, w: u32) -> bool {
    active_view(app, w).map(ns_engine::page_is_rounded).unwrap_or(false)
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, w: u32, n: usize) -> Option<i32> {
    match n {
        350 => {
            shot(app, w, "350-page-corners");
            smoke.check("the tab's own window is clipped to the card's rounded corners", rounded(app, w), "square");
            super::call(app, target, w, "settings-set", vec![serde_json::json!("tabBarSide"), serde_json::json!("top")]);
            schedule(app, 351, 700);
        }
        351 => {
            smoke.check("the top strip's card is square, as in Electron", !rounded(app, w), "rounded");
            super::call(app, target, w, "settings-set", vec![serde_json::json!("tabBarSide"), serde_json::json!("side")]);
            schedule(app, 352, 700);
        }
        352 => {
            smoke.check("back in the sidebar layout the corners are rounded again", rounded(app, w), "square");
            // Every popup window on screen is an overlay the shell shows (the
            // page-layer glance views are not popups).
            let shown = app
                .windows
                .get(&w)
                .map(|x| x.overlays.iter().filter(|(n, o)| o.visible && n.as_str() != crate::overlays::GLANCE && n.as_str() != crate::overlays::GLANCE_BACKDROP).count())
                .unwrap_or(0);
            let on_screen = app.windows.get(&w).map(|x| crate::platform::capture::visible_popups(windows::Win32::Foundation::HWND(x.window.hwnd() as _)).len()).unwrap_or(0);
            smoke.check("no popup window is left on screen", on_screen == shown, format!("{on_screen} on screen, {shown} shown"));
            schedule(app, super::behaviour::FIRST, 300);
        }
        _ => return Some(1),
    }
    None
}
