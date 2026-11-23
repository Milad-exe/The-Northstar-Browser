//! Smoke steps for small gaps: a right-click on the title bar's drag region
//! opens the chrome's menu, not the OS's; Widevine content decryption works.

use std::cell::Cell;

use super::{probe_tab, probe_until, probe_value, schedule, serve_page, wait_for, Smoke};
use crate::app::{App, TabOpts, Target};

/// Asks for Widevine every two seconds until the engine has the CDM.
const EME: &str = "<!doctype html><title>Smoke EME</title><script>window.__eme = 'pending'; const cfg = [{ initDataTypes: ['webm'], videoCapabilities: [{ contentType: 'video/webm; codecs=\"vp9\"' }], audioCapabilities: [{ contentType: 'audio/webm; codecs=\"opus\"' }] }]; const ask = () => navigator.requestMediaKeySystemAccess('com.widevine.alpha', cfg).then((a) => a.createMediaKeys().then(() => { window.__eme = 'ok ' + a.keySystem; })).catch((e) => { window.__eme = 'no: ' + e.name + ' ' + e.message; setTimeout(ask, 2000); }); ask();</script>";

pub const FIRST: usize = 680;
pub const LAST: usize = 719;

thread_local! {
    /// A drag-region point of the first window (client layout pixels).
    static CAPTION: Cell<Option<(f64, f64)>> = const { Cell::new(None) };
    static TAB: Cell<u32> = const { Cell::new(0) };
}

pub fn step(app: &mut App, _target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let win = app.windows.get(&w)?;
    match n {
        // ── Title-bar right-click ───────────────────────────────────────────
        680 => {
            // Somewhere along the top bar the chrome marks as a drag region.
            let id = win.window.id();
            let (width, _) = win.window.content_size();
            let at = [12.0, 24.0, 40.0]
                .into_iter()
                .flat_map(|y| (0..((width as i32 - 160) / 16)).map(move |i| (80.0 + i as f64 * 16.0, y)))
                .find(|&(x, y)| ns_engine::caption_probe(id, x, y, false));
            CAPTION.with(|c| c.set(at));
            smoke.check("the chrome's drag region is the window's caption to the OS", at.is_some(), "no drag point in the top bar");
            schedule(app, 681, 100);
        }
        681 => {
            if let Some((x, y)) = CAPTION.with(Cell::get) {
                ns_engine::caption_probe(win.window.id(), x, y, true);
            }
            wait_for(app, smoke, 682, 4000, move |app, _| app.overlay_visible(w, "ctxmenu"));
        }
        682 => {
            smoke.check("a right-click on the drag region opens the chrome's menu", app.overlay_visible(w, "ctxmenu"), "no menu");
            app.dismiss_popups(w, None);
            let t = app.create_tab(w, &serve_page(EME), TabOpts { active: true, ..Default::default() })?;
            TAB.with(|c| c.set(t));
            probe_until(app, smoke, 684, 180_000, "eme", move |app| probe_tab(app, w, t, "eme", "window.__eme"), |v| v.as_str().is_some_and(|s| s.starts_with("ok")));
        }
        684 => {
            let v = probe_value(smoke, "eme").cloned().unwrap_or_default();
            let ok = v.as_str().is_some_and(|s| s.starts_with("ok"));
            // The CDM comes from the component updater (Google's servers): a
            // machine offline never gets it, which is not this build's fault.
            if ok || app.state.data_dir.join("engine").join("WidevineCdm").is_dir() {
                smoke.check("Widevine answers requestMediaKeySystemAccess (the CDM the component updater fetched)", ok, &v);
            } else {
                println!("  skip Widevine: the component updater has not fetched the CDM (offline?): {v}");
            }
            if let Some(x) = app.windows.get_mut(&w) {
                x.remove_tab(TAB.with(Cell::get));
            }
            schedule(app, super::real_input::FIRST, 300);
        }
        _ => return Some(1),
    }
    None
}
