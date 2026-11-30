//! Window queries the smoke run checks the browser with: this process's
//! top-level windows, a window's children and owned popups, its class icons
//! and styles. Windows are named by their raw handle (`Window::hwnd`).

use windows::{
    core::BOOL,
    Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        UI::WindowsAndMessaging::{
            EnumChildWindows, EnumWindows, GetClassLongPtrW, GetClassNameW, GetWindow, GetWindowLongPtrW, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
            IsWindowVisible, PostMessageW, ShowWindow, GCLP_HICON, GCLP_HICONSM, GWL_EXSTYLE, GW_OWNER, SW_SHOWNOACTIVATE, WM_CLOSE, WS_EX_LAYERED,
        },
    },
};

fn hwnd(h: isize) -> HWND {
    HWND(h as _)
}

fn class(h: HWND) -> String {
    let mut buf = [0u16; 128];
    // SAFETY: a window handle and a buffer of the length passed.
    let n = unsafe { GetClassNameW(h, &mut buf) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

fn title(h: HWND) -> String {
    let mut buf = [0u16; 256];
    // SAFETY: a window handle and a buffer of the length passed.
    let n = unsafe { GetWindowTextW(h, &mut buf) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

/// Every top-level window, for `pick` to keep.
fn top_level(mut pick: impl FnMut(HWND)) {
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        // SAFETY: l is the closure this enumeration was started with.
        let f = unsafe { &mut *(l.0 as *mut &mut dyn FnMut(HWND)) };
        f(h);
        BOOL(1)
    }
    let mut f: &mut dyn FnMut(HWND) = &mut pick;
    // SAFETY: the callback only calls `pick`, which outlives the
    // (synchronous) enumeration.
    if let Err(e) = unsafe { EnumWindows(Some(each), LPARAM(&mut f as *mut _ as isize)) } {
        log::warn!("platform: listing windows: {e}");
    }
}

/// This process's visible top-level windows: (handle, class, title).
pub fn process_windows() -> Vec<(isize, String, String)> {
    let mut list = Vec::new();
    top_level(|h| {
        let mut pid = 0u32;
        // SAFETY: plain queries of a window handle.
        let visible = unsafe {
            GetWindowThreadProcessId(h, Some(&mut pid));
            IsWindowVisible(h).as_bool()
        };
        if pid == std::process::id() && visible {
            list.push((h.0 as isize, class(h), title(h)));
        }
    });
    list
}

/// The child windows of `top`, at any depth: (class, title).
pub fn children(top: isize) -> Vec<(String, String)> {
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        // SAFETY: l is the list this enumeration was started with.
        let list = unsafe { &mut *(l.0 as *mut Vec<(String, String)>) };
        list.push((class(h), title(h)));
        BOOL(1)
    }
    let mut list: Vec<(String, String)> = Vec::new();
    // SAFETY: the callback only pushes to `list`, which outlives the
    // (synchronous) enumeration.
    let _ = unsafe { EnumChildWindows(Some(hwnd(top)), Some(each), LPARAM(&mut list as *mut _ as isize)) };
    list
}

/// The titles of the windows `owner` owns (shown or not).
pub fn owned_titles(owner: isize) -> Vec<String> {
    let mut list = Vec::new();
    top_level(|h| {
        // SAFETY: a window handle.
        if unsafe { GetWindow(h, GW_OWNER) }.is_ok_and(|o| o == hwnd(owner)) {
            list.push(title(h));
        }
    });
    list
}

/// Restore a minimized window without activating it (a minimized window
/// never draws).
pub fn restore_if_minimized(h: isize) {
    // SAFETY: plain window-state calls on our own top-level window.
    unsafe {
        if IsIconic(hwnd(h)).as_bool() {
            let _ = ShowWindow(hwnd(h), SW_SHOWNOACTIVATE);
        }
    }
}

/// Whether the window is layered (mid-fade).
pub fn is_layered(h: isize) -> bool {
    // SAFETY: reads a window's style.
    let ex = unsafe { GetWindowLongPtrW(hwnd(h), GWL_EXSTYLE) };
    ex & WS_EX_LAYERED.0 as isize != 0
}

/// A window's class icons (big, small): its title bar and taskbar show them.
pub fn class_icons(h: isize) -> (usize, usize) {
    // SAFETY: a window handle of this process.
    unsafe { (GetClassLongPtrW(hwnd(h), GCLP_HICON), GetClassLongPtrW(hwnd(h), GCLP_HICONSM)) }
}

/// Ask a window to close, as its close button would.
pub fn post_close(h: isize) -> Result<(), String> {
    // SAFETY: a window handle of this process.
    unsafe { PostMessageW(Some(hwnd(h)), WM_CLOSE, WPARAM(0), LPARAM(0)) }.map_err(|e| e.to_string())
}
