//! The engine the Northstar shell runs on: Chromium, through the Chromium
//! Embedded Framework, on Windows, macOS and Linux.
//!
//! The shell sees a small interface — windows, views placed in them, a few
//! commands per view, IPC, and a stream of [`Event`]s — and never CEF itself:
//!
//! - **Windows** are frameless CEF Views windows; the chrome page's
//!   `-webkit-app-region: drag` areas move them natively.
//! - **Views** are Alloy-style browsers (the style that lets one window host
//!   many). Each has a [`Placement`]: the chrome fills its window; tabs sit in
//!   one page-area layer created with the window, so they are always under
//!   the panels; panels are overlays stacked in the order they are made.
//! - **Pages and IPC** live on `northstar://app/`. Files come from the
//!   shell's [`Config::assets`]; `__ipc/{send,invoke,sync}` requests become
//!   [`Event::Ipc`] and are answered with [`reply`] — immediately, or later
//!   (the request is parked until then).
//! - **The bridge and the view's preload** are run by the renderer in every
//!   main frame before page scripts (`on_context_created`).
//! - **Profiles**: each named profile is its own on-disk request context;
//!   `None` is the default one; private views get an in-memory context.
//!
//! Threading: CEF calls back on its UI thread. Callbacks queue events and a
//! posted task hands them to the [`Host`] one at a time, so the shell is
//! never re-entered while it handles one (the guarantee an event loop gives).
//! Every function here must be called on that thread.

mod cef_app;
mod scheme;
mod views;

use std::{cell::RefCell, collections::VecDeque, path::PathBuf, sync::Arc};

pub use views::{
    close_window, create_view, create_window, destroy_view, dev_tools, devtools_method, eval, eval_with_result, focus, go_back,
    go_forward, load_url, maximize_toggle, minimize, native_handle, print, raise, reload, set_bounds, set_fullscreen, set_muted, set_visible,
    set_zoom, stop, view_url, window_size,
};

/// A browser window.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct WinId(pub u32);

/// A view (one browser) in a window.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ViewId(pub u64);

/// A rectangle in window (layout) pixels.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Where a view lives in its window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Placement {
    /// Fills the window, under everything (the chrome page).
    Chrome,
    /// In the page area, under every panel (a tab).
    Page,
    /// Its own layer above the page area, in creation order (a panel).
    Overlay,
}

/// How to make a view.
#[derive(Clone, Debug)]
pub struct ViewOpts {
    pub placement: Placement,
    pub url: String,
    /// Preload source run in the page before its own scripts (after the bridge).
    pub preload: String,
    /// Named profile (its own cookies and storage); `None` = the default.
    pub profile: Option<String>,
    /// In-memory profile that leaves nothing behind.
    pub private: bool,
    pub visible: bool,
    /// Background painted before the page (0xAARRGGBB).
    pub background: u32,
}

impl Default for ViewOpts {
    fn default() -> Self {
        ViewOpts { placement: Placement::Page, url: String::new(), preload: String::new(), profile: None, private: false, visible: true, background: 0xff15_1a24 }
    }
}

/// How an IPC request was sent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IpcKind {
    Send,
    Invoke,
    Sync,
}

/// A key press a view saw before its page.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Key {
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
    /// Windows virtual-key code (CEF reports these on every OS).
    pub vk: u32,
}

/// What the engine tells the shell.
#[derive(Debug)]
pub enum Event {
    /// CEF is up; windows can be made.
    Ready,
    WindowResized(WinId, f64, f64),
    WindowCloseRequested(WinId),
    WindowFocus(WinId, bool),
    Created(ViewId),
    Title(ViewId, String),
    Url(ViewId, String),
    Loading { view: ViewId, loading: bool, can_back: bool, can_forward: bool },
    LoadEnd(ViewId, String, i32),
    Favicon(ViewId, Vec<String>),
    Fullscreen(ViewId, bool),
    Audio(ViewId, bool),
    /// The page asked for a new window / tab.
    NewWindow(ViewId, String),
    /// A key before the page sees it. Answer with [`set_key_handled`] while
    /// handling this event to stop the page from getting it.
    Key(ViewId, Key),
    /// An IPC request; answer with [`reply`] using its `token` (except Send).
    Ipc { view: ViewId, kind: IpcKind, channel: String, args: Vec<serde_json::Value>, trusted: bool, token: u64 },
    /// The result of [`eval_with_result`] / [`devtools_method`].
    EvalResult(u64, Option<serde_json::Value>),
    Closed(ViewId),
}

/// The shell.
pub trait Host {
    fn handle(&mut self, ev: Event);
}

/// Serves `northstar://app/<path>`: (mime type, bytes). Runs on CEF's IO
/// thread, so it must be thread-safe.
pub type Assets = Arc<dyn Fn(&str) -> Option<(String, Vec<u8>)> + Send + Sync>;

pub struct Config {
    /// Where profiles and caches live.
    pub data_dir: PathBuf,
    pub assets: Assets,
    /// The bridge (the `require('electron')` shim), run before every preload.
    pub bridge: String,
    /// Extra Chromium switches, e.g. `("load-extension", Some(paths))`.
    pub switches: Vec<(String, Option<String>)>,
    pub user_agent_product: Option<String>,
}

/// The scheme internal pages are served on.
pub const SCHEME: &str = "northstar";
/// The origin internal pages share.
pub const ORIGIN: &str = "northstar://app";

/// `northstar://app/<rel>`.
pub fn url(rel: &str) -> String {
    format!("{ORIGIN}/{}", rel.trim_start_matches('/'))
}

pub fn is_internal(url: &str) -> bool {
    url.starts_with(ORIGIN) && url[ORIGIN.len()..].starts_with('/')
}

// ── Event delivery ───────────────────────────────────────────────────────────

thread_local! {
    static HOST: RefCell<Option<Box<dyn Host>>> = RefCell::new(None);
    static QUEUE: RefCell<VecDeque<Event>> = const { RefCell::new(VecDeque::new()) };
    static DRAIN_POSTED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static KEY_HANDLED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Queue an event for the host (UI thread).
pub(crate) fn emit(ev: Event) {
    QUEUE.with(|q| q.borrow_mut().push_back(ev));
    if !DRAIN_POSTED.with(|d| d.replace(true)) {
        cef_app::post_drain();
    }
}

/// Deliver queued events, one at a time.
pub(crate) fn drain() {
    DRAIN_POSTED.with(|d| d.set(false));
    loop {
        let Some(ev) = QUEUE.with(|q| q.borrow_mut().pop_front()) else { break };
        HOST.with(|h| {
            if let Some(host) = h.borrow_mut().as_mut() {
                host.handle(ev);
            }
        });
    }
}

/// Deliver a key event now (the engine must answer CEF synchronously);
/// returns whether the host claimed it.
pub(crate) fn deliver_key_now(ev: Event) -> bool {
    KEY_HANDLED.with(|k| k.set(false));
    let delivered = HOST.with(|h| match h.try_borrow_mut() {
        Ok(mut g) => match g.as_mut() {
            Some(host) => {
                host.handle(ev);
                true
            }
            None => false,
        },
        // The host is busy (a key arrived while it was handling something):
        // let the page have it rather than re-enter.
        Err(_) => false,
    });
    delivered && KEY_HANDLED.with(|k| k.get())
}

/// While handling [`Event::Key`]: keep the key from the page.
pub fn set_key_handled() {
    KEY_HANDLED.with(|k| k.set(true));
}

/// Answer an IPC request.
pub fn reply(token: u64, result: Result<serde_json::Value, String>) {
    scheme::reply(token, result);
}

/// Run the engine. In a CEF subprocess (renderer, GPU, …) this runs that
/// process and returns its exit code; in the browser process it starts CEF,
/// hands events to the host made by `make_host` until the last window
/// closes, shuts down and returns 0.
pub fn run(config: Config, make_host: impl FnOnce() -> Box<dyn Host>) -> i32 {
    cef_app::run(config, make_host)
}

/// Stop the message loop (the shell quits).
pub fn quit() {
    cef::quit_message_loop();
}

/// Run `f` on the UI thread soon (from any thread).
pub fn post(f: impl FnOnce() + Send + 'static) {
    cef_app::post_fn(Box::new(f));
}

/// Run `f` on the UI thread after `ms` milliseconds.
pub fn post_delayed(ms: i64, f: impl FnOnce() + Send + 'static) {
    cef_app::post_fn_delayed(Box::new(f), ms);
}

#[cfg(test)]
mod tests {
    #[test]
    fn internal_urls() {
        assert!(super::is_internal("northstar://app/renderer/Browser/index.html"));
        assert!(!super::is_internal("northstar://application/"));
        assert!(!super::is_internal("https://northstar.app/"));
        assert_eq!(super::url("/renderer/x.html"), "northstar://app/renderer/x.html");
    }
}
