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
}

pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    // Layout, tools, focus and mini go first: they observe `settings-set`
    // without answering it, and tools takes picks of the menu bar's own menus.
    layout::route(app, target, call)
        .or_else(|| tools::route(app, target, call))
        .or_else(|| peek::route(app, target, call))
        .or_else(|| resize::route(app, target, call))
        .or_else(|| extensions::route(app, target, call))
        .or_else(|| focus::route(app, target, call))
        .or_else(|| mini::route(app, target, call))
        .or_else(|| update::route(app, target, call))
        .or_else(|| nav::route(app, target, call))
        .or_else(|| safety::route(app, target, call))
        .or_else(|| dialogs::route(app, call))
        .or_else(|| library::route(app, target, call))
        .or_else(|| panels::route(app, target, call))
        .or_else(|| looks::route(app, target, call))
        .or_else(|| session::route(app, target, call))
        .or_else(|| reading::route(app, target, call))
        .or_else(|| preconnect::route(app, target, call))
        .or_else(|| notify::route(app, target, call))
}

pub fn on_event(app: &mut App, target: &Target, ev: &UserEvent) {
    library::on_event(app, target, ev);
    panels::on_event(app, target, ev);
    looks::on_event(app, target, ev);
    session::on_event(app, target, ev);
    reading::on_event(app, target, ev);
    focus::on_event(app, target, ev);
    mini::on_event(app, target, ev);
    update::on_event(app, target, ev);
    nav::on_event(app, target, ev);
    peek::on_event(app, target, ev);
    resize::on_event(app, target, ev);
    extensions::on_event(app, target, ev);
    layout::on_event(app, target, ev);
    tools::on_event(app, target, ev);
    safety::on_event(app, target, ev);
    dialogs::on_event(app, ev);
    links::on_event(app, target, ev);
    zoom::on_event(app, target, ev);
    process::on_event(app, target, ev);
    notify::on_event(app, target, ev);
}

/// After the shell has handled any event or IPC call.
pub fn after_event(app: &mut App) {
    reading::after_event(app);
    focus::after_event(app);
    mini::after_event(app);
    nav::after_event(app);
    extensions::after_event(app);
    layout::after_event(app);
    safety::after_event(app);
    dialogs::after_event(app);
}

pub fn on_view_created(app: &mut App, key: &ViewKey) {
    library::on_view_created(app, key);
    panels::on_view_created(app, key);
    looks::on_view_created(app, key);
    session::on_view_created(app, key);
    nav::on_view_created(app, key);
    reading::on_view_created(app, key);
    extensions::on_view_created(app, key);
}

pub fn on_window_ready(app: &mut App, target: &Target, w: u32) {
    // First: a tab detached into this window is its first tab.
    layout::on_window_ready(app, w);
    session::on_window_ready(app, target, w);
    looks::on_window_ready(app, target, w);
    library::on_window_ready(app, target, w);
    panels::on_window_ready(app, target, w);
    tools::on_window_ready(app, target, w);
    links::on_window_ready(app, w);

}

pub fn on_tick(app: &mut App, target: &Target) {
    library::on_tick(app, target);
    panels::on_tick(app, target);
    looks::on_tick(app, target);
    session::on_tick(app, target);
    mini::on_tick(app, target);
    update::on_tick(app, target);
    reading::on_tick(app, target);
    tools::on_tick(app, target);
    process::on_tick(app, target);
    notify::on_tick(app, target);
    extensions::on_tick(app);
}

pub fn on_quit(app: &mut App) {
    session::on_quit(app);
    library::on_quit(app);
    panels::on_quit(app);
    looks::on_quit(app);
    extensions::on_quit(app);
    // Last: everything else has saved before files are swapped.
    update::on_quit(app);
}
