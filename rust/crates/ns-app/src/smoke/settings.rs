//! Smoke steps 990–999: a stored setting reaches the areas that act on it
//! (features/mod.rs `on_setting`), through the shell's `settings-set`.

use serde_json::json;

use super::{call, page_ready, probe_tab, probe_value, schedule, serve_page, wait_for, Smoke};
use crate::app::{App, TabOpts, Target};
use crate::features::{focus, mini};

pub const FIRST: usize = 990;
pub const LAST: usize = 999;

const PAGE: &str = "<!doctype html><title>Smoke settings page</title><p>settings</p>";

/// Records what the shell tells the page about ad blocking.
const HOOK: &str = "(() => { window.__ab = []; const o = window.__nsEmit; window.__nsEmit = (c, ...a) => { if (c === 'adblock-set-enabled') window.__ab.push(a[0]); return o && o(c, ...a); }; return true; })()";

thread_local! {
    static TAB: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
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
            schedule(app, next, 200);
        }
        _ => return Some(1),
    }
    None
}
