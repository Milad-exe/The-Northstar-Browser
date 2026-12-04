//! Popup windows: a browser view in its own frameless, parented window —
//! a real native window, so the OS can round its corners and give it a
//! shadow (views inside one window cannot be rounded or see-through).

use std::{cell::RefCell, collections::HashMap};

use cef::*;

use crate::{Rect, WinId};

thread_local! {
    static POPUPS: RefCell<HashMap<u32, Window>> = RefCell::new(HashMap::new());
    static NEXT: std::cell::Cell<u32> = const { std::cell::Cell::new(1) };
    /// Overlay hosts by their window id → the holder they show.
    static HOSTS: RefCell<HashMap<i32, Window>> = RefCell::new(HashMap::new());
}

/// Round a popup's corners (the system also gives it its shadow and edge).
#[cfg(windows)]
fn round(window: &Window) {
    use windows::Win32::{Foundation::HWND, Graphics::Dwm::*};
    let hwnd = HWND(crate::views::handle_bits(window.window_handle()) as _);
    let pref = DWMWCP_ROUND;
    // SAFETY: a live window handle and a correctly sized attribute value.
    if let Err(e) = unsafe { DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &pref as *const _ as _, std::mem::size_of_val(&pref) as u32) } {
        log::debug!("engine: popup corners: {e}");
    }
}

/// macOS: Core Animation rounds the content view (corners.rs; untested).
#[cfg(target_os = "macos")]
fn round(window: &Window) {
    crate::corners::mac::round_window(crate::views::handle_bits(window.window_handle()), RADIUS);
}

/// Linux: the shape follows the window's size ([`reshape`]).
#[cfg(not(any(windows, target_os = "macos")))]
fn round(_window: &Window) {}

/// The corner radius off Windows, in layout pixels (Windows 11's own is 8).
#[cfg(not(windows))]
const RADIUS: f64 = 8.0;

/// Linux (X11): shape the window to its new size, rounded (corners.rs;
/// untested). Elsewhere the corners do not depend on the size.
#[cfg(target_os = "linux")]
fn reshape(window: &Window, bounds: &cef::Rect) {
    let s = window.display().map(|d| d.device_scale_factor() as f64).unwrap_or(1.0);
    let (w, h) = ((bounds.width as f64 * s).round() as i32, (bounds.height as f64 * s).round() as i32);
    crate::corners::x11::shape(crate::views::handle_bits(window.window_handle()) as u64, w, h, (RADIUS * s).round() as i32);
}

#[cfg(not(target_os = "linux"))]
fn reshape(_window: &Window, _bounds: &cef::Rect) {}

/// Fade an overlay's window in as it shows (layered alpha, ~120 ms), unless
/// Windows' "Show animations" is off. The layered style goes again at the
/// end, so a shown panel composes as before.
#[cfg(windows)]
pub(crate) fn fade_in(window: &Window) {
    use windows::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{GetWindowLongPtrW, SetLayeredWindowAttributes, SetWindowLongPtrW, SystemParametersInfoW, GWL_EXSTYLE, LWA_ALPHA, SPI_GETCLIENTAREAANIMATION, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS, WS_EX_LAYERED},
    };
    let mut animate = windows::core::BOOL(1);
    // SAFETY: reads one BOOL setting into `animate`.
    if unsafe { SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, Some(&mut animate as *mut _ as _), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) }.is_ok() && !animate.as_bool() {
        window.show();
        return;
    }
    let h = crate::views::handle_bits(window.window_handle());
    let hwnd = HWND(h as _);
    // SAFETY: a live window of this thread.
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | WS_EX_LAYERED.0 as isize);
        if let Err(e) = SetLayeredWindowAttributes(hwnd, Default::default(), 0, LWA_ALPHA) {
            log::debug!("engine: panel fade: {e}");
        }
    }
    window.show();
    const STEPS: i64 = 6;
    for k in 1..=STEPS {
        let w = window.clone();
        crate::cef_app::post_fn_delayed_local(
            Box::new(move || {
                let hwnd = HWND(crate::views::handle_bits(w.window_handle()) as _);
                // SAFETY: as above; a window closed meanwhile only fails.
                unsafe {
                    if k < STEPS {
                        let _ = SetLayeredWindowAttributes(hwnd, Default::default(), (255 * k / STEPS) as u8, LWA_ALPHA);
                    } else {
                        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex & !(WS_EX_LAYERED.0 as isize));
                    }
                }
            }),
            k * 20,
        );
    }
}

#[cfg(not(windows))]
pub(crate) fn fade_in(window: &Window) {
    window.show();
}

// An overlay's window: frameless, parented to its browser window as a menu
// (never clipped to it, no taskbar button), hidden until shown.
wrap_window_delegate! {
    struct Host {
        parent: Window,
        holder: Panel,
        activatable: bool,
    }

    impl ViewDelegate {}

    impl PanelDelegate {}

    impl WindowDelegate {
        fn on_window_created(&self, window: Option<&mut Window>) {
            let Some(window) = window else { return };
            window.add_child_view(Some(&mut View::from(&self.holder)));
            // Windows can list a panel's window on its own (the taskbar's
            // previews, Alt+Tab): it shows Northstar's icon, not Chromium's.
            crate::views::apply_icon(window);
            round(window);
            HOSTS.with(|h| h.borrow_mut().insert(window.id(), window.clone()));
        }

        fn on_window_destroyed(&self, window: Option<&mut Window>) {
            if let Some(w) = window {
                HOSTS.with(|h| h.borrow_mut().remove(&w.id()));
            }
        }

        fn on_window_bounds_changed(&self, window: Option<&mut Window>, new_bounds: Option<&cef::Rect>) {
            if let (Some(w), Some(b)) = (window, new_bounds) {
                reshape(w, b);
            }
        }

        fn on_window_activation_changed(&self, window: Option<&mut Window>, active: i32) {
            if active == 0 {
                if let Some(win) = window.and_then(|w| crate::views::owner_of_popup(w)) {
                    crate::views::focus_left(win);
                }
            }
        }

        fn parent_window(&self, _window: Option<&mut Window>, is_menu: Option<&mut i32>, can_activate: Option<&mut i32>) -> Option<Window> {
            if let Some(m) = is_menu {
                *m = 1;
            }
            if let Some(a) = can_activate {
                *a = self.activatable as i32;
            }
            Some(self.parent.clone())
        }

        fn initial_show_state(&self, _window: Option<&mut Window>) -> ShowState {
            ShowState::HIDDEN
        }

        fn is_frameless(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn can_resize(&self, _window: Option<&mut Window>) -> i32 {
            0
        }

        fn can_maximize(&self, _window: Option<&mut Window>) -> i32 {
            0
        }

        fn can_minimize(&self, _window: Option<&mut Window>) -> i32 {
            0
        }

        fn window_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }
    }
}

/// Make an overlay's popup window around `holder`, over `parent`.
pub(crate) fn create(parent: Window, holder: Panel, activatable: bool) -> Option<Window> {
    let mut d = Host::new(parent, holder, activatable);
    window_create_top_level(Some(&mut d))
}

/// Give every panel window made so far the app icon (it was set after them).
pub(crate) fn apply_icon_all() {
    let all: Vec<Window> = HOSTS.with(|h| h.borrow().values().cloned().collect::<Vec<_>>()).into_iter().chain(POPUPS.with(|p| p.borrow().values().cloned().collect::<Vec<_>>())).collect();
    for w in all {
        crate::views::apply_icon(&w);
    }
}

/// An overlay's window is closing.
pub(crate) fn forget(window: &Window) {
    HOSTS.with(|h| h.borrow_mut().remove(&window.id()));
}

wrap_window_delegate! {
    struct PopupFrame {
        id: u32,
        parent: Window,
        bounds: cef::Rect,
        url: String,
        activatable: bool,
    }

    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: self.bounds.width, height: self.bounds.height }
        }
    }

    impl PanelDelegate {}

    impl WindowDelegate {
        fn on_window_created(&self, window: Option<&mut Window>) {
            let Some(window) = window else { return };
            let mut delegate = PopupBrowser::new();
            let settings = BrowserSettings { background_color: 0xff20_2020, ..Default::default() };
            if let Some(view) = browser_view_create(None, Some(&CefString::from(self.url.as_str())), Some(&settings), None, None, Some(&mut delegate)) {
                window.add_child_view(Some(&mut View::from(&view)));
            }
            crate::views::apply_icon(window);
            POPUPS.with(|p| p.borrow_mut().insert(self.id, window.clone()));
            window.show();
        }

        fn parent_window(&self, _window: Option<&mut Window>, is_menu: Option<&mut i32>, can_activate: Option<&mut i32>) -> Option<Window> {
            if let Some(m) = is_menu {
                *m = 1;
            }
            if let Some(a) = can_activate {
                *a = self.activatable as i32;
            }
            Some(self.parent.clone())
        }

        fn initial_bounds(&self, _window: Option<&mut Window>) -> cef::Rect {
            self.bounds.clone()
        }

        fn is_frameless(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn can_resize(&self, _window: Option<&mut Window>) -> i32 {
            0
        }

        fn window_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }

        fn can_maximize(&self, _window: Option<&mut Window>) -> i32 {
            0
        }

        fn can_minimize(&self, _window: Option<&mut Window>) -> i32 {
            0
        }
    }
}

wrap_browser_view_delegate! {
    struct PopupBrowser {}

    impl ViewDelegate {}

    impl BrowserViewDelegate {
        fn browser_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }
    }
}

/// Open `url` in a popup window over `parent` at `screen` (screen DIPs).
pub fn create_popup(parent: WinId, url: &str, screen: Rect, activatable: bool) -> Option<u32> {
    let parent = crate::views::cef_window(parent)?;
    let id = NEXT.with(|n| n.replace(n.get() + 1));
    let bounds = cef::Rect { x: screen.x as i32, y: screen.y as i32, width: screen.w as i32, height: screen.h as i32 };
    let mut d = PopupFrame::new(id, parent, bounds, url.to_string(), activatable);
    window_create_top_level(Some(&mut d))?;
    Some(id)
}

/// The popup's native window handle, once it is shown.
pub fn popup_handle(id: u32) -> Option<usize> {
    POPUPS.with(|p| p.borrow().get(&id).map(|w| crate::views::handle_bits(w.window_handle())))
}

pub fn close_popup(id: u32) {
    if let Some(w) = POPUPS.with(|p| p.borrow_mut().remove(&id)) {
        w.close();
    }
}

/// Whether the browser window has the keyboard (is the active window).
pub fn window_active(win: crate::WinId) -> bool {
    crate::views::cef_window(win).map(|w| w.is_active() != 0).unwrap_or(false)
}

/// Whether a popup is the active window.
pub fn popup_active(id: u32) -> bool {
    POPUPS.with(|p| p.borrow().get(&id).map(|w| w.is_active() != 0).unwrap_or(false))
}
