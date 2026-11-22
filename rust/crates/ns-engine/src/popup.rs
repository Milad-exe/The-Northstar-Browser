//! Popup windows: a browser view in its own frameless, parented window —
//! a real native window, so the OS can round its corners and give it a
//! shadow (views inside one window cannot be rounded or see-through).

use std::{cell::RefCell, collections::HashMap};

use cef::*;

use crate::{Rect, WinId};

thread_local! {
    static POPUPS: RefCell<HashMap<u32, Window>> = RefCell::new(HashMap::new());
    static NEXT: std::cell::Cell<u32> = const { std::cell::Cell::new(1) };
}

wrap_window_delegate! {
    struct PopupFrame {
        id: u32,
        parent: Window,
        bounds: cef::Rect,
        url: String,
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
            POPUPS.with(|p| p.borrow_mut().insert(self.id, window.clone()));
            window.show();
        }

        fn parent_window(&self, _window: Option<&mut Window>, is_menu: Option<&mut i32>, can_activate: Option<&mut i32>) -> Option<Window> {
            if let Some(m) = is_menu {
                *m = 1;
            }
            if let Some(a) = can_activate {
                *a = 1;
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
pub fn create_popup(parent: WinId, url: &str, screen: Rect) -> Option<u32> {
    let parent = crate::views::cef_window(parent)?;
    let id = NEXT.with(|n| n.replace(n.get() + 1));
    let bounds = cef::Rect { x: screen.x as i32, y: screen.y as i32, width: screen.w as i32, height: screen.h as i32 };
    let mut d = PopupFrame::new(id, parent, bounds, url.to_string());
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
