//! Windows and views: the registry, the per-view CEF handlers, and the
//! commands the shell gives them.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
};

use cef::*;
use serde_json::{json, Value};

use crate::{Event, Key, OpenAs, Placement, Rect, ViewId, ViewOpts, WinId};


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
    /// DevTools-protocol message id → (view, the shell's request id, is eval).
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

// ── Windows ──────────────────────────────────────────────────────────────────

wrap_window_delegate! {
    struct Frame {
        id: WinId,
        size: (i32, i32),
        // Where the window first appears (screen layout pixels), and how.
        at: Option<cef::Rect>,
        show: ShowAs,
    }

    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: self.size.0, height: self.size.1 }
        }

        fn minimum_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: 800, height: 600 }
        }
    }

    impl PanelDelegate {}

    impl WindowDelegate {
        fn initial_bounds(&self, _window: Option<&mut Window>) -> cef::Rect {
            self.at.clone().unwrap_or_default()
        }

        fn initial_show_state(&self, _window: Option<&mut Window>) -> ShowState {
            match self.show {
                ShowAs::Normal => ShowState::NORMAL,
                ShowAs::Maximized => ShowState::MAXIMIZED,
                ShowAs::Fullscreen => ShowState::FULLSCREEN,
            }
        }

        fn on_window_created(&self, window: Option<&mut Window>) {
            let Some(window) = window else { return };
            // The page layer: an empty panel overlay, made first so every
            // later overlay is above it.
            let mut pd = PageLayer::new(self.id);
            let page = panel_create(Some(&mut pd)).and_then(|panel| {
                window.add_overlay_view(Some(&mut View::from(&panel)), DockingMode::CUSTOM, 1).map(|c| (panel, c))
            });
            WINDOWS.with(|w| w.borrow_mut().insert(self.id, WinRec { window: window.clone(), page, page_rect: Rect::default() }));
            window.show();
            #[cfg(windows)]
            crate::caption::watch(handle_bits(window.window_handle()), self.id);
        }

        fn on_window_bounds_changed(&self, window: Option<&mut Window>, _new_bounds: Option<&cef::Rect>) {
            if let Some(w) = window {
                let r = w.client_area_bounds_in_screen();
                crate::emit(Event::WindowResized(self.id, r.width as f64, r.height as f64));
            }
            place_overlays(self.id);
        }

        fn on_window_activation_changed(&self, _window: Option<&mut Window>, active: i32) {
            if active != 0 {
                crate::emit(Event::WindowFocus(self.id, true));
            } else {
                focus_left(self.id);
            }
        }

        fn is_frameless(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn can_resize(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn can_maximize(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn can_minimize(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn window_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }

        /// The shell decides to close (it calls close_window), so the window
        /// always lets it; its browsers close with it.
        fn can_close(&self, _window: Option<&mut Window>) -> i32 {
            let ids: Vec<ViewId> = VIEWS.with(|v| v.borrow().iter().filter(|(_, r)| r.win == self.id).map(|(id, _)| *id).collect());
            for id in ids {
                destroy_view(id);
            }
            1
        }

        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            WINDOWS.with(|w| w.borrow_mut().remove(&self.id));
            #[cfg(windows)]
            crate::caption::forget(self.id);
            crate::emit(Event::WindowCloseRequested(self.id));
        }
    }
}

// A CEF panel lays its children out to fill it, after any bounds they were
// given; these put them back once each layout is done.

wrap_panel_delegate! {
    struct PageLayer {
        win: WinId,
    }

    impl ViewDelegate {
        fn on_layout_changed(&self, _view: Option<&mut View>, _new_bounds: Option<&cef::Rect>) {
            place_page_children(self.win);
        }
    }

    impl PanelDelegate {}
}

wrap_panel_delegate! {
    struct Holder {}

    impl ViewDelegate {}

    impl PanelDelegate {}
}

/// How a window first shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ShowAs {
    #[default]
    Normal,
    Maximized,
    Fullscreen,
}

/// A frameless window of `w`×`h` layout pixels, centred on the primary display.
pub fn create_window(w: f64, h: f64, title: &str) -> WinId {
    create_window_at(w, h, title, None, ShowAs::Normal)
}

/// A frameless window at `at` (its screen rectangle in layout pixels; `None`
/// centres a `w`×`h` one), first shown as `show`.
pub fn create_window_at(w: f64, h: f64, title: &str, at: Option<Rect>, show: ShowAs) -> WinId {
    let id = WinId(NEXT_WIN.with(|n| n.replace(n.get() + 1)));
    let mut d = Frame::new(id, (w as i32, h as i32), at.map(cef_rect), show);
    if let Some(win) = window_create_top_level(Some(&mut d)) {
        win.set_title(Some(&s(title)));
    }
    id
}

pub fn window_size(win: WinId) -> (f64, f64) {
    WINDOWS.with(|w| {
        w.borrow().get(&win).map(|r| {
            let b = r.window.client_area_bounds_in_screen();
            (b.width as f64, b.height as f64)
        })
    })
    .unwrap_or((0.0, 0.0))
}

/// The native window handle (HWND / NSView* / X11 window id), for OS work
/// the engine does not cover (screenshots in the smoke run).
pub fn native_handle(win: WinId) -> Option<usize> {
    WINDOWS.with(|w| w.borrow().get(&win).map(|r| handle_bits(r.window.window_handle())))
}

#[cfg(target_os = "windows")]
pub(crate) fn handle_bits(h: sys::cef_window_handle_t) -> usize {
    h.0 as usize
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn handle_bits(h: sys::cef_window_handle_t) -> usize {
    h as usize
}

/// Close a window: hidden now, closed once the browsers of the views it
/// held have closed (or after a few seconds). Closed at once, it took a
/// page still in it down with its browser alive, which failed a check in
/// the engine (the crash at quit, about every other run).
pub fn close_window(win: WinId) {
    let Some(w) = WINDOWS.with(|w| w.borrow().get(&win).map(|r| r.window.clone())) else { return };
    w.hide();
    // Its views go first, their browsers closed in order (the shell drops
    // a window before its tabs and panels, and may hold some elsewhere; it
    // finds them gone when it drops them).
    let left: Vec<ViewId> = VIEWS.with(|v| v.borrow().iter().filter(|(_, r)| r.win == win).map(|(k, _)| *k).collect());
    for id in left {
        destroy_view(id);
    }
    close_when_empty(w, win, std::time::Instant::now() + std::time::Duration::from_secs(3));
}

fn close_when_empty(w: Window, win: WinId, until: std::time::Instant) {
    let busy = CLOSING_IN.with(|c| c.borrow().values().any(|x| *x == win));
    if busy && std::time::Instant::now() < until {
        crate::cef_app::post_fn_delayed_local(Box::new(move || close_when_empty(w, win, until)), 20);
        return;
    }
    if busy {
        log::warn!("engine: window {} closes with browsers still closing", win.0);
    }
    w.close();
}

pub fn minimize(win: WinId) {
    WINDOWS.with(|w| {
        if let Some(r) = w.borrow().get(&win) {
            r.window.minimize();
        }
    });
}

/// Maximize, or restore a maximized window. Returns whether it is maximized now.
pub fn maximize_toggle(win: WinId) -> bool {
    WINDOWS.with(|w| {
        let w = w.borrow();
        let Some(r) = w.get(&win) else { return false };
        if r.window.is_maximized() != 0 {
            r.window.restore();
            false
        } else {
            r.window.maximize();
            true
        }
    })
}

pub(crate) fn cef_window(win: WinId) -> Option<Window> {
    WINDOWS.with(|w| w.borrow().get(&win).map(|r| r.window.clone()))
}

fn with_window<T>(win: WinId, f: impl FnOnce(&Window) -> T) -> Option<T> {
    WINDOWS.with(|w| w.borrow().get(&win).map(|r| f(&r.window)))
}

pub fn is_maximized(win: WinId) -> bool {
    with_window(win, |w| w.is_maximized() != 0).unwrap_or(false)
}

pub fn is_fullscreen(win: WinId) -> bool {
    with_window(win, |w| w.is_fullscreen() != 0).unwrap_or(false)
}

pub fn is_minimized(win: WinId) -> bool {
    with_window(win, |w| w.is_minimized() != 0).unwrap_or(false)
}

/// The whole window's rectangle on screen (layout pixels).
pub fn window_bounds(win: WinId) -> Option<Rect> {
    with_window(win, |w| {
        let b = w.bounds();
        Rect { x: b.x as f64, y: b.y as f64, w: b.width as f64, h: b.height as f64 }
    })
}

/// Device pixels per layout pixel on the window's display.
pub fn scale_factor(win: WinId) -> f64 {
    with_window(win, |w| w.display().map(|d| d.device_scale_factor() as f64)).flatten().unwrap_or(1.0)
}

/// The client area's top-left corner on screen (layout pixels).
pub fn window_origin(win: WinId) -> (f64, f64) {
    with_window(win, |w| {
        let b = w.client_area_bounds_in_screen();
        (b.x as f64, b.y as f64)
    })
    .unwrap_or((0.0, 0.0))
}

/// The window's (and taskbar's) icon, from PNG bytes.
pub fn set_icon_png(win: WinId, png: &[u8]) {
    ICON.with(|i| *i.borrow_mut() = Some(png.to_vec()));
    let Some(mut img) = image_create() else { return };
    if img.add_png(1.0, Some(png)) == 0 {
        return;
    }
    with_window(win, |w| {
        w.set_window_icon(Some(&mut img.clone()));
        w.set_window_app_icon(Some(&mut img));
    });
}

pub fn set_title(win: WinId, title: &str) {
    with_window(win, |w| w.set_title(Some(&s(title))));
}

/// The name screen readers give view `id`'s own window: an overlay's popup
/// window (its title), a page's native child window (its window text). A
/// chrome view has no window of its own (its browser window's title says).
pub fn set_view_title(id: ViewId, title: &str) {
    let changed = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let Some(r) = v.get_mut(&id) else { return false };
        let changed = r.title != title;
        r.title = title.to_string();
        changed
    });
    if changed {
        name_window(id);
    }
}

/// Give view `id`'s window its name, once the window exists.
fn name_window(id: ViewId) {
    let Some((title, popup, _child)) = VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.title.clone(), r.popup.clone(), r.child))) else { return };
    if title.is_empty() {
        return;
    }
    // A popup is a menu-type widget, whose title Chromium does not hand to
    // its native window: the window text is set as well (what UIA reads).
    #[cfg(windows)]
    let popup_hwnd = popup.as_ref().map(|p| handle_bits(p.window_handle())).filter(|h| *h != 0);
    if let Some(p) = popup {
        p.set_title(Some(&s(&title)));
    }
    #[cfg(windows)]
    for h in [_child, popup_hwnd].into_iter().flatten() {
        use windows::{core::HSTRING, Win32::{Foundation::HWND, UI::WindowsAndMessaging::SetWindowTextW}};
        // SAFETY: a window handle (a dead one only fails).
        if let Err(e) = unsafe { SetWindowTextW(HWND(h as _), &HSTRING::from(title.as_str())) } {
            log::debug!("engine: naming view {}'s window: {e}", id.0);
        }
    }
}

pub fn window_title(win: WinId) -> String {
    with_window(win, |w| CefString::from(&w.title()).to_string()).unwrap_or_default()
}

/// Give `window` the app icon (a window the shell does not make).
pub(crate) fn apply_icon(window: &Window) {
    let Some(png) = ICON.with(|i| i.borrow().clone()) else { return };
    let Some(mut img) = image_create() else { return };
    if img.add_png(1.0, Some(&png)) != 0 {
        window.set_window_icon(Some(&mut img.clone()));
        window.set_window_app_icon(Some(&mut img));
    }
}

/// Bring the window to the front and give it focus.
pub fn activate_window(win: WinId) {
    with_window(win, |w| {
        if w.is_minimized() != 0 {
            w.restore();
        }
        w.show();

        w.activate();
    });
}

/// Lift the window over other windows without taking focus (a tab drag
/// shows the window it is over).
pub fn raise_window(win: WinId) {
    with_window(win, |w| w.bring_to_top());
}

/// Move and size the window: `r` is its screen rectangle, in layout pixels.
pub fn set_window_bounds(win: WinId, r: Rect) {
    with_window(win, |w| w.set_bounds(Some(&cef_rect(r))));
}

pub fn set_fullscreen(win: WinId, on: bool) {
    WINDOWS.with(|w| {
        if let Some(r) = w.borrow().get(&win) {
            r.window.set_fullscreen(on as i32);
        }
    });
}

// ── Views ────────────────────────────────────────────────────────────────────

wrap_browser_view_delegate! {
    pub(crate) struct Alloy {}

    impl ViewDelegate {}

    impl BrowserViewDelegate {
        fn browser_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }

        /// A page popup is Alloy style too (a popup must match its opener).
        /// DevTools keeps CEF's own window.
        fn delegate_for_popup_browser_view(&self, _browser_view: Option<&mut BrowserView>, _settings: Option<&BrowserSettings>, _client: Option<&mut Client>, is_devtools: i32) -> Option<BrowserViewDelegate> {
            (is_devtools == 0).then(Alloy::new)
        }

        fn on_popup_browser_view_created(&self, browser_view: Option<&mut BrowserView>, popup_browser_view: Option<&mut BrowserView>, is_devtools: i32) -> i32 {
            match popup_browser_view {
                Some(v) if is_devtools == 0 => crate::webpopup::created(browser_view, v) as i32,
                _ => 0,
            }
        }
    }
}

wrap_request_context_handler! {
    struct CtxReady {
        key: String,
    }

    impl RequestContextHandler {
        fn on_request_context_initialized(&self, ctx: Option<&mut RequestContext>) {
            if let Some(c) = ctx {
                crate::spell::apply(c);
                if !self.key.starts_with('\u{0}') {
                    crate::page::apply_site_permissions(c);
                }
            }
            let waiting = CONTEXTS.with(|c| {
                let mut c = c.borrow_mut();
                match c.get_mut(&self.key) {
                    Some(x) => {
                        x.ready = true;
                        Some(std::mem::take(&mut x.waiting))
                    }
                    None => None,
                }
            });
            match waiting {
                Some(ids) => {
                    for id in ids {
                        build(id);
                    }
                }
                None => READY_EARLY.with(|r| r.borrow_mut().push(self.key.clone())),
            }
        }
    }
}

/// The context for a profile: (its key, the context, whether it is ready).
/// `None` = the global context, ready once the engine is.
/// Named profile `name`'s context, made (on disk) if no view has used it yet.
pub(crate) fn profile_context(name: &str) -> Option<RequestContext> {
    context_for(Some(name), false).map(|(_, c, _)| c)
}

fn context_for(profile: Option<&str>, private: bool) -> Option<(String, RequestContext, bool)> {
    // Private views get an in-memory context (an empty cache path): one per
    // private session name, or one shared by the rest. It goes when the
    // browser quits, or when its session is forgotten.
    let key = match (private, profile) {
        (true, Some(p)) => private_key(p),
        (true, None) => "\u{0}private".to_string(),
        (false, p) => p?.to_string(),
    };
    if let Some(c) = CONTEXTS.with(|c| c.borrow().get(&key).map(|x| (x.ctx.clone(), x.ready))) {
        return Some((key, c.0, c.1));
    }
    let settings = if private {
        RequestContextSettings::default()
    } else {
        RequestContextSettings { cache_path: s(&profile_dir(&key).to_string_lossy()), persist_session_cookies: 1, ..Default::default() }
    };
    let mut handler = CtxReady::new(key.clone());
    let ctx = request_context_create_context(Some(&settings), Some(&mut handler))?;
    crate::scheme::register_on(Some(ctx.clone()));
    let early = READY_EARLY.with(|r| {
        let mut r = r.borrow_mut();
        let hit = r.contains(&key);
        r.retain(|k| *k != key);
        hit
    });
    CONTEXTS.with(|m| m.borrow_mut().insert(key.clone(), Ctx { ctx: ctx.clone(), ready: early, waiting: Vec::new() }));
    Some((key, ctx, early))
}

/// The folder named profile `name` keeps its data in.
pub fn profile_dir(name: &str) -> std::path::PathBuf {
    let safe: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    crate::cef_app::shared().data_dir.join("engine").join(safe)
}

/// Named profile `name` is going away: drop the shell's hold on its context
/// so nothing new opens on it, and the engine can let go of its files once
/// its last view closes. Returns its folder, for the caller to delete.
pub fn forget_profile(name: &str) -> std::path::PathBuf {
    if CONTEXTS.with(|c| c.borrow_mut().remove(name)).is_some() {
        log::debug!("engine: profile {name} forgotten");
    }
    profile_dir(name)
}

fn private_key(name: &str) -> String {
    format!("\u{0}private:{name}")
}

/// A private session is over (its tab closed): drop its context and wipe
/// its cookies now. Views still on it keep it until they close; nothing new
/// can reach it.
pub fn forget_private(name: &str) {
    let Some(c) = CONTEXTS.with(|c| c.borrow_mut().remove(&private_key(name))) else { return };
    if c.ready {
        match c.ctx.cookie_manager(None) {
            Some(m) => {
                m.delete_cookies(None, None, None);
            }
            None => log::warn!("engine: no cookie manager to wipe private session {name}"),
        }
    }
    log::debug!("engine: private session {name} forgotten");
}

/// How many named private sessions are alive.
pub fn private_sessions() -> usize {
    CONTEXTS.with(|c| c.borrow().keys().filter(|k| k.starts_with("\u{0}private:")).count())
}

/// The scripts a view's pages run, main frame and every frame (the
/// opener's, for a page popup).
pub(crate) fn script_of(id: ViewId) -> Option<(String, String)> {
    VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.script.clone(), r.frame_script.clone()))).or_else(|| crate::webpopup::script_of(id))
}

/// What a browser's renderer is given at creation: its scripts and, for an
/// internal page, its trust key.
fn put_scripts(d: &mut DictionaryValue, script: &str, frame_script: &str) {
    d.set_string(Some(&s("ns_script")), Some(&s(script)));
    d.set_string(Some(&s("ns_frame_script")), Some(&s(frame_script)));
}

/// Make a view in window `win`. On a profile not ready yet it is made once
/// the profile is; commands given meanwhile wait for it.
pub fn create_view(win: WinId, o: ViewOpts) -> Option<ViewId> {
    let id = ViewId(NEXT_VIEW.with(|n| n.replace(n.get() + 1)));
    let script = format!("{}\n;\n{}", crate::cef_app::shared().bridge, o.preload);
    let ctx = context_for(o.profile.as_deref(), o.private);
    if o.profile.is_some() && ctx.is_none() {
        log::error!("engine: no request context for profile {:?}", o.profile);
    }
    let spec = Spec { url: o.url.clone(), background: o.background, script: script.clone(), frame_script: o.frame_script.clone(), ctx: ctx.as_ref().map(|c| c.1.clone()) };
    VIEWS.with(|v| {
        v.borrow_mut().insert(
            id,
            ViewRec {
                win,
                view: None,
                spec: Some(spec),
                placement: o.placement,
                popup: None,
                activatable: o.activatable,
                holder: None,
                clip: None,
                browser: None,
                bounds: Rect::default(),
                visible: o.visible,
                radius: 0.0,
                child: None,
                region: None,
                script,
                frame_script: o.frame_script,
                title: String::new(),
                _devtools: None,
                queued: Vec::new(),
            },
        )
    });
    match ctx {
        Some((key, _, false)) => {
            CONTEXTS.with(|c| {
                if let Some(x) = c.borrow_mut().get_mut(&key) {
                    x.waiting.push(id);
                }
            });
            Some(id)
        }
        _ => {
            if build(id) {
                Some(id)
            } else {
                VIEWS.with(|v| v.borrow_mut().remove(&id));
                None
            }
        }
    }
}

/// Make view `id`'s browser view and place it in its window.
fn build(id: ViewId) -> bool {
    let Some((win, placement, spec)) = VIEWS.with(|v| v.borrow_mut().get_mut(&id).and_then(|r| r.spec.take().map(|s| (r.win, r.placement, s)))) else {
        return false;
    };
    let mut client = Handlers::new(id, win);
    let settings = BrowserSettings { background_color: spec.background, ..Default::default() };
    let mut extra = dictionary_value_create();
    if let Some(d) = extra.as_mut() {
        put_scripts(d, &spec.script, &spec.frame_script);
        if crate::is_internal(&spec.url) {
            let key = crate::scheme::new_trust_key();
            d.set_string(Some(&s("ns_trust")), Some(&s(&key)));
            crate::scheme::trust_keys().lock().unwrap_or_else(|e| e.into_inner()).insert(id, key);
        }
    }
    let mut ctx = spec.ctx;
    #[cfg(windows)]
    if placement == Placement::Page {
        let Some(parent) = native_handle(win) else { return false };
        if crate::osr::enabled() {
            // Off-screen: the host window exists at once (the browser later).
            let Some(child) = crate::osr::create(id, parent, &mut client, &spec.url, &settings, extra.as_mut(), ctx.as_mut()) else { return false };
            VIEWS.with(|v| {
                if let Some(r) = v.borrow_mut().get_mut(&id) {
                    r.child = Some(child);
                }
            });
            place_native(id);
            return true;
        }
        if !crate::native::create(parent, &mut client, &spec.url, &settings, extra.as_mut(), ctx.as_mut()) {
            log::error!("engine: the page browser was not made");
            return false;
        }
        return true;
    }
    let mut delegate = Alloy::new();
    let Some(view) = browser_view_create(Some(&mut client), Some(&s(&spec.url)), Some(&settings), extra.as_mut(), ctx.as_mut(), Some(&mut delegate)) else {
        log::error!("engine: the browser view was not made");
        return false;
    };
    // Record it first: the browser is created as soon as the view joins a
    // window, and its creation callback looks for the record.
    let (bounds, visible) = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let r = v.get_mut(&id).expect("view record");
        r.view = Some(view.clone());
        (r.bounds, r.visible)
    });
    let mut as_view = View::from(&view);
    // No registry borrow is held while CEF runs callbacks.
    let Some((window, panel)) = WINDOWS.with(|w| w.borrow().get(&win).map(|r| (r.window.clone(), r.page.as_ref().map(|(p, _)| p.clone())))) else {
        return false;
    };
    match placement {
        Placement::Chrome => window.add_child_view(Some(&mut as_view)),
        Placement::Page => {
            if let Some(p) = panel {
                p.add_child_view(Some(&mut as_view));
            }
        }
        Placement::Overlay => {
            // An overlay is a popup window of its own (crate::popup): a real
            // native window, so the OS rounds it and gives it a shadow, and it
            // may reach past the browser window's edge. Windowed browsers draw
            // opaque, so it shows only its card: the browser keeps its full
            // size inside a panel cut to the card (set_clip).
            let mut hd = Holder::new();
            let Some(holder) = panel_create(Some(&mut hd)) else {
                log::error!("engine: no holder panel for an overlay");
                return false;
            };
            holder.add_child_view(Some(&mut as_view));
            VIEWS.with(|v| {
                if let Some(r) = v.borrow_mut().get_mut(&id) {
                    r.holder = Some(holder.clone());
                }
            });
            let activatable = VIEWS.with(|v| v.borrow().get(&id).map(|r| r.activatable).unwrap_or(true));
            let popup = crate::popup::create(window.clone(), holder, activatable);
            if popup.is_none() {
                log::error!("engine: the overlay's popup window was not made");
            }
            VIEWS.with(|v| {
                if let Some(r) = v.borrow_mut().get_mut(&id) {
                    r.popup = popup;
                }
            });
            name_window(id);
        }
    }
    set_bounds(id, bounds);
    set_visible(id, visible);
    true
}

pub fn destroy_view(id: ViewId) {
    let Some(rec) = VIEWS.with(|v| v.borrow_mut().remove(&id)) else { return };
    if rec.browser.is_some() {
        CLOSING_IN.with(|c| c.borrow_mut().insert(id, rec.win));
    }
    log::debug!("engine: destroy view {}", id.0);
    crate::page::forget_view(id);
    // A dialog still open would hold the browser mid-close.
    crate::page::drop_dialogs(id);
    crate::page::drop_auths(id);
    crate::watchdog::reset(id);
    FOCUSED.with(|f| f.borrow_mut().remove(&id));
    // A browser in a Views layout closes by leaving it: once the view is out
    // of the window and nothing holds it, CEF destroys the browser (no
    // DoClose). CloseBrowser would instead close whatever widget holds it —
    // for a tab, the shared page layer with every other tab in it.
    match rec.placement {
        Placement::Overlay => {
            if let Some(p) = &rec.popup {
                // Hidden first: a window closes only once its browsers have,
                // and this one's browser goes by leaving the window (below),
                // so the empty window must not stay on screen meanwhile.
                p.hide();
                if let Some(h) = &rec.holder {
                    p.remove_child_view(Some(&mut View::from(h)));
                }
                crate::popup::forget(p);
                p.close();
            }
        }
        Placement::Page => {
            #[cfg(windows)]
            match (rec.child, &rec.browser) {
                (Some(h), Some(b)) if is_windowless(b) => crate::osr::close(b, h),
                (Some(h), Some(b)) => crate::native::close(b, h),
                // An off-screen page whose browser is still coming: hidden
                // now, gone with the browser when it arrives.
                (Some(_), None) => crate::osr::abandon(id),
                _ => {}
            }
            let panel = WINDOWS.with(|w| w.borrow().get(&rec.win).and_then(|r| r.page.as_ref().map(|(p, _)| p.clone())));
            if let (Some(p), Some(v)) = (panel, &rec.view) {
                p.remove_child_view(Some(&mut View::from(v)));
            }
            relayout_page(rec.win);
        }
        Placement::Chrome => {
            let w = WINDOWS.with(|w| w.borrow().get(&rec.win).map(|r| r.window.clone()));
            if let (Some(w), Some(v)) = (w, &rec.view) {
                w.remove_child_view(Some(&mut View::from(v)));
            }
        }
    }
    if let Some(b) = &rec.browser {
        crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).remove(&b.identifier());
    }
    crate::scheme::trust_keys().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    drop(rec);
}

/// Every page view on screen whose browser exists (what the watchdog
/// pings), except one being inspected: it may be paused in the debugger.
pub(crate) fn visible_pages() -> Vec<ViewId> {
    VIEWS.with(|v| {
        v.borrow()
            .iter()
            .filter(|(_, r)| r.placement == Placement::Page && r.visible)
            .filter(|(_, r)| r.browser.as_ref().and_then(|b| b.host()).map(|h| h.has_dev_tools() == 0).unwrap_or(false))
            // An extension's own page never answers DevTools calls: a ping
            // would read as a hang.
            .filter(|(_, r)| {
                r.browser.as_ref().and_then(|b| b.main_frame()).map(|f| !CefString::from(&f.url()).to_string().starts_with("chrome-extension:")).unwrap_or(true)
            })
            .map(|(id, _)| *id)
            .collect()
    })
}

/// Of `views`, the one that last had the keyboard focus (the surface an
/// Edit menu command is for); `None` when none of them has had it.
pub fn last_focused(views: &[ViewId]) -> Option<ViewId> {
    FOCUSED.with(|f| {
        let f = f.borrow();
        views.iter().filter_map(|v| f.get(v).map(|s| (*s, *v))).max().map(|(_, v)| v)
    })
}

/// Which of `pages` window `h` belongs to (the page's own window or one
/// inside it).
#[cfg(windows)]
pub(crate) fn page_at_hwnd(pages: &[ViewId], h: usize) -> Option<ViewId> {
    use windows::Win32::{Foundation::HWND, UI::WindowsAndMessaging::IsChild};
    pages.iter().copied().find(|v| {
        // SAFETY: IsChild only reads; either window may be gone (then false).
        VIEWS.with(|x| x.borrow().get(v).and_then(|r| r.child)).is_some_and(|top| top == h || unsafe { IsChild(HWND(top as _), HWND(h as _)) }.as_bool())
    })
}

/// Click at (`x`, `y`) of `view`'s page as the user would (input the hang
/// watch waits on). False when the view has no page.
pub fn click(view: ViewId, x: i32, y: i32) -> bool {
    let Some(h) = browser_of(view).and_then(|b| b.host()) else { return false };
    let e = MouseEvent { x, y, modifiers: 0 };
    h.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 0, 1);
    h.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 1, 1);
    crate::watchdog::input(view);
    true
}

/// The page layer covers the visible page views; each sits inside it.
fn relayout_page(win: WinId) {
    let views: Vec<(BrowserView, Rect)> = VIEWS.with(|v| {
        v.borrow().values().filter(|r| r.win == win && r.placement == Placement::Page && r.visible).filter_map(|r| r.view.clone().map(|v| (v, r.bounds))).collect()
    });
    let area = views.iter().map(|(_, b)| *b).reduce(|a, b| {
        let (x, y) = (a.x.min(b.x), a.y.min(b.y));
        Rect { x, y, w: (a.x + a.w).max(b.x + b.w) - x, h: (a.y + a.h).max(b.y + b.h) - y }
    });
    let layer = WINDOWS.with(|w| {
        let mut w = w.borrow_mut();
        let rec = w.get_mut(&win)?;
        let (_, c) = rec.page.as_ref()?;
        match area {
            Some(a) => {
                rec.page_rect = a;
                Some(c.clone())
            }
            None => {
                c.set_visible(0);
                None
            }
        }
    });
    // No registry borrow while CEF lays the layer out (it calls back).
    if let (Some(c), Some(a)) = (layer, area) {
        c.set_bounds(Some(&cef_rect(a)));
        // Showing an overlay view lifts it over its siblings: the layer is
        // shown only when it was hidden.
        if c.is_visible() == 0 {
            c.set_visible(1);
        }
        place_page_children(win);
    }
}

/// Each shown page view at its place in the page layer.
fn place_page_children(win: WinId) {
    // Layout callbacks can come while a registry is being changed; skip then
    // (the change places the views itself).
    let Some(a) = WINDOWS.with(|w| w.try_borrow().ok().and_then(|w| w.get(&win).map(|r| r.page_rect))) else { return };
    let Some(views) = VIEWS.with(|v| {
        let v = v.try_borrow().ok()?;
        let list: Vec<(BrowserView, Rect)> = v
            .values()
            .filter(|r| r.win == win && r.placement == Placement::Page && r.visible)
            .filter_map(|r| r.view.clone().map(|v| (v, r.bounds)))
            .collect();
        Some(list)
    }) else {
        return;
    };
    for (v, b) in &views {
        set_if_moved(&View::from(v), cef_rect(Rect { x: b.x - a.x, y: b.y - a.y, ..*b }));
    }
}

fn set_if_moved(view: &View, want: cef::Rect) {
    let now = view.bounds();
    if (now.x, now.y, now.width, now.height) != (want.x, want.y, want.width, want.height) {
        view.set_bounds(Some(&want));
    }
}

/// Move a page view, browser and all, into another window's page layer.
/// The browser lives on (its page, scroll and history stay) because the
/// registry keeps its view referenced while it is between layers.
pub fn move_view(id: ViewId, to: WinId) -> bool {
    let Some((from, placement, view)) = VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.win, r.placement, r.view.clone()))) else { return false };
    if placement != Placement::Page || from == to {
        return false;
    }
    #[cfg(windows)]
    {
        let _ = view;
        let child = VIEWS.with(|v| v.borrow().get(&id).and_then(|r| r.child));
        let Some(parent) = native_handle(to) else { return false };
        VIEWS.with(|v| {
            if let Some(r) = v.borrow_mut().get_mut(&id) {
                r.win = to;
            }
        });
        // Not made yet: it is made in `to` (its record says so) when ready.
        if let Some(h) = child {
            let moved = if crate::osr::is_osr(id) { crate::osr::reparent(h, parent) } else { crate::native::reparent(h, parent) };
            if !moved {
                log::warn!("engine: moving a page window failed");
                return false;
            }
            place_native(id);
        }
        return true;
    }
    #[allow(unreachable_code)]
    let layer = |w: WinId| WINDOWS.with(|x| x.borrow().get(&w).and_then(|r| r.page.as_ref().map(|(p, _)| p.clone())));
    let (Some(src), Some(dst)) = (layer(from), layer(to)) else { return false };
    VIEWS.with(|v| {
        if let Some(r) = v.borrow_mut().get_mut(&id) {
            r.win = to;
        }
    });
    // A view still waiting for its profile is made in `to` when it is ready.
    if let Some(view) = view {
        let mut as_view = View::from(&view);
        src.remove_child_view(Some(&mut as_view));
        dst.add_child_view(Some(&mut as_view));
    }
    relayout_page(from);
    relayout_page(to);
    true
}

/// Where a view was last placed (window layout pixels).
pub fn view_bounds(id: ViewId) -> Option<Rect> {
    VIEWS.with(|v| v.borrow().get(&id).map(|r| r.bounds))
}

/// Place a view (window layout pixels). The chrome always fills its window.
pub fn set_bounds(id: ViewId, b: Rect) {
    let Some((win, placement)) = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let r = v.get_mut(&id)?;
        r.bounds = b;
        Some((r.win, r.placement))
    }) else {
        return;
    };
    match placement {
        Placement::Overlay => place_overlay(id),
        Placement::Page => {
            place_native(id);
            relayout_page(win);
        }
        Placement::Chrome => {}
    }
}

/// Round a page view's corners (layout pixels; 0 = square). On Windows the
/// page's window is clipped to the shape (crate::native).
pub fn set_corner_radius(id: ViewId, radius: f64) {
    let changed = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let Some(r) = v.get_mut(&id) else { return false };
        let changed = (r.radius - radius).abs() > f64::EPSILON;
        r.radius = radius;
        changed
    });
    if changed {
        place_native(id);
    }
}

/// The chrome of the browser window whose native window is `root` takes
/// the keyboard back from a page (see crate::native::pressed).
#[cfg(windows)]
pub(crate) fn focus_chrome(root: usize) {
    let Some(win) = WINDOWS.with(|w| w.borrow().iter().find(|(_, r)| handle_bits(r.window.window_handle()) == root).map(|(k, _)| *k)) else { return };
    // The pages are told they lost it (a native page's widget keeps taking
    // keys while it believes it has the focus).
    let pages: Vec<Browser> = VIEWS.with(|v| v.borrow().values().filter(|r| r.win == win && r.placement == Placement::Page && r.child.is_some()).filter_map(|r| r.browser.clone()).collect());
    for b in pages {
        if let Some(h) = b.host() {
            h.set_focus(0);
        }
    }
    crate::native::focus_window(root);
}

/// Whether page view `id` is clipped to rounded corners on screen (tests).
pub fn page_is_rounded(id: ViewId) -> bool {
    #[cfg(windows)]
    {
        let rounded = if crate::osr::is_osr(id) { crate::osr::is_rounded } else { crate::native::is_rounded };
        VIEWS.with(|v| v.borrow().get(&id).and_then(|r| r.child)).map(rounded).unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        let _ = id;
        false
    }
}

/// A native page window at its bounds, shape and visibility (no-op for any
/// other view, or before its window exists).
fn place_native(id: ViewId) {
    #[cfg(windows)]
    {
        let Some((win, b, radius, visible, Some(child), mut region)) =
            VIEWS.with(|v| v.borrow().get(&id).filter(|r| r.placement == Placement::Page).map(|r| (r.win, r.bounds, r.radius, r.visible, r.child, r.region)))
        else {
            return;
        };
        let Some(parent) = native_handle(win) else { return };
        if crate::osr::is_osr(id) {
            crate::osr::apply(child, parent, b, radius, visible);
            return;
        }
        crate::native::apply(child, parent, b, radius, visible, &mut region);
        VIEWS.with(|v| {
            if let Some(r) = v.borrow_mut().get_mut(&id) {
                r.region = region;
            }
        });
    }
    // macOS: the page's own NSView gets its layer rounded (corners.rs;
    // untested). Linux pages have no window of their own to shape.
    #[cfg(target_os = "macos")]
    {
        let Some(radius) = VIEWS.with(|v| v.borrow().get(&id).filter(|r| r.placement == Placement::Page).map(|r| r.radius)) else { return };
        if let Some(h) = browser_of(id).and_then(|b| b.host()).map(|h| handle_bits(h.window_handle())) {
            crate::corners::mac::round_view(h, radius);
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = id;
}

/// Show only `clip` of an overlay view (its own pixels; None = all of it).
/// The page inside keeps the view's full size, so its layout does not move;
/// presses outside the clip reach whatever is beneath.
pub fn set_clip(id: ViewId, clip: Option<Rect>) {
    let found = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let Some(r) = v.get_mut(&id) else { return false };
        r.clip = clip;
        true
    });
    if found {
        place_overlay(id);
    }
}

/// The shown part of a view of size `b`, cut to `clip` (at least 1×1, so the
/// page is never hidden from the compositor while it is measured).
pub fn clip_rect(b: Rect, clip: Option<Rect>) -> Rect {
    let Some(c) = clip else { return Rect { x: 0.0, y: 0.0, w: b.w, h: b.h } };
    let x = c.x.max(0.0).min((b.w - 1.0).max(0.0)).round();
    let y = c.y.max(0.0).min((b.h - 1.0).max(0.0)).round();
    let w = (c.x + c.w).min(b.w).round() - x;
    let h = (c.y + c.h).min(b.h).round() - y;
    Rect { x, y, w: w.max(1.0), h: h.max(1.0) }
}

fn place_overlay(id: ViewId) {
    let Some((win, b, clip, Some(popup))) = VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.win, r.bounds, r.clip, r.popup.clone()))) else {
        return;
    };
    let shown = clip_rect(b, clip);
    let (ox, oy) = window_origin(win);
    popup.set_bounds(Some(&cef_rect(Rect { x: ox + b.x + shown.x, y: oy + b.y + shown.y, ..shown })));
    place_in_holder(id);
}

/// The browser window moved or resized: its popups follow.
fn place_overlays(win: WinId) {
    let ids: Vec<ViewId> = VIEWS.with(|v| v.borrow().iter().filter(|(_, r)| r.win == win && r.placement == Placement::Overlay).map(|(id, _)| *id).collect());
    for id in ids {
        place_overlay(id);
    }
}

/// Whether `win` or one of its popups has the keyboard.
fn window_or_popup_active(win: WinId) -> bool {
    let main = with_window(win, |w| w.is_active() != 0).unwrap_or(false);
    main || VIEWS.with(|v| v.borrow().values().any(|r| r.win == win && r.popup.as_ref().is_some_and(|p| p.is_active() != 0)))
}

/// Focus moved off `win` or one of its popups. Only a move out of the
/// window and all its popups is the window losing focus (a panel taking the
/// keyboard is not); the check waits a moment for the new owner to settle.
pub(crate) fn focus_left(win: WinId) {
    crate::cef_app::post_fn_delayed(
        Box::new(move || {
            if !window_or_popup_active(win) {
                crate::emit(Event::WindowFocus(win, false));
            }
        }),
        30,
    );
}

/// The browser window a popup belongs to.
pub(crate) fn owner_of_popup(popup: &Window) -> Option<WinId> {
    let id = popup.id();
    VIEWS.with(|v| v.borrow().values().find(|r| r.popup.as_ref().is_some_and(|p| p.id() == id)).map(|r| r.win))
}

/// The browser at its full size inside its holder, offset so the clip shows.
/// A panel lays its children out on its own schedule (it fills them by
/// default), so the offset is a layout: a box whose negative insets give the
/// one child the view's full size, shifted by the clip's corner.
fn place_in_holder(id: ViewId) {
    let Some((b, clip, Some(holder), Some(view))) = VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.bounds, r.clip, r.holder.clone(), r.view.clone()))) else {
        return;
    };
    let shown = cef_rect(clip_rect(b, clip));
    let full = cef_rect(b);
    let settings = BoxLayoutSettings {
        horizontal: 0,
        inside_border_insets: Insets {
            top: -shown.y,
            left: -shown.x,
            bottom: -(full.height - shown.y - shown.height),
            right: -(full.width - shown.x - shown.width),
        },
        main_axis_alignment: AxisAlignment::START,
        cross_axis_alignment: AxisAlignment::STRETCH,
        ..Default::default()
    };
    if let Some(layout) = holder.set_to_box_layout(Some(&settings)) {
        layout.set_flex_for_view(Some(&mut View::from(&view)), 1);
    }
    holder.layout();
}

pub fn set_visible(id: ViewId, on: bool) {
    let Some((win, placement, popup, view)) = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let r = v.get_mut(&id)?;
        r.visible = on;
        Some((r.win, r.placement, r.popup.clone(), r.view.clone()))
    }) else {
        return;
    };
    match placement {
        Placement::Overlay => {
            if let Some(p) = popup {
                if on {
                    place_overlay(id);
                    if p.is_visible() != 0 {
                        p.show();
                    } else {
                        crate::popup::fade_in(&p);
                    }
                } else {
                    p.hide();
                }
            }
        }
        Placement::Page => {
            if let Some(v) = &view {
                View::from(v).set_visible(on as i32);
            }
            place_native(id);
            relayout_page(win);
        }
        Placement::Chrome => {
            if let Some(v) = &view {
                View::from(v).set_visible(on as i32);
            }
        }
    }
}

/// Bring a page view above its siblings (overlays keep creation order).
pub fn raise(id: ViewId) {
    let Some((win, placement, view)) = VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.win, r.placement, r.view.clone()))) else { return };
    if placement == Placement::Page {
        #[cfg(windows)]
        if let Some(h) = VIEWS.with(|v| v.borrow().get(&id).and_then(|r| r.child)) {
            crate::native::raise(h);
            if crate::osr::is_osr(id) {
                crate::osr::raise(h);
            }
        }
        let panel = WINDOWS.with(|w| w.borrow().get(&win).and_then(|r| r.page.as_ref().map(|(p, _)| p.clone())));
        if let (Some(p), Some(view)) = (panel, view) {
            p.reorder_child_view(Some(&mut View::from(&view)), -1);
        }
    }
}

/// Run `f` on every profile's (and the private) request context.
pub(crate) fn each_context(f: impl Fn(&RequestContext)) {
    each_context_private(|c, _| f(c));
}

/// …told whether it is a private one.
pub(crate) fn each_context_private(f: impl Fn(&RequestContext, bool)) {
    let all: Vec<(RequestContext, bool)> = CONTEXTS.with(|c| c.borrow().iter().map(|(k, x)| (x.ctx.clone(), k.starts_with('\u{0}'))).collect());
    for (c, private) in &all {
        f(c, *private);
    }
}

/// The window a view is in.
/// Whether a popup of `win` that takes the keyboard (a menu, a prompt) is
/// showing.
fn keyboard_popup_shown(win: WinId) -> bool {
    VIEWS.with(|v| v.borrow().values().any(|r| r.win == win && r.placement == Placement::Overlay && r.visible && r.activatable))
}

pub(crate) fn window_of(id: ViewId) -> Option<WinId> {
    VIEWS.with(|v| v.borrow().get(&id).map(|r| r.win))
}

pub(crate) fn browser_of(id: ViewId) -> Option<Browser> {

    VIEWS.with(|v| v.borrow().get(&id).and_then(|r| r.browser.clone()))
}

/// Run `q` now, or once the view's browser exists. False when the view is gone.
fn run_or_queue(id: ViewId, q: Queued) -> bool {
    let b = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let r = v.get_mut(&id)?;
        match &r.browser {
            Some(b) => Some(Some(b.clone())),
            None => {
                r.queued.push(q.clone());
                Some(None)
            }
        }
    });
    match b {
        None => false,
        Some(None) => true,
        Some(Some(b)) => {
            run_queued(&b, q);
            true
        }
    }
}

fn run_queued(b: &Browser, q: Queued) {
    match q {
        Queued::Load(url) => {
            if let Some(f) = b.main_frame() {
                f.load_url(Some(&s(&url)));
            }
        }
        Queued::Eval(js) => {
            if let Some(f) = b.main_frame() {
                f.execute_java_script(Some(&s(&js)), None, 0);
            }
        }
        Queued::Focus => {
            // An off-screen page takes the keyboard through its window.
            #[cfg(windows)]
            if is_windowless(b) {
                let id = crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).get(&b.identifier()).copied();
                if id.is_some_and(crate::osr::focus) {
                    return;
                }
            }
            if let Some(h) = b.host() {
                h.set_focus(1);
            }
        }
        Queued::Zoom(factor) => {
            if let Some(h) = b.host() {
                // Chromium's zoom level: 1.2^level = factor.
                h.set_zoom_level(factor.max(0.01).ln() / 1.2f64.ln());
            }
        }
        Queued::Muted(on) => {
            if let Some(h) = b.host() {
                h.set_audio_muted(on as i32);
            }
        }
        Queued::Devtools(method, params, request, is_eval) => {
            let id = crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).get(&b.identifier()).copied();
            if let (Some(id), Some(h)) = (id, b.host()) {
                send_now(&h, id, None, &method, params, request, is_eval);
            }
        }
    }
}

pub fn focus(id: ViewId) {
    if let Some(p) = VIEWS.with(|v| v.borrow().get(&id).filter(|r| r.activatable).and_then(|r| r.popup.clone())) {
        p.activate();
    }
    run_or_queue(id, Queued::Focus);
}

pub fn load_url(id: ViewId, url: &str) -> bool {
    run_or_queue(id, Queued::Load(url.to_string()))
}

/// The page a popup window shows, by its native handle (diagnostics).
pub fn popup_page(handle: usize) -> Option<String> {
    let id = VIEWS.with(|v| v.borrow().iter().find(|(_, r)| r.popup.as_ref().is_some_and(|p| handle_bits(p.window_handle()) == handle)).map(|(k, _)| *k))?;
    Some(view_url(id).unwrap_or_else(|| format!("view {} (no page)", id.0)))
}

pub fn view_url(id: ViewId) -> Option<String> {
    browser_of(id).and_then(|b| b.main_frame()).map(|f| CefString::from(&f.url()).to_string())
}

/// Run `js` in the view's page (queued until the page exists). False when
/// the view is gone.
pub fn eval(id: ViewId, js: &str) -> bool {
    run_or_queue(id, Queued::Eval(js.to_string()))
}

/// Run `js` as though the user had just acted on the page (DevTools
/// `Runtime.evaluate` with `userGesture`): what picture-in-picture, audio
/// and fullscreen require.
pub fn eval_with_gesture(id: ViewId, js: &str) -> bool {
    send_devtools(id, "Runtime.evaluate", json!({"expression": js, "userGesture": true, "awaitPromise": false}), 0, false)
}

/// Find `text` in the page; results arrive as [`Event::FindResult`].
pub fn find(id: ViewId, text: &str, forward: bool, find_next: bool) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.find(Some(&s(text)), forward as i32, 0, find_next as i32);
    }
}

pub fn stop_finding(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.stop_finding(1);
    }
}

/// Download `url` as though the page had (it comes back as Event::DownloadStart).
pub fn start_download(id: ViewId, url: &str) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.start_download(Some(&s(url)));
    }
}

pub fn reload(id: ViewId) {
    if let Some(b) = browser_of(id) {
        b.reload();
    }
}

pub fn go_back(id: ViewId) {
    if let Some(b) = browser_of(id) {
        b.go_back();
    }
}

pub fn go_forward(id: ViewId) {
    if let Some(b) = browser_of(id) {
        b.go_forward();
    }
}

pub fn stop(id: ViewId) {
    if let Some(b) = browser_of(id) {
        b.stop_load();
    }
}

/// Zoom as a factor (1.0 = 100%).
pub fn set_zoom(id: ViewId, factor: f64) {
    run_or_queue(id, Queued::Zoom(factor));
}

pub fn set_muted(id: ViewId, on: bool) {
    run_or_queue(id, Queued::Muted(on));
}

pub fn print(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.print();
    }
}

pub fn dev_tools(id: ViewId) {
    let Some(b) = browser_of(id) else { return };
    // In a window of the app's own (devtools.rs), not Chromium's frame.
    #[cfg(windows)]
    crate::devtools::show(&b);
    #[cfg(not(windows))]
    if let Some(h) = b.host() {
        h.show_dev_tools(Some(&WindowInfo::default()), None, None, None);
    }
}

pub fn close_dev_tools(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.close_dev_tools();
    }
}

/// Send a DevTools-protocol command; its result comes back as
/// [`Event::EvalResult`] with `request`.
pub fn devtools_method(id: ViewId, method: &str, params: Value, request: u64) -> bool {
    send_devtools(id, method, params, request, false)
}

/// Evaluate `js` in the page and get its (JSON) value back as
/// [`Event::EvalResult`] with `request`. Promises are awaited.
pub fn eval_with_result(id: ViewId, js: &str, request: u64) -> bool {
    send_devtools(id, "Runtime.evaluate", json!({"expression": js, "returnByValue": true, "awaitPromise": true}), request, true)
}

/// A DevTools call of the engine's own (`request` carries
/// [`crate::watchdog::PING_BIT`]); only sent once the browser exists.
pub(crate) fn devtools_internal(id: ViewId, method: &str, params: Value, request: u64) {
    if let Some(host) = browser_of(id).and_then(|b| b.host()) {
        send_now(&host, id, None, method, params, request, false);
    }
}

/// A DevTools call into a session attached through this view's own
/// (`Target.attachToTarget` with `flatten`): another target, such as an
/// extension's service worker or a page no view shows. Only once the
/// view's browser exists (a session needs an earlier call anyway).
pub fn devtools_session_method(id: ViewId, session: &str, method: &str, params: Value, request: u64) -> bool {
    match browser_of(id).and_then(|b| b.host()) {
        Some(host) => send_now(&host, id, Some(session), method, params, request, false),
        None => false,
    }
}

/// Send now, or once the view's browser exists. False when the view is gone.
fn send_devtools(id: ViewId, method: &str, params: Value, request: u64, is_eval: bool) -> bool {
    match browser_of(id).and_then(|b| b.host()) {
        Some(host) => send_now(&host, id, None, method, params, request, is_eval),
        None => run_or_queue(id, Queued::Devtools(method.to_string(), params, request, is_eval)),
    }
}

fn send_now(host: &BrowserHost, id: ViewId, session: Option<&str>, method: &str, params: Value, request: u64, is_eval: bool) -> bool {
    // One observer per view, registered on first use.
    VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        if let Some(r) = v.get_mut(&id) {
            if r._devtools.is_none() {
                let mut obs = DevtoolsResults::new(id);
                r._devtools = host.add_dev_tools_message_observer(Some(&mut obs));
            }
        }
    });
    let msg_id = NEXT_MSG.with(|n| n.replace(n.get() + 1));
    PENDING.with(|p| p.borrow_mut().insert((id, msg_id), (request, is_eval)));
    let mut msg = json!({"id": msg_id, "method": method, "params": params});
    if let Some(s) = session {
        msg["sessionId"] = json!(s);
    }
    let msg = msg.to_string();
    host.send_dev_tools_message(Some(msg.as_bytes())) != 0
}

wrap_dev_tools_message_observer! {
    struct DevtoolsResults {
        view: ViewId,
    }

    impl DevToolsMessageObserver {
        fn on_dev_tools_message(&self, _browser: Option<&mut Browser>, message: Option<&[u8]>) -> i32 {
            // CEF hands a reply on to `on_dev_tools_method_result` only when the
            // message starts with its id, which a session's reply does not
            // (`{"sessionId":…,"id":…}` order is Chromium's to pick): those are
            // answered here.
            let Some(m) = message.filter(|m| m.windows(11).any(|w| w == b"\"sessionId\"")) else { return 0 };
            let Ok(v) = serde_json::from_slice::<Value>(m) else { return 0 };
            let Some(msg_id) = v["id"].as_i64() else { return 0 };
            let Some((request, _)) = PENDING.with(|p| p.borrow_mut().remove(&(self.view, msg_id as i32))) else { return 1 };
            if let Some(e) = v.get("error") {
                log::debug!("engine: devtools session call {msg_id} failed: {e}");
            }
            crate::emit(Event::EvalResult(request, v.get("result").cloned()));
            1
        }

        fn on_dev_tools_method_result(&self, _browser: Option<&mut Browser>, message_id: i32, success: i32, result: Option<&[u8]>) {
            let Some((request, is_eval)) = PENDING.with(|p| p.borrow_mut().remove(&(self.view, message_id))) else { return };
            if request & crate::watchdog::PING_BIT != 0 {
                crate::watchdog::answered(self.view, request);
                return;
            }
            if success == 0 {
                log::debug!("engine: devtools call {message_id} failed: {}", String::from_utf8_lossy(result.unwrap_or_default()));
            }
            let v: Option<Value> = if success != 0 { result.and_then(|r| serde_json::from_slice(r).ok()) } else { None };
            let v = if is_eval { v.map(|v| v["result"]["value"].clone()) } else { v };
            crate::emit(Event::EvalResult(request, v));
        }
    }
}

// ── Per-view handlers ────────────────────────────────────────────────────────

wrap_display_handler! {
    struct Display {
        id: ViewId,
    }

    impl DisplayHandler {
        fn on_title_change(&self, _browser: Option<&mut Browser>, title: Option<&CefString>) {
            // A page popup's title bar shows its origin, never the page's own title.
            if crate::webpopup::is_popup(self.id) {
                crate::webpopup::titled(self.id, &title.map(CefString::to_string).unwrap_or_default());
                return;
            }
            crate::emit(Event::Title(self.id, title.map(CefString::to_string).unwrap_or_default()));
        }

        fn on_address_change(&self, _browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, url: Option<&CefString>) {
            if frame.map(|f| f.is_main() != 0).unwrap_or(false) {
                let url = url.map(CefString::to_string).unwrap_or_default();
                if crate::webpopup::is_popup(self.id) {
                    crate::webpopup::retitle(self.id, &url);
                    return;
                }
                crate::emit(Event::Url(self.id, url));
            }
        }

        fn on_favicon_urlchange(&self, _browser: Option<&mut Browser>, icon_urls: Option<&mut CefStringList>) {
            let list: Vec<String> = icon_urls.map(|l| l.clone().into_iter().map(|x| x.to_string()).collect()).unwrap_or_default();
            crate::emit(Event::Favicon(self.id, list));
        }

        fn on_fullscreen_mode_change(&self, _browser: Option<&mut Browser>, fullscreen: i32) {
            crate::emit(Event::Fullscreen(self.id, fullscreen != 0));
        }

        fn on_media_access_change(&self, _browser: Option<&mut Browser>, has_video_access: i32, has_audio_access: i32) {
            crate::emit(Event::MediaAccess { view: self.id, video: has_video_access != 0, audio: has_audio_access != 0 });
        }

        fn on_cursor_change(&self, _browser: Option<&mut Browser>, cursor: sys::HCURSOR, _type_: CursorType, _custom: Option<&CursorInfo>) -> i32 {
            // An off-screen page has no window for CEF to set it on.
            #[cfg(windows)]
            return (crate::osr::is_osr(self.id) && crate::osr::set_cursor(self.id, cursor as isize)) as i32;
            #[cfg(not(windows))]
            0
        }

        fn on_tooltip(&self, _browser: Option<&mut Browser>, text: Option<&mut CefString>) -> i32 {
            #[cfg(windows)]
            if crate::osr::is_osr(self.id) {
                return crate::osr::tooltip(self.id, &text.map(|t| t.to_string()).unwrap_or_default()) as i32;
            }
            let _ = text;
            0
        }

        fn on_console_message(&self, _browser: Option<&mut Browser>, level: LogSeverity, message: Option<&CefString>, source: Option<&CefString>, line: i32) -> i32 {
            let msg = message.map(CefString::to_string).unwrap_or_default();
            let src = source.map(CefString::to_string).unwrap_or_default();
            if *level.as_ref() as i32 >= sys::cef_log_severity_t::LOGSEVERITY_ERROR as i32 {
                log::warn!("console[{}] {msg} ({src}:{line})", self.id.0);
            } else {
                log::debug!("console[{}] {msg} ({src}:{line})", self.id.0);
            }
            0
        }
    }
}

wrap_load_handler! {
    struct Loads {
        id: ViewId,
    }

    impl LoadHandler {
        fn on_loading_state_change(&self, _browser: Option<&mut Browser>, is_loading: i32, can_go_back: i32, can_go_forward: i32) {
            if is_loading != 0 {
                crate::watchdog::reset(self.id);
            }
            crate::emit(Event::Loading { view: self.id, loading: is_loading != 0, can_back: can_go_back != 0, can_forward: can_go_forward != 0 });
        }

        fn on_load_end(&self, _browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, http_status_code: i32) {
            let Some(f) = frame else { return };
            if f.is_main() != 0 {
                crate::emit(Event::LoadEnd(self.id, CefString::from(&f.url()).to_string(), http_status_code));
            }
        }

        fn on_load_error(&self, _browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, error_code: Errorcode, error_text: Option<&CefString>, failed_url: Option<&CefString>) {
            if !frame.map(|f| f.is_main() != 0).unwrap_or(false) {
                return;
            }
            let error = error_text.map(CefString::to_string).unwrap_or_default();
            let error = error.strip_prefix("net::").unwrap_or(&error).to_string();
            let url = failed_url.map(CefString::to_string).unwrap_or_default();
            crate::emit(Event::LoadError { view: self.id, code: *error_code.as_ref() as i32, error, url });
        }
    }
}

wrap_life_span_handler! {
    struct Life {
        id: ViewId,
    }

    impl LifeSpanHandler {
        fn on_after_created(&self, browser: Option<&mut Browser>) {
            let Some(b) = browser else { return };
            LIVE.with(|l| l.set(l.get() + 1));
            crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).insert(b.identifier(), self.id);
            #[cfg(windows)]
            let native = VIEWS.with(|v| v.borrow().get(&self.id).map(|r| r.placement == Placement::Page && r.view.is_none()));
            #[cfg(windows)]
            match native {
                // Off-screen: its window is the engine's own, made with it.
                Some(true) if is_windowless(b) => crate::osr::created(self.id, b),
                Some(true) => {
                    let h = crate::native::browser_hwnd(b);
                    VIEWS.with(|v| {
                        if let Some(r) = v.borrow_mut().get_mut(&self.id) {
                            r.child = h;
                        }
                    });
                    name_window(self.id);
                }
                // Destroyed before it existed (a page popup has no record).
                None if !crate::webpopup::is_popup(self.id) => {
                    if is_windowless(b) {
                        // Not from inside its creation: a windowless browser
                        // is torn down on the spot.
                        let b = b.clone();
                        crate::cef_app::post_fn_delayed_local(
                            Box::new(move || {
                                if let Some(h) = b.host() {
                                    h.close_browser(1);
                                }
                            }),
                            0,
                        );
                    } else if let Some(h) = crate::native::browser_hwnd(b) {
                        crate::native::close(b, h);
                    }
                    return;
                }
                _ => {}
            }
            let queued = VIEWS.with(|v| {
                let mut v = v.borrow_mut();
                let r = v.get_mut(&self.id)?;
                r.browser = Some(b.clone());
                Some(std::mem::take(&mut r.queued))
            });
            place_native(self.id);
            if crate::webpopup::is_popup(self.id) {
                crate::webpopup::browser_created(self.id, b);
                #[cfg(windows)]
                crate::webpopup::native_created(self.id, b);
            }
            // A focus asked for before the browser existed is stale if a menu
            // or prompt has taken the keyboard since: taking it back would
            // close that popup (it closes when it loses focus).
            let busy = window_of(self.id).is_some_and(keyboard_popup_shown);
            for q in queued.unwrap_or_default() {
                if busy && matches!(q, Queued::Focus) {
                    continue;
                }
                run_queued(b, q);
            }
            crate::emit(Event::Created(self.id));
        }

        fn on_before_popup(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut cef::Frame>,
            popup_id: i32,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            target_disposition: WindowOpenDisposition,
            _user_gesture: i32,
            popup_features: Option<&PopupFeatures>,
            window_info: Option<&mut WindowInfo>,
            client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut i32>,
        ) -> i32 {
            let url = target_url.map(CefString::to_string).unwrap_or_default();
            if crate::webpopup::refused_scheme(&url) {
                log::warn!("engine: refused a new window for a {} URL", url.split(':').next().unwrap_or(""));
                return 1;
            }
            // A real popup (window.open with a popup's features) opens as one,
            // keeping window.opener: sign-in and payment flows post their
            // result back and close themselves. Never from the app's own pages.
            let from_app = frame.map(|f| crate::is_internal(&CefString::from(&f.url()).to_string())).unwrap_or(true);
            let popup = target_disposition == WindowOpenDisposition::NEW_POPUP || popup_features.is_some_and(|f| f.is_popup != 0);
            if popup && !from_app {
                let (id, win) = crate::webpopup::pending(self.id, popup_id, &url, popup_features);
                if let Some(c) = client {
                    *c = Some(Handlers::new(id, win));
                }
                // A page in a native child window opens a native popup (a
                // Views page's popup gets its Views window in
                // on_popup_browser_view_created).
                #[cfg(windows)]
                if !VIEWS.with(|v| v.borrow().get(&self.id).is_some_and(|r| r.view.is_some())) {
                    if let Some(info) = window_info {
                        crate::webpopup::native_window_info(id, info);
                    }
                }
                #[cfg(not(windows))]
                let _ = window_info;
                if let Some(x) = extra_info {
                    let mut d = dictionary_value_create();
                    if let Some(d) = d.as_mut() {
                        let (script, frame_script) = script_of(self.id).unwrap_or_default();
                        put_scripts(d, &script, &frame_script);
                    }
                    *x = d;
                }
                return 0;
            }
            // Anything else is the shell's: a tab, or a window. A page popup's
            // links open from the tab that opened it.
            crate::emit(Event::NewWindow(crate::webpopup::root_of(self.id), url, open_as(target_disposition)));
            1
        }

        fn on_before_popup_aborted(&self, _browser: Option<&mut Browser>, popup_id: i32) {
            crate::webpopup::aborted(self.id, popup_id);
        }

        /// Never let CEF close a window or layer on a browser's behalf: the
        /// shell tears views down itself (see destroy_view). A page popup's
        /// own window does close with it (window.close()).
        fn do_close(&self, browser: Option<&mut Browser>) -> i32 {
            // A windowless browser closes only when let (it has no window
            // for the shell to take down).
            if browser.as_deref().is_some_and(is_windowless) {
                return 0;
            }
            #[cfg(windows)]
            if browser.as_deref().is_some_and(crate::native::do_close) {
                return 1;
            }
            let _ = browser;
            !crate::webpopup::is_popup(self.id) as i32
        }

        fn on_before_close(&self, browser: Option<&mut Browser>) {
            if let Some(b) = browser {
                crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).remove(&b.identifier());
            }
            crate::scheme::trust_keys().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
            crate::webpopup::closed(self.id);
            #[cfg(windows)]
            crate::osr::closed(self.id);
            LIVE.with(|l| l.set(l.get().saturating_sub(1)));
            CLOSING_IN.with(|c| c.borrow_mut().remove(&self.id));
            crate::emit(Event::Closed(self.id));
            if QUIT_PENDING.with(|q| q.get()) && LIVE.with(|l| l.get()) == 0 {
                crate::cef_app::post_fn(Box::new(cef::quit_message_loop));
            }
        }
    }
}

/// Whether a browser renders off-screen (see crate::osr).
fn is_windowless(b: &Browser) -> bool {
    b.host().is_some_and(|h| h.is_window_rendering_disabled() != 0)
}

/// Where a link the page opens goes, by the disposition Chromium gave it.
pub(crate) fn open_as(d: WindowOpenDisposition) -> OpenAs {
    match d {
        WindowOpenDisposition::NEW_BACKGROUND_TAB => OpenAs::BackgroundTab,
        WindowOpenDisposition::NEW_WINDOW => OpenAs::Window,
        _ => OpenAs::ForegroundTab,
    }
}

/// The native event CEF passes with a key, which differs per OS (unused).
#[cfg(target_os = "windows")]
type OsEvent<'a> = Option<&'a mut sys::MSG>;
#[cfg(target_os = "linux")]
type OsEvent<'a> = Option<&'a mut sys::XEvent>;
#[cfg(target_os = "macos")]
type OsEvent<'a> = *mut u8;

wrap_keyboard_handler! {
    struct Keys {
        id: ViewId,
    }

    impl KeyboardHandler {
        fn on_pre_key_event(&self, _browser: Option<&mut Browser>, event: Option<&KeyEvent>, _os_event: OsEvent<'_>, _is_keyboard_shortcut: Option<&mut i32>) -> i32 {
            let Some(e) = event else { return 0 };
            const VK_MENU: i32 = 0x12;
            if e.type_ == KeyEventType::KEYUP && e.windows_key_code == VK_MENU {
                crate::emit(Event::AltReleased(self.id));
                return 0;
            }
            if e.type_ != KeyEventType::RAWKEYDOWN {
                return 0;
            }
            let m = e.modifiers;
            let key = Key { ctrl: crate::shortcut_ctrl(m, e.windows_key_code as u32, cfg!(target_os = "macos")), shift: m & 2 != 0, alt: m & 8 != 0, vk: e.windows_key_code as u32 };
            // A page popup is not the shell's: its few browser keys are the engine's.
            if crate::webpopup::is_popup(self.id) {
                return crate::webpopup::key(self.id, &key) as i32;
            }
            let used = crate::deliver_key_now(Event::Key(self.id, key));
            // A key the page gets is input it must answer (the hang watch).
            if !used {
                crate::watchdog::input(self.id);
            }
            used as i32
        }
    }
}

wrap_focus_handler! {
    struct Focus {
        id: ViewId,
    }

    impl FocusHandler {
        fn on_got_focus(&self, _browser: Option<&mut Browser>) {
            let seq = FOCUS_SEQ.with(|s| {
                s.set(s.get() + 1);
                s.get()
            });
            FOCUSED.with(|f| f.borrow_mut().insert(self.id, seq));
        }
    }
}

wrap_drag_handler! {
    struct Drags {
        win: WinId,
    }

    impl DragHandler {
        fn on_draggable_regions_changed(&self, _browser: Option<&mut Browser>, _frame: Option<&mut cef::Frame>, regions: Option<&[DraggableRegion]>) {
            // The chrome's -webkit-app-region areas move the window.
            WINDOWS.with(|w| {
                if let Some(r) = w.borrow().get(&self.win) {
                    r.window.set_draggable_regions(regions);
                }
            });
        }
    }
}

wrap_client! {
    pub(crate) struct Handlers {
        id: ViewId,
        win: WinId,
    }

    impl Client {
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(Display::new(self.id))
        }

        fn render_handler(&self) -> Option<RenderHandler> {
            #[cfg(windows)]
            return crate::osr::handler(self.id);
            #[cfg(not(windows))]
            None
        }

        fn load_handler(&self) -> Option<LoadHandler> {
            Some(Loads::new(self.id))
        }

        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(Life::new(self.id))
        }

        fn keyboard_handler(&self) -> Option<KeyboardHandler> {
            Some(Keys::new(self.id))
        }

        fn focus_handler(&self) -> Option<FocusHandler> {
            Some(Focus::new(self.id))
        }


        fn drag_handler(&self) -> Option<DragHandler> {
            Some(Drags::new(self.win))
        }

        fn download_handler(&self) -> Option<DownloadHandler> {
            Some(crate::page::Downloads::new())
        }

        fn permission_handler(&self) -> Option<PermissionHandler> {
            Some(crate::page::Permissions::new())
        }

        fn context_menu_handler(&self) -> Option<ContextMenuHandler> {
            Some(crate::page::Menus::new())
        }

        fn find_handler(&self) -> Option<FindHandler> {
            Some(crate::page::Finds::new())
        }

        fn jsdialog_handler(&self) -> Option<JsdialogHandler> {
            Some(crate::page::Dialogs::new())
        }

        fn request_handler(&self) -> Option<RequestHandler> {
            Some(crate::page::Browsing::new(self.id))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_is_cut_to_the_view() {
        let b = Rect { x: 100.0, y: 50.0, w: 400.0, h: 300.0 };
        assert_eq!(clip_rect(b, None), Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 });
        let c = clip_rect(b, Some(Rect { x: 10.4, y: 20.0, w: 100.0, h: 50.0 }));
        assert_eq!(c, Rect { x: 10.0, y: 20.0, w: 100.0, h: 50.0 });
        // Past the edges: cut to the view.
        let c = clip_rect(b, Some(Rect { x: 350.0, y: -20.0, w: 100.0, h: 100.0 }));
        assert_eq!(c, Rect { x: 350.0, y: 0.0, w: 50.0, h: 80.0 });
        // Nothing to show: one pixel, never zero.
        let c = clip_rect(b, Some(Rect::default()));
        assert_eq!((c.w, c.h), (1.0, 1.0));
    }
}
