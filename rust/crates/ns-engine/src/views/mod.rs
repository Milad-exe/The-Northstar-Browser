//! Windows and views: the registry the submodules share (this file), and
//! per subject: windows, views and their profiles' contexts, placement,
//! focus, the commands the shell gives a view, DevTools calls, and the CEF
//! client with its per-view handlers.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
};

use cef::*;
use serde_json::{json, Value};

use crate::{Event, Key, OpenAs, Placement, Rect, ViewId, ViewOpts, WinId};

mod window;
mod view;
mod context;
mod placement;
mod focus;
mod commands;
mod devtools_calls;
mod client;

pub use window::*;
pub use view::*;
pub use context::*;
pub use placement::*;
pub use focus::*;
pub use commands::*;
pub use devtools_calls::*;
pub(crate) use client::*;

struct WinRec {
    window: Window,
    /// The page-area layer: tabs are its children, so every panel overlay
    /// (made later) stacks above them.
    page: Option<(Panel, OverlayController)>,
    page_rect: Rect,
}

struct ViewRec {
    win: WinId,
    /// None until its profile is ready and the browser view is made.
    view: Option<BrowserView>,
    spec: Option<Spec>,
    placement: Placement,
    /// An overlay's own popup window (parented to its browser window).
    popup: Option<Window>,
    /// Whether that popup may take the keyboard (see ViewOpts::activatable).
    activatable: bool,
    /// An overlay's browser sits in this panel, which shows only `clip`.
    holder: Option<Panel>,
    /// The part of an overlay that shows, in its own pixels (None = all).
    clip: Option<Rect>,
    browser: Option<Browser>,
    bounds: Rect,
    visible: bool,
    /// A page view's corner radius (layout pixels; 0 = square).
    radius: f64,
    /// A page view's native child window, once it exists (Windows: see
    /// crate::native), and the size its rounded region was made for.
    child: Option<usize>,
    region: Option<(i32, i32, i32)>,
    /// The bridge and preload its pages run (a page popup it opens runs them too).
    script: String,
    /// What every frame of its pages runs (ViewOpts::frame_script).
    frame_script: String,
    /// The name screen readers give its window ([`set_view_title`]).
    title: String,
    _devtools: Option<Registration>,
    /// Commands given before the browser existed, run once it does.
    queued: Vec<Queued>,
}

/// What a view is made from, kept until it can be made.
struct Spec {
    url: String,
    background: u32,
    script: String,
    frame_script: String,
    ctx: Option<RequestContext>,
}

/// A profile's request context. CEF makes a browser view only on an
/// initialized context, so views on a new one wait for it.
struct Ctx {
    ctx: RequestContext,
    ready: bool,
    waiting: Vec<ViewId>,
}

#[derive(Clone)]
enum Queued {
    Load(String),
    Eval(String),
    Focus,
    Zoom(f64),
    Muted(bool),
    Devtools(String, Value, u64, bool),
}

thread_local! {
    static WINDOWS: RefCell<HashMap<WinId, WinRec>> = RefCell::new(HashMap::new());
    static VIEWS: RefCell<HashMap<ViewId, ViewRec>> = RefCell::new(HashMap::new());
    static CONTEXTS: RefCell<HashMap<String, Ctx>> = RefCell::new(HashMap::new());
    /// Contexts whose initialization was reported before they were recorded.
    static READY_EARLY: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    static NEXT_WIN: Cell<u32> = const { Cell::new(1) };
    static NEXT_VIEW: Cell<u64> = const { Cell::new(1) };
    static NEXT_MSG: Cell<i32> = const { Cell::new(1) };
    /// Browsers alive (created, not yet closed), and whether the shell has
    /// asked to quit once they are all gone.
    static LIVE: Cell<usize> = const { Cell::new(0) };
    static QUIT_PENDING: Cell<bool> = const { Cell::new(false) };
    /// Browsers of destroyed views still closing, and the window they were in.
    static CLOSING_IN: RefCell<HashMap<ViewId, WinId>> = RefCell::new(HashMap::new());
    /// When each view last took the keyboard focus (a sequence number).
    static FOCUSED: RefCell<HashMap<ViewId, u64>> = RefCell::new(HashMap::new());
    static FOCUS_SEQ: Cell<u64> = const { Cell::new(0) };
    /// The app icon last given to a window (page popups wear it too).
    static ICON: RefCell<Option<Vec<u8>>> = const { RefCell::new(None) };
    /// DevTools-protocol message id â†’ (view, the shell's request id, is eval).
    static PENDING: RefCell<HashMap<(ViewId, i32), (u64, bool)>> = RefCell::new(HashMap::new());
}

/// Stop the message loop once every browser has closed (CEF must not shut
/// down under a closing browser).
pub(crate) fn quit_when_closed() {
    crate::webpopup::close_all();
    if LIVE.with(|l| l.get()) == 0 {
        cef::quit_message_loop();
    } else {
        QUIT_PENDING.with(|q| q.set(true));
        // A browser that never reports closing must not keep the browser alive.
        crate::cef_app::post_fn_delayed(Box::new(cef::quit_message_loop), 3000);
    }
}

pub(crate) fn forget_all() {
    VIEWS.with(|v| v.borrow_mut().clear());
    WINDOWS.with(|w| w.borrow_mut().clear());
    CONTEXTS.with(|c| c.borrow_mut().clear());
}

pub(crate) fn next_view_id() -> ViewId {
    ViewId(NEXT_VIEW.with(|n| n.replace(n.get() + 1)))
}

pub(crate) fn next_win_id() -> WinId {
    WinId(NEXT_WIN.with(|n| n.replace(n.get() + 1)))
}

fn cef_rect(r: Rect) -> cef::Rect {
    cef::Rect { x: r.x.round() as i32, y: r.y.round() as i32, width: r.w.round().max(0.0) as i32, height: r.h.round().max(0.0) as i32 }
}

fn s(v: &str) -> CefString {
    CefString::from(v)
}

/// The window a view is in.
pub(crate) fn window_of(id: ViewId) -> Option<WinId> {
    VIEWS.with(|v| v.borrow().get(&id).map(|r| r.win))
}

pub(crate) fn browser_of(id: ViewId) -> Option<Browser> {
    VIEWS.with(|v| v.borrow().get(&id).and_then(|r| r.browser.clone()))
}
