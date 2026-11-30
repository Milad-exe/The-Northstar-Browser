//! Feature area: how the browser is reached from outside.
//!
//! - **A second launch** (main.js second-instance, default-browser.js): one
//!   process runs per data directory. A second launch — a link from another
//!   app, the Start menu — hands its command line to the running one
//!   (`main.rs` takes the profile's lock; CEF's process singleton forwards
//!   the launch) and exits. Its URLs open in new tabs of the last focused
//!   window; with none, that window is just brought forward.
//! - **Captive portals** (features/captive-portal.js): at startup and after a
//!   failed http(s) load, a plain-HTTP probe looks for a network that wants a
//!   sign-in, and opens its sign-in page once per portal.
//!
//! Page popups, and where a page's links open, are the engine's and the
//! shell's (`ns-engine` webpopup.rs, `App::on_page_event`).

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use serde_json::{json, Value};

use crate::{
    app::{post, App, TabOpts, Target},
    event::UserEvent,
};

/// Electron's delay before the startup check.
const STARTUP_CHECK_MS: u64 = 2500;

#[derive(Default)]
pub struct State {
    /// The window that last had focus.
    pub last_focused: Option<u32>,
    captive: Arc<Captive>,
    started: bool,
}

#[derive(Default)]
struct Captive {
    checking: AtomicBool,
    state: Mutex<ns_shield::CaptiveState>,
}

/// The window an outside link goes to: the last focused one that is not
/// private, else any that is not.
/// The last focused window, if it is still open (platform/pointer.rs off Windows).
#[cfg(not(windows))]
pub fn last_focused(app: &App) -> Option<u32> {
    app.ext.links.last_focused.filter(|w| app.windows.contains_key(w))
}

pub fn target_window(app: &App) -> Option<u32> {
    let normal = |w: &u32| app.windows.get(w).map(|x| !x.private).unwrap_or(false);
    app.ext.links.last_focused.filter(normal).or_else(|| app.windows.keys().rev().copied().find(normal))
}

/// Open `urls` from outside: in new tabs of the target window (a new
/// window when there is none), which comes to the front.
pub fn open_from_outside(app: &mut App, target: &Target, urls: &[String]) {
    match target_window(app) {
        Some(w) => {
            let ready = app.windows.get(&w).map(|x| x.chrome_ready).unwrap_or(false);
            for u in urls {
                if ready {
                    app.create_tab(w, u, TabOpts { active: true, ..Default::default() });
                } else {
                    app.pending_url(w, u);
                }
            }
            if let Some(win) = app.windows.get(&w) {
                win.window.activate();
            }
        }
        None => {
            if let Some(w) = app.open_window(target, false) {
                for u in urls {
                    app.pending_url(w, u);
                }
            }
        }
    }
}

/// Probe for a captive portal off the loop, after `delay_ms` (deduped: one
/// probe at a time, one sign-in tab per portal).
pub fn captive_check(app: &App, delay_ms: u64) {
    if app.smoke() {
        log::debug!("captive: no probe in the smoke run (no network)");
        return;
    }
    let c = app.ext.links.captive.clone();
    if c.checking.swap(true, Ordering::SeqCst) {
        return;
    }
    let proxy = app.proxy.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        let r = ns_shield::captive::probe();
        let open = c.state.lock().unwrap_or_else(|e| e.into_inner()).observe(&r);
        c.checking.store(false, Ordering::SeqCst);
        let Some(login) = open else { return };
        log::info!("captive: this network wants a sign-in");
        post(&proxy, UserEvent::Feature("links", "captive-portal".into(), json!({"url": login})));
        // Watch until the network is through, so the next portal is caught too.
        loop {
            std::thread::sleep(ns_shield::captive::MONITOR_INTERVAL);
            let r = ns_shield::captive::probe();
            if r.online {
                c.state.lock().unwrap_or_else(|e| e.into_inner()).observe(&r);
                return;
            }
        }
    });
}

/// The portal's sign-in page in a new tab on the normal session, and a
/// notice saying why it appeared (tabs.js openCaptivePortalSignIn).
fn open_sign_in(app: &mut App, target: &Target, d: &Value) {
    let url = d["url"].as_str().unwrap_or(ns_shield::captive::FALLBACK_LOGIN).to_string();
    open_from_outside(app, target, std::slice::from_ref(&url));
    if let Some(win) = target_window(app).and_then(|w| app.windows.get(&w)) {
        win.emit("notice", &[json!({"text": app.state.i18n.t("notice.captivePortal")})]);
    }
}

pub fn on_event(app: &mut App, target: &Target, ev: &UserEvent) {
    match ev {
        UserEvent::Relaunch(args) => {
            let urls = crate::parse_args(args.iter().cloned()).urls;
            log::info!("second launch: {} url(s)", urls.len());
            open_from_outside(app, target, &urls);
        }
        UserEvent::Feature("links", kind, d) if kind == "captive-portal" => open_sign_in(app, target, d),
        _ => {}
    }
}

pub fn on_window_ready(app: &mut App, w: u32) {
    if app.ext.links.last_focused.is_none() {
        app.ext.links.last_focused = Some(w);
    }
    if !app.ext.links.started {
        app.ext.links.started = true;
        captive_check(app, STARTUP_CHECK_MS);
    }
}

/// This area's hooks (features/mod.rs `AREAS`).
pub struct Area;

impl super::Feature for Area {
    fn on_event(&self, app: &mut App, target: &Target, ev: &UserEvent) {
        on_event(app, target, ev)
    }

    fn on_window_ready(&self, app: &mut App, _target: &Target, w: u32) {
        on_window_ready(app, w)
    }
}
