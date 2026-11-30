//! Smoke steps for off-screen page views (ns-engine osr.rs), run when the
//! engine renders pages off-screen (`NORTHSTAR_OSR=1`): the page card's
//! corner is anti-aliased on screen, a click and typing reach the page
//! through its input window, and a `<select>` opens its popup. Input is
//! posted to the page's own input window (the path real input takes from
//! there), so the user's mouse is not moved.

use std::cell::Cell;

use windows::Win32::{
    Foundation::{HWND, LPARAM, WPARAM},
    UI::WindowsAndMessaging::{PostMessageW, WM_CHAR, WM_LBUTTONDOWN, WM_LBUTTONUP},
};

use super::{page_ready, probe_tab, probe_until, schedule, serve_page, shot, wait_for, Smoke};
use crate::app::{App, TabOpts, Target};

pub const FIRST: usize = 720;
pub const LAST: usize = 759;

const TITLE: &str = "Smoke OSR page";
/// A loud background (so the corner's blend is measurable), a field and a
/// `<select>` at known places; presses are counted.
const PAGE: &str = "<!doctype html><title>Smoke OSR page</title><style>html,body{margin:0;height:100%;background:#d01070}#q,#s{position:absolute;left:40px;width:200px;height:30px}#q{top:40px}#s{top:120px}</style><input id=\"q\" autocomplete=\"off\"><select id=\"s\"><option>one<option>two<option>three</select><script>window.presses=0;addEventListener('mousedown',()=>presses++,true)</script>";
/// The card's corner radius (layout pixels; surface.rs rounds pages so).
const RADIUS: f64 = 10.0;

/// A second loud page (green), the one put to sleep and woken.
const OTHER: &str = "<!doctype html><title>Smoke OSR other</title><style>html,body{margin:0;height:100%;background:#10b040}</style>";

thread_local! {
    static TAB: Cell<u32> = const { Cell::new(0) };
    static OTHER_TAB: Cell<u32> = const { Cell::new(0) };
}

fn view_of(app: &App, w: u32, i: u32) -> Option<ns_engine::ViewId> {
    app.windows.get(&w)?.tabs.get(&i)?.view.as_ref().map(|v| v.id())
}

/// Post a left click at (`x`, `y`) of the page (layout pixels) to its input window.
fn click(app: &App, w: u32, i: u32, x: f64, y: f64) -> bool {
    let (Some(view), Some(win)) = (view_of(app, w, i), app.windows.get(&w)) else { return false };
    let Some(h) = ns_engine::osr_page_window(view) else { return false };
    let s = win.scale();
    let lp = LPARAM((((y * s) as isize) << 16) | ((x * s) as isize & 0xffff));
    // SAFETY: messages to the engine's own window on this thread's queue.
    unsafe { PostMessageW(Some(HWND(h as _)), WM_LBUTTONDOWN, WPARAM(1), lp).is_ok() && PostMessageW(Some(HWND(h as _)), WM_LBUTTONUP, WPARAM(0), lp).is_ok() }
}

/// Post typing to the page's input window. Characters only: a posted key
/// down would be translated into a second character by the message loop.
fn type_text(app: &App, w: u32, i: u32, text: &str) -> bool {
    let Some(h) = view_of(app, w, i).and_then(ns_engine::osr_page_window) else { return false };
    // SAFETY: as in `click`.
    text.chars().all(|c| unsafe { PostMessageW(Some(HWND(h as _)), WM_CHAR, WPARAM(c as usize), LPARAM(1)).is_ok() })
}

/// On screen, the card's top-left arc: how many of its pixels are a blend
/// of the chrome's colour and the page's (neither one), of how many.
fn corner_blend(app: &App, w: u32, i: u32) -> Result<(usize, usize, String), String> {
    let win = app.windows.get(&w).ok_or("no window")?;
    let b = win.tabs.get(&i).and_then(|t| t.view.as_ref()).and_then(|v| v.bounds().ok()).ok_or("no page view")?;
    let hwnd = win.window.hwnd();
    let (cw, _, buf) = crate::platform::capture::screen_rgba(hwnd)?;
    let s = win.scale();
    let (x0, y0, r) = ((b.x * s).round() as i64, (b.y * s).round() as i64, (RADIUS * s).round() as i64);
    let px = |x: i64, y: i64| {
        let k = (((y0 + y) * cw as i64 + x0 + x) * 4) as usize;
        buf.get(k..k + 3).map(|p| (p[0] as i32, p[1] as i32, p[2] as i32)).unwrap_or_default()
    };
    let (chrome, page) = (px(0, 0), px(2 * r, 2 * r));
    let near = |a: (i32, i32, i32), b: (i32, i32, i32)| (a.0 - b.0).abs() + (a.1 - b.1).abs() + (a.2 - b.2).abs() <= 12;
    let (mut blended, mut total) = (0, 0);
    for y in 0..r {
        for x in 0..r {
            let (dx, dy) = (x as f64 + 0.5 - r as f64, y as f64 + 0.5 - r as f64);
            if ((dx * dx + dy * dy).sqrt() - r as f64).abs() > 0.5 {
                continue;
            }
            total += 1;
            let c = px(x, y);
            if !near(c, chrome) && !near(c, page) {
                blended += 1;
            }
        }
    }
    Ok((blended, total, format!("chrome {chrome:?}, page {page:?}")))
}

/// In the composited window, a pixel 20 layout pixels in from the page's
/// left edge, halfway down (left of the glance card).
fn backdrop_pixel(app: &App, w: u32, i: u32) -> Result<(i32, i32, i32), String> {
    let win = app.windows.get(&w).ok_or("no window")?;
    let b = win.tabs.get(&i).and_then(|t| t.view.as_ref()).and_then(|v| v.bounds().ok()).ok_or("no page view")?;
    let (cw, _, buf) = crate::platform::capture::window_rgba(win.window.hwnd())?;
    let s = win.scale();
    let (x, y) = (((b.x + 20.0) * s).round() as usize, ((b.y + b.h / 2.0) * s).round() as usize);
    let k = (y * cw as usize + x) * 4;
    buf.get(k..k + 3).map(|p| (p[0] as i32, p[1] as i32, p[2] as i32)).ok_or_else(|| "outside the capture".into())
}

pub fn step(app: &mut App, _target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::brand::FIRST;
    match n {
        720 => {
            if !ns_engine::osr_enabled() {
                schedule(app, next, 100);
                return None;
            }
            let url = serve_page(PAGE);
            let Some(i) = app.create_tab(w, &url, TabOpts { active: true, ..Default::default() }) else {
                smoke.check("an off-screen page opens", false, "no tab");
                schedule(app, next, 100);
                return None;
            };
            TAB.with(|t| t.set(i));
            wait_for(app, smoke, 721, 15000, move |app, _| page_ready(app, w, i, TITLE));
        }
        721 => {
            let i = TAB.with(Cell::get);
            smoke.check("the off-screen page loads", page_ready(app, w, i, TITLE), "not loaded");
            shot(app, w, "720-osr-page");
            let (frames, _, mean_us) = ns_engine::osr_stats();
            smoke.check("off-screen frames are presented", frames > 0, format!("{frames} frames"));
            println!("  off-screen pages: {frames} frames so far, {mean_us:.0} Âµs each to present");
            match corner_blend(app, w, i) {
                Ok((blended, total, colours)) => smoke.check(
                    "the page card's corner is anti-aliased on screen (the arc's pixels blend page and chrome)",
                    total > 0 && blended * 2 >= total,
                    format!("{blended} of {total} arc pixels blended; {colours}"),
                ),
                Err(e) => smoke.check("the page card's corner is anti-aliased on screen", false, e),
            }
            let sent = click(app, w, i, 140.0, 55.0) && type_text(app, w, i, "osr");
            smoke.check("input is posted to the page's input window", sent, "no input window");
            probe_until(
                app,
                smoke,
                722,
                5000,
                "osr-typed",
                move |app| probe_tab(app, w, i, "osr-typed", "[document.getElementById('q').value, presses, document.activeElement.id]"),
                |v| v[0] == "osr",
            );
        }
        722 => {
            let i = TAB.with(Cell::get);
            let v = super::probe_value(smoke, "osr-typed").cloned().unwrap_or_default();
            smoke.check("a click and typing reach the off-screen page", v[0] == "osr" && v[1].as_i64().unwrap_or(0) >= 1 && v[2] == "q", &v);
            click(app, w, i, 140.0, 135.0);
            let view = view_of(app, w, i);
            wait_for(app, smoke, 723, 5000, move |_, _| view.is_some_and(ns_engine::osr_popup_shown));
        }
        723 => {
            let i = TAB.with(Cell::get);
            shot(app, w, "723-osr-select");
            let view = view_of(app, w, i);
            smoke.check("a <select> on an off-screen page opens its popup", view.is_some_and(ns_engine::osr_popup_shown), "no popup");
            // Picking an option closes it.
            click(app, w, i, 140.0, 185.0);
            wait_for(app, smoke, 724, 5000, move |_, _| !view.is_some_and(ns_engine::osr_popup_shown));
        }
        724 => {
            let i = TAB.with(Cell::get);
            let view = view_of(app, w, i);
            smoke.check("choosing an option closes the popup", !view.is_some_and(ns_engine::osr_popup_shown), "still shown");
            // A glance over the page: its backdrop is see-through.
            crate::features::reading::open_glance(app, w, &super::fixture());
            wait_for(app, smoke, 725, 10_000, move |app, _| app.overlay_visible(w, crate::overlays::GLANCE_BACKDROP));
        }
        725 => {
            let i = TAB.with(Cell::get);
            shot(app, w, "725-osr-glance");
            // Beside the glance: the page's magenta, dimmed — not the
            // backdrop's own dark fill.
            let seen = backdrop_pixel(app, w, i);
            let through = seen.as_ref().is_ok_and(|&(r, g, b)| r > g + 40 && r > b && r < 0xd0);
            smoke.check("the glance backdrop shows the live page through its dim layer", through, format!("{seen:?}"));
            crate::features::reading::close_glance(app, w);
            // A tab that slept, woken, then left again: the first page must
            // still show when it comes back.
            let url = serve_page(OTHER);
            let Some(o) = app.create_tab(w, &url, TabOpts { active: false, ..Default::default() }) else {
                smoke.check("a second off-screen page opens", false, "no tab");
                schedule(app, next, 100);
                return None;
            };
            OTHER_TAB.with(|t| t.set(o));
            wait_for(app, smoke, 726, 15000, move |app, _| page_ready(app, w, o, "Smoke OSR other"));
        }
        726 => {
            let o = OTHER_TAB.with(Cell::get);
            let slept = crate::features::session::sleep::unload(app, w, o);
            smoke.check("a background page sleeps", slept, slept);
            app.activate(w, o);
            wait_for(app, smoke, 727, 15000, move |app, _| page_ready(app, w, o, "Smoke OSR other"));
        }
        727 => {
            let o = OTHER_TAB.with(Cell::get);
            let seen = backdrop_pixel(app, w, o);
            smoke.check("a woken page shows", seen.as_ref().is_ok_and(|&(r, g, b)| g > r + 60 && g > b + 60), format!("{seen:?}"));
            let i = TAB.with(Cell::get);
            app.activate(w, i);
            schedule(app, 728, 1000);
        }
        728 => {
            let i = TAB.with(Cell::get);
            shot(app, w, "728-osr-back");
            let seen = backdrop_pixel(app, w, i);
            smoke.check("back from a woken tab, the first page shows again", seen.as_ref().is_ok_and(|&(r, g, b)| r > g + 80 && r > b), format!("{seen:?}"));
            let o = OTHER_TAB.with(Cell::get);
            if let Some(x) = app.windows.get_mut(&w) {
                x.remove_tab(o);
                x.remove_tab(i);
            }
            schedule(app, next, 300);
        }
        _ => return Some(1),
    }
    None
}
