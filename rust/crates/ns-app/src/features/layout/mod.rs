//! Feature area: layout — how a window's page card is shared and how tabs
//! move between windows.
//!
//! - `split` — two tabs side by side or stacked (features/tabs/split.js): the
//!   divider, the pane handles, moving and resizing panes, Ctrl+Shift+E.
//! - `drag` — a tab dragged out of the strip (ipc/tabs.js "Tab drag / drop
//!   across windows"): the drop sheet over the page card that splits, merging
//!   into another window, detaching into a new one.
//! - `side_panel` — an extension's side panel docked beside the page
//!   (features/side-panel.js).
//!
//! The page is a native view, so every control over or beside it is a view of
//! its own (overlays.rs `REGISTRY`): chrome DOM can never paint on a page.

pub mod drag;
pub mod side_panel;
pub mod split;

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use serde_json::json;

use crate::{
    app::{post, App, Proxy, Target},
    event::UserEvent,
    ipc::{Call, Reply},
    window::{Bounds, BrowserWindow},
};

#[derive(Default)]
pub struct State {
    pub split: split::State,
    pub drag: drag::State,
    pub side: side_panel::State,
}

/// Overlays that belong to the layout rather than being popups: a click
/// elsewhere does not dismiss them.
pub fn is_furniture(name: &str) -> bool {
    split::CONTROLS.contains(&name) || name == drag::SHEET || name == side_panel::HEADER || name == side_panel::PAGE
}

/// Place the furniture around the page card `page` (from
/// BrowserWindow::relayout, after the page views).
pub fn place(win: &BrowserWindow, page: Bounds) {
    split::place_controls(win, page);
    drag::place_sheet(win, page);
    side_panel::place(win, page);
}

pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    split::route(app, call).or_else(|| drag::route(app, target, call)).or_else(|| side_panel::route(app, call))
}

pub fn on_event(app: &mut App, target: &Target, ev: &UserEvent) {
    // A view joining the page layer can leave the views already there
    // unpainted until they are placed again.
    if let UserEvent::LoadFinished(crate::ipc::ViewKey::Overlay(w, n), _) = ev {
        if n == side_panel::PAGE {
            if let Some(win) = app.windows.get(w) {
                win.relayout();
            }
        }
    }
    if let UserEvent::Feature("layout", kind, d) = ev {
        let w = d["w"].as_u64().unwrap_or(0) as u32;
        match kind.as_str() {
            "split-tick" => split::tick(app, w),
            "drag-tick" => drag::tick(app, target),
            "drop-index" => drag::drop_index_arrived(app, d),
            other => log::debug!("layout: unknown event {other}"),
        }
    }
}

pub fn after_event(app: &mut App) {
    split::sync(app);
}

pub fn on_window_ready(app: &mut App, w: u32) {
    drag::adopt_pending(app, w);
}

// ── The real cursor ──────────────────────────────────────────────────────────
// A drag that crosses from the chrome onto a page view stops reaching the
// chrome, so these drags are followed from the OS cursor (as features/resize).

/// A thread posting `kind` for window `w` every `ms` while the flag is set.
fn ticker(proxy: &Proxy, kind: &'static str, w: u32, ms: u64) -> Arc<AtomicBool> {
    let alive = Arc::new(AtomicBool::new(true));
    let (flag, proxy) = (alive.clone(), proxy.clone());
    std::thread::spawn(move || {
        while flag.load(Ordering::Relaxed) {
            std::thread::sleep(std::time::Duration::from_millis(ms));
            post(&proxy, UserEvent::Feature("layout", kind.into(), json!({"w": w})));
        }
    });
    alive
}

/// The primary button is held (honouring swapped buttons).
fn button_down() -> bool {
    use windows::Win32::UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
        WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON},
    };
    unsafe {
        let key = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_RBUTTON } else { VK_LBUTTON };
        GetAsyncKeyState(key.0 as i32) as u16 & 0x8000 != 0
    }
}

/// The cursor within `win`'s client area, in its layout pixels.
fn cursor_in(win: &BrowserWindow) -> Option<(f64, f64)> {
    use windows::Win32::{
        Foundation::{HWND, POINT},
        Graphics::Gdi::ClientToScreen,
        UI::WindowsAndMessaging::GetCursorPos,
    };
    let (mut cur, mut origin) = (POINT::default(), POINT::default());
    unsafe {
        GetCursorPos(&mut cur).ok()?;
        if !ClientToScreen(HWND(win.window.hwnd() as _), &mut origin).as_bool() {
            return None;
        }
    }
    let s = win.scale();
    Some(((cur.x - origin.x) as f64 / s, (cur.y - origin.y) as f64 / s))
}

/// The cursor on screen, in `win`'s layout pixels.
fn cursor_screen(win: &BrowserWindow) -> Option<(f64, f64)> {
    let (x, y) = cursor_in(win)?;
    let (ox, oy) = win.window.origin();
    Some((ox + x, oy + y))
}

/// The browser window drawn under the cursor (the OS knows the stacking).
fn window_under_cursor(app: &App) -> Option<u32> {
    use windows::Win32::{
        Foundation::POINT,
        UI::WindowsAndMessaging::{GetAncestor, GetCursorPos, WindowFromPoint, GA_ROOT},
    };
    let mut cur = POINT::default();
    let root = unsafe {
        GetCursorPos(&mut cur).ok()?;
        GetAncestor(WindowFromPoint(cur), GA_ROOT)
    };
    app.windows.iter().find(|(_, x)| x.window.hwnd() == root.0 as isize).map(|(k, _)| *k)
}
