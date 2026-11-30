//! Presses on a browser window's drag regions (Windows).
//!
//! The chrome's `-webkit-app-region: drag` areas hit-test as the window's
//! caption, so a press there is the OS's, not the page's: a right-click
//! pops the system menu (Restore / Move / Size / Close) and a left click
//! never reaches the chrome, so "click outside to close" misses it. A
//! thread mouse hook turns both into events instead (window-manager.js
//! `system-context-menu` and its WM_NCLBUTTONDOWN hook). A hook, not the
//! window's procedure: the press goes to Chromium's child window over the
//! chrome (`Chrome_RenderWidgetHostHWND`, which answers the hit test as
//! caption too), not to the browser window itself.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
};

// Some of these serve only the smoke run's hooks (the `dev` feature).
#[cfg_attr(not(feature = "dev"), allow(unused_imports))]
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
    Graphics::Gdi::{ClientToScreen, ScreenToClient},
    System::Threading::GetCurrentThreadId,
    UI::{
        HiDpi::GetDpiForWindow,
        WindowsAndMessaging::{
            CallNextHookEx, ChildWindowFromPointEx, GetAncestor, SendMessageW, SetWindowsHookExW, CWP_SKIPINVISIBLE, CWP_SKIPTRANSPARENT, GA_ROOT, HC_ACTION,
            HTCAPTION, MOUSEHOOKSTRUCT, WH_MOUSE, WM_NCHITTEST, WM_NCLBUTTONDOWN, WM_NCRBUTTONDOWN, WM_NCRBUTTONUP,
        },
    },
};

use crate::{Event, WinId};

thread_local! {
    /// Browser window → its id.
    static WATCHED: RefCell<HashMap<usize, WinId>> = RefCell::new(HashMap::new());
    static HOOKED: Cell<bool> = const { Cell::new(false) };
}

/// Watch window `h`'s caption presses (until [`forget`]).
pub(crate) fn watch(h: usize, win: WinId) {
    if h == 0 {
        return;
    }
    WATCHED.with(|m| m.borrow_mut().insert(h, win));
    if !HOOKED.with(|k| k.replace(true)) {
        // SAFETY: a thread hook on this (the UI) thread, kept for the process's life.
        if let Err(e) = unsafe { SetWindowsHookExW(WH_MOUSE, Some(hook), None, GetCurrentThreadId()) } {
            log::warn!("engine: no mouse hook for title-bar presses: {e}");
        }
    }
}

/// Window `win` closed.
pub(crate) fn forget(win: WinId) {
    WATCHED.with(|m| m.borrow_mut().retain(|_, w| *w != win));
}

fn scale(h: HWND) -> f64 {
    // SAFETY: a window handle; 0 for a dead one.
    match unsafe { GetDpiForWindow(h) } {
        0 => 1.0,
        d => d as f64 / 96.0,
    }
}

unsafe extern "system" fn hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let msg = wparam.0 as u32;
    if code == HC_ACTION as i32 && lparam.0 != 0 && matches!(msg, WM_NCRBUTTONDOWN | WM_NCRBUTTONUP | WM_NCLBUTTONDOWN) {
        // SAFETY: for HC_ACTION, lparam points at a MOUSEHOOKSTRUCT.
        let m = unsafe { &*(lparam.0 as *const MOUSEHOOKSTRUCT) };
        // SAFETY: a window handle from the message.
        let root = unsafe { GetAncestor(m.hwnd, GA_ROOT) };
        let win = WATCHED.with(|w| w.try_borrow().ok().and_then(|w| w.get(&(root.0 as usize)).copied()));
        if let Some(win) = win.filter(|_| m.wHitTestCode == HTCAPTION) {
            match msg {
                // The system menu opens on the release (and Chromium opens
                // it itself after a press it saw): neither reaches a window.
                WM_NCRBUTTONDOWN => return LRESULT(1),
                WM_NCRBUTTONUP => {
                    let mut p = m.pt;
                    // SAFETY: a live window; `p` is a valid in/out pointer.
                    if !unsafe { ScreenToClient(root, &mut p) }.as_bool() {
                        log::warn!("engine: title-bar point not mapped");
                    }
                    let s = scale(root);
                    crate::emit(Event::CaptionMenu(win, p.x as f64 / s, p.y as f64 / s));
                    return LRESULT(1);
                }
                // Before the window drag starts; the press goes on.
                _ => crate::emit(Event::CaptionPress(win)),
            }
        }
    }
    // SAFETY: passing the hook's own arguments on.
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

/// Whether the client point (`x`, `y` layout pixels) of window `win` is a
/// drag region, and when `right_click`, right-click it there: the hook is
/// handed the presses a real one would make (for the smoke run; posted
/// messages never reach a mouse hook).
#[cfg(feature = "dev")]
pub fn caption_probe(win: WinId, x: f64, y: f64, right_click: bool) -> bool {
    let Some(h) = crate::views::native_handle(win) else { return false };
    let top = HWND(h as _);
    let s = scale(top);
    let client = POINT { x: (x * s).round() as i32, y: (y * s).round() as i32 };
    // SAFETY: a live window of this thread; a plain message; the hook reads
    // the struct only during the call.
    unsafe {
        // The window a real press there would go to, whatever covers ours.
        let under = ChildWindowFromPointEx(top, client, CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT);
        let under = if under.is_invalid() { top } else { under };
        let mut p = client;
        if !ClientToScreen(top, &mut p).as_bool() {
            return false;
        }
        let lp = LPARAM(((p.y as u16 as isize) << 16) | p.x as u16 as isize);
        let hit = SendMessageW(under, WM_NCHITTEST, None, Some(lp)).0 == HTCAPTION as isize;
        if hit && right_click {
            let m = MOUSEHOOKSTRUCT { pt: p, hwnd: under, wHitTestCode: HTCAPTION, dwExtraInfo: 0 };
            for msg in [WM_NCRBUTTONDOWN, WM_NCRBUTTONUP] {
                if hook(HC_ACTION as i32, WPARAM(msg as usize), LPARAM(&m as *const _ as isize)).0 == 0 {
                    log::warn!("engine: title-bar probe: the hook let {msg:#x} through");
                }
            }
        }
        hit
    }
}
