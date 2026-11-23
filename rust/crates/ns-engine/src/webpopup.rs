//! Page popups: a `window.open` with a popup's features (a size, a
//! position, `popup`) opens in a small framed window of its own, as in
//! Electron and Chrome, instead of a tab. Chromium makes the popup's browser
//! on the opener's request context and in its renderer, so `window.opener`,
//! `postMessage` and `window.close()` work — what "Sign in with…" and payment
//! flows need.
//!
//! The window has no chrome, so its title bar is the only thing naming the
//! page: it shows the page's origin and follows navigation, and the page's
//! own title is ignored (a popup must not be able to call itself
//! "Sign in — <bank>" from elsewhere). The shell never sees a popup; a link
//! it opens comes from the tab that opened it ([`root_of`]), and its visits
//! are reported for history in that tab's name ([`Event::PopupVisit`]).
//!
//! Browser keys that make sense without chrome work in it ([`action`]):
//! close, reload, back/forward, print. On Windows its system menu (Alt+Space
//! or a right-click on the title bar) has "Copy address". Popups close when
//! the browser quits: they belong to their opener's page, which goes too.

use std::{cell::RefCell, collections::HashMap};

use cef::*;

use crate::{Event, Key, ViewId, WinId};

/// Electron's default window size, for a popup that names none.
const DEFAULT_SIZE: (i32, i32) = (800, 600);

/// Allowed by on_before_popup, its browser not made yet.
struct Pending {
    opener: ViewId,
    popup_id: i32,
    id: ViewId,
    size: (i32, i32),
    at: Option<(i32, i32)>,
}

struct Open {
    /// The view (a tab) at the root of its chain of openers.
    root: ViewId,
    /// Its opener's scripts: (main frame, every frame).
    script: (String, String),
    window: Option<Window>,
    /// A popup from a page in a native child window is itself a native
    /// top-level window (Windows; see crate::native): its handle.
    hwnd: Option<usize>,
    title: String,
    /// The page's address now (the title bar shows its origin).
    url: String,
    browser: Option<Browser>,
}

thread_local! {
    static PENDING: RefCell<Vec<Pending>> = const { RefCell::new(Vec::new()) };
    static OPEN: RefCell<HashMap<ViewId, Open>> = RefCell::new(HashMap::new());
}

/// Schemes no page may open a window on.
pub(crate) fn refused_scheme(url: &str) -> bool {
    let scheme = url.trim_start().split(':').next().unwrap_or("").to_ascii_lowercase();
    url.contains(':') && ["javascript", "data", "vbscript"].contains(&scheme.as_str())
}

/// What a popup's title bar says: its origin, without `https://`.
fn title_for(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(u) if u.origin().is_tuple() => u.origin().ascii_serialization().trim_start_matches("https://").to_string(),
        _ => url.to_string(),
    }
}

pub(crate) fn is_popup(id: ViewId) -> bool {
    OPEN.with(|o| o.borrow().contains_key(&id))
}

pub(crate) fn root_of(id: ViewId) -> ViewId {
    OPEN.with(|o| o.borrow().get(&id).map(|p| p.root)).unwrap_or(id)
}

pub(crate) fn script_of(id: ViewId) -> Option<(String, String)> {
    OPEN.with(|o| o.borrow().get(&id).map(|p| p.script.clone()))
}

/// on_before_popup allowed a popup from `opener`: the view id and (empty)
/// window id its handlers carry.
pub(crate) fn pending(opener: ViewId, popup_id: i32, url: &str, features: Option<&PopupFeatures>) -> (ViewId, WinId) {
    let id = crate::views::next_view_id();
    let f = features.cloned().unwrap_or_default();
    let size = (if f.width_set != 0 { f.width.max(100) } else { DEFAULT_SIZE.0 }, if f.height_set != 0 { f.height.max(100) } else { DEFAULT_SIZE.1 });
    let at = (f.x_set != 0 && f.y_set != 0).then_some((f.x, f.y));
    let open = Open { root: root_of(opener), script: crate::views::script_of(opener).unwrap_or_default(), window: None, hwnd: None, title: title_for(url), url: url.to_string(), browser: None };
    OPEN.with(|o| o.borrow_mut().insert(id, open));
    PENDING.with(|p| p.borrow_mut().push(Pending { opener, popup_id, id, size, at }));
    log::debug!("engine: page popup {} from view {} ({url})", id.0, opener.0);
    // Its handlers' window id names no window: a popup's drag regions and
    // the like touch nothing of the shell's.
    (id, crate::views::next_win_id())
}

pub(crate) fn aborted(opener: ViewId, popup_id: i32) {
    let gone = PENDING.with(|p| {
        let mut p = p.borrow_mut();
        let i = p.iter().position(|x| x.opener == opener && x.popup_id == popup_id)?;
        Some(p.remove(i).id)
    });
    if let Some(id) = gone {
        OPEN.with(|o| o.borrow_mut().remove(&id));
        log::warn!("engine: page popup {} was not made", id.0);
    }
}

/// The popup's browser view exists (made from `opener_view`): put it in
/// its window. False leaves it to CEF's default window (a popup this module
/// did not allow). The popup's own browser may not be registered yet, so it
/// is matched by its opener (popups from one opener come in order).
pub(crate) fn created(opener_view: Option<&mut BrowserView>, view: &mut BrowserView) -> bool {
    let views = crate::scheme::browser_views();
    let known = |b: Option<Browser>| b.and_then(|b| views.lock().unwrap_or_else(|e| e.into_inner()).get(&b.identifier()).copied());
    let Some(opener) = known(opener_view.and_then(|v| v.browser())) else {
        log::warn!("engine: a page popup's opener is not known");
        return false;
    };
    let Some(p) = PENDING.with(|p| {
        let mut p = p.borrow_mut();
        let i = p.iter().position(|x| x.opener == opener)?;
        Some(p.remove(i))
    }) else {
        log::warn!("engine: a page popup from view {} was not expected", opener.0);
        return false;
    };
    let id = p.id;
    log::debug!("engine: page popup {} gets its window", id.0);
    let over = crate::views::window_of(root_of(id)).and_then(crate::views::cef_window).map(|w| w.bounds());
    let mut d = Frame::new(id, view.clone(), p.size, p.at, over);
    if window_create_top_level(Some(&mut d)).is_none() {
        log::error!("engine: no window for page popup {}", id.0);
        return false;
    }
    true
}

/// A popup from a native page (Windows): CEF makes it as a native
/// top-level window, described here — framed, the size and place the page
/// asked for (else centred on the opener's window), titled with its origin.
#[cfg(windows)]
pub(crate) fn native_window_info(id: ViewId, info: &mut WindowInfo) {
    use windows::Win32::UI::WindowsAndMessaging::{WS_CLIPCHILDREN, WS_CLIPSIBLINGS, WS_OVERLAPPEDWINDOW, WS_VISIBLE};
    let Some(p) = PENDING.with(|p| {
        let mut p = p.borrow_mut();
        let i = p.iter().position(|x| x.id == id)?;
        Some(p.remove(i))
    }) else {
        return;
    };
    let win = crate::views::window_of(root_of(id));
    let s = win.map(crate::views::scale_factor).unwrap_or(1.0);
    let (w, h) = (((p.size.0 as f64) * s).round() as i32, ((p.size.1 as f64) * s).round() as i32);
    let (x, y) = match (p.at, win.and_then(crate::views::cef_window).map(|w| w.bounds())) {
        (Some((x, y)), _) => (((x as f64) * s).round() as i32, ((y as f64) * s).round() as i32),
        (None, Some(o)) => (((o.x as f64 + (o.width - p.size.0) as f64 / 2.0) * s).round() as i32, ((o.y as f64 + (o.height - p.size.1) as f64 / 2.0) * s).round() as i32),
        (None, None) => (100, 100),
    };
    let title = OPEN.with(|o| o.borrow().get(&id).map(|x| x.title.clone())).unwrap_or_default();
    info.style = WS_OVERLAPPEDWINDOW.0 | WS_CLIPCHILDREN.0 | WS_CLIPSIBLINGS.0 | WS_VISIBLE.0;
    info.parent_window = sys::HWND::default();
    info.bounds = cef::Rect { x, y, width: w, height: h };
    info.window_name = CefString::from(title.as_str());
    info.runtime_style = RuntimeStyle::ALLOY;
    // An off-screen page's popup would be windowless too.
    info.windowless_rendering_enabled = 0;
    info.shared_texture_enabled = 0;
}

/// Give top-level window `to` the icons of browser window `from` (the
/// app's; the engine's own windows would show Chromium's).
#[cfg(windows)]
pub(crate) fn copy_icon(from: usize, to: usize) {
    use windows::Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        UI::WindowsAndMessaging::{SendMessageW, ICON_BIG, ICON_SMALL, ICON_SMALL2, WM_GETICON, WM_SETICON},
    };
    // SAFETY: window handles; the icons stay owned by `from`.
    unsafe {
        let get = |which: u32| SendMessageW(HWND(from as _), WM_GETICON, Some(WPARAM(which as usize)), Some(LPARAM(0))).0;
        let big = get(ICON_BIG);
        // A window given only one icon still shows it in its title bar
        // (Windows scales it): without a small one set, the window class's
        // (Chromium's, in the engine's own windows) would show there.
        let small = [get(ICON_SMALL), get(ICON_SMALL2), big].into_iter().find(|i| *i != 0).unwrap_or(0);
        for (which, icon) in [(ICON_BIG, big), (ICON_SMALL, small)] {
            if icon != 0 {
                SendMessageW(HWND(to as _), WM_SETICON, Some(WPARAM(which as usize)), Some(LPARAM(icon)));
            }
        }
    }
}

/// A native popup's browser exists: remember its window, give it the app's
/// icon (the opener's window's) and its title.
#[cfg(windows)]
pub(crate) fn native_created(id: ViewId, b: &Browser) {
    use windows::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{GetAncestor, GA_ROOT},
    };
    let Some(child) = crate::native::browser_hwnd(b) else { return };
    // SAFETY: a window handle.
    let top = unsafe { GetAncestor(HWND(child as _), GA_ROOT) };
    if let Some(o) = crate::views::window_of(root_of(id)).and_then(crate::views::native_handle) {
        copy_icon(o, top.0 as usize);
    }
    let title = OPEN.with(|o| {
        let mut o = o.borrow_mut();
        let p = o.get_mut(&id)?;
        p.hwnd = Some(top.0 as usize);
        Some(p.title.clone())
    });
    if let Some(t) = title {
        set_native_title(top.0 as usize, &t);
    }
    sysmenu::add(top.0 as usize, id);
}

/// "Copy address" in a native popup's system menu: the window has no
/// address bar to copy from. CEF owns the window, so its procedure is
/// wrapped to catch the one command.
#[cfg(windows)]
mod sysmenu {
    use std::{cell::RefCell, collections::HashMap};

    use windows::{
        core::w,
        Win32::{
            Foundation::{HWND, LPARAM, LRESULT, WPARAM},
            UI::WindowsAndMessaging::{AppendMenuW, CallWindowProcW, DefWindowProcW, GetSystemMenu, SetWindowLongPtrW, GWLP_WNDPROC, MF_SEPARATOR, MF_STRING, WM_NCDESTROY, WM_SYSCOMMAND, WNDPROC},
        },
    };

    use crate::{Event, ViewId};

    /// A system command id: below 0xF000 and a multiple of 16.
    const COPY: usize = 0x4E50;

    thread_local! {
        /// Popup window → (its own procedure, its view).
        static WRAPPED: RefCell<HashMap<usize, (isize, ViewId)>> = RefCell::new(HashMap::new());
    }

    pub(super) fn add(h: usize, id: ViewId) {
        let hwnd = HWND(h as _);
        // SAFETY: a live top-level window of this thread; its procedure is
        // restored when it is destroyed.
        unsafe {
            let menu = GetSystemMenu(hwnd, false);
            if menu.is_invalid() {
                log::warn!("engine: page popup {} has no system menu", id.0);
                return;
            }
            if let Err(e) = AppendMenuW(menu, MF_SEPARATOR, 0, None).and_then(|_| AppendMenuW(menu, MF_STRING, COPY, w!("Copy address"))) {
                log::warn!("engine: page popup menu: {e}");
                return;
            }
            let old = SetWindowLongPtrW(hwnd, GWLP_WNDPROC, proc as *const () as usize as isize);
            WRAPPED.with(|m| m.borrow_mut().insert(h, (old, id)));
        }
    }

    unsafe extern "system" fn proc(h: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        let Some((old, id)) = WRAPPED.with(|m| m.borrow().get(&(h.0 as usize)).copied()) else {
            // SAFETY: the default procedure, for a window no longer wrapped.
            return unsafe { DefWindowProcW(h, msg, wp, lp) };
        };
        if msg == WM_SYSCOMMAND && wp.0 & 0xFFF0 == COPY {
            match super::url_of(id) {
                Some(url) => crate::emit(Event::CopyText(url)),
                None => log::warn!("engine: page popup {} has no address to copy", id.0),
            }
            return LRESULT(0);
        }
        if msg == WM_NCDESTROY {
            WRAPPED.with(|m| m.borrow_mut().remove(&(h.0 as usize)));
            // SAFETY: putting back the procedure this window had.
            unsafe { SetWindowLongPtrW(h, GWLP_WNDPROC, old) };
        }
        // SAFETY: `old` is the window's own procedure, read from it in `add`.
        unsafe {
            let old: WNDPROC = std::mem::transmute::<isize, WNDPROC>(old);
            CallWindowProcW(old, h, msg, wp, lp)
        }
    }
}

/// The address popup `id` shows.
#[cfg(windows)]
fn url_of(id: ViewId) -> Option<String> {
    OPEN.with(|o| o.borrow().get(&id).map(|p| p.url.clone()))
}

#[cfg(windows)]
pub(crate) fn set_native_title(h: usize, title: &str) {
    use windows::{core::HSTRING, Win32::{Foundation::HWND, UI::WindowsAndMessaging::SetWindowTextW}};
    // SAFETY: a window handle.
    let _ = unsafe { SetWindowTextW(HWND(h as _), &HSTRING::from(title)) };
}

/// The popup's browser closed.
pub(crate) fn closed(id: ViewId) {
    OPEN.with(|o| o.borrow_mut().remove(&id));
}

/// Its page navigated: the title bar follows.
pub(crate) fn retitle(id: ViewId, url: &str) {
    let title = title_for(url);
    let Some((window, hwnd, root)) = OPEN.with(|o| {
        let mut o = o.borrow_mut();
        let p = o.get_mut(&id)?;
        p.title = title.clone();
        p.url = url.to_string();
        Some((p.window.clone(), p.hwnd, p.root))
    }) else {
        return;
    };
    crate::emit(Event::PopupVisit { opener: root, url: url.to_string(), title: None });
    if let Some(w) = window {
        w.set_title(Some(&CefString::from(title.as_str())));
    }
    #[cfg(windows)]
    if let Some(h) = hwnd {
        set_native_title(h, &title);
    }
    #[cfg(not(windows))]
    let _ = hwnd;
}

/// Its page named itself: the title bar ignores it, history learns it.
pub(crate) fn titled(id: ViewId, title: &str) {
    let Some((root, url)) = OPEN.with(|o| o.borrow().get(&id).map(|p| (p.root, p.url.clone()))) else { return };
    crate::emit(Event::PopupVisit { opener: root, url, title: Some(title.to_string()) });
}

/// Its browser exists (either kind of popup).
pub(crate) fn browser_created(id: ViewId, b: &Browser) {
    OPEN.with(|o| {
        if let Some(p) = o.borrow_mut().get_mut(&id) {
            p.browser = Some(b.clone());
        }
    });
}

/// What a browser key does in a page popup: what makes sense in a window
/// with no tabs and no toolbar (the shell's table, shortcuts.rs, has the rest).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    Close,
    Reload,
    HardReload,
    Back,
    Forward,
    Print,
}

fn action(k: &Key) -> Option<Action> {
    const VK_LEFT: u32 = 0x25;
    const VK_RIGHT: u32 = 0x27;
    const VK_F4: u32 = 0x73;
    const VK_F5: u32 = 0x74;
    const W: u32 = b'W' as u32;
    const R: u32 = b'R' as u32;
    const P: u32 = b'P' as u32;
    Some(match (k.ctrl, k.shift, k.alt, k.vk) {
        (true, _, false, W) | (true, false, false, VK_F4) => Action::Close,
        (true, false, false, R) | (false, false, false, VK_F5) => Action::Reload,
        (true, true, false, R) | (true, false, false, VK_F5) | (false, true, false, VK_F5) => Action::HardReload,
        (false, false, true, VK_LEFT) => Action::Back,
        (false, false, true, VK_RIGHT) => Action::Forward,
        (true, false, false, P) => Action::Print,
        _ => return None,
    })
}

/// A key in popup `id` before its page sees it: true when it was a browser
/// key (and was done).
pub(crate) fn key(id: ViewId, k: &Key) -> bool {
    let Some(a) = action(k) else { return false };
    let Some((b, window)) = OPEN.with(|o| o.borrow().get(&id).and_then(|p| Some((p.browser.clone()?, p.window.clone())))) else { return false };
    log::debug!("engine: page popup {} key {a:?}", id.0);
    match a {
        // Through the page's unload handlers, as its close box does.
        Action::Close => match (window, b.host()) {
            (Some(w), _) => w.close(),
            (None, Some(h)) => h.close_browser(0),
            (None, None) => log::warn!("engine: page popup {} has no host to close", id.0),
        },
        Action::Reload => b.reload(),
        Action::HardReload => b.reload_ignore_cache(),
        Action::Back => b.go_back(),
        Action::Forward => b.go_forward(),
        Action::Print => match b.host() {
            Some(h) => h.print(),
            None => log::warn!("engine: page popup {} has no host to print", id.0),
        },
    }
    true
}

/// A key for the popup opened from `opener` (the smoke run's stand-in for
/// typing into it), handled as [`key`] would. False when there is no such
/// popup or the key is not one of a popup's browser keys.
pub fn page_popup_key(opener: ViewId, k: Key) -> bool {
    let id = OPEN.with(|o| o.borrow().iter().find(|(_, p)| p.root == opener && p.browser.is_some()).map(|(id, _)| *id));
    id.is_some_and(|id| key(id, &k))
}

/// Close every page popup (the browser is quitting).
pub(crate) fn close_all() {
    let windows: Vec<Window> = OPEN.with(|o| o.borrow().values().filter_map(|p| p.window.clone()).collect());
    for w in windows {
        w.close();
    }
    #[cfg(windows)]
    {
        use windows::Win32::{Foundation::{HWND, LPARAM, WPARAM}, UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE}};
        let native: Vec<usize> = OPEN.with(|o| o.borrow().values().filter_map(|p| p.hwnd).collect());
        for h in native {
            // SAFETY: a window handle; a closed one fails harmlessly.
            let _ = unsafe { PostMessageW(Some(HWND(h as _)), WM_CLOSE, WPARAM(0), LPARAM(0)) };
        }
    }
}

/// Each open page popup: the view that opened it (at the root of its chain
/// of openers) and its title bar.
pub fn page_popups() -> Vec<(ViewId, String)> {
    OPEN.with(|o| o.borrow().values().filter(|p| p.window.is_some() || p.hwnd.is_some()).map(|p| (p.root, p.title.clone())).collect())
}

wrap_window_delegate! {
    struct Frame {
        id: ViewId,
        view: BrowserView,
        size: (i32, i32),
        at: Option<(i32, i32)>,
        over: Option<cef::Rect>, // the opener's window, which a popup with no position centres on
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
            window.add_child_view(Some(&mut View::from(&self.view)));
            crate::views::apply_icon(window);
            let title = OPEN.with(|o| {
                let mut o = o.borrow_mut();
                let p = o.get_mut(&self.id)?;
                p.window = Some(window.clone());
                Some(p.title.clone())
            });
            window.set_title(Some(&CefString::from(title.unwrap_or_default().as_str())));
            let outer = window.bounds();
            let (x, y) = match (self.at, &self.over) {
                (Some(at), _) => at,
                (None, Some(o)) => (o.x + (o.width - outer.width) / 2, o.y + (o.height - outer.height) / 2),
                (None, None) => (outer.x, outer.y),
            };
            window.set_bounds(Some(&cef::Rect { x, y, ..outer }));
            window.show();
            self.view.request_focus();
        }

        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            OPEN.with(|o| {
                if let Some(p) = o.borrow_mut().get_mut(&self.id) {
                    p.window = None;
                }
            });
        }

        /// The page gets its unload handlers first: the window closes once
        /// the browser agrees (it closes the window itself when it is done).
        fn can_close(&self, _window: Option<&mut Window>) -> i32 {
            match self.view.browser().and_then(|b| b.host()) {
                Some(h) => h.try_close_browser(),
                None => 1,
            }
        }

        fn window_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }

        fn is_frameless(&self, _window: Option<&mut Window>) -> i32 {
            0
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
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn popup_titles_and_schemes() {
        assert_eq!(super::title_for("https://accounts.example.com/o/auth?x=1"), "accounts.example.com");
        assert_eq!(super::title_for("http://127.0.0.1:8080/b.html"), "http://127.0.0.1:8080");
        assert_eq!(super::title_for("about:blank"), "about:blank");
        assert!(super::refused_scheme("javascript:alert(1)"));
        assert!(super::refused_scheme(" DATA:text/html,x"));
        assert!(!super::refused_scheme("https://example.com/data:x"));
        assert!(!super::refused_scheme(""));
    }

    #[test]
    fn popup_keys() {
        use super::{action, Action};
        let k = |ctrl, shift, alt, vk: u32| crate::Key { ctrl, shift, alt, vk };
        assert_eq!(action(&k(true, false, false, b'W' as u32)), Some(Action::Close));
        assert_eq!(action(&k(true, true, false, b'W' as u32)), Some(Action::Close));
        assert_eq!(action(&k(true, false, false, 0x73)), Some(Action::Close));
        assert_eq!(action(&k(true, false, false, b'R' as u32)), Some(Action::Reload));
        assert_eq!(action(&k(false, false, false, 0x74)), Some(Action::Reload));
        assert_eq!(action(&k(true, true, false, b'R' as u32)), Some(Action::HardReload));
        assert_eq!(action(&k(false, false, true, 0x25)), Some(Action::Back));
        assert_eq!(action(&k(true, false, false, b'P' as u32)), Some(Action::Print));
        // Tab and window keys mean nothing in a popup; the page keeps them.
        assert_eq!(action(&k(true, false, false, b'T' as u32)), None);
        assert_eq!(action(&k(true, false, false, b'L' as u32)), None);
        assert_eq!(action(&k(false, false, false, b'W' as u32)), None);
    }
}
