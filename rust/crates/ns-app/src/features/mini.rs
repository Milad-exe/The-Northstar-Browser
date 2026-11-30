//! Feature area: mini — the mini media player (features/mini-player.js).
//!
//! A floating bar over the bottom of the window, shown while a tab you are not
//! looking at plays audible media: it appears when a background tab starts
//! playing, or when you switch away from a playing tab, and goes when you
//! return to that tab, dismiss it (until a different tab plays), or the tab
//! closes. It reads and drives the page's media by script; mute is the tab's
//! own mute. Settings → General `miniPlayerEnabled` turns it off.

use std::{collections::HashMap, time::Duration};

use serde_json::{json, Value};

use crate::{
    app::{App, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
    window::Bounds,
    surface,
};

pub const NAME: &str = "miniplayer";
const BAR_MAXW: f64 = 760.0;
const BAR_H: f64 = 84.0;
const MARGIN: f64 = 16.0;
/// Audibility needs a beat to settle after playback starts.
const SETTLE_MS: u64 = 300;

const READ_STATE_JS: &str = include_str!("../../assets/page/media-state.js");
const TOGGLE_JS: &str = include_str!("../../assets/page/media-toggle.js");

#[derive(Default)]
struct Mini {
    /// The tab the panel is showing (panel is up when Some).
    tab: Option<u32>,
    /// Dismissed for this tab until a different tab plays.
    dismissed_for: Option<u32>,
    /// Active tab last seen (switch detection).
    seen: Option<Option<u32>>,
}

#[derive(Default)]
pub struct State {
    win: HashMap<u32, Mini>,
}

/// The bar: full width up to 760, centred, 16 above the window's bottom edge.
pub fn bar_bounds(content_w: f64, content_h: f64) -> Bounds {
    let w = BAR_MAXW.min(content_w - 2.0 * MARGIN).max(0.0);
    Bounds { x: ((content_w - w) / 2.0).round().max(0.0), y: (content_h - BAR_H - MARGIN).max(0.0), w, h: BAR_H }
}

fn seek_js(frac: f64) -> String {
    format!(
        "(() => {{ try {{ const els = [...document.querySelectorAll('video,audio')].filter(m => (m.duration || 0) > 0 || !m.paused); const m = els.find(x => !x.paused) || els[0]; if (m && m.duration && isFinite(m.duration)) m.currentTime = {frac} * m.duration; return true; }} catch (e) {{ return false; }} }})()"
    )
}

fn volume_js(vol: f64) -> String {
    format!("(() => {{ try {{ [...document.querySelectorAll('video,audio')].forEach(m => {{ m.volume = {vol}; }}); return true; }} catch (e) {{ return false; }} }})()")
}

fn enabled(app: &mut App) -> bool {
    app.state.get("miniPlayerEnabled").as_bool() != Some(false)
}

fn tab_audible(app: &App, w: u32, i: u32) -> bool {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.audible && t.view.is_some()).unwrap_or(false)
}

pub fn bound_tab(app: &App, w: u32) -> Option<u32> {
    app.ext.mini.win.get(&w).and_then(|m| m.tab)
}

fn show(app: &mut App, w: u32, i: u32) {
    if !enabled(app) || !tab_audible(app, w, i) {
        return;
    }
    let m = app.ext.mini.win.entry(w).or_default();
    if m.dismissed_for == Some(i) {
        return;
    }
    if let Some(cur) = m.tab {
        // Another tab may not steal the panel while its tab is still playing.
        if cur != i && tab_audible(app, w, cur) {
            return;
        }
        app.ext.mini.win.entry(w).or_default().tab = Some(i);
        push_state(app, w);
        return;
    }
    m.tab = Some(i);
    let Some((cw, ch)) = app.windows.get(&w).map(|x| x.content_size()) else { return };
    app.show_overlay(w, NAME, bar_bounds(cw, ch), crate::overlays::PANEL_RADIUS);
    app.overlay_emit(w, NAME, "overlay:enter", vec![]);
    push_state(app, w);
}

pub fn hide(app: &mut App, w: u32) {
    if let Some(m) = app.ext.mini.win.get_mut(&w) {
        m.tab = None;
    }
    app.hide_overlay(w, NAME);
}

/// Show for `i` once its audibility has settled.
fn show_soon(app: &App, w: u32, i: u32) {
    let p = app.proxy.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(SETTLE_MS));
        crate::app::post(&p, UserEvent::Feature("mini", "settled".into(), json!({"w": w, "i": i})));
    });
}

/// Read the bound tab's playback and hand it to the panel.
pub fn push_state(app: &mut App, w: u32) {
    let Some(i) = bound_tab(app, w) else { return };
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) else {
        hide(app, w);
        return;
    };
    let proxy = app.proxy.clone();
    let r = v.evaluate_script_with_callback(READ_STATE_JS, move |res| {
        let s: Value = serde_json::from_str(&res).unwrap_or(Value::Null);
        crate::app::post(&proxy, UserEvent::Feature("mini", "state".into(), json!({"w": w, "i": i, "s": s})));
    });
    if let Err(e) = r {
        log::debug!("mini: read state: {e}");
    }
}

fn on_state(app: &mut App, d: &Value) {
    let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
    if bound_tab(app, w) != Some(i) {
        return;
    }
    let Some(t) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)) else {
        hide(app, w);
        return;
    };
    let (audible, muted, title) = (t.audible, t.muted, t.title.clone());
    let mut s = d["s"].clone();
    if !s.is_object() {
        // Nothing left to control (the tab navigated away, or the media was
        // removed) and nothing audible: the panel goes. A new play reopens it.
        if !audible {
            hide(app, w);
            return;
        }
        s = json!({"title": title, "artist": "", "cur": 0, "dur": 0, "paused": false});
    }
    s["muted"] = json!(muted);
    app.overlay_emit(w, NAME, "mp-state", vec![s]);
}

fn give_focus_back(app: &App, w: u32) {
    if let Some(v) = app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).and_then(|t| t.view.as_ref()) {
        let _ = v.focus();
    }
}

fn act(app: &mut App, w: u32, what: &str, value: &Value) {
    let Some(i) = bound_tab(app, w) else { return };
    let num = |v: &Value| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())).unwrap_or(0.0).clamp(0.0, 1.0);
    match what {
        "toggle" | "seek" | "volume" => {
            let js = match what {
                "toggle" => TOGGLE_JS.to_string(),
                "seek" => seek_js(num(value)),
                _ => volume_js(num(value)),
            };
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) {
                // play() from a background tab needs activation, as from a click.
                surface::eval_with_gesture(v, &js);
            }
            push_state(app, w);
        }
        "mute" => {
            if let Some(win) = app.windows.get_mut(&w) {
                if let Some(t) = win.tabs.get_mut(&i) {
                    t.muted = !t.muted;
                    if let Some(v) = &t.view {
                        surface::set_muted(v, t.muted);
                    }
                }
                win.send_media(i);
            }
            push_state(app, w);
        }
        "goto" => {
            hide(app, w);
            app.activate(w, i);
            return;
        }
        "close" => {
            app.ext.mini.win.entry(w).or_default().dismissed_for = Some(i);
            hide(app, w);
        }
        other => log::debug!("mini: unknown action {other}"),
    }
    // The panel is a pointer surface; keystrokes stay with the page.
    give_focus_back(app, w);
}

// ── Hooks ────────────────────────────────────────────────────────────────────

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    match call.channel.as_str() {
        "mp-action" if matches!(&call.from, ViewKey::Overlay(_, n) if n == NAME) => {
            act(app, call.from.window(), call.str(0), call.arg(1));
            Some(Ok(json!(true)))
        }
        _ => None,
    }
}

/// Settings → General turned the player off: it goes from every window.
pub fn on_setting(app: &mut App, key: &str, value: &Value) {
    if key == "miniPlayerEnabled" && value.as_bool() == Some(false) {
        let ws: Vec<u32> = app.windows.keys().copied().collect();
        for w in ws {
            hide(app, w);
        }
    }
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    match ev {
        UserEvent::Audio(ViewKey::Tab(w, i), on) => {
            let active = app.windows.get(w).and_then(|x| x.active);
            if *on && active != Some(*i) {
                let m = app.ext.mini.win.entry(*w).or_default();
                // A different tab starting playback clears an earlier dismissal.
                if m.dismissed_for.is_some() && m.dismissed_for != Some(*i) {
                    m.dismissed_for = None;
                }
                show_soon(app, *w, *i);
            } else if !on && bound_tab(app, *w) == Some(*i) {
                push_state(app, *w);
            }
        }
        UserEvent::Feature("mini", kind, d) => match kind.as_str() {
            "settled" => {
                let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
                if app.windows.get(&w).and_then(|x| x.active) != Some(i) {
                    show(app, w, i);
                }
            }
            "state" => on_state(app, d),
            other => log::debug!("mini: unknown event {other}"),
        },
        UserEvent::LoadFinished(ViewKey::Overlay(w, n), _) if n == NAME => {
            push_state(app, *w);
            give_focus_back(app, *w);
        }
        _ => {}
    }
}

/// After every event: react to tab switches and closes.
pub fn after_event(app: &mut App) {
    let ws: Vec<(u32, Option<u32>)> = app.windows.iter().map(|(w, x)| (*w, x.active)).collect();
    for (w, active) in ws {
        let (prev, tab, dismissed) = {
            let m = app.ext.mini.win.entry(w).or_default();
            (m.seen, m.tab, m.dismissed_for)
        };
        if prev == Some(active) {
            // Same tab — but the bound tab may have been closed.
            if tab.map(|b| !has_tab(app, w, b)).unwrap_or(false) {
                hide(app, w);
            }
            continue;
        }
        let stale = dismissed.map(|d| !has_tab(app, w, d)).unwrap_or(false);
        if let Some(m) = app.ext.mini.win.get_mut(&w) {
            m.seen = Some(active);
            if stale {
                m.dismissed_for = None;
            }
        }
        // Arrived at the media tab.
        if tab.is_some() && tab == active {
            hide(app, w);
        }
        // Walked away from a playing tab.
        if let Some(Some(p)) = prev {
            if Some(p) != active && tab_audible(app, w, p) && dismissed != Some(p) {
                show_soon(app, w, p);
            }
        }
    }
    app.ext.mini.win.retain(|w, _| app.windows.contains_key(w));
}

fn has_tab(app: &App, w: u32, i: u32) -> bool {
    app.windows.get(&w).map(|x| x.tabs.contains_key(&i)).unwrap_or(false)
}

/// Once a second, like the Electron panel's poll.
pub fn on_tick(app: &mut App, _target: &Target) {
    let ws: Vec<u32> = app.ext.mini.win.iter().filter(|(_, m)| m.tab.is_some()).map(|(w, _)| *w).collect();
    for w in ws {
        push_state(app, w);
    }
}

/// This area's hooks (features/mod.rs `AREAS`).
pub struct Area;

impl super::Feature for Area {
    fn route(&self, app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
        route(app, target, call)
    }

    fn on_event(&self, app: &mut App, target: &Target, ev: &UserEvent) {
        on_event(app, target, ev)
    }

    fn after_event(&self, app: &mut App) {
        after_event(app)
    }

    fn on_tick(&self, app: &mut App, target: &Target) {
        on_tick(app, target)
    }

    fn on_setting(&self, app: &mut App, key: &str, value: &Value) {
        on_setting(app, key, value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bar_sits_centred_at_the_bottom() {
        let b = bar_bounds(1280.0, 800.0);
        assert_eq!((b.x, b.y, b.w, b.h), (260.0, 700.0, 760.0, 84.0));
        let narrow = bar_bounds(600.0, 400.0);
        assert_eq!((narrow.x, narrow.w), (16.0, 568.0));
    }
    #[test]
    fn scripts_take_numbers_only() {
        assert!(seek_js(0.5).contains("m.currentTime = 0.5 * m.duration"));
        assert!(volume_js(1.0).contains("m.volume = 1"));
        assert!(READ_STATE_JS.contains("mediaSession"));
        assert!(TOGGLE_JS.contains("'paused'"));
    }
}
