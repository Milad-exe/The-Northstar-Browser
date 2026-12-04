//! Keyboard focus: which view had it last, and a window losing it.

use super::*;

/// Of `views`, the one that last had the keyboard focus (the surface an
/// Edit menu command is for); `None` when none of them has had it.
pub fn last_focused(views: &[ViewId]) -> Option<ViewId> {
    FOCUSED.with(|f| {
        let f = f.borrow();
        views.iter().filter_map(|v| f.get(v).map(|s| (*s, *v))).max().map(|(_, v)| v)
    })
}

/// `id` has the keyboard now (it is the newest for [`last_focused`]).
pub(super) fn note_focused(id: ViewId) {
    let seq = FOCUS_SEQ.with(|s| {
        s.set(s.get() + 1);
        s.get()
    });
    FOCUSED.with(|f| f.borrow_mut().insert(id, seq));
}

/// The chrome of the browser window whose native window is `root` takes
/// the keyboard back from a page (see crate::native::pressed).
#[cfg(windows)]
pub(crate) fn focus_chrome(root: usize) {
    let Some(win) = WINDOWS.with(|w| w.borrow().iter().find(|(_, r)| handle_bits(r.window.window_handle()) == root).map(|(k, _)| *k)) else { return };
    // Noted here, not left to the chrome's got-focus: its browser never saw
    // the focus go to a page (a window of its own), so taking it back is no
    // change to it and nothing fires; the Edit menu then still aimed at the
    // page a panel had just handed the keyboard back to.
    if let Some(chrome) = VIEWS.with(|v| v.borrow().iter().find(|(_, r)| r.win == win && r.placement == Placement::Chrome).map(|(k, _)| *k)) {
        note_focused(chrome);
    }
    // The pages are told they lost it (a native page's widget keeps taking
    // keys while it believes it has the focus).
    let pages: Vec<Browser> = VIEWS.with(|v| v.borrow().values().filter(|r| r.win == win && r.placement == Placement::Page && r.child.is_some()).filter_map(|r| r.browser.clone()).collect());
    for b in pages {
        if let Some(h) = b.host() {
            h.set_focus(0);
        }
    }
    crate::native::focus_window(root);
}

/// Whether `win` or one of its popups has the keyboard.
fn window_or_popup_active(win: WinId) -> bool {
    let main = with_window(win, |w| w.is_active() != 0).unwrap_or(false);
    main || VIEWS.with(|v| v.borrow().values().any(|r| r.win == win && r.popup.as_ref().is_some_and(|p| p.is_active() != 0)))
}

/// Focus moved off `win` or one of its popups. Only a move out of the
/// window and all its popups is the window losing focus (a panel taking the
/// keyboard is not); the check waits a moment for the new owner to settle.
pub(crate) fn focus_left(win: WinId) {
    crate::cef_app::post_fn_delayed(
        Box::new(move || {
            if !window_or_popup_active(win) {
                crate::emit(Event::WindowFocus(win, false));
            }
        }),
        30,
    );
}

/// Whether a popup of `win` that takes the keyboard (a menu, a prompt) is
/// showing.
pub(super) fn keyboard_popup_shown(win: WinId) -> bool {
    VIEWS.with(|v| v.borrow().values().any(|r| r.win == win && r.placement == Placement::Overlay && r.visible && r.activatable))
}

pub fn focus(id: ViewId) {
    if let Some((p, view)) = VIEWS.with(|v| v.borrow().get(&id).filter(|r| r.activatable).and_then(|r| r.popup.clone().map(|p| (p, r.view.clone())))) {
        p.activate();
        // The popup window having the keyboard is not its page having it:
        // its browser view is focused inside it too, or the menu's keys
        // (arrows, Enter, Escape) went nowhere.
        if let Some(v) = view {
            View::from(&v).request_focus();
        }
    }
    run_or_queue(id, Queued::Focus);
}

/// The window's chrome takes the keyboard from the page, as a press on it
/// does — for when the user asked for it (Ctrl+L, F6). Telling its browser
/// alone ([`focus`]) left the OS focus in the page's window, so Ctrl+L showed
/// the address field focused while typing went to the page. Not for every
/// focus of the chrome: a page opened or loaded after one could then not
/// get the keyboard back.
pub fn take_keyboard(id: ViewId) {
    #[cfg(windows)]
    if let Some(win) = VIEWS.with(|v| v.borrow().get(&id).filter(|r| r.placement == Placement::Chrome).map(|r| r.win)) {
        if let Some(root) = with_window(win, |w| handle_bits(w.window_handle())) {
            focus_chrome(root);
        }
    }
    focus(id);
}
