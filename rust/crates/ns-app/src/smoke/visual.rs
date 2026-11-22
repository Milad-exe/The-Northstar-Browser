//! Smoke steps for how pages look and come back: a web page keeps the
//! engine's white ground under a dark theme, a theme change repaints the
//! new-tab page (one already open and one opened after it), and a page's
//! reading position is kept and restored when its tab wakes.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{call, page_ready, probe_tab, probe_until, probe_value, schedule, serve_page, shot, wait_for, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    ipc::ViewKey,
};

pub const FIRST: usize = 300;
pub const LAST: usize = 349;

/// A page that sets no background of its own (most of the old web).
const PLAIN: &str = "<!doctype html><title>Smoke plain page</title><p>A page with no background of its own.</p>";
/// Tall enough to scroll on any window.
const LONG: &str = "<!doctype html><title>Smoke long page</title><p>Top.</p><div style=\"height:6000px\"></div><p>Bottom.</p>";
const SCROLL_Y: u32 = 900;

#[derive(Default)]
struct Run {
    web: u32,
    ntp: u32,
    ntp2: u32,
    long: u32,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

fn run<T>(f: impl FnOnce(&Run) -> T) -> T {
    RUN.with(|r| f(&r.borrow()))
}

/// What an app page reports about the theme it wears.
const THEME_PROBE: &str = "JSON.stringify({theme: document.documentElement.getAttribute('data-theme'), page: getComputedStyle(document.documentElement).getPropertyValue('--page').trim(), bg: getComputedStyle(document.body).backgroundColor})";

fn theme_report(smoke: &Smoke, name: &str) -> Value {
    probe_value(smoke, name).map(parse_report).unwrap_or(Value::Null)
}

fn parse_report(v: &Value) -> Value {
    v.as_str().and_then(|s| serde_json::from_str(s).ok()).unwrap_or(Value::Null)
}

/// A theme report says the page wears the light `fog` theme.
fn wears_fog(r: &Value) -> bool {
    r["theme"] == json!("fog") && luma(&r["bg"]) > 170
}

/// Ask an app page in tab `i` for its theme until `ok` holds, then step `n`.
fn theme_until(app: &App, smoke: &mut Smoke, w: u32, i: u32, n: usize, name: &'static str, ok: fn(&Value) -> bool) {
    let ask = move |app: &App| probe_tab(app, w, i, name, THEME_PROBE);
    probe_until(app, smoke, n, 10_000, name, ask, move |v| ok(&parse_report(v)));
}

/// `rgb(r, g, b)` → its lightness (0–255), to tell a light ground from a dark one.
fn luma(css: &Value) -> u32 {
    let n: Vec<u32> = css.as_str().unwrap_or("").trim_start_matches("rgba(").trim_start_matches("rgb(").split([',', ')']).filter_map(|p| p.trim().parse::<f64>().ok()).map(|v| v as u32).collect();
    match n.as_slice() {
        [r, g, b, ..] => (r * 299 + g * 587 + b * 114) / 1000,
        _ => 0,
    }
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    match n {
        // ── Web pages under a dark theme ─────────────────────────────────────
        300 => {
            call(app, target, w, "settings-set", vec![json!("theme"), json!("default")]);
            let web = app.create_tab(w, &serve_page(PLAIN), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().web = web);
            wait_for(app, smoke, 301, 15_000, move |app, _| page_ready(app, w, web, "Smoke plain page"));
        }
        301 => {
            let web = run(|r| r.web);
            shot(app, w, "300-web-page-dark-theme");
            let bg = crate::features::looks::view_background(app, &ViewKey::Tab(w, web));
            smoke.check("a web page keeps the engine's white ground under a dark theme", bg.is_none(), format!("{bg:?}"));
            smoke.probes.retain(|(k, _)| k != "web-dark");
            probe_tab(app, w, web, "web-dark", "matchMedia('(prefers-color-scheme: dark)').matches");
            // A new-tab page opened in the dark theme; the theme changes under it next.
            let ntp = app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().ntp = ntp);
            wait_for(app, smoke, 302, 15_000, move |app, s| {
                probe_value(s, "web-dark").is_some() && crate::features::looks::view_background(app, &ViewKey::Tab(w, ntp)).is_some()
            });
        }
        302 => {
            let dark = probe_value(smoke, "web-dark").cloned().unwrap_or_default();
            smoke.check("a web page is still told the browser's colour scheme", dark == json!(true), &dark);
            let ntp = run(|r| r.ntp);
            let bg = crate::features::looks::view_background(app, &ViewKey::Tab(w, ntp));
            smoke.check("the new-tab page keeps the theme's ground", bg.is_some(), "none");
            theme_until(app, smoke, w, ntp, 303, "ntp-dark", |r| r["theme"].is_null() && luma(&r["bg"]) < 80);
        }
        303 => {
            shot(app, w, "301-ntp-dark");
            let r = theme_report(smoke, "ntp-dark");
            smoke.check("the new-tab page wears the dark theme", r["theme"].is_null() && luma(&r["bg"]) < 80, &r);
            // The theme changes while the page is in the background.
            let web = run(|r| r.web);
            app.activate(w, web);
            call(app, target, w, "settings-set", vec![json!("theme"), json!("fog")]);
            let first = crate::features::looks::first_paint(w);
            smoke.check("a view made now comes up in the new theme", first.contains(r#"id: "fog""#), "no fog script");
            schedule(app, 304, 1500);
        }
        304 => {
            let ntp = run(|r| r.ntp);
            app.activate(w, ntp);
            theme_until(app, smoke, w, ntp, 305, "ntp-fog", wears_fog);
        }
        305 => {
            shot(app, w, "302-ntp-repainted-light");
            let r = theme_report(smoke, "ntp-fog");
            smoke.check("a background new-tab page repaints on a theme change", wears_fog(&r), &r);
            let ntp2 = app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().ntp2 = ntp2);
            schedule(app, 306, 2500);
        }
        306 => {
            let ntp2 = run(|r| r.ntp2);
            theme_until(app, smoke, w, ntp2, 307, "ntp2-fog", wears_fog);
        }
        307 => {
            shot(app, w, "303-ntp-new-light");
            let r = theme_report(smoke, "ntp2-fog");
            smoke.check("a new-tab page opened later comes up in the theme", wears_fog(&r), &r);
            let web = run(|r| r.web);
            app.activate(w, web);
            let bg = crate::features::looks::view_background(app, &ViewKey::Tab(w, web));
            smoke.check("a web page keeps the engine's white ground under a light theme", bg.is_none(), format!("{bg:?}"));
            schedule(app, 308, 1200);
        }
        // ── Reading position ─────────────────────────────────────────────────
        308 => {
            shot(app, w, "304-web-page-light-theme");
            call(app, target, w, "settings-set", vec![json!("theme"), json!("default")]);
            let long = app.create_tab(w, &serve_page(LONG), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().long = long);
            wait_for(app, smoke, 309, 15_000, move |app, _| page_ready(app, w, long, "Smoke long page"));
        }
        309 => {
            let long = run(|r| r.long);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&long)).and_then(|t| t.view.as_ref()) {
                if let Err(e) = v.evaluate_script(&format!("window.scrollTo(0, {SCROLL_Y});")) {
                    println!("  scroll failed: {e}");
                }
            }
            // The preload reports half a second after scrolling stops.
            wait_for(app, smoke, 310, 10_000, move |app, _| crate::features::session::scroll_of(app, w, long) == SCROLL_Y);
        }
        310 => {
            let long = run(|r| r.long);
            let y = crate::features::session::scroll_of(app, w, long);
            smoke.check("a page's reading position reaches the session", y == SCROLL_Y, y);
            // Put it to sleep (it must be in the background), then wake it.
            let web = run(|r| r.web);
            app.activate(w, web);
            let unloaded = call(app, target, w, "tab:unload", vec![json!(long)]);
            let gone = app.windows.get(&w).and_then(|x| x.tabs.get(&long)).is_some_and(|t| t.view.is_none());
            smoke.check("the tab unloads", unloaded == json!(true) && gone, &unloaded);
            schedule(app, 311, 800);
        }
        311 => {
            let long = run(|r| r.long);
            app.activate(w, long);
            wait_for(app, smoke, 312, 15_000, move |app, _| page_ready(app, w, long, "Smoke long page"));
        }
        312 => {
            let long = run(|r| r.long);
            // The position is put back once the page has laid out.
            let ask = move |app: &App| probe_tab(app, w, long, "woken-y", "Math.round(window.scrollY)");
            probe_until(app, smoke, 313, 10_000, "woken-y", ask, |v| *v == json!(SCROLL_Y));
        }
        313 => {
            let y = probe_value(smoke, "woken-y").cloned().unwrap_or_default();
            smoke.check("a woken tab returns to its reading position", y == json!(SCROLL_Y), &y);
            schedule(app, super::corners::FIRST, 100);
        }
        _ => return Some(1),
    }
    None
}
