//! Everything that reaches the event loop from webview callbacks.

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

#[derive(Debug)]
pub enum UserEvent {
    Ipc(Call, Option<Responder>),
    Title(ViewKey, String),
    LoadStarted(ViewKey, String),
    LoadFinished(ViewKey, String),
    Source(ViewKey, String),
    History(ViewKey, bool, bool),
    Favicon(ViewKey, String),
    NewWindow(ViewKey, String),
    Audio(ViewKey, bool),
    Fullscreen(ViewKey, bool),
    Shortcut(ViewKey, Chord),
    ProcessFailed(ViewKey),
    Download(ViewKey, String, std::path::PathBuf),
    DownloadDone(ViewKey, String, Option<std::path::PathBuf>, bool),
    /// Run a smoke-test step (see smoke.rs).
    Smoke(usize),
}
