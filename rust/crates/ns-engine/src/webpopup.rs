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
//! it opens comes from the tab that opened it ([`root_of`]).

use std::{cell::RefCell, collections::HashMap};

use cef::*;

use crate::{ViewId, WinId};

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
    script: String,
    window: Option<Window>,
    title: String,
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

pub(crate) fn script_of(id: ViewId) -> Option<String> {
    OPEN.with(|o| o.borrow().get(&id).map(|p| p.script.clone()))
}

/// on_before_popup allowed a popup from `opener`: the view id and (empty)
/// window id its handlers carry.
pub(crate) fn pending(opener: ViewId, popup_id: i32, url: &str, features: Option<&PopupFeatures>) -> (ViewId, WinId) {
    let id = crate::views::next_view_id();
    let f = features.cloned().unwrap_or_default();
    let size = (if f.width_set != 0 { f.width.max(100) } else { DEFAULT_SIZE.0 }, if f.height_set != 0 { f.height.max(100) } else { DEFAULT_SIZE.1 });
    let at = (f.x_set != 0 && f.y_set != 0).then_some((f.x, f.y));
    let open = Open { root: root_of(opener), script: crate::views::script_of(opener).unwrap_or_default(), window: None, title: title_for(url) };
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

/// The popup's browser closed.
pub(crate) fn closed(id: ViewId) {
    OPEN.with(|o| o.borrow_mut().remove(&id));
}

/// Its page navigated: the title bar follows.
pub(crate) fn retitle(id: ViewId, url: &str) {
    let title = title_for(url);
    let window = OPEN.with(|o| {
        let mut o = o.borrow_mut();
        let p = o.get_mut(&id)?;
        p.title = title.clone();
        p.window.clone()
    });
    if let Some(w) = window {
        w.set_title(Some(&CefString::from(title.as_str())));
    }
}

/// Close every page popup (the browser is quitting).
pub(crate) fn close_all() {
    let windows: Vec<Window> = OPEN.with(|o| o.borrow().values().filter_map(|p| p.window.clone()).collect());
    for w in windows {
        w.close();
    }
}

/// Each open page popup: the view that opened it (at the root of its chain
/// of openers) and its title bar.
pub fn page_popups() -> Vec<(ViewId, String)> {
    OPEN.with(|o| o.borrow().values().filter(|p| p.window.is_some()).map(|p| (p.root, p.title.clone())).collect())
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
}
