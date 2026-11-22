//! Smoke steps for the page card's rounded corners (features/looks/corners):
//! caps over the card's four corners in the chrome's colour, in a dark and
//! a light theme; none in the top-strip layout, where the card is square.

use serde_json::json;

use super::{call, schedule, shot, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    features::looks::corners,
    window::PAGE_RADIUS,
};

pub const FIRST: usize = 350;
pub const LAST: usize = 399;

/// Long enough for a theme to paint and its corners to be read again.
const SETTLE_MS: u64 = 1800;

/// The card's corners on screen (device pixels) where the caps must sit.
fn expected(app: &App, w: u32) -> Vec<(i32, i32)> {
    use windows::Win32::{Foundation::POINT, Graphics::Gdi::ClientToScreen};
    let Some(win) = app.windows.get(&w) else { return Vec::new() };
    let b = win.page_bounds();
    let s = win.scale();
    let n = (PAGE_RADIUS as f64 * s).ceil() as i32;
    let mut o = POINT::default();
    // SAFETY: the window's live handle.
    let _ = unsafe { ClientToScreen(windows::Win32::Foundation::HWND(win.window.hwnd() as _), &mut o) };
    let (l, t) = (o.x + (b.x * s).round() as i32, o.y + (b.y * s).round() as i32);
    let (r, btm) = (o.x + ((b.x + b.w) * s).round() as i32 - n, o.y + ((b.y + b.h) * s).round() as i32 - n);
    vec![(l, t), (r, t), (l, btm), (r, btm)]
}

fn caps(app: &App, w: u32) -> Vec<(i32, i32, i32, u32)> {
    app.windows.get(&w).map(|win| ns_engine::page_corners_shown(win.window.id())).unwrap_or_default()
}

fn rgb(c: u32) -> (i32, i32, i32) {
    ((c >> 16 & 0xff) as i32, (c >> 8 & 0xff) as i32, (c & 0xff) as i32)
}

thread_local! {
    /// The chrome's colour beside the card, read independently of the caps.
    static BESIDE: std::cell::Cell<Option<u32>> = const { std::cell::Cell::new(None) };
}

/// Read the chrome in the gap just above the card (the shell, 40px in from
/// the corner) for [`check_match`].
fn read_beside(app: &App, w: u32) {
    BESIDE.with(|b| b.set(None));
    let Some(win) = app.windows.get(&w) else { return };
    let b = win.page_bounds();
    let clip = json!({"x": b.x + 40.0, "y": b.y - 4.0, "width": 2, "height": 2, "scale": 1});
    win.chrome.cdp("Page.captureScreenshot", json!({"format": "png", "clip": clip}), |r| {
        let c = r.as_ref().and_then(|v| v["data"].as_str()).and_then(corners::average);
        BESIDE.with(|b| b.set(c));
    });
}

/// Caps on the card's corners, coloured like the chrome there.
fn check_caps(app: &App, smoke: &mut Smoke, w: u32, theme: &str, light: bool) {
    let shown = caps(app, w);
    let at: Vec<(i32, i32)> = shown.iter().map(|c| (c.0, c.1)).collect();
    let want = expected(app, w);
    smoke.check(&format!("{theme}: four corner caps sit on the page card's corners"), at == want, format!("caps {at:?}, card corners {want:?}"));
    let colours = corners::current(w).into_iter().next().unwrap_or_default();
    let lum = |c: u32| {
        let (r, g, b) = rgb(c);
        (r * 299 + g * 587 + b * 114) / 1000
    };
    let fits = colours.iter().all(|c| if light { lum(*c) > 170 } else { lum(*c) < 80 });
    smoke.check(&format!("{theme}: the caps take the theme's colour"), fits && shown.iter().all(|c| colours.contains(&c.3)), format!("{colours:08x?}"));
}

/// The top corners match the chrome just beside the card.
fn check_match(smoke: &mut Smoke, w: u32, theme: &str) {
    let top = corners::current(w).first().map(|c| c[0]);
    let beside = BESIDE.with(|b| b.get());
    let near = match (top, beside) {
        (Some(t), Some(s)) => {
            let (a, b) = (rgb(t), rgb(s));
            (a.0 - b.0).abs() < 12 && (a.1 - b.1).abs() < 12 && (a.2 - b.2).abs() < 12
        }
        _ => false,
    };
    smoke.check(&format!("{theme}: the top corners match the chrome beside the card"), near, format!("{top:08x?} vs {beside:08x?}"));
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, w: u32, n: usize) -> Option<i32> {
    match n {
        350 => {
            call(app, target, w, "settings-set", vec![json!("tabBarSide"), json!("side")]);
            call(app, target, w, "settings-set", vec![json!("theme"), json!("default")]);
            let has_page = app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).is_some_and(|t| t.view.is_some());
            if !has_page {
                app.create_tab(w, "home", TabOpts { active: true, ..Default::default() });
            }
            if let Some(win) = app.windows.get_mut(&w).filter(|x| x.split.is_some()) {
                win.split = None;
                win.emit("split-changed", &[serde_json::Value::Null]);
                win.relayout();
            }
            schedule(app, 351, SETTLE_MS);
        }
        351 => {
            check_caps(app, smoke, w, "dark theme", false);
            read_beside(app, w);
            shot(app, w, "350-page-corners-dark");
            schedule(app, 352, 800);
        }
        352 => {
            check_match(smoke, w, "dark theme");
            call(app, target, w, "settings-set", vec![json!("theme"), json!("fog")]);
            schedule(app, 353, SETTLE_MS);
        }
        353 => {
            check_caps(app, smoke, w, "light theme", true);
            read_beside(app, w);
            shot(app, w, "353-page-corners-light");
            schedule(app, 354, 800);
        }
        354 => {
            check_match(smoke, w, "light theme");
            call(app, target, w, "settings-set", vec![json!("tabBarSide"), json!("top")]);
            schedule(app, 355, 500);
        }
        355 => {
            let shown = caps(app, w);
            smoke.check("the top strip's square card has no caps", shown.is_empty(), format!("{shown:?}"));
            call(app, target, w, "settings-set", vec![json!("tabBarSide"), json!("side")]);
            schedule(app, 356, 500);
        }
        356 => {
            let shown = caps(app, w);
            smoke.check("back in the sidebar layout the caps return", shown.len() == 4, format!("{shown:?}"));
            call(app, target, w, "settings-set", vec![json!("theme"), json!("default")]);
            // Every popup window on screen is an overlay the shell shows (the
            // page-layer glance views are not popups).
            let shown = app.windows.get(&w).map(|x| x.overlays.iter().filter(|(n, o)| o.visible && n.as_str() != crate::overlays::GLANCE && n.as_str() != crate::overlays::GLANCE_BACKDROP).count()).unwrap_or(0);
            let on_screen = app.windows.get(&w).map(|x| crate::capture::visible_popups(windows::Win32::Foundation::HWND(x.window.hwnd() as _)).len()).unwrap_or(0);
            smoke.check("no popup window is left on screen", on_screen == shown, format!("{on_screen} on screen, {shown} shown"));
            schedule(app, super::behaviour::FIRST, 300);
        }
        _ => return Some(1),
    }
    None
}
