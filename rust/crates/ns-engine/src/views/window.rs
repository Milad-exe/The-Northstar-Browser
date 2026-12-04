//! Browser windows: their delegates, size and state, icon and title.

use super::*;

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
    pub(super) struct Holder {}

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

pub(super) fn with_window<T>(win: WinId, f: impl FnOnce(&Window) -> T) -> Option<T> {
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
    crate::popup::apply_icon_all();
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
pub(super) fn name_window(id: ViewId) {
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
