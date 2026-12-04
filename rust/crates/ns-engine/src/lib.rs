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
//! - **Pages** live on `northstar://app/` (files from the shell's
//!   [`Config::assets`]); **IPC** goes to `nsipc://ipc/{send,invoke,sync}`.
//!   Requests become [`Event::Ipc`] and are answered with [`reply`] —
//!   immediately, or later (the request is parked until then).
//! - **The bridge and the view's preload** are run by the renderer in every
//!   main frame before page scripts (`on_context_created`); a view's
//!   [`ViewOpts::frame_script`] runs in every frame, subframes included,
//!   which never get the bridge.
//! - **Profiles**: each named profile is its own on-disk request context;
//!   `None` is the default one; private views get an in-memory context
//!   (one per private session name — see [`ViewOpts::profile`]).
//! - **Page popups** (`window.open` with a popup's features) open in a small
//!   framed window of their own (`webpopup.rs`) on the opener's context, so
//!   `window.opener`, `postMessage` and `window.close()` work; every other
//!   new window is [`Event::NewWindow`] for the shell.
//!
//! Threading: CEF calls back on its UI thread. Callbacks queue events and a
//! posted task hands them to the [`Host`] one at a time, so the shell is
//! never re-entered while it handles one (the guarantee an event loop gives).
//! Every function here must be called on that thread.

#[cfg(windows)]
mod caption;
mod cef_app;
#[cfg(windows)]
mod devtools;
#[cfg(windows)]
mod corners;
#[cfg(target_os = "macos")]
mod mac_app;
#[cfg(target_os = "macos")]
pub use mac_app::{media_access, request_media_access, AppEvent, MediaAccess};
mod native;
#[cfg(windows)]
mod osr;
#[cfg(windows)]
mod osr_a11y;
#[cfg(windows)]
mod osr_act;
#[cfg(windows)]
mod osr_drag;
#[cfg(windows)]
mod osr_ime;
#[cfg(windows)]
mod osr_text;
#[cfg(windows)]
mod osr_touch;
#[cfg(windows)]
mod osr_uia;
mod info;
mod page;
mod scheme;
mod popup;
mod spell;
mod views;
mod watchdog;
mod webpopup;

#[cfg(all(windows, feature = "dev"))]
pub use caption::caption_probe;
/// Drag regions are the OS's only on Windows.
#[cfg(all(not(windows), feature = "dev"))]
pub fn caption_probe(_win: WinId, _x: f64, _y: f64, _right_click: bool) -> bool {
    false
}
/// Whether page views render off-screen (see `Config::osr`).
pub fn osr_enabled() -> bool {
    #[cfg(windows)]
    return osr::enabled();
    #[cfg(not(windows))]
    false
}
/// Off-screen frames presented, how many were shared textures, and the mean
/// time to present one (µs); zeros when off.
#[cfg(feature = "dev")]
pub fn osr_stats() -> (u64, u64, f64) {
    #[cfg(windows)]
    return osr::stats();
    #[cfg(not(windows))]
    (0, 0, 0.0)
}
/// An off-screen page's input window (`None` for a native page view).
#[cfg(feature = "dev")]
pub fn osr_page_window(view: ViewId) -> Option<usize> {
    #[cfg(windows)]
    return osr::page_window(view);
    #[cfg(not(windows))]
    {
        let _ = view;
        None
    }
}
/// Whether an off-screen page shows a `<select>` popup.
#[cfg(feature = "dev")]
pub fn osr_popup_shown(view: ViewId) -> bool {
    #[cfg(windows)]
    return osr::popup_shown(view);
    #[cfg(not(windows))]
    {
        let _ = view;
        false
    }
}
/// Off-screen pages' drag and drop, touch and IME, driven without real
/// input (the smoke run's checks).
#[cfg(all(windows, feature = "dev"))]
pub mod osr_input {
    pub use crate::osr_drag::{last_drag_out, offer_drop, set_probe as set_drag_probe, DropPhase};
    pub use crate::osr_ime::reconversion;
    pub use crate::osr_touch::{send_touch, TouchPhase};
}
pub use popup::{close_popup, create_popup, popup_active, popup_handle, window_active};
pub use webpopup::page_popup_urls;
#[cfg(feature = "dev")]
pub use webpopup::{page_popup_key, page_popups};

use std::{cell::RefCell, collections::VecDeque, path::PathBuf, sync::Arc};

pub use page::{
    add_navigation_filter, auth_answer, cert_error_name, certificate_answer, clear_auth_credentials, context_command, context_spelling, dialog_answer, download_continue, download_op, edit_command,
    permission_answer, set_site_permission, Auth, Certificate, DownloadState, NavFilter, Navigation, NetDecision, NetRequest, RequestFilter, Resource,
};
pub use info::{count_cookies, delete_cookies_since, has_devtools, work_areas};
pub use scheme::browser_id;
pub use spell::{add_dictionary_word, set_spellcheck, spellcheck_languages};
pub use watchdog::{unresponsive_answer, HANG_AFTER};
#[cfg(feature = "dev")]
pub use views::page_is_rounded;
pub use views::{
    activate_window, close_window, create_view, create_window, create_window_at, destroy_view, dev_tools, close_dev_tools, devtools_method, devtools_session_method, eval, eval_with_gesture,
    eval_with_result, exit_page_fullscreen, find, focus, take_keyboard, go_back, go_forward, is_fullscreen, is_maximized, is_minimized, load_url, maximize_toggle, minimize, move_view, native_handle,
    pointer_left, popup_page, print, raise, set_corner_radius, raise_window, reload, scale_factor, set_bounds, set_clip, set_fullscreen, set_icon_png, set_muted, set_view_title, set_title, set_visible, set_window_bounds, set_zoom, start_download, stop,
    stop_finding, view_bounds, view_url, window_bounds, window_origin, window_size, window_title, forget_private, forget_profile, last_focused, click, private_sessions, ShowAs,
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
    /// Run in the page's own world of every frame before its scripts (in the
    /// main frame after the preload), cross-origin frames included. A
    /// subframe gets this alone, never the bridge. A string it evaluates to
    /// is run too, as the frame's own script (where a page's CSP would block
    /// an inline `<script>`).
    pub frame_script: String,
    /// Named profile (its own cookies and storage); `None` = the default.
    /// For a private view it names the in-memory session instead (each name
    /// its own, until [`forget_private`]; `None` = one shared session).
    pub profile: Option<String>,
    /// In-memory profile that leaves nothing behind.
    pub private: bool,
    pub visible: bool,
    /// Background painted before the page (0xAARRGGBB).
    pub background: u32,
    /// An overlay that may take the keyboard when focused (menus, prompts);
    /// one that may not (a dropdown under a field, a hover card) never takes
    /// it from the window.
    pub activatable: bool,
}

impl Default for ViewOpts {
    fn default() -> Self {
        ViewOpts { placement: Placement::Page, url: String::new(), preload: String::new(), frame_script: String::new(), profile: None, private: false, visible: true, background: 0xff15_1a24, activatable: true }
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

/// Whether a key's modifiers (CEF's `EVENTFLAG_*`) hold the shortcut
/// modifier the shell's table calls Ctrl: Ctrl itself, or on macOS
/// Command — Ctrl there only for Ctrl+Tab, as in Chrome (untested on macOS).
pub fn shortcut_ctrl(modifiers: u32, vk: u32, mac: bool) -> bool {
    const CONTROL: u32 = 1 << 2;
    const COMMAND: u32 = 1 << 7;
    const VK_TAB: u32 = 0x09;
    if mac {
        modifiers & COMMAND != 0 || (vk == VK_TAB && modifiers & CONTROL != 0)
    } else {
        modifiers & CONTROL != 0
    }
}

/// Where the page asked a new window to open (the link's modifiers).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpenAs {
    /// A plain `target=_blank` / `window.open` (or Ctrl+Shift+click).
    ForegroundTab,
    /// Ctrl+click or middle-click.
    BackgroundTab,
    /// Shift+click.
    Window,
}

/// What the engine tells the shell.
pub enum Event {
    /// CEF is up; windows can be made.
    Ready,
    WindowResized(WinId, f64, f64),
    WindowCloseRequested(WinId),
    WindowFocus(WinId, bool),
    /// A right-click on the window's drag region, at this client point
    /// (layout pixels): the OS's system menu was not shown.
    CaptionMenu(WinId, f64, f64),
    /// A press on the window's drag region (before any window drag).
    CaptionPress(WinId),
    Created(ViewId),
    Title(ViewId, String),
    Url(ViewId, String),
    Loading { view: ViewId, loading: bool, can_back: bool, can_forward: bool },
    LoadEnd(ViewId, String, i32),
    Favicon(ViewId, Vec<String>),
    /// The mouse came onto an off-screen page (its own window): the chrome
    /// beside it never hears the pointer leave, so its hover label is put
    /// away by the shell.
    PagePointerEntered(ViewId),
    Fullscreen(ViewId, bool),
    /// The page started or stopped using the camera or screen (`video`) or
    /// the microphone (`audio`).
    MediaAccess { view: ViewId, video: bool, audio: bool },
    /// (Not sent by the engine — CEF's audio hook captures sound instead of
    /// playing it; pages report it themselves.)
    Audio(ViewId, bool),
    /// The page asked for a new window / tab. (Popups with a popup's
    /// features open in the engine's own popup window instead; a link
    /// opened from one comes from its opener.)
    NewWindow(ViewId, String, OpenAs),
    /// A main-frame load failed (`code` is Chromium's net error, e.g. -105;
    /// `error` its name, e.g. `ERR_NAME_NOT_RESOLVED`).
    LoadError { view: ViewId, code: i32, error: String, url: String },
    /// A page popup committed `url` (and later learned its `title`): a visit
    /// for history, credited to `opener`, the view at the root of its chain
    /// of openers.
    PopupVisit { opener: ViewId, url: String, title: Option<String> },
    /// Text to put on the clipboard (a page popup's "Copy address").
    CopyText(String),
    /// The app was launched again with the same data directory: the second
    /// launch's command line (without the program), handed to this one.
    Relaunch(Vec<String>),
    /// A key before the page sees it. Answer with [`set_key_handled`] while
    /// handling this event to stop the page from getting it.
    Key(ViewId, Key),
    /// The Alt key was released in a view (an Alt tap opens the menu bar).
    AltReleased(ViewId),
    /// An IPC request; answer with [`reply`] using its `token` (except Send).
    /// `main_frame`: it came from the page's main frame (a subframe is never
    /// trusted).
    Ipc { view: ViewId, kind: IpcKind, channel: String, args: Vec<serde_json::Value>, trusted: bool, main_frame: bool, token: u64 },
    /// The result of [`eval_with_result`] / [`devtools_method`].
    EvalResult(u64, Option<serde_json::Value>),
    Closed(ViewId),
    /// A page's renderer process died.
    Crashed(ViewId),
    /// A download wants a path: answer with [`download_continue`].
    DownloadStart { view: Option<ViewId>, id: u32, url: String, suggested: String, mime: String, total: i64 },
    DownloadUpdate { id: u32, state: DownloadState, received: i64, total: i64, path: String },
    /// A site asks for a permission: answer with [`permission_answer`].
    Permission { view: ViewId, id: u64, origin: String, kinds: Vec<&'static str> },
    /// The page's context menu: `info` holds what was clicked and `native`,
    /// the engine commands on offer as `[name, command, enabled]`. Close it
    /// with [`context_command`].
    ContextMenu { view: ViewId, id: u64, info: serde_json::Value },
    FindResult { view: ViewId, active: i32, count: i32, done: bool },
    /// A main-frame load hit a bad certificate: answer with [`certificate_answer`].
    CertificateError { view: ViewId, id: u64, url: String, error: String, cert: Option<Certificate> },
    /// A visible page stopped answering for [`HANG_AFTER`] (see the
    /// watchdog): answer with [`unresponsive_answer`].
    Unresponsive { view: ViewId, id: u64 },
    /// …and answers again (any held report is dropped).
    Responsive(ViewId),
    /// A page's dialog (`kind`: alert, confirm, prompt, or the leave-page
    /// question: leave / reload): answer with [`dialog_answer`].
    Dialog { view: ViewId, id: u64, kind: &'static str, origin: String, message: String, default: String },
    /// A site or proxy asks for a username and password: answer with
    /// [`auth_answer`].
    Auth { id: u64, ask: Auth },
    /// Page dialog `id` went without an answer (the page navigated or closed).
    DialogClosed { view: ViewId, id: u64 },
    /// Something the shell posted to itself with [`wake`] (from any thread).
    User(Box<dyn std::any::Any + Send>),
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
    /// Replaces the whole user agent.
    pub user_agent: Option<String>,
    /// Sees every web request (on CEF's IO thread) and may block, redirect
    /// or edit it.
    pub request_filter: Option<RequestFilter>,
    /// The request headers the filter reads.
    pub request_headers: Vec<String>,
    /// Chromium's sandbox, as CEF's bootstrap executable handed it to the
    /// process (Windows); null runs every process unsandboxed.
    pub sandbox_info: *mut std::ffi::c_void,
    /// Page views render off-screen and are composited by the engine
    /// (Windows): anti-aliased page corners, see-through furniture. The
    /// `NORTHSTAR_OSR` environment variable overrides it either way
    /// (`1` on, `0` off).
    pub osr: bool,
}

impl Config {
    pub fn new(data_dir: PathBuf, assets: Assets, bridge: String) -> Config {
        Config { data_dir, assets, bridge, switches: Vec::new(), user_agent_product: None, user_agent: None, request_filter: None, request_headers: Vec::new(), sandbox_info: std::ptr::null_mut(), osr: false }
    }
}

/// The scheme internal pages are served on.
pub const SCHEME: &str = "northstar";
/// The scheme IPC requests go to (`nsipc://ipc/{send,invoke,sync}`). Not
/// display-isolated like the pages' scheme, so a web page's bridge can reach
/// it; what a request may do is still decided by the frame that made it.
pub const IPC_SCHEME: &str = "nsipc";
/// Where the bridge sends IPC.
pub const IPC_BASE: &str = "nsipc://ipc/";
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

/// Stop the message loop (the shell quits) once every browser has closed.
pub fn quit() {
    views::quit_when_closed();
}

/// Run `f` on the UI thread soon (from any thread).
pub fn post(f: impl FnOnce() + Send + 'static) {
    cef_app::post_fn(Box::new(f));
}

/// Hand `v` to the host as [`Event::User`] (from any thread).
pub fn wake(v: Box<dyn std::any::Any + Send>) {
    cef_app::post_fn(Box::new(move || emit(Event::User(v))));
}

/// The Chromium version the engine runs.
pub fn chromium_version() -> String {
    format!("{}.{}.{}.{}", cef::sys::CHROME_VERSION_MAJOR, cef::sys::CHROME_VERSION_MINOR, cef::sys::CHROME_VERSION_BUILD, cef::sys::CHROME_VERSION_PATCH)
}

/// Run `f` on the UI thread after `ms` milliseconds.
pub fn post_delayed(ms: i64, f: impl FnOnce() + Send + 'static) {
    cef_app::post_fn_delayed(Box::new(f), ms);
}

#[cfg(test)]
mod tests {
    #[test]
    fn shortcut_modifier_per_os() {
        use super::shortcut_ctrl;
        assert!(shortcut_ctrl(4, b'T' as u32, false));
        assert!(!shortcut_ctrl(128, b'T' as u32, false));
        assert!(shortcut_ctrl(128, b'T' as u32, true));
        assert!(!shortcut_ctrl(4, b'T' as u32, true));
        assert!(shortcut_ctrl(4, 0x09, true));
    }

    #[test]
    fn internal_urls() {
        assert!(super::is_internal("northstar://app/renderer/Browser/index.html"));
        assert!(!super::is_internal("northstar://application/"));
        assert!(!super::is_internal("https://northstar.app/"));
        assert_eq!(super::url("/renderer/x.html"), "northstar://app/renderer/x.html");
    }
}
