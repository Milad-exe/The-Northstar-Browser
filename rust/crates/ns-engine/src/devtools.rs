//! DevTools in a window of Northstar's own (Windows). Left to CEF, DevTools
//! opens in Chromium's own browser frame, which draws Chromium's logo in its
//! title bar and has no handle the app could set an icon on. Here it is a
//! child of a plain framed window that carries the app's icon and
//! DevTools' title, as tab pages are children of the browser window.

use std::{cell::RefCell, collections::HashMap, sync::OnceLock};

use cef::*;
use windows::{
    core::{w, HSTRING, PCWSTR},
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, GetSystemMetrics, GetWindow, LoadCursorW, LoadImageW, RegisterClassExW, SetWindowPos, SetWindowTextW,
            HICON, IMAGE_ICON, LR_DEFAULTCOLOR, SM_CXICON, SM_CXSMICON, SM_CYICON, SM_CYSMICON,
            CW_USEDEFAULT, GW_CHILD, IDC_ARROW, SWP_NOACTIVATE, SWP_NOZORDER, WM_CLOSE, WM_SIZE, WNDCLASSEXW, WS_CHILD, WS_CLIPCHILDREN, WS_CLIPSIBLINGS,
            WS_OVERLAPPEDWINDOW, WS_VISIBLE,
        },
        UI::HiDpi::GetDpiForSystem,
    },
};

const CLASS: PCWSTR = w!("NorthstarDevTools");

thread_local! {
    /// Host window → the page its DevTools inspects.
    static HOSTS: RefCell<HashMap<usize, Browser>> = RefCell::new(HashMap::new());
}

fn register_class() {
    static DONE: OnceLock<()> = OnceLock::new();
    DONE.get_or_init(|| {
        // SAFETY: registering a window class with a static name and procedure.
        unsafe {
            let module: windows::Win32::Foundation::HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(wndproc),
                hInstance: module,
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                // The app's icon: northstar.exe carries it as icon group 1
                // (ns-app build.rs).
                hIcon: LoadImageW(Some(module), PCWSTR(1 as _), IMAGE_ICON, GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON), LR_DEFAULTCOLOR).map(|h| HICON(h.0)).unwrap_or_default(),
                hIconSm: LoadImageW(Some(module), PCWSTR(1 as _), IMAGE_ICON, GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_DEFAULTCOLOR).map(|h| HICON(h.0)).unwrap_or_default(),
                lpszClassName: CLASS,
                ..Default::default()
            };
            if RegisterClassExW(&wc) == 0 {
                log::error!("engine: registering the DevTools window class failed");
            }
        }
    });
}

/// Open DevTools for `browser` in a new host window.
pub(crate) fn show(browser: &Browser) {
    let Some(host) = browser.host() else { return };
    if host.has_dev_tools() != 0 {
        // Already open: CEF brings it forward.
        host.show_dev_tools(Some(&WindowInfo::default()), None, None, None);
        return;
    }
    register_class();
    // SAFETY: a framed top-level window of the class above.
    let made = unsafe {
        let s = GetDpiForSystem() as f64 / 96.0;
        CreateWindowExW(
            Default::default(),
            CLASS,
            w!("DevTools"),
            WS_OVERLAPPEDWINDOW | WS_VISIBLE | WS_CLIPCHILDREN,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            (1000.0 * s) as i32,
            (700.0 * s) as i32,
            None,
            None,
            Some(GetModuleHandleW(None).unwrap_or_default().into()),
            None,
        )
    };
    let win = match made {
        Ok(h) => h,
        Err(e) => {
            log::error!("engine: no DevTools window: {e}");
            return;
        }
    };
    let key = win.0 as usize;
    HOSTS.with(|h| h.borrow_mut().insert(key, browser.clone()));
    let mut r = RECT::default();
    // SAFETY: a live window handle.
    let _ = unsafe { GetClientRect(win, &mut r) };
    let mut info = WindowInfo::default().set_as_child(sys::HWND(key as _), &cef::Rect { x: 0, y: 0, width: r.right, height: r.bottom });
    info.style = WS_CHILD.0 | WS_CLIPCHILDREN.0 | WS_CLIPSIBLINGS.0 | WS_VISIBLE.0;
    // CEF's own style: it makes no DevTools of the Alloy style (it says so
    // and falls back), but keeps it in the window given.
    let mut client = DevToolsClient::new(key);
    host.show_dev_tools(Some(&info), Some(&mut client), None, None);
}

fn destroy(host: usize) {
    HOSTS.with(|m| m.borrow_mut().remove(&host));
    // SAFETY: our own window (a second call fails harmlessly).
    if let Err(e) = unsafe { DestroyWindow(HWND(host as _)) } {
        log::debug!("engine: closing the DevTools window: {e}");
    }
}

/// The browser fills its host window.
fn fit(host: HWND) {
    // SAFETY: live window handles; a missing child is skipped.
    unsafe {
        let Ok(child) = GetWindow(host, GW_CHILD) else { return };
        let mut r = RECT::default();
        if GetClientRect(host, &mut r).is_ok() {
            if let Err(e) = SetWindowPos(child, None, 0, 0, r.right, r.bottom, SWP_NOZORDER | SWP_NOACTIVATE) {
                log::debug!("engine: DevTools placement: {e}");
            }
        }
    }
}

unsafe extern "system" fn wndproc(h: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_SIZE => {
            fit(h);
            LRESULT(0)
        }
        WM_CLOSE => {
            // DevTools closes through the page it inspects; the window goes
            // once its browser has (on_before_close).
            let key = h.0 as usize;
            match HOSTS.with(|m| m.borrow().get(&key).cloned()).and_then(|b| b.host()) {
                Some(page) if page.has_dev_tools() != 0 => page.close_dev_tools(),
                _ => destroy(key),
            }
            LRESULT(0)
        }
        _ => DefWindowProcW(h, msg, wparam, lparam),
    }
}

wrap_life_span_handler! {
    struct DevToolsLife {
        host: usize,
    }

    impl LifeSpanHandler {
        fn on_after_created(&self, _browser: Option<&mut Browser>) {
            fit(HWND(self.host as _));
        }

        /// However it closed (its window's close box, or the page's
        /// close_dev_tools), the window goes too — after this callback, as
        /// tab pages' windows do (native.rs).
        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            let host = self.host;
            crate::cef_app::post_fn(Box::new(move || destroy(host)));
        }
    }
}

wrap_display_handler! {
    struct DevToolsTitle {
        host: usize,
    }

    impl DisplayHandler {
        fn on_title_change(&self, _browser: Option<&mut Browser>, title: Option<&CefString>) {
            let t = title.map(CefString::to_string).unwrap_or_default();
            // SAFETY: our own window.
            if let Err(e) = unsafe { SetWindowTextW(HWND(self.host as _), &HSTRING::from(t)) } {
                log::debug!("engine: DevTools title: {e}");
            }
        }
    }
}

wrap_client! {
    struct DevToolsClient {
        host: usize,
    }

    impl Client {
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(DevToolsLife::new(self.host))
        }

        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(DevToolsTitle::new(self.host))
        }
    }
}
