//! Feature areas layered on the shell. Each area owns one file, its own
//! state slot in [`Ext`], and the channels it answers. The router asks every
//! area before the shell's own table, so an area may take over a channel the
//! shell only stubs.
//!
//! - `library` — bookmarks, history, favicons, bookmark prompt, folder dropdown
//! - `panels`  — downloads, find in page, site info, permissions, page actions, hover card
//! - `looks`   — themes and their CSS on every surface, theme panel, Settings page
//! - `session` — session save/restore, spaces, essentials, folders, recently closed
//! - `focus`   — focus mode, the short-form blocker, the Pomodoro overlay's page hiding
//! - `mini`    — the mini media player for a tab playing in the background
//! - `update`  — checking for, downloading and installing a newer build
//! - `nav`     — each tab's back/forward history, kept across restarts
//! - `peek`    — compact mode's sidebar peek from the window's left edge
//! - `resize`  — the sidebar edge drag, driven from the real cursor
//! - `extensions` — Chrome extensions in the web profiles (no toolbar host)
//! - `reading` — glance previews, reader view, picture-in-picture
//! - `layout`  — split view, tabs moving between windows, the side panel
//! - `tools`   — cosmetic ad hiding, Save page as, spell check, the Alt menu bar, clearing site data
//! - `safety`  — save-password, hung-page and certificate prompts, the crash and load-error pages
//! - `links`   — a second launch handing over its URLs, the captive-portal check
//! - `preconnect` — warming a link's or an omnibox suggestion's origin
//! - `notify`  — web notifications as the system's own (Windows toasts)
//! - `zoom`    — per-site zoom, remembered and put back on navigation
//! - `winstate` — window size, position and maximized state across runs
//! - `process` — startup switches, GPU setting, app id, quit on a signal, container GC

pub mod dialogs;
pub mod extensions;
pub mod focus;
pub mod layout;
pub mod library;
pub mod links;
pub mod mini;
pub mod nav;
pub mod notify;
pub mod looks;
pub mod panels;
pub mod peek;
pub mod preconnect;
pub mod process;
pub mod reading;
pub mod resize;
pub mod safety;
pub mod session;
pub mod tools;
pub mod update;
pub mod winstate;
pub mod zoom;

use serde_json::Value;

use crate::{
    app::{App, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
};

#[derive(Default)]
pub struct Ext {
    pub library: library::State,
    pub panels: panels::State,
    pub looks: looks::State,
    pub session: session::State,
    pub reading: reading::State,
    pub focus: focus::State,
    pub mini: mini::State,
    pub update: update::State,
    pub nav: nav::State,
    pub peek: peek::State,
    pub preconnect: preconnect::State,
    pub resize: resize::State,
    pub extensions: extensions::State,
    pub layout: layout::State,
    pub tools: tools::State,
    pub safety: safety::State,
    pub links: links::State,
    pub process: process::State,
    pub notify: notify::State,
    pub dialogs: dialogs::State,
}

/// One feature area's hooks into the shell. Every hook defaults to doing
/// nothing, so an area implements only the ones it uses.
pub trait Feature: Sync {
    /// Answer an IPC call, or `None` to let the next area (and then the
    /// shell's own table) try.
    fn route(&self, _app: &mut App, _target: &Target, _call: &Call) -> Option<Reply> {
        None
    }
    /// Every non-IPC event, just before the shell handles it.
    fn on_event(&self, _app: &mut App, _target: &Target, _ev: &UserEvent) {}
    /// After the shell has handled any event or IPC call.
    fn after_event(&self, _app: &mut App) {}
    /// A view was just built (tab, chrome or overlay).
    fn on_view_created(&self, _app: &mut App, _key: &ViewKey) {}
    /// A window's chrome finished loading (before its first tab is made).
    fn on_window_ready(&self, _app: &mut App, _target: &Target, _w: u32) {}
    /// Roughly once a second, on the UI thread.
    fn on_tick(&self, _app: &mut App, _target: &Target) {}
    /// The app is quitting: flush anything pending.
    fn on_quit(&self, _app: &mut App) {}
    /// A setting was stored (`settings-set`); the value is already readable.
    fn on_setting(&self, _app: &mut App, _key: &str, _value: &Value) {}
}

/// Every area, in the order each hook visits them. Order matters in three
/// places only:
/// - `route`: some channels are claimed by more than one area, the first
///   asked wins — tools takes picks of the menu bar's own menus before
///   library, panels and session see `ctxmenu:*`; tools, panels, then reading
///   for `content-view-click`; library before looks for
///   `settings-clear-history`; looks before session for `profiles:update`;
///   panels before session for `switchTab`. Session must also see the
///   channels in its `SAVE_ON` before the area answering them (reading).
/// - `on_window_ready`: layout first — a tab detached into a new window is
///   that window's first tab, before session restores into it.
/// - `on_quit`: update last — everything else has saved before files are
///   swapped.
/// Elsewhere the areas touch only their own state.
const AREAS: &[&dyn Feature] = &[
    &layout::Area,
    &tools::Area,
    &peek::Area,
    &resize::Area,
    &extensions::Area,
    &focus::Area,
    &mini::Area,
    &nav::Area,
    &safety::Area,
    &dialogs::Area,
    &library::Area,
    &panels::Area,
    &looks::Area,
    &session::Area,
    &reading::Area,
    &preconnect::Area,
    &links::Area,
    &zoom::Area,
    &process::Area,
    &notify::Area,
    &update::Area,
];

pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    AREAS.iter().find_map(|a| a.route(app, target, call))
}

pub fn on_event(app: &mut App, target: &Target, ev: &UserEvent) {
    for a in AREAS {
        a.on_event(app, target, ev);
    }
}

/// After the shell has handled any event or IPC call.
pub fn after_event(app: &mut App) {
    for a in AREAS {
        a.after_event(app);
    }
}

pub fn on_view_created(app: &mut App, key: &ViewKey) {
    for a in AREAS {
        a.on_view_created(app, key);
    }
}

pub fn on_window_ready(app: &mut App, target: &Target, w: u32) {
    for a in AREAS {
        a.on_window_ready(app, target, w);
    }
}

pub fn on_tick(app: &mut App, target: &Target) {
    for a in AREAS {
        a.on_tick(app, target);
    }
}

pub fn on_quit(app: &mut App) {
    for a in AREAS {
        a.on_quit(app);
    }
}

/// A setting was stored: every area hears of it (handlers' `settings-set`).
pub fn on_setting(app: &mut App, key: &str, value: &Value) {
    for a in AREAS {
        a.on_setting(app, key, value);
    }
}
