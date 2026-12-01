//! Everything that reaches the event loop from the engine.

use crate::ipc::{Call, Responder, ViewKey};

/// A key press seen by a view before the page gets it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Chord {
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
    /// Windows virtual-key code.
    pub vk: u32,
}

/// Where a link a page opens goes (Chrome's rules: a plain target=_blank
/// in front, Ctrl/middle-click behind, Shift+click a new window).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenIn {
    Foreground,
    Background,
    Window,
}

#[derive(Debug)]
pub enum UserEvent {

    Ipc(Call, Option<Responder>),
    Title(ViewKey, String),
    LoadStarted(ViewKey),
    LoadFinished(ViewKey, String),
    Source(ViewKey, String),
    History(ViewKey, bool, bool),
    Favicon(ViewKey, String),
    /// A page opened a link in a new tab or window, the way its modifiers asked.
    NewWindow(ViewKey, String, OpenIn),
    /// The app was launched again (the second launch's arguments).
    Relaunch(Vec<String>),
    Audio(ViewKey, bool),
    Fullscreen(ViewKey, bool),
    /// The page is (or stops) capturing the camera, microphone or screen.
    Capturing(ViewKey, bool),
    Shortcut(ViewKey, Chord),
    ProcessFailed(ViewKey),
    /// Posted by a feature area from a background thread: (area, kind, data).
    /// Areas match on their own name in `on_event`.
    Feature(&'static str, String, serde_json::Value),
    /// A deferred call's answer, found on a background thread.
    Answer(u64, serde_json::Value),
    /// Run a smoke-test step (see smoke.rs).
    #[cfg(feature = "dev")]
    Smoke(usize),
}
