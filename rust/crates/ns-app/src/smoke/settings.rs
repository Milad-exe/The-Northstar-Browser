//! Smoke steps 990–999: a stored setting reaches the areas that act on it
//! (features/mod.rs `on_setting`), through the shell's `settings-set`; and
//! a new window's page sits beside its sidebar, not over it (the layout
//! and the chrome snap a stored width by one rule); a page whose Content
//! Security Policy forbids every connection still reaches the browser.

use serde_json::json;

use super::{call, page_ready, probe, probe_tab, probe_until, probe_value, schedule, serve_page, wait_for, Smoke};
use crate::app::{App, TabOpts, Target};
use crate::features::{focus, mini};

pub const FIRST: usize = 990;
pub const LAST: usize = 999;

const PAGE: &str = "<!doctype html><title>Smoke settings page</title><p>settings</p>";
/// A page that allows no connection at all (as many sites' CSPs nearly do).
const STRICT: &str = "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'\"><link rel=\"icon\" href=\"/smoke-icon.png\"><title>Smoke strict page</title><p>strict</p>";

/// Records what the shell tells the page about ad blocking.
const HOOK: &str = "(() => { window.__ab = []; const o = window.__nsEmit; window.__nsEmit = (c, ...a) => { if (c === 'adblock-set-enabled') window.__ab.push(a[0]); return o && o(c, ...a); }; return true; })()";

thread_local! {
    static TAB: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    /// The window opened for the sidebar check, and the width it replaced.
    static WIN: std::cell::Cell<(u32, f64)> = const { std::cell::Cell::new((0, 256.0)) };
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::real_input::FIRST;
    match n {
        990 => {
            let url = serve_page(PAGE);
            let t = app.create_tab(w, &url, TabOpts { active: true, ..Default::default() })?;
            TAB.with(|c| c.set(t));
            wait_for(app, smoke, 991, 8000, move |app, _| page_ready(app, w, t, "Smoke settings page"));
        }
        991 => {
            let t = TAB.with(|c| c.get());
            probe_tab(app, w, t, "settings-hook", HOOK);
            wait_for(app, smoke, 992, 3000, |_, s| probe_value(s, "settings-hook").is_some());
        }
        992 => {
            let t = TAB.with(|c| c.get());
            call(app, target, w, "settings-set", vec![json!("adBlockEnabled"), json!(false)]);
            call(app, target, w, "settings-set", vec![json!("adBlockEnabled"), json!(true)]);
            probe_tab(app, w, t, "settings-adblock", "JSON.stringify(window.__ab)");

            // The mini player goes from every window when it is turned off.
            app.ensure_overlay(w, mini::NAME);
            let (cw, ch) = app.windows.get(&w).map(|x| x.content_size())?;
            app.show_overlay(w, mini::NAME, mini::bar_bounds(cw, ch), 0);
            let shown = app.overlay_visible(w, mini::NAME);
            call(app, target, w, "settings-set", vec![json!("miniPlayerEnabled"), json!(false)]);
            smoke.check("turning the mini player off hides it", shown && !app.overlay_visible(w, mini::NAME), shown);
            call(app, target, w, "settings-set", vec![json!("miniPlayerEnabled"), json!(true)]);

            // The short-form blocker follows its switch.
            call(app, target, w, "settings-set", vec![json!("blockShortform"), json!(true)]);
            let on = focus::shortform_applied(app);
            call(app, target, w, "settings-set", vec![json!("blockShortform"), json!(false)]);
            let off = focus::shortform_applied(app);
            smoke.check("the short-form switch reaches the blocker", on == Some(true) && off == Some(false), format!("{on:?} {off:?}"));
            wait_for(app, smoke, 993, 3000, |_, s| probe_value(s, "settings-adblock").is_some());
        }
        993 => {
            let got = probe_value(smoke, "settings-adblock").cloned().unwrap_or_default();
            smoke.check("the ad-blocking switch reaches web pages", got == json!("[false,true]"), &got);
            let t = TAB.with(|c| c.get());
            if let Some(win) = app.windows.get_mut(&w) {
                win.remove_tab(t);
            }
            // A stored width under the chrome's minimum (178 px in a window
            // under 1,700 px): the chrome draws 178, the page must start there.
            let prev = app.state.get("sidebarWidth").as_f64().unwrap_or(256.0);
            app.state.set("sidebarWidth", json!(150));
            let nw = app.open_window(target, false)?;
            WIN.with(|c| c.set((nw, prev)));
            wait_for(app, smoke, 994, 10_000, move |app, _| app.windows.get(&nw).is_some_and(|x| x.chrome_ready));
        }
        994 => {
            let (nw, _) = WIN.with(|c| c.get());
            let ask = move |app: &App| probe(app, nw, "sidebar-w", "getComputedStyle(document.documentElement).getPropertyValue('--sidebar-w').trim()");
            probe_until(app, smoke, 995, 5000, "sidebar-w", ask, |v| v.as_str().is_some_and(|s| s.ends_with("px")));
        }
        995 => {
            let (nw, prev) = WIN.with(|c| c.get());
            let drawn = probe_value(smoke, "sidebar-w").and_then(|v| v.as_str()).and_then(|s| s.trim_end_matches("px").parse::<f64>().ok()).unwrap_or(-1.0);
            let placed = app.windows.get(&nw).map(|x| x.layout.sidebar_width).unwrap_or(0.0);
            smoke.check("a new window's page starts where its chrome's sidebar ends", (drawn - placed).abs() < 0.5 && drawn >= 178.0, format!("chrome {drawn}, page at {placed}"));
            app.close_window(nw);
            app.state.set("sidebarWidth", json!(prev));
            let url = serve_page(STRICT);
            let t = app.create_tab(w, &url, TabOpts { active: true, ..Default::default() })?;
            TAB.with(|c| c.set(t));
            wait_for(app, smoke, 996, 8000, move |app, _| page_ready(app, w, t, "Smoke strict page"));
        }
        996 => {
            let t = TAB.with(|c| c.get());
            // An invoke and its answer; the probe that reads it back is a send.
            let ask = "window.__nsBridge.ipcRenderer.invoke('ipc-guard:is-internal').then((v) => { window.__csp = 'answered ' + v; }, (e) => { window.__csp = 'error ' + e; }), true";
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.view.as_ref()) {
                let _ = v.evaluate_script(ask);
            }
            let ask = move |app: &App| probe_tab(app, w, t, "csp-ipc", "window.__csp || ''");
            probe_until(app, smoke, 997, 6000, "csp-ipc", ask, |v| v.as_str().is_some_and(|s| !s.is_empty()));
        }
        997 => {
            let got = probe_value(smoke, "csp-ipc").cloned().unwrap_or_default();
            smoke.check("a page whose CSP forbids every connection still sends and invokes", got == json!("answered false"), &got);
            let t = TAB.with(|c| c.get());
            let icon = move |app: &App| app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.favicon.clone());
            wait_for(app, smoke, 998, 6000, move |app, _| icon(app).is_some());
        }
        998 => {
            let t = TAB.with(|c| c.get());
            let icon = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.favicon.clone()).unwrap_or_default();
            smoke.check("a tab picks up the icon its page names", icon.ends_with("/smoke-icon.png"), &icon);
            if let Some(win) = app.windows.get_mut(&w) {
                win.remove_tab(t);
            }
            schedule(app, next, 300);
        }
        _ => return Some(1),
    }
    None
}
