//! Window size, position and maximized state (window-manager.js
//! `_persistWindowBounds` / `createWindow`): every move, resize, maximize
//! and fullscreen is saved to `windowBounds` / `windowState`, and the first
//! window of a run opens where the last one was — put back on a display if
//! the one it was on is gone.

use serde_json::{json, Value};

use crate::{app::App, view::Window, window::Bounds};

/// A new window's size when nothing is saved.
const DEFAULT_W: f64 = 1280.0;
const DEFAULT_H: f64 = 820.0;
/// How much of a window must be on a display to count as visible.
const VISIBLE: f64 = 50.0;

/// What was saved: the normal (restored) rectangle and the state over it.
#[derive(Clone, Debug, PartialEq)]
pub struct Saved {
    pub normal: Bounds,
    pub maximized: bool,
    pub fullscreen: bool,
}

fn bounds_of(v: &Value) -> Option<Bounds> {
    let n = |k: &str| v.get(k).and_then(Value::as_f64).filter(|x| x.is_finite());
    let b = Bounds { x: n("x")?, y: n("y")?, w: n("width")?, h: n("height")? };
    (b.w > 0.0 && b.h > 0.0).then_some(b)
}

fn json_of(b: Bounds) -> Value {
    json!({"x": b.x.round(), "y": b.y.round(), "width": b.w.round(), "height": b.h.round()})
}

/// The saved geometry: `windowState` (normal bounds, else its bounds) and,
/// from before that existed, `windowBounds`.
pub fn saved(state: &Value, legacy: &Value) -> Option<Saved> {
    let normal = bounds_of(&state["normalBounds"]).or_else(|| bounds_of(&state["bounds"])).or_else(|| bounds_of(legacy))?;
    let fullscreen = state["isFullScreen"].as_bool().unwrap_or(false);
    let maximized = state["isMaximized"].as_bool().unwrap_or(false) && !fullscreen;
    Some(Saved { normal, maximized, fullscreen })
}

/// Electron's test: a window with less than 50px on every display's work
/// area goes to the top-left of the primary one (`areas[0]`), keeping its size.
pub fn clamp(b: Bounds, areas: &[Bounds]) -> Bounds {
    let visible = areas.iter().any(|a| b.x < a.x + a.w - VISIBLE && b.x + b.w > a.x + VISIBLE && b.y < a.y + a.h - VISIBLE && b.y + b.h > a.y + VISIBLE);
    match areas.first() {
        Some(p) if !visible => Bounds { x: p.x, y: p.y, ..b },
        _ => b,
    }
}

fn work_areas() -> Vec<Bounds> {
    ns_engine::work_areas().into_iter().map(|r| Bounds { x: r.x, y: r.y, w: r.w, h: r.h }).collect()
}

/// Where the first window of a run goes, and how it shows.
pub fn placement(app: &mut App) -> (Option<Bounds>, ns_engine::ShowAs) {
    let Some(s) = saved(&app.state.get("windowState"), &app.state.get("windowBounds")) else { return (None, ns_engine::ShowAs::Normal) };
    let show = if s.fullscreen {
        ns_engine::ShowAs::Fullscreen
    } else if s.maximized {
        ns_engine::ShowAs::Maximized
    } else {
        ns_engine::ShowAs::Normal
    };
    (Some(clamp(s.normal, &work_areas())), show)
}

/// A new browser window: the first of the run where the last one was,
/// any other at the default size.
pub fn new_window(app: &mut App, title: &str) -> Window {
    if !app.windows.is_empty() {
        return Window::new(DEFAULT_W, DEFAULT_H, title);
    }
    let (at, show) = placement(app);
    Window::new_at(DEFAULT_W, DEFAULT_H, title, at, show)
}

/// Window `w` moved, resized or changed state: save it. A minimized window
/// keeps what was saved; a maximized or fullscreen one keeps its normal
/// rectangle and records the state over it.
pub fn on_resized(app: &mut App, w: u32) {
    let Some(win) = app.windows.get(&w) else { return };
    if win.window.is_minimized() {
        return;
    }
    let Some(now) = win.window.screen_bounds().filter(|b| b.w > 0.0 && b.h > 0.0) else { return };
    let maximized = win.window.is_maximized();
    // A page's own fullscreen (a video) is not the window's state.
    let fullscreen = win.window.is_fullscreen() && !win.layout.html_fullscreen;
    let normal = if maximized || fullscreen {
        match saved(&app.state.get("windowState"), &app.state.get("windowBounds")) {
            Some(s) => s.normal,
            None => return,
        }
    } else {
        now
    };
    let state = json!({"bounds": json_of(now), "normalBounds": json_of(normal), "isMaximized": maximized, "isFullScreen": fullscreen});
    if app.state.get("windowState") != state {
        app.state.set("windowBounds", json_of(normal));
        app.state.set("windowState", state);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b(x: f64, y: f64, w: f64, h: f64) -> Bounds {
        Bounds { x, y, w, h }
    }

    #[test]
    fn reads_what_it_writes() {
        let st = json!({"bounds": {"x": 0, "y": 0, "width": 1920, "height": 1040}, "normalBounds": {"x": 100, "y": 80, "width": 1200, "height": 800}, "isMaximized": true, "isFullScreen": false});
        assert_eq!(saved(&st, &Value::Null), Some(Saved { normal: b(100.0, 80.0, 1200.0, 800.0), maximized: true, fullscreen: false }));
        // Only the old key: its rectangle, normal state.
        let legacy = json!({"x": 5, "y": 6, "width": 900, "height": 700});
        assert_eq!(saved(&Value::Null, &legacy).map(|s| (s.normal, s.maximized)), Some((b(5.0, 6.0, 900.0, 700.0), false)));
        // Nothing usable.
        assert_eq!(saved(&Value::Null, &json!({"x": 0, "y": 0, "width": 0, "height": 10})), None);
        // Fullscreen wins over maximized.
        let full = json!({"normalBounds": {"x": 1, "y": 1, "width": 900, "height": 700}, "isMaximized": true, "isFullScreen": true});
        assert_eq!(saved(&full, &Value::Null).map(|s| (s.maximized, s.fullscreen)), Some((false, true)));
    }

    #[test]
    fn off_screen_windows_come_back() {
        let areas = [b(0.0, 0.0, 1920.0, 1040.0), b(1920.0, 0.0, 1280.0, 1000.0)];
        // On the second display: kept.
        assert_eq!(clamp(b(2000.0, 100.0, 900.0, 700.0), &areas), b(2000.0, 100.0, 900.0, 700.0));
        // That display is gone: to the primary's corner, same size.
        assert_eq!(clamp(b(2000.0, 100.0, 900.0, 700.0), &areas[..1]), b(0.0, 0.0, 900.0, 700.0));
        // Only a sliver showing counts as gone.
        assert_eq!(clamp(b(1890.0, 10.0, 900.0, 700.0), &areas[..1]), b(0.0, 0.0, 900.0, 700.0));
        assert_eq!(clamp(b(-30.0, -10.0, 900.0, 700.0), &areas[..1]), b(-30.0, -10.0, 900.0, 700.0));
        // No displays known: as saved.
        assert_eq!(clamp(b(5000.0, 5000.0, 900.0, 700.0), &[]), b(5000.0, 5000.0, 900.0, 700.0));
    }
}
