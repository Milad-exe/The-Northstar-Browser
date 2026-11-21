//! Windows and views: the registry, the per-view CEF handlers, and the
//! commands the shell gives them.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
};

use cef::*;
use serde_json::{json, Value};

use crate::{Event, Key, Placement, Rect, ViewId, ViewOpts, WinId};

struct WinRec {
    window: Window,
    /// The page-area layer: tabs are its children, so every panel overlay
    /// (made later) stacks above them.
    page: Option<(Panel, OverlayController)>,
    page_rect: Rect,
}

struct ViewRec {
    win: WinId,
    view: BrowserView,
    placement: Placement,
    overlay: Option<OverlayController>,
    browser: Option<Browser>,
    bounds: Rect,
    visible: bool,
    _devtools: Option<Registration>,
}

thread_local! {
    static WINDOWS: RefCell<HashMap<WinId, WinRec>> = RefCell::new(HashMap::new());
    static VIEWS: RefCell<HashMap<ViewId, ViewRec>> = RefCell::new(HashMap::new());
    static CONTEXTS: RefCell<HashMap<String, RequestContext>> = RefCell::new(HashMap::new());
    static NEXT_WIN: Cell<u32> = const { Cell::new(1) };
    static NEXT_VIEW: Cell<u64> = const { Cell::new(1) };
    static NEXT_MSG: Cell<i32> = const { Cell::new(1) };
    /// DevTools-protocol message id → (view, the shell's request id, is eval).
    static PENDING: RefCell<HashMap<(ViewId, i32), (u64, bool)>> = RefCell::new(HashMap::new());
}

pub(crate) fn forget_all() {
    VIEWS.with(|v| v.borrow_mut().clear());
    WINDOWS.with(|w| w.borrow_mut().clear());
    CONTEXTS.with(|c| c.borrow_mut().clear());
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
    }

    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: self.size.0, height: self.size.1 }
        }
    }

    impl PanelDelegate {}

    impl WindowDelegate {
        fn on_window_created(&self, window: Option<&mut Window>) {
            let Some(window) = window else { return };
            // The page layer: an empty panel overlay, made first so every
            // later overlay is above it.
            let mut pd = PageLayer::new();
            let page = panel_create(Some(&mut pd)).and_then(|panel| {
                window.add_overlay_view(Some(&mut View::from(&panel)), DockingMode::CUSTOM, 1).map(|c| (panel, c))
            });
            WINDOWS.with(|w| w.borrow_mut().insert(self.id, WinRec { window: window.clone(), page, page_rect: Rect::default() }));
            window.show();
        }

        fn on_window_bounds_changed(&self, window: Option<&mut Window>, _new_bounds: Option<&cef::Rect>) {
            if let Some(w) = window {
                let r = w.client_area_bounds_in_screen();
                crate::emit(Event::WindowResized(self.id, r.width as f64, r.height as f64));
            }
        }

        fn on_window_activation_changed(&self, _window: Option<&mut Window>, active: i32) {
            crate::emit(Event::WindowFocus(self.id, active != 0));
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
            crate::emit(Event::WindowCloseRequested(self.id));
        }
    }
}

wrap_panel_delegate! {
    struct PageLayer {}

    impl ViewDelegate {}

    impl PanelDelegate {}
}

/// A frameless window of `w`×`h` layout pixels.
pub fn create_window(w: f64, h: f64, title: &str) -> WinId {
    let id = WinId(NEXT_WIN.with(|n| n.replace(n.get() + 1)));
    let mut d = Frame::new(id, (w as i32, h as i32));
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
fn handle_bits(h: sys::cef_window_handle_t) -> usize {
    h.0 as usize
}

#[cfg(not(target_os = "windows"))]
fn handle_bits(h: sys::cef_window_handle_t) -> usize {
    h as usize
}

pub fn close_window(win: WinId) {
    let w = WINDOWS.with(|w| w.borrow().get(&win).map(|r| r.window.clone()));
    if let Some(w) = w {
        w.close();
    }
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

pub fn set_fullscreen(win: WinId, on: bool) {
    WINDOWS.with(|w| {
        if let Some(r) = w.borrow().get(&win) {
            r.window.set_fullscreen(on as i32);
        }
    });
}

// ── Views ────────────────────────────────────────────────────────────────────

wrap_browser_view_delegate! {
    struct Alloy {}

    impl ViewDelegate {}

    impl BrowserViewDelegate {
        fn browser_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }
    }
}

fn context_for(profile: Option<&str>, private: bool) -> Option<RequestContext> {
    if private {
        // In memory: an empty cache path.
        let ctx = request_context_create_context(Some(&RequestContextSettings::default()), None);
        crate::scheme::register_on(ctx.clone());
        return ctx;
    }
    let name = profile?;
    if let Some(c) = CONTEXTS.with(|c| c.borrow().get(name).cloned()) {
        return Some(c);
    }
    let root = crate::cef_app::shared().data_dir.join("engine");
    let safe: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    let settings = RequestContextSettings {
        cache_path: s(&root.join(&safe).to_string_lossy()),
        persist_session_cookies: 1,
        ..Default::default()
    };
    let ctx = request_context_create_context(Some(&settings), None);
    crate::scheme::register_on(ctx.clone());
    if let Some(c) = &ctx {
        CONTEXTS.with(|m| m.borrow_mut().insert(name.to_string(), c.clone()));
    }
    ctx
}

/// Make a view in window `win`.
pub fn create_view(win: WinId, o: ViewOpts) -> Option<ViewId> {
    let id = ViewId(NEXT_VIEW.with(|n| n.replace(n.get() + 1)));
    let mut client = Handlers::new(id, win);
    let settings = BrowserSettings { background_color: o.background, ..Default::default() };
    let mut extra = dictionary_value_create();
    if let Some(d) = extra.as_mut() {
        let script = format!("{}\n;\n{}", crate::cef_app::shared().bridge, o.preload);
        d.set_string(Some(&s("ns_script")), Some(&s(&script)));
    }
    let mut ctx = context_for(o.profile.as_deref(), o.private);
    let mut delegate = Alloy::new();
    let view = browser_view_create(Some(&mut client), Some(&s(&o.url)), Some(&settings), extra.as_mut(), ctx.as_mut(), Some(&mut delegate))?;
    let mut as_view = View::from(&view);
    let overlay = WINDOWS.with(|w| {
        let w = w.borrow();
        let r = w.get(&win)?;
        match o.placement {
            Placement::Chrome => {
                r.window.add_child_view(Some(&mut as_view));
                None
            }
            Placement::Page => {
                if let Some((panel, _)) = &r.page {
                    panel.add_child_view(Some(&mut as_view));
                }
                None
            }
            Placement::Overlay => r.window.add_overlay_view(Some(&mut as_view), DockingMode::CUSTOM, 1),
        }
    });
    VIEWS.with(|v| {
        v.borrow_mut().insert(
            id,
            ViewRec { win, view, placement: o.placement, overlay, browser: None, bounds: Rect::default(), visible: o.visible, _devtools: None },
        )
    });
    set_visible(id, o.visible);
    Some(id)
}

pub fn destroy_view(id: ViewId) {
    let Some(rec) = VIEWS.with(|v| v.borrow_mut().remove(&id)) else { return };
    if let Some(b) = &rec.browser {
        crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).remove(&b.identifier());
        if let Some(h) = b.host() {
            h.close_browser(1);
        }
    }
    match rec.placement {
        Placement::Overlay => {
            if let Some(c) = rec.overlay {
                c.destroy();
            }
        }
        Placement::Page => {
            let panel = WINDOWS.with(|w| w.borrow().get(&rec.win).and_then(|r| r.page.as_ref().map(|(p, _)| p.clone())));
            if let Some(p) = panel {
                p.remove_child_view(Some(&mut View::from(&rec.view)));
            }
            relayout_page(rec.win);
        }
        Placement::Chrome => {
            let w = WINDOWS.with(|w| w.borrow().get(&rec.win).map(|r| r.window.clone()));
            if let Some(w) = w {
                w.remove_child_view(Some(&mut View::from(&rec.view)));
            }
        }
    }
}

/// The page layer covers the visible page views; each sits inside it.
fn relayout_page(win: WinId) {
    let views: Vec<(BrowserView, Rect)> = VIEWS.with(|v| {
        v.borrow().values().filter(|r| r.win == win && r.placement == Placement::Page && r.visible).map(|r| (r.view.clone(), r.bounds)).collect()
    });
    let area = views.iter().map(|(_, b)| *b).reduce(|a, b| {
        let (x, y) = (a.x.min(b.x), a.y.min(b.y));
        Rect { x, y, w: (a.x + a.w).max(b.x + b.w) - x, h: (a.y + a.h).max(b.y + b.h) - y }
    });
    WINDOWS.with(|w| {
        let mut w = w.borrow_mut();
        let Some(rec) = w.get_mut(&win) else { return };
        let Some((_, c)) = &rec.page else { return };
        match area {
            Some(a) => {
                c.set_bounds(Some(&cef_rect(a)));
                c.set_visible(1);
                rec.page_rect = a;
                for (v, b) in &views {
                    View::from(v).set_bounds(Some(&cef_rect(Rect { x: b.x - a.x, y: b.y - a.y, ..*b })));
                }
            }
            None => c.set_visible(0),
        }
    });
}

/// Place a view (window layout pixels). The chrome always fills its window.
pub fn set_bounds(id: ViewId, b: Rect) {
    let Some((win, placement, overlay)) = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let r = v.get_mut(&id)?;
        r.bounds = b;
        Some((r.win, r.placement, r.overlay.clone()))
    }) else {
        return;
    };
    match placement {
        Placement::Overlay => {
            if let Some(c) = overlay {
                c.set_bounds(Some(&cef_rect(b)));
            }
        }
        Placement::Page => relayout_page(win),
        Placement::Chrome => {}
    }
}

pub fn set_visible(id: ViewId, on: bool) {
    let Some((win, placement, overlay, view)) = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let r = v.get_mut(&id)?;
        r.visible = on;
        Some((r.win, r.placement, r.overlay.clone(), r.view.clone()))
    }) else {
        return;
    };
    match placement {
        Placement::Overlay => {
            if let Some(c) = overlay {
                c.set_visible(on as i32);
            }
        }
        Placement::Page => {
            View::from(&view).set_visible(on as i32);
            relayout_page(win);
        }
        Placement::Chrome => View::from(&view).set_visible(on as i32),
    }
}

/// Bring a page view above its siblings (overlays keep creation order).
pub fn raise(id: ViewId) {
    let Some((win, placement, view)) = VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.win, r.placement, r.view.clone()))) else { return };
    if placement == Placement::Page {
        let panel = WINDOWS.with(|w| w.borrow().get(&win).and_then(|r| r.page.as_ref().map(|(p, _)| p.clone())));
        if let Some(p) = panel {
            p.reorder_child_view(Some(&mut View::from(&view)), -1);
        }
    }
}

fn browser_of(id: ViewId) -> Option<Browser> {
    VIEWS.with(|v| v.borrow().get(&id).and_then(|r| r.browser.clone().or_else(|| r.view.browser())))
}

pub fn focus(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.set_focus(1);
    }
}

pub fn load_url(id: ViewId, url: &str) {
    if let Some(f) = browser_of(id).and_then(|b| b.main_frame()) {
        f.load_url(Some(&s(url)));
    }
}

pub fn view_url(id: ViewId) -> Option<String> {
    browser_of(id).and_then(|b| b.main_frame()).map(|f| CefString::from(&f.url()).to_string())
}

pub fn eval(id: ViewId, js: &str) {
    if let Some(f) = browser_of(id).and_then(|b| b.main_frame()) {
        f.execute_java_script(Some(&s(js)), None, 0);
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
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        // Chromium's zoom level: 1.2^level = factor.
        h.set_zoom_level(factor.max(0.01).ln() / 1.2f64.ln());
    }
}

pub fn set_muted(id: ViewId, on: bool) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.set_audio_muted(on as i32);
    }
}

pub fn print(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.print();
    }
}

pub fn dev_tools(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.show_dev_tools(Some(&WindowInfo::default()), None, None, None);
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

fn send_devtools(id: ViewId, method: &str, params: Value, request: u64, is_eval: bool) -> bool {
    let Some(host) = browser_of(id).and_then(|b| b.host()) else { return false };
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
    let msg = json!({"id": msg_id, "method": method, "params": params}).to_string();
    host.send_dev_tools_message(Some(msg.as_bytes())) != 0
}

wrap_dev_tools_message_observer! {
    struct DevtoolsResults {
        view: ViewId,
    }

    impl DevToolsMessageObserver {
        fn on_dev_tools_method_result(&self, _browser: Option<&mut Browser>, message_id: i32, success: i32, result: Option<&[u8]>) {
            let Some((request, is_eval)) = PENDING.with(|p| p.borrow_mut().remove(&(self.view, message_id))) else { return };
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
            crate::emit(Event::Title(self.id, title.map(CefString::to_string).unwrap_or_default()));
        }

        fn on_address_change(&self, _browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, url: Option<&CefString>) {
            if frame.map(|f| f.is_main() != 0).unwrap_or(false) {
                crate::emit(Event::Url(self.id, url.map(CefString::to_string).unwrap_or_default()));
            }
        }

        fn on_favicon_urlchange(&self, _browser: Option<&mut Browser>, icon_urls: Option<&mut CefStringList>) {
            let list: Vec<String> = icon_urls.map(|l| l.clone().into_iter().map(|x| x.to_string()).collect()).unwrap_or_default();
            crate::emit(Event::Favicon(self.id, list));
        }

        fn on_fullscreen_mode_change(&self, _browser: Option<&mut Browser>, fullscreen: i32) {
            crate::emit(Event::Fullscreen(self.id, fullscreen != 0));
        }
    }
}

wrap_load_handler! {
    struct Loads {
        id: ViewId,
    }

    impl LoadHandler {
        fn on_loading_state_change(&self, _browser: Option<&mut Browser>, is_loading: i32, can_go_back: i32, can_go_forward: i32) {
            crate::emit(Event::Loading { view: self.id, loading: is_loading != 0, can_back: can_go_back != 0, can_forward: can_go_forward != 0 });
        }

        fn on_load_end(&self, _browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, http_status_code: i32) {
            let Some(f) = frame else { return };
            if f.is_main() != 0 {
                crate::emit(Event::LoadEnd(self.id, CefString::from(&f.url()).to_string(), http_status_code));
            }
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
            crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).insert(b.identifier(), self.id);
            VIEWS.with(|v| {
                if let Some(r) = v.borrow_mut().get_mut(&self.id) {
                    r.browser = Some(b.clone());
                }
            });
            crate::emit(Event::Created(self.id));
        }

        fn on_before_popup(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut cef::Frame>,
            _popup_id: i32,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            _user_gesture: i32,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut i32>,
        ) -> i32 {
            // The shell opens it as a tab; the engine never makes a popup window.
            crate::emit(Event::NewWindow(self.id, target_url.map(CefString::to_string).unwrap_or_default()));
            1
        }

        fn on_before_close(&self, browser: Option<&mut Browser>) {
            if let Some(b) = browser {
                crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).remove(&b.identifier());
            }
            crate::emit(Event::Closed(self.id));
        }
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
            if e.type_ != KeyEventType::RAWKEYDOWN {
                return 0;
            }
            let m = e.modifiers;
            let key = Key { ctrl: m & 4 != 0, shift: m & 2 != 0, alt: m & 8 != 0, vk: e.windows_key_code as u32 };
            crate::deliver_key_now(Event::Key(self.id, key)) as i32
        }
    }
}

wrap_audio_handler! {
    struct Audio {
        id: ViewId,
    }

    impl AudioHandler {
        fn on_audio_stream_started(&self, _browser: Option<&mut Browser>, _params: Option<&AudioParameters>, _channels: i32) {
            crate::emit(Event::Audio(self.id, true));
        }

        fn on_audio_stream_stopped(&self, _browser: Option<&mut Browser>) {
            crate::emit(Event::Audio(self.id, false));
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
    struct Handlers {
        id: ViewId,
        win: WinId,
    }

    impl Client {
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(Display::new(self.id))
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

        fn audio_handler(&self) -> Option<AudioHandler> {
            Some(Audio::new(self.id))
        }

        fn drag_handler(&self) -> Option<DragHandler> {
            Some(Drags::new(self.win))
        }
    }
}
