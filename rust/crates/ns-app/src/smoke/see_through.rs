//! Smoke steps for see-through furniture over off-screen pages
//! (overlays::see_through): the split divider's grip and a pane handle's
//! strip overlap the panes and show them through, and the drop sheet's wash
//! lies over the live panes — a page that changes under it shows the change
//! (no snapshot). Read from the composited window, pixel by pixel. Skipped
//! with windowed pages, where the furniture keeps its opaque design.

use std::cell::Cell;

use serde_json::json;
use windows::Win32::Foundation::HWND;

use super::{page_ready, schedule, serve_page, shot, wait_for, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    features::layout::{drag, split},
};

pub const FIRST: usize = 900;
pub const LAST: usize = 919;

const TITLE_A: &str = "Smoke see-through A";
const TITLE_B: &str = "Smoke see-through B";
/// Two loud pages, so what shows through is unmistakable.
const PAGE_A: &str = "<!doctype html><title>Smoke see-through A</title><style>html,body{margin:0;height:100%;background:#d01070}</style>";
const PAGE_B: &str = "<!doctype html><title>Smoke see-through B</title><style>html,body{margin:0;height:100%;background:#10a050}</style>";

thread_local! {
    static TABS: Cell<(u32, u32)> = const { Cell::new((0, 0)) };
}

type Rgb = (i32, i32, i32);

/// The composited window's pixel at (`x`, `y`) layout pixels.
fn pixel(app: &App, w: u32, (x, y): (f64, f64)) -> Result<Rgb, String> {
    let win = app.windows.get(&w).ok_or("no window")?;
    let (cw, _, buf) = crate::platform::capture::window_rgba(HWND(win.window.hwnd() as _))?;
    let s = win.scale();
    let (x, y) = ((x * s).round() as usize, (y * s).round() as usize);
    let k = (y * cw as usize + x) * 4;
    buf.get(k..k + 3).map(|p| (p[0] as i32, p[1] as i32, p[2] as i32)).ok_or_else(|| "outside the capture".into())
}

fn magenta(c: &Rgb) -> bool {
    c.0 > c.1 + 60 && c.2 > c.1 + 20
}
fn green(c: &Rgb) -> bool {
    c.1 > c.0 + 40 && c.1 > c.2 + 20
}
fn blue(c: &Rgb) -> bool {
    c.2 > c.0 + 40 && c.2 > c.1 + 20
}

fn overlay_rect(app: &App, w: u32, name: &str) -> Option<ns_engine::Rect> {
    app.windows.get(&w)?.overlays.get(name).filter(|o| o.visible)?.view.bounds().ok()
}

/// The divider's grip and the first pane handle, over pane A.
fn check_controls(app: &App, smoke: &mut Smoke, w: u32, theme: &str) {
    let (Some(d), Some(h)) = (overlay_rect(app, w, "split-divider"), overlay_rect(app, w, "split-pane0")) else {
        smoke.check(&format!("the split furniture is shown ({theme})"), false, "no divider or handle");
        return;
    };
    smoke.check("the divider's grip overlaps both panes", (d.w - split::GRIP).abs() < 0.5, format!("{d:?}"));
    // Inside the grip, on pane A's side, clear of the grip bar.
    let under_grip = pixel(app, w, (d.x + 1.0, d.y + d.h * 0.25));
    smoke.check(&format!("the divider is see-through over the pane ({theme})"), under_grip.as_ref().is_ok_and(magenta), format!("{under_grip:?}"));
    // The handle's strip beside its pill, and the pill itself.
    let beside = pixel(app, w, (h.x + 3.0, h.y + h.h / 2.0));
    let pill = pixel(app, w, (h.x + h.w / 2.0, h.y + h.h / 2.0));
    smoke.check(
        &format!("a pane handle's strip shows the pane, its pill drawn over it ({theme})"),
        beside.as_ref().is_ok_and(magenta) && pill.as_ref().is_ok_and(|c| !magenta(c)),
        format!("beside {beside:?}, pill {pill:?}"),
    );
}

/// On screen (the OS draws popup shadows there, not in the window): just
/// below the app menu the page is darker than beside it.
fn check_shadow(app: &App, smoke: &mut Smoke, w: u32) {
    let (Some(m), Some(win)) = (overlay_rect(app, w, "menu"), app.windows.get(&w)) else {
        // Another program took the focus, which dismisses it (step 4 checks the menu itself).
        println!("  (the app menu closed: the panel shadow is not checked)");
        return;
    };
    let hwnd = HWND(win.window.hwnd() as _);
    let Ok((cw, _, buf)) = crate::platform::capture::screen_rgba(hwnd) else {
        println!("  (no screen capture: the panel shadow is not checked)");
        return;
    };
    if let Ok(dir) = std::env::var("NORTHSTAR_SHOTS") {
        let path = std::path::Path::new(&dir).join("906-see-through-panel-shadow-screen.png");
        match crate::platform::capture::screen_png(hwnd, &path) {
            Ok(()) => println!("  shot {}", path.display()),
            Err(e) => println!("  shot 906 failed: {e}"),
        }
    }
    let s = win.scale();
    let px = |x: f64, y: f64| {
        let k = (((y * s).round() as usize) * cw as usize + (x * s).round() as usize) * 4;
        buf.get(k..k + 3).map(|p| p[0] as i32 + p[1] as i32 + p[2] as i32).unwrap_or(0)
    };
    // The card's bottom edge on screen (its view can reach past the card):
    // the last dark row (dark theme) down the menu's middle.
    let x = m.x + m.w / 2.0;
    let rows = (0..((m.h + 60.0) as i32)).map(|d| m.y + d as f64);
    let Some(bottom) = rows.filter(|&y| px(x, y) < 300).last() else {
        println!("  (the menu is not on screen: the panel shadow is not checked)");
        return;
    };
    // Just below it, and as low but well to its left.
    let (near, far) = (px(x, bottom + 4.0), px(m.x - 80.0, bottom + 4.0));
    // Covered by another program (the page is not its light grey): no verdict.
    if far < 3 * 0xd8 {
        println!("  (the page under the menu is covered on screen: the panel shadow is not checked; {far})");
        return;
    }
    smoke.check("a panel's shadow falls on the page beneath it", near + 9 <= far, format!("below the menu {near}, beside it {far} (card bottom {bottom}, view {m:?})"));
}

fn set_theme(app: &mut App, target: &Target, w: u32, theme: &str) {
    super::call(app, target, w, "settings-set", vec![json!("theme"), json!(theme)]);
    crate::features::after_event(app);
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::osr_a11y::FIRST;
    match n {
        900 => {
            if !crate::overlays::see_through(drag::SHEET) {
                schedule(app, next, 100);
                return None;
            }
            let (ua, ub) = (serve_page(PAGE_A), serve_page(PAGE_B));
            let b = app.create_tab(w, &ub, TabOpts { active: true, ..Default::default() })?;
            let a = app.create_tab(w, &ua, TabOpts { active: true, ..Default::default() })?;
            TABS.with(|t| t.set((a, b)));
            split::split_with_active(app, w, b, "left");
            crate::features::after_event(app);
            set_theme(app, target, w, "default");
            wait_for(app, smoke, 901, 15_000, move |app, _| {
                page_ready(app, w, a, TITLE_A) && page_ready(app, w, b, TITLE_B) && app.windows.get(&w).and_then(|x| x.overlays.get("split-pane0")).is_some_and(|o| o.loaded && o.visible)
            });
        }
        901 => {
            let (a, b) = TABS.with(Cell::get);
            smoke.check("two loud pages split the card", split::is_split(app, w) == Some((a, b)), format!("{:?}", split::is_split(app, w)));
            shot(app, w, "900-see-through-split-dark");
            check_controls(app, smoke, w, "dark");
            set_theme(app, target, w, "fog");
            schedule(app, 902, 1200);
        }
        902 => {
            shot(app, w, "902-see-through-split-light");
            check_controls(app, smoke, w, "light");
            // A drag over the card, aimed at its left edge.
            drag::hint_sheet(app, w, Some("left"));
            schedule(app, 903, 800);
        }
        903 => {
            shot(app, w, "903-see-through-drop-light");
            let Some(s) = overlay_rect(app, w, drag::SHEET) else {
                smoke.check("the drop sheet is shown", false, "no sheet");
                schedule(app, 905, 100);
                return None;
            };
            // The right quarter is out of the lit zone: only the wash.
            let right = pixel(app, w, (s.x + s.w * 0.85, s.y + s.h * 0.75));
            smoke.check("the drop sheet's wash shows the pane beneath", right.as_ref().is_ok_and(green), format!("{right:?}"));
            let (_, b) = TABS.with(Cell::get);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&b)).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script("document.body.style.background = '#1040e0'");
            }
            schedule(app, 904, 800);
        }
        904 => {
            set_theme(app, target, w, "default");
            let s = overlay_rect(app, w, drag::SHEET);
            let right = s.ok_or_else(|| "no sheet".to_string()).and_then(|s| pixel(app, w, (s.x + s.w * 0.85, s.y + s.h * 0.75)));
            smoke.check("a page that changes under the drop sheet shows the change (live, no snapshot)", right.as_ref().is_ok_and(blue), format!("{right:?}"));
            schedule(app, 905, 1200);
        }
        905 => {
            shot(app, w, "905-see-through-drop-dark");
            drag::hide_sheet(app, w);
            smoke.check("the drop sheet hides", !app.overlay_visible(w, drag::SHEET), "still shown");
            // A panel over a light page: the OS shadow of its popup window
            // falls on the page.
            let (_, b) = TABS.with(Cell::get);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&b)).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script("document.body.style.background = '#f0f0f0'");
            }
            let right = app.windows.get(&w).map(|x| x.content_size().0).unwrap_or(1200.0);
            super::call(app, target, w, "open", vec![json!({"left": right - 120.0, "right": right - 90.0, "top": 10, "bottom": 40})]);
            schedule(app, 906, 1500);
        }
        906 => {
            check_shadow(app, smoke, w);
            super::call(app, target, w, "window-click", vec![json!({"x": 10, "y": 300})]);
            split::close(app, w);
            crate::features::after_event(app);
            let (a, b) = TABS.with(Cell::get);
            if let Some(x) = app.windows.get_mut(&w) {
                x.remove_tab(a);
                x.remove_tab(b);
            }
            schedule(app, next, 300);
        }
        _ => return Some(1),
    }
    None
}
