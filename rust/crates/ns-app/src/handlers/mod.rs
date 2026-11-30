//! IPC channel router: the native ipc/*.js.
//!
//! The feature areas are asked first (features/mod.rs); the shell's own
//! channels are split by subject below, each module answering its own or
//! passing. Each arm answers one channel the preloads use. Channels that
//! change settings, read stores or drive other surfaces require a trusted
//! sender (an app-origin page) — the same rule as features/ipc-guard.js;
//! `PUBLIC` is the one list of channels any page may use.

mod actions;
mod menus;
mod omnibox;
mod settings;
mod tabs;
mod windows;

use serde_json::Value;

pub use actions::run_action;
pub use windows::clamp_sidebar;

use crate::{
    app::{App, Target},
    ipc::{Call, Kind, Reply},
};

/// Channels any page may use (the inert page behaviours in preload.js).
const PUBLIC: &[&str] = &[
    "ipc-guard:is-internal", "nav:mouse", "glance:from-page", "content-view-click", "link-preconnect",
    "page:scroll", "page-dirty", "page-pip", "passwords-get-for-origin", "passwords-offer",
    "hovercard:show", "hovercard:hide", "log:write",
    // An extension's popup page closing itself when it loses focus, and
    // reporting its size (features/extensions/toolbar.rs).
    "extensions-close-action-popup", "extensions-popup-size", "cosmetic-filter-state",
    // An extension's action state, read in its hidden page (features/extensions/live.rs).
    "extensions-live-state", "extensions-gone", "ext:devtools.tabIdSync",
    // Our helper extension's hidden page answering (features/extensions/helper.rs).
    "extensions-helper",
    // The store's own buttons; store.rs answers only a tab showing the store.
    "webstore:version", "webstore:status", "webstore:begin-install", "webstore:get-all", "webstore:set-enabled", "webstore:uninstall",
    // A web page's notifications (features/notify.rs checks the site's decision).
    "__ns:notify", "__ns:notify-close", "__ns:notify-reset",
];

pub fn route(app: &mut App, target: &Target, call: &Call) -> Reply {
    let r = route_inner(app, target, call);
    app.ensure_active_view(call.from.window());
    r
}

fn route_inner(app: &mut App, target: &Target, call: &Call) -> Reply {
    if !call.trusted && !PUBLIC.contains(&call.channel.as_str()) {
        log::warn!("ipc: refused {} from untrusted {:?}", call.channel, call.from);
        return Err("untrusted sender".into());
    }
    if let Some(r) = crate::features::route(app, target, call) {
        return r;
    }
    let w = call.from.window();
    let answer = settings::route(app, target, call, w)
        .or_else(|| windows::route(app, target, call, w))
        .or_else(|| tabs::route(app, target, call, w))
        .or_else(|| menus::route(app, target, call, w))
        .or_else(|| omnibox::route(app, target, call, w));
    answer.unwrap_or_else(|| {
        if call.kind != Kind::Send {
            log::info!("ipc: unhandled {} {:?}", call.channel, call.args);
        }
        Ok(Value::Null)
    })
}

pub(super) fn with_win(app: &mut App, w: u32, f: impl FnOnce(&mut crate::window::BrowserWindow)) -> Reply {
    match app.windows.get_mut(&w) {
        Some(win) => {
            f(win);
            Ok(Value::Null)
        }
        None => Err("no window".into()),
    }
}
