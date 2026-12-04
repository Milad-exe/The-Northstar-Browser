//! The shell's side of the engine boundary.
//!
//! [`WebView`] and [`Window`] are the handles the rest of the shell holds
//! (a view or window goes when its handle is dropped). [`translate`] turns
//! the engine's [`ns_engine::Event`]s into the shell's own [`UserEvent`]s,
//! keyed by [`ViewKey`], so feature areas never see the engine.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    time::Instant,
};

use ns_engine::{self as ne, Placement, ViewId, WinId};
use serde_json::Value;

use crate::{
    event::{Chord, OpenIn, UserEvent},
    ipc::{Call, Kind, Responder, ViewKey},
    window::Bounds,
};

pub type Result<T> = std::result::Result<T, String>;

// ── Registry ─────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq)]
enum Keys {
    /// The page gets every key.
    None,
    /// Browser shortcuts are taken before the page sees them.
    Shortcuts,
    /// …and the glance's own keys (Esc, Ctrl+Enter).
    Glance,
}

struct Rec {
    key: ViewKey,
    keys: Keys,
    private: bool,
}

thread_local! {
    static VIEWS: RefCell<HashMap<ViewId, Rec>> = RefCell::new(HashMap::new());
    static FOCUSED: RefCell<HashMap<WinId, bool>> = RefCell::new(HashMap::new());
    /// Views loading a page now (Escape stops one; otherwise it is the page's).
    static LOADING: RefCell<std::collections::HashSet<ViewId>> = RefCell::new(Default::default());
    /// Views showing a page in its own full screen (Escape leaves it).
    static PAGE_FULLSCREEN: RefCell<std::collections::HashSet<ViewId>> = RefCell::new(Default::default());
    static NEXT_REQ: Cell<u64> = const { Cell::new(1) };
    /// DevTools calls waiting for their result, by request id.
    static CDP: RefCell<HashMap<u64, Box<dyn FnOnce(Option<Value>)>>> = RefCell::new(HashMap::new());
    /// Throttle for download progress: id → last report.
    static DL_SEEN: RefCell<HashMap<u32, (Instant, ne::DownloadState)>> = RefCell::new(HashMap::new());
}

/// The only channels a subframe may use: its page scripts asking whether
/// cosmetic hiding stays on for its host, and reporting its sound
/// (bridge::frame_script).
const FRAME_CHANNELS: &[&str] = &["cosmetic-filter-state", "__ns:audible"];

/// What makes a view's page audible: its main frame, and the subframes
/// (by the id each reports with) making sound now.
#[derive(Default)]
struct Sound {
    main: bool,
    frames: std::collections::HashSet<String>,
}

thread_local! {
    static SOUND: RefCell<HashMap<ViewId, Sound>> = RefCell::new(HashMap::new());
}

/// Notes one report — the main frame's (`frame` None), a subframe's, or a
/// new main document (`reset`: the last one's frames are gone) — and says
/// whether the page is audible now.
fn sound(view: ViewId, frame: Option<String>, on: bool, reset: bool) -> bool {
    SOUND.with(|s| {
        let mut s = s.borrow_mut();
        let e = s.entry(view).or_default();
        if reset {
            *e = Sound::default();
        } else if let Some(id) = frame {
            if on {
                e.frames.insert(id);
            } else {
                e.frames.remove(&id);
            }
        } else {
            e.main = on;
        }
        e.main || !e.frames.is_empty()
    })
}

/// [`WebView::cdp`] by the view's id, for a chain of calls made from
/// earlier calls' results.
pub fn cdp_on(id: ViewId, method: &str, params: Value, done: impl FnOnce(Option<Value>) + 'static) {
    let req = NEXT_REQ.with(|n| n.replace(n.get() + 1));
    CDP.with(|c| c.borrow_mut().insert(req, Box::new(done)));
    if !ne::devtools_method(id, method, params, req) {
        if let Some(f) = CDP.with(|c| c.borrow_mut().remove(&req)) {
            f(None);
        }
    }
}

/// [`cdp_on`] inside a session attached through view `id`'s DevTools
/// (another target: an extension's worker, a page no view shows).
pub fn cdp_session(id: ViewId, session: &str, method: &str, params: Value, done: impl FnOnce(Option<Value>) + 'static) {
    let req = NEXT_REQ.with(|n| n.replace(n.get() + 1));
    CDP.with(|c| c.borrow_mut().insert(req, Box::new(done)));
    if !ne::devtools_session_method(id, session, method, params, req) {
        if let Some(f) = CDP.with(|c| c.borrow_mut().remove(&req)) {
            f(None);
        }
    }
}

/// Every view the shell has (with its key).
pub fn all_views() -> Vec<(ViewId, ViewKey)> {
    VIEWS.with(|v| v.borrow().iter().map(|(id, r)| (*id, r.key.clone())).collect())
}

pub fn key_of(id: ViewId) -> Option<ViewKey> {
    VIEWS.with(|v| v.borrow().get(&id).map(|r| r.key.clone()))
}

// ── Views ────────────────────────────────────────────────────────────────────

/// One browser view. Dropping it destroys the view.
pub struct WebView {
    id: ViewId,
}

impl std::fmt::Debug for WebView {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "WebView({})", self.id.0)
    }
}

impl Drop for WebView {
    fn drop(&mut self) {
        VIEWS.with(|v| v.borrow_mut().remove(&self.id));
        LOADING.with(|l| l.borrow_mut().remove(&self.id));
        SOUND.with(|l| l.borrow_mut().remove(&self.id));
        ne::destroy_view(self.id);
    }
}

/// How to build a view (the shell's names for the engine's options).
pub struct Build<'a> {
    pub key: &'a ViewKey,
    pub url: &'a str,
    pub bounds: Bounds,
    pub preload: String,
    /// Run in every frame of its pages (ns_engine::ViewOpts::frame_script).
    pub frame_script: String,
    pub chrome: bool,
    pub page: bool,
    pub private: bool,
    pub visible: bool,
    pub profile: Option<String>,
}

impl WebView {
    pub fn build(win: &Window, b: Build<'_>) -> Result<WebView> {
        let glance = matches!(b.key, ViewKey::Overlay(_, n) if n == crate::overlays::GLANCE);
        // The glance trio stacks over the page it floats on: backdrop, then
        // the card (both in the page layer, raised above the tab), then its bar.
        // See-through furniture (off-screen pages) sits there too.
        let page_layer = b.page || matches!(b.key, ViewKey::Overlay(_, n) if crate::overlays::in_page_layer(n));
        let placement = if b.chrome {
            Placement::Chrome
        } else if page_layer {
            Placement::Page
        } else {
            Placement::Overlay
        };
        // The browser's own surfaces share the default profile.
        let profile = b.profile.filter(|p| p != crate::app::UI_PROFILE);
        let preload = match (placement, b.key) {
            (Placement::Overlay, ViewKey::Overlay(_, name)) if name != crate::features::extensions::POPUP => {
                format!("{}\n;\n{}", b.preload, crate::bridge::card_script(crate::overlays::card_selector(name)))
            }
            _ => b.preload,
        };
        let opts = ne::ViewOpts {
            placement,
            url: b.url.to_string(),
            preload,
            frame_script: b.frame_script,
            profile,
            private: b.private,
            visible: b.visible,
            // Web pages (and an extension's popup) start white, as in Chrome.
            background: if b.page || matches!(b.key, ViewKey::Overlay(_, n) if n == crate::features::extensions::POPUP) {
                0xffff_ffff
            } else if matches!(b.key, ViewKey::Overlay(_, n) if crate::overlays::see_through(n)) {
                // Transparent (an off-screen view paints with alpha).
                0
            } else {
                0xff1b_1f2a
            },
            activatable: !matches!(b.key, ViewKey::Overlay(_, n) if crate::overlays::never_takes_keyboard(n)),
        };
        let id = ne::create_view(win.id, opts).ok_or_else(|| "the engine could not make a view".to_string())?;
        let keys = if glance {
            Keys::Glance
        } else if b.page || b.chrome {
            Keys::Shortcuts
        } else {
            Keys::None
        };
        VIEWS.with(|v| v.borrow_mut().insert(id, Rec { key: b.key.clone(), keys, private: b.private }));
        ne::set_bounds(id, b.bounds.rect());
        Ok(WebView { id })
    }

    pub fn id(&self) -> ViewId {
        self.id
    }

    pub fn evaluate_script(&self, js: &str) -> Result<()> {
        if ne::eval(self.id, js) {
            Ok(())
        } else {
            Err("view is gone".into())
        }
    }

    /// Run `js` and hand its value, as JSON text, to `done`.
    pub fn evaluate_script_with_callback(&self, js: &str, done: impl FnOnce(String) + 'static) -> Result<()> {
        self.eval_value(js, move |v| done(v.map(|v| v.to_string()).unwrap_or_else(|| "null".into())));
        Ok(())
    }

    /// The colour shown before (and behind) the page.
    pub fn set_background_color(&self, (r, g, b, a): (u8, u8, u8, u8)) -> Result<()> {
        let color = serde_json::json!({"r": r, "g": g, "b": b, "a": a as f64 / 255.0});
        self.cdp("Emulation.setDefaultBackgroundColorOverride", serde_json::json!({"color": color}), |_| {});
        Ok(())
    }

    /// Drop a background set with `set_background_color`: the engine's own
    /// (white) shows again.
    pub fn clear_background_color(&self) {
        self.cdp("Emulation.setDefaultBackgroundColorOverride", serde_json::json!({}), |r| {
            if r.is_none() {
                log::warn!("view: default background was not cleared");
            }
        });
    }

    /// Where the view was last placed (window layout pixels).
    pub fn bounds(&self) -> Result<ne::Rect> {
        ne::view_bounds(self.id).ok_or_else(|| "view is gone".into())
    }

    pub fn set_bounds(&self, r: ne::Rect) -> Result<()> {
        ne::set_bounds(self.id, r);
        Ok(())
    }

    /// The name screen readers give this view's own window.
    pub fn set_title(&self, title: &str) {
        ne::set_view_title(self.id, title);
    }

    pub fn set_visible(&self, on: bool) -> Result<()> {
        ne::set_visible(self.id, on);
        Ok(())
    }

    pub fn focus(&self) -> Result<()> {
        ne::focus(self.id);
        Ok(())
    }

    /// The chrome takes the OS keyboard from the page (the user asked for
    /// it: Ctrl+L, F6, a chrome action from a menu). See ne::take_keyboard.
    pub fn take_keyboard(&self) {
        ne::take_keyboard(self.id);
    }

    pub fn url(&self) -> Result<String> {
        ne::view_url(self.id).ok_or_else(|| "no page yet".into())
    }

    /// Whether the view is loading a page now.
    #[cfg(feature = "dev")]
    pub fn is_loading(&self) -> bool {
        LOADING.with(|l| l.borrow().contains(&self.id))
    }

    pub fn load_url(&self, url: &str) -> Result<()> {
        if ne::load_url(self.id, url) {
            Ok(())
        } else {
            Err("view is gone".into())
        }
    }

    pub fn reload(&self) -> Result<()> {
        ne::reload(self.id);
        Ok(())
    }

    /// The pointer went onto a page over this view: drop its hover state.
    pub fn pointer_left(&self) {
        ne::pointer_left(self.id);
    }

    pub fn print(&self) -> Result<()> {
        ne::print(self.id);
        Ok(())
    }

    pub fn zoom(&self, factor: f64) -> Result<()> {
        ne::set_zoom(self.id, factor);
        Ok(())
    }

    pub fn open_devtools(&self) {
        ne::dev_tools(self.id);
    }

    #[cfg(feature = "dev")]
    pub fn close_devtools(&self) {
        ne::close_dev_tools(self.id);
    }

    pub fn go_back(&self) -> Result<()> {
        ne::go_back(self.id);
        Ok(())
    }

    pub fn go_forward(&self) -> Result<()> {
        ne::go_forward(self.id);
        Ok(())
    }

    pub fn stop(&self) {
        ne::stop(self.id);
    }

    pub fn set_muted(&self, on: bool) {
        ne::set_muted(self.id, on);
    }

    /// Lift this view above its siblings (a page-layer view over the tabs).
    /// Show only `part` of this view (its own pixels); the page keeps its size.
    pub fn set_clip(&self, part: Option<Bounds>) {
        ne::set_clip(self.id, part.map(|b| b.rect()));
    }

    /// A browser surface drawn over the page (a panel, menu or prompt), not a
    /// web page or an extension's popup.
    pub fn is_panel(&self) -> bool {
        VIEWS.with(|v| v.borrow().get(&self.id).map(|r| matches!(&r.key, ViewKey::Overlay(_, n) if n != crate::overlays::GLANCE && n != crate::features::extensions::POPUP)).unwrap_or(false))
    }

    pub fn raise(&self) {
        ne::raise(self.id);
    }

    /// Run `js` with a user gesture (PiP, audio and fullscreen want one).
    pub fn eval_with_gesture(&self, js: &str) -> bool {
        ne::eval_with_gesture(self.id, js)
    }

    /// Call a DevTools-protocol method; `done` gets its result (None on failure).
    pub fn cdp(&self, method: &str, params: Value, done: impl FnOnce(Option<Value>) + 'static) {
        cdp_on(self.id, method, params, done);
    }

    /// Evaluate `js` and get its JSON value (promises awaited).
    pub fn eval_value(&self, js: &str, done: impl FnOnce(Option<Value>) + 'static) {
        let req = NEXT_REQ.with(|n| n.replace(n.get() + 1));
        CDP.with(|c| c.borrow_mut().insert(req, Box::new(done)));
        if !ne::eval_with_result(self.id, js, req) {
            if let Some(f) = CDP.with(|c| c.borrow_mut().remove(&req)) {
                f(None);
            }
        }
    }

    /// Decide this view's main-frame navigations; `true` cancels one. Runs
    /// while the engine waits, so it may only post events.
    pub fn on_navigate(&self, f: impl Fn(&ne::Navigation) -> bool + 'static) {
        ne::add_navigation_filter(self.id, Box::new(f));
    }

    /// Move this page view into `win` (browser and all) and give it the key
    /// it has there. False when the engine cannot move it.
    pub fn move_to(&self, win: &Window, key: &ViewKey) -> bool {
        if !ne::move_view(self.id, win.id) {
            return false;
        }
        VIEWS.with(|v| {
            if let Some(r) = v.borrow_mut().get_mut(&self.id) {
                r.key = key.clone();
            }
        });
        true
    }

    /// Give this page view another key in its window (a glance adopted as
    /// its tab's page): its events and keys are that tab's from now on.
    pub fn rekey(&self, key: &ViewKey) {
        VIEWS.with(|v| {
            if let Some(r) = v.borrow_mut().get_mut(&self.id) {
                r.key = key.clone();
                r.keys = Keys::Shortcuts;
            }
        });
    }

    pub fn find(&self, text: &str, forward: bool, next: bool) {
        ne::find(self.id, text, forward, next);
    }

    pub fn stop_finding(&self) {
        ne::stop_finding(self.id);
    }

}

// ── Windows ──────────────────────────────────────────────────────────────────

/// A top-level window. Dropping it closes the window (and its views).
pub struct Window {
    id: WinId,
}

impl Drop for Window {
    fn drop(&mut self) {
        FOCUSED.with(|f| f.borrow_mut().remove(&self.id));
        ne::close_window(self.id);
    }
}

impl Window {
    pub fn new(w: f64, h: f64, title: &str) -> Window {
        let id = ne::create_window(w, h, title);
        Window { id }
    }

    /// A window at `at` (its screen rectangle; `None` = centred), first shown as `show`.
    pub fn new_at(w: f64, h: f64, title: &str, at: Option<Bounds>, show: ne::ShowAs) -> Window {
        let id = ne::create_window_at(w, h, title, at.map(|b| b.rect()), show);
        Window { id }
    }

    /// The whole window's rectangle on screen (layout pixels).
    pub fn screen_bounds(&self) -> Option<Bounds> {
        ne::window_bounds(self.id).map(|r| Bounds { x: r.x, y: r.y, w: r.w, h: r.h })
    }

    pub fn is_minimized(&self) -> bool {
        ne::is_minimized(self.id)
    }

    pub fn id(&self) -> WinId {
        self.id
    }

    pub fn scale_factor(&self) -> f64 {
        ne::scale_factor(self.id)
    }

    /// The client area in layout pixels.
    pub fn content_size(&self) -> (f64, f64) {
        ne::window_size(self.id)
    }

    pub fn is_maximized(&self) -> bool {
        ne::is_maximized(self.id)
    }

    pub fn set_minimized(&self, on: bool) {
        if on {
            ne::minimize(self.id);
        }
    }

    pub fn set_maximized(&self, on: bool) {
        if on != self.is_maximized() {
            ne::maximize_toggle(self.id);
        }
    }

    pub fn is_fullscreen(&self) -> bool {
        ne::is_fullscreen(self.id)
    }

    pub fn set_fullscreen(&self, on: bool) {
        ne::set_fullscreen(self.id, on);
    }

    pub fn is_focused(&self) -> bool {
        FOCUSED.with(|f| f.borrow().get(&self.id).copied().unwrap_or(false))
    }

    pub fn set_icon_png(&self, png: &[u8]) {
        ne::set_icon_png(self.id, png);
    }

    pub fn set_title(&self, title: &str) {
        ne::set_title(self.id, title);
    }

    pub fn title(&self) -> String {
        ne::window_title(self.id)
    }



    /// The client area's top-left on screen, in layout pixels.
    pub fn origin(&self) -> (f64, f64) {
        ne::window_origin(self.id)
    }

    /// Move and size the window (its screen rectangle, layout pixels).
    pub fn set_screen_bounds(&self, x: f64, y: f64, w: f64, h: f64) {
        ne::set_window_bounds(self.id, ne::Rect { x, y, w, h });
    }

    /// Lift it over other windows without focusing it.
    pub fn raise(&self) {
        ne::raise_window(self.id);
    }

    /// Bring it to the front and focus it.
    pub fn activate(&self) {
        ne::activate_window(self.id);
    }

    /// The native handle (HWND on Windows), for OS work the engine does not do.
    pub fn hwnd(&self) -> isize {
        ne::native_handle(self.id).unwrap_or(0) as isize
    }
}

#[cfg(windows)]
impl raw_window_handle::HasWindowHandle for Window {
    fn window_handle(&self) -> std::result::Result<raw_window_handle::WindowHandle<'_>, raw_window_handle::HandleError> {
        let h = std::num::NonZeroIsize::new(self.hwnd()).ok_or(raw_window_handle::HandleError::Unavailable)?;
        let raw = raw_window_handle::RawWindowHandle::Win32(raw_window_handle::Win32WindowHandle::new(h));
        // The window outlives this borrow of its handle.
        Ok(unsafe { raw_window_handle::WindowHandle::borrow_raw(raw) })
    }
}

#[cfg(windows)]
impl raw_window_handle::HasDisplayHandle for Window {
    fn display_handle(&self) -> std::result::Result<raw_window_handle::DisplayHandle<'_>, raw_window_handle::HandleError> {
        Ok(raw_window_handle::DisplayHandle::windows())
    }
}

// ── Events ───────────────────────────────────────────────────────────────────

/// An engine event, as the shell's event loop handles it.
pub enum Shell {
    Ready,
    /// For the window with this engine id.
    Resized(WinId),
    CloseRequested(WinId),
    Focus(WinId, bool),
    /// A right-click on the window's drag region (client layout pixels).
    CaptionMenu(WinId, f64, f64),
    /// A press on the window's drag region.
    CaptionPress(WinId),
    Event(UserEvent),
    Events(Vec<UserEvent>),
    Nothing,
}

fn chord(k: ne::Key) -> Chord {
    Chord { ctrl: k.ctrl, shift: k.shift, alt: k.alt, vk: k.vk }
}

fn tab_of(view: Option<ViewId>) -> Option<(u32, u32)> {
    match view.and_then(key_of) {
        Some(ViewKey::Tab(w, i)) => Some((w, i)),
        _ => None,
    }
}

/// Turn an engine event into what the shell's loop handles.
pub fn translate(ev: ne::Event) -> Shell {
    use ne::Event as E;
    match ev {
        E::Ready => Shell::Ready,
        E::WindowResized(w, ..) => Shell::Resized(w),
        E::WindowCloseRequested(w) => Shell::CloseRequested(w),
        E::WindowFocus(w, on) => {
            FOCUSED.with(|f| f.borrow_mut().insert(w, on));
            Shell::Focus(w, on)
        }
        E::CaptionMenu(w, x, y) => Shell::CaptionMenu(w, x, y),
        E::CaptionPress(w) => Shell::CaptionPress(w),
        E::User(b) => match b.downcast::<UserEvent>() {
            Ok(ev) => Shell::Event(*ev),
            Err(_) => Shell::Nothing,
        },
        E::EvalResult(req, v) => {
            if let Some(f) = CDP.with(|c| c.borrow_mut().remove(&req)) {
                f(v);
            }
            Shell::Nothing
        }
        E::Ipc { view, kind, channel, args, trusted, main_frame, token } => {
            let Some(from) = key_of(view).filter(|_| main_frame || FRAME_CHANNELS.contains(&channel.as_str())) else {
                if !main_frame {
                    log::debug!("view: refused {channel} from a subframe");
                }
                if kind != ne::IpcKind::Send {
                    ne::reply(token, Err(if main_frame { "unknown sender" } else { "not from a frame" }.into()));
                }
                return Shell::Nothing;
            };
            let kind = match kind {
                ne::IpcKind::Send => Kind::Send,
                ne::IpcKind::Invoke => Kind::Invoke,
                ne::IpcKind::Sync => Kind::Sync,
            };
            log::trace!("view: ipc {kind:?} {channel} from {from:?} trusted={trusted}");
            // An overlay's card moved (bridge::card_script): show only it.
            if channel == "__ns:card" {
                if kind != Kind::Send {
                    ne::reply(token, Ok(Value::Null));
                }
                let n = |k: &str| args.first().and_then(|a| a.get(k)).and_then(Value::as_f64).unwrap_or(0.0);
                ne::set_clip(view, Some(ne::Rect { x: n("x"), y: n("y"), w: n("w"), h: n("h") }));
                return Shell::Nothing;
            }
            // The page's own report of whether it is making sound (bridge.js;
            // subframes: bridge::frame_script).
            if channel == "__ns:audible" || channel == "__ns:audible-reset" {
                if kind != Kind::Send {
                    ne::reply(token, Ok(Value::Null));
                }
                let reset = channel == "__ns:audible-reset";
                let on = args.first().and_then(Value::as_bool).unwrap_or(false);
                let frame = (!main_frame).then(|| args.get(1).and_then(Value::as_str).unwrap_or("").to_string());
                return Shell::Event(UserEvent::Audio(from, sound(view, frame, on, reset)));
            }
            let responder = (kind != Kind::Send).then_some(Responder(token));
            Shell::Event(UserEvent::Ipc(Call { from, kind, channel, args, trusted }, responder))
        }
        E::Key(view, k) => {
            let Some((key, mode)) = VIEWS.with(|v| v.borrow().get(&view).map(|r| (r.key.clone(), r.keys))) else { return Shell::Nothing };
            let c = chord(k);
            // The Alt menu bar: Alt taps, F10, and keys while it is open.
            if mode != Keys::None && crate::features::tools::menubar::key(&key, &c) {
                ne::set_key_handled();
                return Shell::Nothing;
            }
            // Escape leaves a page's own full screen (a video's) whatever
            // the page does with it: it stayed full screen, as YouTube keeps
            // the key to itself.
            if crate::shortcuts::is_stop(&c) && PAGE_FULLSCREEN.with(|f| f.borrow().contains(&view)) {
                ne::set_key_handled();
                ne::exit_page_fullscreen(view);
                return Shell::Nothing;
            }
            let take = match mode {
                Keys::None => false,
                // Escape is the page's, except while its page loads: then it stops the load.
                Keys::Shortcuts => crate::shortcuts::action_for(&c).is_some() || (crate::shortcuts::is_stop(&c) && LOADING.with(|l| l.borrow().contains(&view))),
                Keys::Glance => crate::shortcuts::action_for(&c).is_some() || crate::features::reading::is_glance_key(&c),
            };
            if take {
                // Claimed now (the engine is waiting); acted on next turn.
                ne::set_key_handled();
                ne::wake(Box::new(UserEvent::Shortcut(key, c)));
            }
            Shell::Nothing
        }
        E::AltReleased(view) => {
            if let Some(key) = key_of(view) {
                crate::features::tools::menubar::alt_released(&key);
            }
            Shell::Nothing
        }
        E::Loading { view, loading, can_back, can_forward } => {
            let Some(key) = key_of(view) else { return Shell::Nothing };
            LOADING.with(|l| {
                let mut l = l.borrow_mut();
                if loading && matches!(key, ViewKey::Tab(..)) {
                    l.insert(view);
                } else {
                    l.remove(&view);
                }
            });
            let ev = if loading { UserEvent::LoadStarted(key.clone()) } else { UserEvent::LoadFinished(key.clone(), ne::view_url(view).unwrap_or_default()) };
            Shell::Events(vec![ev, UserEvent::History(key, can_back, can_forward)])
        }
        other => page_event(other).map(Shell::Event).unwrap_or(Shell::Nothing),
    }
}

/// Page events with a view key, or the panels' engine requests.
fn page_event(ev: ne::Event) -> Option<UserEvent> {
    use ne::Event as E;
    use serde_json::json;
    let feature = |kind: &str, data: Value| Some(UserEvent::Feature("panels", kind.to_string(), data));
    match ev {
        E::Title(v, t) => Some(UserEvent::Title(key_of(v)?, t)),
        E::Url(v, u) => Some(UserEvent::Source(key_of(v)?, u)),
        E::Favicon(v, urls) => {
            let private = VIEWS.with(|m| m.borrow().get(&v).map(|r| r.private)).unwrap_or(true);
            // A private tab never fetches a remote favicon.
            let url = urls.into_iter().find(|u| !private || u.starts_with("data:"))?;
            Some(UserEvent::Favicon(key_of(v)?, url))
        }
        E::Fullscreen(v, on) => {
            PAGE_FULLSCREEN.with(|f| {
                if on {
                    f.borrow_mut().insert(v);
                } else {
                    f.borrow_mut().remove(&v);
                }
            });
            Some(UserEvent::Fullscreen(key_of(v)?, on))
        }
        E::PagePointerEntered(v) => feature("pointer-on-page", json!({"w": key_of(v)?.window()})),
        E::MediaAccess { view, video, audio } => Some(UserEvent::Capturing(key_of(view)?, video || audio)),
        E::Audio(v, on) => Some(UserEvent::Audio(key_of(v)?, on)),
        E::NewWindow(v, url, open) => {
            let open = match open {
                ne::OpenAs::ForegroundTab => OpenIn::Foreground,
                ne::OpenAs::BackgroundTab => OpenIn::Background,
                ne::OpenAs::Window => OpenIn::Window,
            };
            Some(UserEvent::NewWindow(key_of(v)?, url, open))
        }
        E::LoadError { view, code, error, url } => {
            let (w, i) = tab_of(Some(view))?;
            Some(UserEvent::Feature("safety", "load-error".into(), json!({"w": w, "i": i, "code": code, "error": error, "url": url})))
        }
        E::Relaunch(args) => Some(UserEvent::Relaunch(args)),
        // A page popup's visit counts for the tab that opened it.
        E::PopupVisit { opener, url, title } => {
            let (w, i) = tab_of(Some(opener))?;
            Some(UserEvent::Feature("library", "popup-visit".into(), json!({"w": w, "i": i, "url": url, "title": title})))
        }
        E::CopyText(text) => {
            if !crate::platform::clipboard::write_text(&text) {
                log::warn!("view: the address was not copied");
            }
            None
        }
        E::Crashed(v) => Some(UserEvent::ProcessFailed(key_of(v)?)),
        E::DownloadStart { view, id, url, suggested, mime: _, total } => {
            let (w, i) = tab_of(view).unwrap_or((0, 0));
            feature("engine-download", json!({"id": id, "w": w, "i": i, "url": url, "name": suggested, "total": total}))
        }
        E::DownloadUpdate { id, state, received, total, path } => {
            let now = Instant::now();
            let changed = DL_SEEN.with(|m| {
                let mut m = m.borrow_mut();
                let prev = m.get(&id).copied();
                let changed = prev.map(|(_, s)| s != state).unwrap_or(true);
                let due = prev.map(|(t, _)| now.duration_since(t).as_millis() >= 200).unwrap_or(true);
                if changed || due {
                    m.insert(id, (now, state));
                }
                if !matches!(state, ne::DownloadState::Progressing | ne::DownloadState::Paused) {
                    m.remove(&id);
                }
                (changed, due)
            });
            match changed {
                (true, _) => {
                    let name = match state {
                        ne::DownloadState::Completed => "completed",
                        ne::DownloadState::Cancelled => "cancelled",
                        ne::DownloadState::Interrupted => "interrupted",
                        ne::DownloadState::Progressing | ne::DownloadState::Paused => "progressing",
                    };
                    feature("dl-state", json!({"id": id, "state": name, "received": received, "total": total, "path": path, "paused": state == ne::DownloadState::Paused}))
                }
                (false, true) => feature("dl-progress", json!({"id": id, "received": received, "total": total})),
                _ => None,
            }
        }
        E::Permission { view, id, origin, kinds } => {
            // Only a tab can show the prompt (a page popup cannot): refused.
            let Some((w, i)) = tab_of(Some(view)) else {
                ne::permission_answer(id, false);
                return None;
            };
            let kind = kinds.first().copied().unwrap_or("other");
            feature("perm-request", json!({"id": id, "w": w, "i": i, "uri": origin, "kind": kind, "kinds": kinds}))
        }
        E::ContextMenu { view, id, info } => {
            let Some((w, i)) = tab_of(Some(view)) else {
                ne::context_command(id, None);
                return None;
            };
            let mut d = info;
            d["id"] = json!(id);
            d["w"] = json!(w);
            d["i"] = json!(i);
            feature("ctx-request", d)
        }
        E::CertificateError { view, id, url, error, cert } => {
            // A tab, or the glance (its warning shows in the preview).
            let (w, i, glance) = match key_of(view) {
                Some(ViewKey::Tab(w, i)) => (w, i, false),
                Some(ViewKey::Overlay(w, n)) if n == crate::overlays::GLANCE => (w, 0, true),
                _ => {
                    log::warn!("cert: {error} for {url} outside a tab: cancelled");
                    ne::certificate_answer(id, false);
                    return None;
                }
            };
            let c = cert.unwrap_or_default();
            let fingerprint = if c.der.is_empty() { String::new() } else { cert_fingerprint(&c.der) };
            let d = json!({"w": w, "i": i, "glance": glance, "id": id, "url": url, "error": error, "subject": c.subject, "issuer": c.issuer,
                "validFrom": c.valid_from, "validTo": c.valid_to, "fingerprint": fingerprint});
            Some(UserEvent::Feature("safety", "cert-error".into(), d))
        }
        E::Dialog { view, id, kind, origin, message, default } => {
            let Some((w, i)) = tab_of(Some(view)) else {
                // Only tabs show dialogs; anything else (the chrome, a panel)
                // gets Cancel, as a page with dialogs suppressed would.
                log::warn!("dialog from a view that is not a tab ({kind}): cancelled");
                ne::dialog_answer(id, false, None);
                return None;
            };
            Some(UserEvent::Feature("dialogs", "open".into(), json!({"w": w, "i": i, "id": id, "kind": kind, "origin": origin, "message": message, "default": default})))
        }
        E::Auth { id, ask } => {
            let Some((w, i)) = tab_of(Some(ask.view)) else {
                log::warn!("sign-in asked by {} outside a tab: cancelled", ask.url);
                ne::auth_answer(id, None);
                return None;
            };
            Some(UserEvent::Feature("dialogs", "open".into(), json!({"w": w, "i": i, "id": id, "kind": "signin", "origin": ask.url,
                "proxy": ask.proxy, "host": ask.host, "port": ask.port, "realm": ask.realm, "scheme": ask.scheme})))
        }
        E::DialogClosed { id, .. } => Some(UserEvent::Feature("dialogs", "closed".into(), json!({"id": id}))),
        E::Unresponsive { view, id } => {
            let Some((w, i)) = tab_of(Some(view)) else {
                ne::unresponsive_answer(id, false);
                return None;
            };
            Some(UserEvent::Feature("safety", "hang".into(), json!({"w": w, "i": i, "id": id})))
        }
        E::Responsive(view) => {
            let (w, i) = tab_of(Some(view))?;
            Some(UserEvent::Feature("safety", "responsive".into(), json!({"w": w, "i": i})))
        }
        E::FindResult { view, active, count, done } => {
            let (w, i) = tab_of(Some(view))?;
            feature("find-result", json!({"w": w, "i": i, "active": active, "count": count, "done": done}))
        }
        _ => None,
    }
}

/// A certificate's fingerprint as Electron gives it: `sha256/<base64 of the DER's SHA-256>`.
pub fn cert_fingerprint(der: &[u8]) -> String {
    format!("sha256/{}", crate::surface::b64(&crate::codec::sha256(der)))
}
