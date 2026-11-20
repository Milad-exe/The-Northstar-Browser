//! Feature area: session. See features/mod.rs for the hook contract.

use crate::{
    app::{App, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
};

/// Per-process state for this area (lives at `app.ext.session`).
#[derive(Default)]
pub struct State {}

/// Answer a channel this area owns, or `None` to let others try.
pub fn route(_app: &mut App, _target: &Target, _call: &Call) -> Option<Reply> {
    None
}

/// Every non-IPC event, just before the shell handles it.
pub fn on_event(_app: &mut App, _target: &Target, _ev: &UserEvent) {}

/// A view was just built (tab, chrome or overlay) — attach WebView2 hooks here.
pub fn on_view_created(_app: &mut App, _key: &ViewKey) {}

/// A window's chrome finished loading (before its first tab is made).
pub fn on_window_ready(_app: &mut App, _target: &Target, _w: u32) {}

/// Roughly once a second, on the UI thread.
pub fn on_tick(_app: &mut App, _target: &Target) {}

/// The app is quitting: flush anything pending.
pub fn on_quit(_app: &mut App) {}
