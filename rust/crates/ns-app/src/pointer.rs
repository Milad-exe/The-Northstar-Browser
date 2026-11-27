//! The real cursor, for the polls that follow a drag or a hover the pages
//! cannot report (the compact-mode peek, sidebar and divider drags, tabs and
//! bookmarks dragged between windows, menus placed at the pointer).
//!
//! Windows asks Win32 (`GetCursorPos`, `GetAsyncKeyState`, `WindowFromPoint`).
//! macOS asks Quartz (`CGEvent`'s location, `CGEventSource`'s button state);
//! Linux asks X11 (`XQueryPointer`, loaded at run time) — under a Wayland
//! session without XWayland there is no pointer to ask and every call says
//! None, so the drags end at once and the peek stays as it is. The macOS
//! and Linux paths are written but untested (no build there yet).

use crate::{app::App, view::Window};

/// The cursor within `win`'s client area, in its layout pixels.
#[cfg(windows)]
pub fn cursor_in(win: &Window) -> Option<(f64, f64)> {
    use windows::Win32::{
        Foundation::{HWND, POINT},
        Graphics::Gdi::ClientToScreen,
        UI::WindowsAndMessaging::GetCursorPos,
    };
    let (mut cur, mut origin) = (POINT::default(), POINT::default());
    // SAFETY: both calls only write the POINTs passed; the handle is the
    // window's own.
    unsafe {
        GetCursorPos(&mut cur).ok()?;
        if !ClientToScreen(HWND(win.hwnd() as _), &mut origin).as_bool() {
            return None;
        }
    }
    let s = win.scale_factor();
    Some(((cur.x - origin.x) as f64 / s, (cur.y - origin.y) as f64 / s))
}

/// macOS: Quartz reports points from the top-left of the main display,
/// the same space as the window's origin (layout pixels are points).
#[cfg(target_os = "macos")]
pub fn cursor_in(win: &Window) -> Option<(f64, f64)> {
    let (x, y) = mac::cursor()?;
    let (ox, oy) = win.origin();
    Some((x - ox, y - oy))
}

/// Linux: X11 reports device pixels on the root window; the window's origin
/// is in layout pixels (device pixels over the scale).
#[cfg(target_os = "linux")]
pub fn cursor_in(win: &Window) -> Option<(f64, f64)> {
    let (x, y, _) = x11::pointer()?;
    let s = win.scale_factor();
    let (ox, oy) = win.origin();
    Some((x / s - ox, y / s - oy))
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub fn cursor_in(_win: &Window) -> Option<(f64, f64)> {
    None
}

/// The primary button is held (honouring swapped buttons).
#[cfg(windows)]
pub fn button_down() -> Option<bool> {
    use windows::Win32::UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
        WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON},
    };
    // SAFETY: plain queries of input state.
    unsafe {
        let key = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_RBUTTON } else { VK_LBUTTON };
        Some(GetAsyncKeyState(key.0 as i32) as u16 & 0x8000 != 0)
    }
}

#[cfg(target_os = "macos")]
pub fn button_down() -> Option<bool> {
    Some(mac::left_down())
}

/// X11's Button1 is the primary button (a swap is done in its button map).
#[cfg(target_os = "linux")]
pub fn button_down() -> Option<bool> {
    x11::pointer().map(|(_, _, held)| held)
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub fn button_down() -> Option<bool> {
    None
}

/// The browser window drawn under the cursor. Windows knows the stacking
/// (`WindowFromPoint`); elsewhere the windows containing the cursor are
/// taken in order of last focus (the front one is the last focused).
#[cfg(windows)]
pub fn window_under_cursor(app: &App) -> Option<u32> {
    use windows::Win32::{
        Foundation::POINT,
        UI::WindowsAndMessaging::{GetAncestor, GetCursorPos, WindowFromPoint, GA_ROOT},
    };
    let mut cur = POINT::default();
    // SAFETY: plain queries; the POINT is ours.
    let root = unsafe {
        GetCursorPos(&mut cur).ok()?;
        GetAncestor(WindowFromPoint(cur), GA_ROOT)
    };
    app.windows.iter().find(|(_, x)| x.window.hwnd() == root.0 as isize).map(|(k, _)| *k)
}

#[cfg(not(windows))]
pub fn window_under_cursor(app: &App) -> Option<u32> {
    let over = |w: &u32| {
        app.windows.get(w).is_some_and(|x| {
            let (cw, ch) = x.window.content_size();
            cursor_in(&x.window).is_some_and(|(px, py)| px >= 0.0 && py >= 0.0 && px < cw && py < ch)
        })
    };
    crate::features::links::last_focused(app).filter(over).or_else(|| app.windows.keys().copied().find(over))
}

#[cfg(target_os = "macos")]
mod mac {
    use core_graphics::{
        event::CGEvent,
        event_source::{CGEventSource, CGEventSourceStateID},
    };

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        /// `CGEventSourceButtonState` (not wrapped by core-graphics).
        fn CGEventSourceButtonState(state: CGEventSourceStateID, button: u32) -> bool;
    }

    /// kCGMouseButtonLeft.
    const LEFT: u32 = 0;

    /// The cursor, in points from the main display's top-left.
    pub fn cursor() -> Option<(f64, f64)> {
        let source = CGEventSource::new(CGEventSourceStateID::CombinedSessionState).ok()?;
        let p = CGEvent::new(source).ok()?.location();
        Some((p.x, p.y))
    }

    pub fn left_down() -> bool {
        // SAFETY: a plain query of input state.
        unsafe { CGEventSourceButtonState(CGEventSourceStateID::CombinedSessionState, LEFT) }
    }
}

#[cfg(target_os = "linux")]
mod x11 {
    use std::sync::OnceLock;

    use x11_dl::xlib::{Button1Mask, Display, Xlib};

    /// libX11 and a display connection of our own, opened once (no X
    /// server: None for good).
    struct Conn {
        xlib: Xlib,
        display: *mut Display,
    }

    // SAFETY: the connection is only used from the UI thread, one call at
    // a time (Xlib's own lock is not needed for that).
    unsafe impl Send for Conn {}
    unsafe impl Sync for Conn {}

    fn conn() -> Option<&'static Conn> {
        static CONN: OnceLock<Option<Conn>> = OnceLock::new();
        CONN.get_or_init(|| {
            let xlib = Xlib::open().map_err(|e| log::warn!("pointer: no libX11: {e}")).ok()?;
            // SAFETY: XOpenDisplay(NULL) opens $DISPLAY or returns null.
            let display = unsafe { (xlib.XOpenDisplay)(std::ptr::null()) };
            if display.is_null() {
                log::warn!("pointer: no X display (a Wayland session without XWayland?)");
                return None;
            }
            Some(Conn { xlib, display })
        })
        .as_ref()
    }

    /// The pointer on the root window (device pixels) and whether Button1
    /// is held.
    pub fn pointer() -> Option<(f64, f64, bool)> {
        let c = conn()?;
        let (mut root, mut child) = (0, 0);
        let (mut rx, mut ry, mut wx, mut wy, mut mask) = (0, 0, 0, 0, 0u32);
        // SAFETY: a live display; every out-pointer is ours.
        let ok = unsafe {
            let r = (c.xlib.XDefaultRootWindow)(c.display);
            (c.xlib.XQueryPointer)(c.display, r, &mut root, &mut child, &mut rx, &mut ry, &mut wx, &mut wy, &mut mask)
        };
        (ok != 0).then_some((rx as f64, ry as f64, mask & Button1Mask != 0))
    }
}
