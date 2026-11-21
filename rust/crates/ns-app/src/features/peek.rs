//! Feature area: peek — compact mode's sidebar peek (features/tabs/sidebar-peek.js).
//!
//! Push the pointer to the window's left edge and the window goes back to the
//! docked-sidebar layout for as long as you use it; move away and compact mode
//! returns. It is a temporary un-compact, not an overlay: the page really
//! resizes, so nothing is covered. `layout.compact` (the setting) is never
//! touched; `layout.peek` lifts it while open.
//!
//! The page does not relayout on every frame: opening slides the page view
//! right at its compact size and takes the docked size once at the end;
//! closing takes the compact size once and slides back. The chrome runs its
//! half of the motion with the same tokens, which it sends with the request.
//!
//! Leaving is watched from the real cursor (the sidebar and toolbar are drag
//! regions, which Windows hit-tests as title bar, so the chrome stops hearing
//! the pointer there), polled only while a peek is open.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use serde_json::{json, Value};

use crate::{
    app::{post, App, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
    window::{Bounds, SHELL_PAD, SHELL_TOP, UTILITY_BAR_H},
};

const POLL: Duration = Duration::from_millis(50);
/// Outside this long before it goes (a slip past the edge is forgiven).
const LEAVE_GRACE: Duration = Duration::from_millis(250);
const FRAME: Duration = Duration::from_millis(8);

/// A CSS `cubic-bezier(x1, y1, x2, y2)` as an easing of t in [0, 1].
pub fn bezier(x1: f64, y1: f64, x2: f64, y2: f64) -> impl Fn(f64) -> f64 {
    let a = move |p1: f64, p2: f64| 1.0 - 3.0 * p2 + 3.0 * p1;
    let b = move |p1: f64, p2: f64| 3.0 * p2 - 6.0 * p1;
    let c = move |p1: f64| 3.0 * p1;
    let at = move |t: f64, p1: f64, p2: f64| ((a(p1, p2) * t + b(p1, p2)) * t + c(p1)) * t;
    let slope = move |t: f64, p1: f64, p2: f64| 3.0 * a(p1, p2) * t * t + 2.0 * b(p1, p2) * t + c(p1);
    move |x: f64| {
        if x <= 0.0 {
            return 0.0;
        }
        if x >= 1.0 {
            return 1.0;
        }
        let mut t = x;
        for _ in 0..8 {
            let d = slope(t, x1, x2);
            if d.abs() < 1e-6 {
                break;
            }
            t -= (at(t, x1, x2) - x) / d;
        }
        at(t.clamp(0.0, 1.0), y1, y2)
    }
}

/// The chrome's motion token `{ ms, ease: "cubic-bezier(…)" }`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Motion {
    pub ms: f64,
    pub curve: Option<[f64; 4]>,
}

pub fn motion(v: &Value) -> Motion {
    let ms = v["ms"].as_f64().filter(|m| m.is_finite()).map(|m| m.clamp(0.0, 600.0)).unwrap_or(0.0);
    let curve = v["ease"].as_str().and_then(|e| {
        let inner = e.split("cubic-bezier(").nth(1)?.split(')').next()?;
        let n: Vec<f64> = inner.split(',').filter_map(|x| x.trim().parse().ok()).collect();
        (n.len() == 4).then(|| [n[0], n[1], n[2], n[3]])
    });
    Motion { ms, curve }
}

impl Motion {
    fn ease(&self, t: f64) -> f64 {
        match self.curve {
            Some([a, b, c, d]) => bezier(a, b, c, d)(t),
            None => t,
        }
    }
}

struct Anim {
    from: Bounds,
    to_x: f64,
    motion: Motion,
    start: Instant,
}

struct Peek {
    close: Motion,
    outside_since: Option<Instant>,
    last_poll: Instant,
}

#[derive(Default)]
pub struct State {
    open: HashMap<u32, Peek>,
    anim: HashMap<u32, Anim>,
    /// The ticker thread per window (frames and cursor polls) runs while set.
    ticking: HashMap<u32, Arc<AtomicBool>>,
}

fn ensure_ticker(app: &mut App, w: u32) {
    if app.ext.peek.ticking.get(&w).is_some_and(|f| f.load(Ordering::Relaxed)) {
        return;
    }
    let alive = Arc::new(AtomicBool::new(true));
    app.ext.peek.ticking.insert(w, alive.clone());
    let proxy = app.proxy.clone();
    std::thread::spawn(move || {
        while alive.load(Ordering::Relaxed) {
            std::thread::sleep(FRAME);
            post(&proxy, UserEvent::Feature("peek", "tick".into(), json!({"w": w})));
        }
    });
}

fn stop_ticker_if_idle(app: &mut App, w: u32) {
    if app.ext.peek.open.contains_key(&w) || app.ext.peek.anim.contains_key(&w) {
        return;
    }
    if let Some(f) = app.ext.peek.ticking.remove(&w) {
        f.store(false, Ordering::Relaxed);
    }
}

/// The page view a peek moves: the active tab's (none in split view).
fn page_view(app: &App, w: u32) -> Option<&wry::WebView> {
    let win = app.windows.get(&w)?;
    if win.split.is_some() {
        return None;
    }
    win.tabs.get(&win.active?)?.view.as_ref()
}

fn animate(app: &mut App, w: u32, from: Bounds, to_x: f64, m: Motion) {
    app.ext.peek.anim.remove(&w);
    if m.ms <= 0.0 || (from.x - to_x).abs() < 0.5 || page_view(app, w).is_none() {
        if let Some(win) = app.windows.get(&w) {
            win.relayout();
        }
        return;
    }
    if let Some(v) = page_view(app, w) {
        let _ = v.set_bounds(from.rect());
    }
    app.ext.peek.anim.insert(w, Anim { from, to_x, motion: m, start: Instant::now() });
    ensure_ticker(app, w);
}

fn frame(app: &mut App, w: u32) {
    let Some(a) = app.ext.peek.anim.get(&w) else { return };
    let t = (a.start.elapsed().as_secs_f64() * 1000.0 / a.motion.ms).min(1.0);
    let x = (a.from.x + (a.to_x - a.from.x) * a.motion.ease(t)).round();
    let b = Bounds { x, ..a.from };
    if let Some(v) = page_view(app, w) {
        let _ = v.set_bounds(b.rect());
    }
    if t >= 1.0 {
        app.ext.peek.anim.remove(&w);
        if let Some(win) = app.windows.get(&w) {
            win.relayout();
        }
        stop_ticker_if_idle(app, w);
    }
}

/// Bring the sidebar back for a moment. False when there is nothing to do.
pub fn start(app: &mut App, w: u32, tokens: &Value) -> bool {
    let Some(win) = app.windows.get_mut(&w) else { return false };
    if win.layout.peek || !win.layout.compact || win.layout.html_fullscreen || win.layout.top_strip {
        return false;
    }
    let from = win.page_bounds();
    win.layout.peek = true;
    let to = win.page_bounds();
    win.emit("sidebar-peek", &[json!({"on": true})]);
    app.ext.peek.open.insert(w, Peek { close: motion(&tokens["close"]), outside_since: None, last_poll: Instant::now() });
    animate(app, w, from, to.x, motion(&tokens["open"]));
    ensure_ticker(app, w);
    true
}

/// Back to compact (idempotent). `relayout: false` when the caller lays the
/// window out itself (compact being switched off).
pub fn end(app: &mut App, w: u32, reason: &str, relayout: bool) {
    let Some(p) = app.ext.peek.open.remove(&w) else { return };
    let Some(win) = app.windows.get_mut(&w) else { return };
    win.layout.peek = false;
    win.emit("sidebar-peek", &[json!({"on": false, "reason": reason})]);
    if !relayout {
        app.ext.peek.anim.remove(&w);
        stop_ticker_if_idle(app, w);
        return;
    }
    // Take the compact size where the page stands, then slide back.
    let to = win.page_bounds();
    let from_x = page_view(app, w).and_then(|v| v.bounds().ok()).map(|r| r.position.to_logical::<f64>(app.windows[&w].scale()).x).unwrap_or(to.x);
    animate(app, w, Bounds { x: from_x, ..to }, to.x, p.close);
    stop_ticker_if_idle(app, w);
}

/// Is the real cursor over the docked sidebar (or the edge strip)?
fn pointer_inside(app: &App, w: u32) -> Option<bool> {
    use tao::platform::windows::WindowExtWindows;
    use windows::Win32::{
        Foundation::{HWND, POINT},
        Graphics::Gdi::ClientToScreen,
        UI::WindowsAndMessaging::GetCursorPos,
    };
    let win = app.windows.get(&w)?;
    let hwnd = HWND(win.window.hwnd() as _);
    let (mut cur, mut origin) = (POINT::default(), POINT::default());
    unsafe {
        GetCursorPos(&mut cur).ok()?;
        if !ClientToScreen(hwnd, &mut origin).as_bool() {
            return None;
        }
    }
    let s = win.scale();
    let (x, y) = ((cur.x - origin.x) as f64 / s, (cur.y - origin.y) as f64 / s);
    let (cw, ch) = win.content_size();
    Some(inside(x, y, cw, ch, win.layout.sidebar_width))
}

/// The geometry of "still using the sidebar", in window coordinates.
pub fn inside(x: f64, y: f64, cw: f64, ch: f64, sidebar_w: f64) -> bool {
    if x < -2.0 || y < -2.0 || x > cw + 2.0 || y > ch + 2.0 {
        return false; // off the window altogether
    }
    if x < SHELL_PAD {
        return true; // the edge strip, full height
    }
    let top = SHELL_TOP + UTILITY_BAR_H;
    x <= sidebar_w && y >= top - 4.0
}

fn poll(app: &mut App, w: u32) {
    let Some(p) = app.ext.peek.open.get(&w) else { return };
    if p.last_poll.elapsed() < POLL {
        return;
    }
    let focused = app.windows.get(&w).map(|x| x.window.is_focused()).unwrap_or(false);
    if !focused {
        end(app, w, "window blur", true);
        return;
    }
    // Unsure where the cursor is: keep it open. A menu or panel opened from
    // the sidebar is still the sidebar being used.
    let inside = pointer_inside(app, w).unwrap_or(true)
        || app.windows.get(&w).map(|x| x.overlays.iter().any(|(n, o)| o.visible && n != "miniplayer" && n != "find")).unwrap_or(false);
    let p = app.ext.peek.open.get_mut(&w).unwrap();
    p.last_poll = Instant::now();
    if inside {
        p.outside_since = None;
        return;
    }
    match p.outside_since {
        None => p.outside_since = Some(Instant::now()),
        Some(t) if t.elapsed() >= LEAVE_GRACE => end(app, w, "pointer left", true),
        Some(_) => {}
    }
}

pub fn is_open(app: &App, w: u32) -> bool {
    app.ext.peek.open.contains_key(&w)
}

// ── Hooks ────────────────────────────────────────────────────────────────────

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    // Only the window's own chrome asks for a peek.
    let ViewKey::Chrome(w) = call.from else { return None };
    match call.channel.as_str() {
        "sidebar:peek" => Some(Ok(json!(start(app, w, call.arg(0))))),
        "sidebar:peek-end" => {
            end(app, w, "chrome", true);
            Some(Ok(Value::Null))
        }
        // Compact switched while a peek is open: the toggle lays out itself.
        "sidebar:toggleCompact" => {
            end(app, w, "compact", false);
            None
        }
        _ => None,
    }
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    match ev {
        UserEvent::Feature("peek", kind, d) if kind == "tick" => {
            let w = d["w"].as_u64().unwrap_or(0) as u32;
            if !app.windows.contains_key(&w) {
                if let Some(f) = app.ext.peek.ticking.remove(&w) {
                    f.store(false, Ordering::Relaxed);
                }
                return;
            }
            frame(app, w);
            poll(app, w);
            stop_ticker_if_idle(app, w);
        }
        UserEvent::Shortcut(from, c) if crate::shortcuts::action_for(c) == Some("toggle-sidebar") => {
            end(app, from.window(), "compact", false);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn motion_tokens() {
        let m = motion(&json!({"ms": 190, "ease": "cubic-bezier(0.2, 0, 0, 1)"}));
        assert_eq!(m, Motion { ms: 190.0, curve: Some([0.2, 0.0, 0.0, 1.0]) });
        assert_eq!(motion(&json!({"ms": 9000})).ms, 600.0);
        assert_eq!(motion(&json!({})), Motion { ms: 0.0, curve: None });
        let e = bezier(0.2, 0.0, 0.0, 1.0);
        assert_eq!((e(0.0), e(1.0)), (0.0, 1.0));
        assert!(e(0.5) > 0.5, "decelerating curve is past halfway at t=0.5");
    }
    #[test]
    fn inside_the_sidebar_or_the_edge() {
        assert!(inside(3.0, 20.0, 1280.0, 800.0, 256.0), "edge strip, even beside the toolbar");
        assert!(inside(200.0, 400.0, 1280.0, 800.0, 256.0));
        assert!(!inside(200.0, 20.0, 1280.0, 800.0, 256.0), "the toolbar row is not the sidebar");
        assert!(!inside(600.0, 400.0, 1280.0, 800.0, 256.0));
        assert!(!inside(-50.0, 400.0, 1280.0, 800.0, 256.0));
    }
}
