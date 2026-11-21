//! Feature area: resize — dragging the sidebar's edge (ipc/tabs.js
//! sidebar:resize-start).
//!
//! The chrome and the page are separate native views: once the cursor crosses
//! the sidebar/page seam mid-drag, the chrome stops hearing the pointer, and
//! the release can land on the page so its pointerup never comes either. So
//! the drag is driven from the real cursor: the page is hidden for the drag
//! (a live relayout per frame stutters on a heavy page), the width follows
//! the cursor's x at ~60 Hz with only the chrome's sidebar moving, and the
//! mouse button coming up ends it — then every window takes the width once
//! and the page comes back at its new size.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use serde_json::json;

use crate::{
    app::{post, App, Target},
    event::UserEvent,
    handlers::clamp_sidebar,
    ipc::{Call, Reply, ViewKey},
};

const TICK: Duration = Duration::from_millis(16);
/// Only reached if the button state cannot be read.
const SAFETY: Duration = Duration::from_secs(30);

struct Drag {
    /// The page view hidden for the drag.
    blanked: Option<u32>,
    started: Instant,
    alive: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct State {
    drags: HashMap<u32, Drag>,
}

pub fn is_dragging(app: &App, w: u32) -> bool {
    app.ext.resize.drags.contains_key(&w)
}

fn start(app: &mut App, w: u32) {
    if is_dragging(app, w) {
        return;
    }
    let Some(win) = app.windows.get(&w) else { return };
    let blanked = win.active.filter(|a| win.tabs.get(a).and_then(|t| t.view.as_ref()).map(|v| v.set_visible(false).is_ok()).unwrap_or(false));
    let alive = Arc::new(AtomicBool::new(true));
    let (flag, proxy) = (alive.clone(), app.proxy.clone());
    std::thread::spawn(move || {
        while flag.load(Ordering::Relaxed) {
            std::thread::sleep(TICK);
            post(&proxy, UserEvent::Feature("resize", "tick".into(), json!({"w": w})));
        }
    });
    app.ext.resize.drags.insert(w, Drag { blanked, started: Instant::now(), alive });
}

/// The primary button is still held (honouring swapped buttons).
fn button_down() -> Option<bool> {
    use windows::Win32::UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
        WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON},
    };
    unsafe {
        let key = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_RBUTTON } else { VK_LBUTTON };
        Some(GetAsyncKeyState(key.0 as i32) as u16 & 0x8000 != 0)
    }
}

/// The cursor's x within window `w`'s content, in layout pixels.
fn cursor_x(app: &App, w: u32) -> Option<f64> {
    use tao::platform::windows::WindowExtWindows;
    use windows::Win32::{
        Foundation::{HWND, POINT},
        Graphics::Gdi::ClientToScreen,
        UI::WindowsAndMessaging::GetCursorPos,
    };
    let win = app.windows.get(&w)?;
    let (mut cur, mut origin) = (POINT::default(), POINT::default());
    unsafe {
        GetCursorPos(&mut cur).ok()?;
        if !ClientToScreen(HWND(win.window.hwnd() as _), &mut origin).as_bool() {
            return None;
        }
    }
    Some((cur.x - origin.x) as f64 / win.scale())
}

fn tick(app: &mut App, w: u32) {
    let Some(d) = app.ext.resize.drags.get(&w) else { return };
    if !button_down().unwrap_or(false) || d.started.elapsed() > SAFETY {
        end(app, w);
        return;
    }
    let Some(x) = cursor_x(app, w) else { return };
    let width = clamp_sidebar(x);
    let Some(win) = app.windows.get_mut(&w) else { return };
    if (win.layout.sidebar_width - width).abs() >= 1.0 {
        // The page is hidden: only the chrome's sidebar follows.
        win.layout.sidebar_width = width;
        win.emit("sidebar-width-changed", &[json!(width)]);
    }
}

/// The drag is over: the live width (not the chrome's own, which went stale
/// once its pointer events stopped) goes to every window, and the page comes
/// back at its new size.
pub fn end(app: &mut App, w: u32) -> f64 {
    let Some(d) = app.ext.resize.drags.remove(&w) else {
        return app.windows.get(&w).map(|x| x.layout.sidebar_width).unwrap_or(256.0);
    };
    d.alive.store(false, Ordering::Relaxed);
    let width = clamp_sidebar(app.windows.get(&w).map(|x| x.layout.sidebar_width).unwrap_or(256.0));
    app.state.set("sidebarWidth", json!(width));
    for win in app.windows.values_mut() {
        win.layout.sidebar_width = width;
        win.relayout();
        win.emit("sidebar-width-changed", &[json!(width)]);
        // The release may have landed on the page: the chrome's pointerup
        // never fired, so tell it the drag is over.
        win.emit("sidebar-resize-ended", &[json!(width)]);
    }
    if let Some(win) = app.windows.get(&w) {
        if let Some(b) = d.blanked.filter(|b| win.active == Some(*b)) {
            if let Some(v) = win.tabs.get(&b).and_then(|t| t.view.as_ref()) {
                let _ = v.set_visible(true);
            }
        }
    }
    width
}

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    let ViewKey::Chrome(w) = call.from else { return None };
    match call.channel.as_str() {
        "sidebar:resize-start" => {
            start(app, w);
            Some(Ok(json!(null)))
        }
        // While the cursor drives it, the chrome's own moves are stale.
        "sidebar:resize" if is_dragging(app, w) => Some(Ok(json!(app.windows.get(&w).map(|x| x.layout.sidebar_width).unwrap_or(256.0)))),
        "sidebar:resize-commit" if is_dragging(app, w) => Some(Ok(json!(end(app, w)))),
        _ => None,
    }
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    if let UserEvent::Feature("resize", kind, d) = ev {
        if kind == "tick" {
            let w = d["w"].as_u64().unwrap_or(0) as u32;
            if app.windows.contains_key(&w) {
                tick(app, w);
            } else if let Some(d) = app.ext.resize.drags.remove(&w) {
                d.alive.store(false, Ordering::Relaxed);
            }
        }
    }
}
