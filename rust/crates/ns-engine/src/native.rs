//! Page views as native child windows (Windows).
//!
//! A Views browser view is drawn inside its window's compositor tree, where
//! CEF offers no clip, so a tab could only be square. A browser made as a
//! *native child window* of the browser window (`WindowInfo::set_as_child`)
//! is a window of its own: Windows clips it to a region, so the page card's
//! corners are cut for real (no colour painted over them). It moves with
//! its parent for free, sits above the Views-drawn chrome, and under the
//! overlays' popup windows. A region is a pixel mask, so the curve is not
//! anti-aliased.
//!
//! Positions are window layout pixels (DIPs) from the shell, turned into the
//! parent's device pixels here. Elsewhere, page views stay Views views (see
//! views.rs); macOS would do the same with an `NSView` child and its layer's
//! corner radius, Linux with an X11 child and a shape mask.

use cef::*;
// Some of these serve only the smoke run's hooks (the `dev` feature).
#[cfg_attr(not(feature = "dev"), allow(unused_imports))]
use windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{CreateRectRgn, CreateRoundRectRgn, DeleteObject, GetWindowRgn, PtInRegion, SetWindowRgn},
    UI::{
        HiDpi::GetDpiForWindow,
        WindowsAndMessaging::{
            DestroyWindow, GetClientRect, GetWindow, SetParent, SetWindowPos, ShowWindow, GW_CHILD, GW_HWNDNEXT, HWND_BOTTOM, HWND_TOP,
            SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
            SW_HIDE, SW_SHOWNA, WS_CHILD, WS_CLIPCHILDREN, WS_CLIPSIBLINGS,
        },
    },
};

use crate::Rect;

fn hwnd(h: usize) -> HWND {
    HWND(h as _)
}

/// The browser's own window, once it exists.
pub(crate) fn browser_hwnd(b: &Browser) -> Option<usize> {
    let h = crate::views::handle_bits(b.host()?.window_handle());
    (h != 0).then_some(h)
}

fn scale(parent: usize) -> f64 {
    // SAFETY: a window handle; 0 for a dead one.
    let dpi = unsafe { GetDpiForWindow(hwnd(parent)) };
    if dpi == 0 {
        1.0
    } else {
        dpi as f64 / 96.0
    }
}

fn px(r: Rect, s: f64) -> (i32, i32, i32, i32) {
    let x = (r.x * s).round() as i32;
    let y = (r.y * s).round() as i32;
    (x, y, ((r.x + r.w) * s).round() as i32 - x, ((r.y + r.h) * s).round() as i32 - y)
}

/// Make a page browser as a hidden child window of `parent`; it is placed
/// and shown once it exists ([`apply`] from `on_after_created`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn create(
    parent: usize,
    client: &mut Client,
    url: &str,
    settings: &BrowserSettings,
    extra: Option<&mut DictionaryValue>,
    ctx: Option<&mut RequestContext>,
) -> bool {
    let mut info = WindowInfo::default().set_as_child(sys::HWND(parent as _), &cef::Rect { x: 0, y: 0, width: 1, height: 1 });
    // Hidden until placed: a 1×1 page at the corner would flash.
    info.style = WS_CHILD.0 | WS_CLIPCHILDREN.0 | WS_CLIPSIBLINGS.0;
    info.runtime_style = RuntimeStyle::ALLOY;
    watch_stacking();
    browser_host_create_browser(Some(&info), Some(client), Some(&CefString::from(url)), Some(settings), extra, ctx) != 0
}

/// Put a page browser where the shell wants it: bounds, rounded corners,
/// shown or hidden. `last` remembers the region's size so an unchanged one
/// is not rebuilt (which would repaint the page).
pub(crate) fn apply(child: usize, parent: usize, bounds: Rect, radius: f64, visible: bool, last: &mut Option<(i32, i32, i32)>) {
    let s = scale(parent);
    let (x, y, w, h) = px(bounds, s);
    let h_child = hwnd(child);
    // SAFETY: plain window calls on live handles (a dead one fails harmlessly).
    unsafe {
        if let Err(e) = SetWindowPos(h_child, None, x, y, w.max(1), h.max(1), SWP_NOZORDER | SWP_NOACTIVATE) {
            log::debug!("engine: page placement: {e}");
        }
        let r = (radius * s).round() as i32;
        let key = (w, h, r);
        if *last != Some(key) {
            *last = Some(key);
            if r > 0 {
                // A round-rect region's ellipse is given by its diameter;
                // the extra pixel makes the right and bottom edges inclusive.
                let rgn = CreateRoundRectRgn(0, 0, w + 1, h + 1, 2 * r, 2 * r);
                SetWindowRgn(h_child, Some(rgn), true);
            } else {
                SetWindowRgn(h_child, None, true);
            }
        }
        let _ = ShowWindow(h_child, if visible { SW_SHOWNA } else { SW_HIDE });
    }
    if visible {
        lower_chrome_input(parent);
    }
}

/// The chrome's own windows, children covering the whole browser window:
/// its input window (`Chrome_RenderWidgetHostHWND`) and the one its GPU
/// output is shown in (`Intermediate D3D Window`, which Chromium makes, and
/// may make again after a display or graphics reset, at the top).
const CHROME_CLASSES: [&str; 2] = ["Chrome_RenderWidgetHostHWND", "Intermediate D3D Window"];
/// A page's window: a windowed browser's, or an off-screen page's input window.
const PAGE_CLASSES: [&str; 2] = ["CefBrowserWindow", crate::osr::CLASS_NAME];

/// The chrome's windows go under the page windows. Above them, the chrome's
/// input window took the page's clicks and its output window painted the
/// chrome's empty card over the page, which stayed blank until a tab switch
/// stacked them again. Kept at the bottom, they still take the clicks and
/// show the chrome everywhere outside the page card. Nothing moves when the
/// order is right already.
pub(crate) fn lower_chrome_input(parent: usize) {
    // SAFETY: walking the parent's own child windows, top first.
    let children: Vec<(HWND, String)> = unsafe {
        let mut v = Vec::new();
        let mut c = GetWindow(hwnd(parent), GW_CHILD).unwrap_or_default();
        while !c.is_invalid() {
            v.push((c, class_of(c)));
            c = GetWindow(c, GW_HWNDNEXT).unwrap_or_default();
        }
        v
    };
    let Some(lowest_page) = children.iter().rposition(|(_, k)| PAGE_CLASSES.contains(&k.as_str())) else { return };
    for (h, k) in &children[..lowest_page] {
        if CHROME_CLASSES.contains(&k.as_str()) {
            // SAFETY: a child window of the parent.
            if let Err(e) = unsafe { SetWindowPos(*h, Some(HWND_BOTTOM), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) } {
                log::warn!("engine: lowering the chrome's {k}: {e}");
            }
        }
    }
}

/// Watch for Chromium restacking the chrome's windows over the pages (a
/// window shown, or a window's children reordered) and put them back under.
/// Out of context: the events come to this (the UI) thread's message loop.
/// Every process's: the output window is the GPU process's; only events in
/// a window of ours are acted on.
pub(crate) fn watch_stacking() {
    use std::sync::Once;
    use windows::Win32::{
        System::Threading::GetCurrentProcessId,
        UI::{
            Accessibility::{SetWinEventHook, HWINEVENTHOOK},
            WindowsAndMessaging::{GetAncestor, GetWindowThreadProcessId, EVENT_OBJECT_REORDER, EVENT_OBJECT_SHOW, GA_ROOT, OBJID_WINDOW, WINEVENT_OUTOFCONTEXT},
        },
    };
    unsafe extern "system" fn on_event(_: HWINEVENTHOOK, event: u32, h: HWND, object: i32, child: i32, _: u32, _: u32) {
        // A window shown (its own show, not a part's), or windows
        // reordered: its browser window is checked (a no-op when in order).
        if h.is_invalid() || (event != EVENT_OBJECT_REORDER && (object != OBJID_WINDOW.0 || child != 0)) {
            return;
        }
        let root = GetAncestor(h, GA_ROOT);
        let mut pid = 0;
        if !root.is_invalid() && GetWindowThreadProcessId(root, Some(&mut pid)) != 0 && pid == GetCurrentProcessId() {
            lower_chrome_input(root.0 as usize);
        }
    }
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        // SAFETY: an out-of-context hook for this process's own windows.
        let hook = unsafe { SetWinEventHook(EVENT_OBJECT_SHOW, EVENT_OBJECT_REORDER, None, Some(on_event), 0, 0, WINEVENT_OUTOFCONTEXT) };
        if hook.is_invalid() {
            log::warn!("engine: watching the page windows' stacking: no event hook");
        } else {
            log::debug!("engine: watching the page windows' stacking");
        }
    });
}

/// Over its sibling page windows.
pub(crate) fn raise(child: usize) {
    // SAFETY: a window handle.
    unsafe {
        let _ = SetWindowPos(hwnd(child), Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

/// Into another browser window (the page lives on).
pub(crate) fn reparent(child: usize, parent: usize) -> bool {
    // SAFETY: window handles.
    unsafe { SetParent(hwnd(child), Some(hwnd(parent))).is_ok() }
}

thread_local! {
    /// Browsers asked to close (by identifier) → the window to destroy when
    /// CEF agrees (DoClose).
    static CLOSING: std::cell::RefCell<std::collections::HashMap<i32, usize>> = std::cell::RefCell::new(std::collections::HashMap::new());
}

/// Close a page browser the way CEF asks for a windowed one: hidden at
/// once, `CloseBrowser`, and its window destroyed from `DoClose`
/// ([`do_close`]); on_before_close follows.
pub(crate) fn close(b: &Browser, child: usize) {
    // SAFETY: a window handle this engine made.
    unsafe {
        let _ = ShowWindow(hwnd(child), SW_HIDE);
    }
    CLOSING.with(|c| c.borrow_mut().insert(b.identifier(), child));
    if let Some(h) = b.host() {
        h.close_browser(1);
    }
}

/// From `DoClose`: a page browser closing finishes by its window going.
/// Returns whether this was one.
pub(crate) fn do_close(b: &Browser) -> bool {
    let Some(child) = CLOSING.with(|c| c.borrow_mut().remove(&b.identifier())) else { return false };
    // Not inside CEF's callback.
    crate::cef_app::post_fn(Box::new(move || {
        // SAFETY: the browser's own window, which CEF has let go of.
        if let Err(e) = unsafe { DestroyWindow(hwnd(child)) } {
            log::debug!("engine: closing a page window: {e}");
        }
    }));
    true
}

/// Whether a page window is clipped to a rounded shape: its very corner is
/// outside its region and its middle inside.
#[cfg(feature = "dev")]
pub(crate) fn is_rounded(child: usize) -> bool {
    let mut r = RECT::default();
    // SAFETY: a window handle; the region made here is freed here.
    unsafe {
        if GetClientRect(hwnd(child), &mut r).is_err() {
            return false;
        }
        let rgn = CreateRectRgn(0, 0, 0, 0);
        // 0 = no region (ERROR).
        let has = GetWindowRgn(hwnd(child), rgn).0 != 0;
        let out = has && !PtInRegion(rgn, 0, 0).as_bool() && PtInRegion(rgn, r.right / 2, r.bottom / 2).as_bool();
        let _ = DeleteObject(rgn.into());
        out
    }
}

fn class_of(h: HWND) -> String {
    let mut buf = [0u16; 64];
    // SAFETY: a window handle and a sized buffer.
    let n = unsafe { windows::Win32::UI::WindowsAndMessaging::GetClassNameW(h, &mut buf) }.max(0) as usize;
    String::from_utf16_lossy(&buf[..n])
}

/// Whether `h` is inside a page's native window (a `CefBrowserWindow`).
fn in_page(mut h: HWND) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::GetParent;
    for _ in 0..8 {
        if h.is_invalid() {
            return false;
        }
        let c = class_of(h);
        if c == "CefBrowserWindow" || c == crate::osr::CLASS_NAME {
            return true;
        }
        // SAFETY: a window handle.
        h = unsafe { GetParent(h) }.unwrap_or_default();
    }
    false
}

/// A press somewhere in a browser window (from the UI thread's mouse hook,
/// before the press is delivered). When a page window holds the keyboard
/// and the press lands on the chrome (its input window, directly under the
/// browser window), the keyboard goes back to the chrome first: the Views
/// focus still thinks the chrome has it — it never saw the page's native
/// window take it — so it would not move it back by itself, and typing in
/// the address bar went to the page. Done before the press so the press
/// itself then focuses what it lands on (the address bar).
pub(crate) fn pressed(target: usize) {
    use windows::Win32::UI::{
        Input::KeyboardAndMouse::GetFocus,
        WindowsAndMessaging::{GetAncestor, GA_PARENT, GA_ROOT},
    };
    let h = hwnd(target);
    if h.is_invalid() || class_of(h) != "Chrome_RenderWidgetHostHWND" || in_page(h) {
        return;
    }
    // SAFETY: window handles.
    let (root, parent, focus) = unsafe { (GetAncestor(h, GA_ROOT), GetAncestor(h, GA_PARENT), GetFocus()) };
    if parent != root || !in_page(focus) {
        return;
    }
    crate::views::focus_chrome(root.0 as usize);
}

/// Give the keyboard to the browser window's own top-level window (the
/// Views widget the chrome is drawn in).
pub(crate) fn focus_window(root: usize) {
    use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
    // SAFETY: a window handle of this process.
    if let Err(e) = unsafe { SetFocus(Some(hwnd(root))) } {
        log::debug!("engine: focusing the window: {e}");
    }
}
