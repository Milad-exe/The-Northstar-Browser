//! The tab hover card (features/tab-hover-card.js) and the page-actions panel
//! (ipc/page-actions.js).

use std::{collections::HashMap, time::Instant};

use serde_json::{json, Value};

use super::{com, util};
use crate::{
    app::App,
    ipc::{Call, Reply, ViewKey},
    overlays::{panel_bounds, Anchor, PANEL_RADIUS, W_SM},
    window::Bounds,
};

const GAP: f64 = 6.0;
const EDGE: f64 = 8.0;
const PAGE_ACTIONS_H: f64 = 236.0;
const THUMB_MAX: usize = 60;

#[derive(Default)]
pub struct Hover {
    pub seq: u64,
    pub rect: Value,
    pub side: bool,
}

/// Pictures of tabs taken as you leave them: (window, tab) → (url, when, data URL).
#[derive(Default)]
pub struct Thumbs(pub HashMap<(u32, u32), (String, Instant, String)>);

/// Where the card goes for a tab at `rect`, `w`×`h` big (place()).
pub fn place(area_w: f64, area_h: f64, rect: &Value, w: f64, h: f64, side: bool) -> Bounds {
    let n = |k: &str| rect.get(k).and_then(Value::as_f64).unwrap_or(0.0);
    let (w, h) = (w.ceil(), h.ceil());
    let (x, y) = if side { (n("right") + GAP, n("top")) } else { (n("left"), n("bottom") + GAP) };
    let x = x.min(area_w - w - EDGE).max(EDGE);
    let y = y.min(area_h - h - EDGE).max(EDGE);
    Bounds { x: x.round(), y: y.round(), w, h }
}

fn is_private(app: &App, w: u32, i: u32) -> bool {
    app.windows.get(&w).map(|x| x.private || x.tabs.get(&i).map(|t| t.private).unwrap_or(false)).unwrap_or(true)
}

fn preview_for(app: &App, w: u32, i: u32) -> Value {
    if is_private(app, w, i) {
        return Value::Null;
    }
    let url = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()).unwrap_or_default();
    if !util::is_web(&url) {
        return Value::Null;
    }
    match app.ext.panels.thumbs.0.get(&(w, i)) {
        Some((u, _, d)) if *u == url => json!(d),
        _ => Value::Null,
    }
}

/// Picture the active tab before the chrome switches away from it.
pub fn capture_active(app: &mut App, w: u32) {
    let Some(win) = app.windows.get(&w) else { return };
    let Some(a) = win.active else { return };
    if is_private(app, w, a) {
        return;
    }
    let Some(t) = win.tabs.get(&a) else { return };
    let Some(v) = &t.view else { return };
    let url = v.url().unwrap_or_default();
    if !util::is_web(&url) {
        return;
    }
    com::capture(v, app.proxy.clone(), w, a, t.url.clone());
}

pub fn on_thumb(app: &mut App, d: &Value) {
    let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
    let (Some(url), Some(data)) = (d["url"].as_str(), d["data"].as_str()) else { return };
    let th = &mut app.ext.panels.thumbs.0;
    th.insert((w, i), (url.to_string(), Instant::now(), data.to_string()));
    while th.len() > THUMB_MAX {
        let Some(oldest) = th.iter().min_by_key(|(_, v)| v.1).map(|(k, _)| *k) else { break };
        th.remove(&oldest);
    }
}

fn hover_show(app: &mut App, w: u32, data: &Value) {
    if data.get("rect").is_none() || app.overlay_visible(w, "ctxmenu") || app.overlay_visible(w, "menu") {
        return;
    }
    let h = app.ext.panels.hover.entry(w).or_default();
    h.seq += 1;
    h.rect = data["rect"].clone();
    h.side = data["side"].as_bool().unwrap_or(false);
    let seq = h.seq;
    let mut d = data.clone();
    d["seq"] = json!(seq);
    if !data["active"].as_bool().unwrap_or(false) {
        if let Some(i) = data["index"].as_u64() {
            d["preview"] = preview_for(app, w, i as u32);
        }
    }
    if !app.ensure_overlay(w, "hovercard") {
        return;
    }
    app.overlay_emit(w, "hovercard", "hovercard:data", vec![d]);
}

fn hover_size(app: &mut App, w: u32, s: &Value) {
    let Some(h) = app.ext.panels.hover.get(&w) else { return };
    if s["seq"].as_u64() != Some(h.seq) {
        return;
    }
    let (rect, side) = (h.rect.clone(), h.side);
    let Some((cw, ch)) = app.windows.get(&w).map(|x| x.content_size()) else { return };
    let b = place(cw, ch, &rect, s["width"].as_f64().unwrap_or(0.0), s["height"].as_f64().unwrap_or(0.0), side);
    let was_open = app.overlay_visible(w, "hovercard");
    app.show_overlay(w, "hovercard", b, 0);
    if !was_open {
        app.overlay_emit(w, "hovercard", "overlay:enter", vec![]);
    }
}

pub fn hover_hide(app: &mut App, w: u32) {
    if let Some(h) = app.ext.panels.hover.get_mut(&w) {
        h.seq += 1;
    }
    app.hide_overlay(w, "hovercard");
}

fn page_actions_hide(app: &mut App, w: u32) -> bool {
    let r = app.hide_overlay(w, "pageactions");
    if let Some(win) = app.windows.get(&w) {
        let _ = win.chrome.focus();
    }
    r
}

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    let from_chrome = matches!(call.from, ViewKey::Chrome(_));
    Some(match call.channel.as_str() {
        "hovercard:show" if from_chrome => {
            hover_show(app, w, call.arg(0));
            Ok(Value::Null)
        }
        "hovercard:hide" if from_chrome => {
            hover_hide(app, w);
            Ok(Value::Null)
        }
        "hovercard:size" => {
            hover_size(app, w, call.arg(0));
            Ok(Value::Null)
        }
        "page-actions-toggle" => {
            if app.overlay_visible(w, "pageactions") {
                return Some(Ok(json!(page_actions_hide(app, w))));
            }
            app.dismiss_popups(w, Some("pageactions"));
            let Some((cw, ch)) = app.windows.get(&w).map(|x| x.content_size()) else { return Some(Ok(json!(false))) };
            let anchor = Anchor::from(call.arg(0));
            app.show_overlay(w, "pageactions", panel_bounds(cw, ch, anchor, W_SM, PAGE_ACTIONS_H, false), PANEL_RADIUS);
            let state = if call.arg(1).is_object() { call.arg(1).clone() } else { json!({}) };
            app.overlay_emit(w, "pageactions", "page-actions-state", vec![state]);
            app.overlay_emit(w, "pageactions", "overlay:enter", vec![]);
            if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get("pageactions")) {
                let _ = o.view.focus();
            }
            Ok(json!(true))
        }
        "page-actions-run" => {
            let name = call.str(0).to_string();
            if name == "copy-link" {
                let url = app.windows.get(&w).and_then(|x| x.tabs.get(&x.active?)).map(|t| t.url.clone()).unwrap_or_default();
                if util::is_web(&url) {
                    com::clipboard_write(&url);
                }
            } else if let Some(win) = app.windows.get(&w) {
                win.emit("page-action", &[json!(name)]);
            }
            Ok(json!(true))
        }
        "page-actions-close" => Ok(json!(page_actions_hide(app, w))),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn card_placement() {
        let r = json!({"left": 10.0, "right": 250.0, "top": 100.0, "bottom": 132.0});
        assert_eq!(place(1280.0, 800.0, &r, 300.2, 80.0, false), Bounds { x: 10.0, y: 138.0, w: 301.0, h: 80.0 });
        assert_eq!(place(1280.0, 800.0, &r, 300.0, 80.0, true), Bounds { x: 256.0, y: 100.0, w: 300.0, h: 80.0 });
        let low = json!({"left": 1200.0, "right": 1260.0, "top": 780.0, "bottom": 798.0});
        let b = place(1280.0, 800.0, &low, 300.0, 80.0, false);
        assert_eq!((b.x, b.y), (1280.0 - 300.0 - 8.0, 800.0 - 80.0 - 8.0));
    }
}
