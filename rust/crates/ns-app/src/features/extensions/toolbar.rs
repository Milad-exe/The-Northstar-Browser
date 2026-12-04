//! The extension toolbar (ipc/extensions.js + electron-chrome-extensions'
//! browser actions): the chrome's `<browser-action-list>` buttons
//! (assets/browser-action.js), the puzzle panel listing every extension with
//! its pin, and an action's popup — the extension's own page, opened on the
//! active tab's profile (where the extension runs) under its button.
//!
//! An action without a popup fires `chrome.action.onClicked`, sent over
//! DevTools (flows.rs).
//! Badges, titles and popups set at run time come from live.rs.

use std::{fs, path::Path};

use serde_json::{json, Value};

use super::{find_idx, localize, reg};
use crate::{
    app::{App, ViewOpts},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
    overlays::{panel_bounds, Anchor, W_MD},
    window::Overlay,
};

/// The overlay an action's popup lives in.
pub const POPUP: &str = "extpopup";
const PANEL: &str = "extensions";
const PANEL_MAX_H: f64 = 500.0;
/// Chrome's popup size limits.
const POPUP_MIN: f64 = 25.0;
const POPUP_MAX: (f64, f64) = (800.0, 600.0);

/// Run in the popup once loaded. It reports its size: the body
/// shrink-wrapped, margins included (as Chrome sizes a popup to its content;
/// the root element itself cannot shrink) — now, and again as the page
/// settles. And a press outside
/// it (on the chrome or a page) takes its focus, which closes it.
/// (DevTools calls get no answer from an extension's page, so it reports
/// over IPC itself.)
const SETUP: &str = r#"(() => {
  const ipc = window.__nsBridge && window.__nsBridge.ipcRenderer;
  if (!ipc) return;
  const report = () => {
    const b = document.body;
    if (!b) return;
    const s = b.style.cssText;
    b.style.display = 'inline-block';
    const r = b.getBoundingClientRect();
    const m = getComputedStyle(b);
    const px = (v) => parseFloat(v) || 0;
    const size = [Math.ceil(r.width + px(m.marginLeft) + px(m.marginRight)), Math.ceil(r.height + px(m.marginTop) + px(m.marginBottom))];
    b.style.cssText = s;
    try { ipc.send('extensions-popup-size', size); } catch (e) { console.error(e); }
  };
  report();
  for (const ms of [100, 400, 1000]) setTimeout(report, ms);
  window.addEventListener('blur', () => { try { ipc.send('extensions-close-action-popup'); } catch (e) { console.error(e); } });
})();"#;

/// An extension's toolbar action, from its manifest.
pub struct Action {
    pub title: String,
    pub popup: Option<String>,
    /// The manifest declares an action.
    pub present: bool,
}

pub fn action_of(path: &str, name: &str) -> Action {
    let root = Path::new(path);
    let m: Value = fs::read_to_string(root.join("manifest.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    let a = if m["action"].is_object() { &m["action"] } else { &m["browser_action"] };
    let title = a["default_title"].as_str().map(|t| localize(root, &m, t)).filter(|t| !t.is_empty()).unwrap_or_else(|| name.to_string());
    let popup = a["default_popup"].as_str().filter(|p| !p.is_empty()).map(|p| p.trim_start_matches('/').to_string());
    Action { title, popup, present: a.is_object() }
}

/// The popup page an extension set at run time (`chrome.action.setPopup`;
/// empty: none), relative to its root.
fn live_popup(live: &Value, id: &str) -> Option<Option<String>> {
    let p = live["popup"].as_str()?;
    Some(Some(p.strip_prefix(&format!("chrome-extension://{id}/")).unwrap_or(p).to_string()).filter(|p| !p.is_empty()))
}

fn pinned_map(app: &mut App) -> Value {
    let m = app.state.get("extPinned");
    if m.is_object() {
        m
    } else {
        json!({})
    }
}

/// Pinned unless switched off (an install lands in the toolbar).
pub fn is_pinned(app: &mut App, id: &str) -> bool {
    pinned_map(app)[id].as_bool() != Some(false)
}

/// The toolbar's state (`browserAction.getState`): every enabled extension
/// the engine has loaded.
fn state(app: &mut App, w: u32) -> Value {
    app.ext.extensions.toolbar_seen = true;
    let active = app.windows.get(&w).and_then(|x| x.active).map(|a| a as i64).unwrap_or(-1);
    // Not one added since startup: the engine loads it at the next start, and
    // its button opened a page the engine blocks ("…is blocked").
    let loaded = app.ext.extensions.loaded.clone();
    let list: Vec<super::Ext> = reg(app).iter().filter(|e| e.enabled && loaded.contains(&e.path)).cloned().collect();
    let actions: Vec<Value> = list
        .iter()
        .filter_map(|e| {
            let id = e.id.clone()?;
            let a = action_of(&e.path, &e.name);
            let mut row = json!({"id": id, "title": a.title, "popup": a.popup, "icon": e.icon, "tabs": {}});
            // What it set while running, for this window's active tab.
            if let Some(live) = super::live::state_for(app, w, &id) {
                if let Some(t) = live["title"].as_str().filter(|t| !t.is_empty()) {
                    row["title"] = json!(t);
                }
                if let Some(p) = live_popup(&live, &id) {
                    row["popup"] = json!(p);
                }
                row["text"] = live["text"].clone();
                row["color"] = live["color"].clone();
            }
            Some(row)
        })
        .collect();
    json!({"activeTabId": active, "actions": actions})
}

/// Tell every chrome to fetch the toolbar again.
pub fn changed(app: &App) {
    for win in app.windows.values() {
        win.emit("browserAction.update", &[]);
    }
}

fn open_popup(app: &mut App, w: u32, id: &str, anchor: &Value) -> bool {
    close_popup(app, w);
    let Some(n) = find_idx(app, id) else { return false };
    let (name, path) = {
        let e = &reg(app)[n];
        (e.name.clone(), e.path.clone())
    };
    let live = super::live::state_for(app, w, id).and_then(|l| live_popup(&l, id));
    let Some(page) = live.unwrap_or_else(|| action_of(&path, &name).popup) else {
        super::flows::click(app, w, id, anchor);
        return false;
    };
    open_page(app, w, id, &page, anchor)
}

/// Open extension `id`'s popup page `page` under `anchor` (the button).
pub fn open_page(app: &mut App, w: u32, id: &str, page: &str, anchor: &Value) -> bool {
    close_popup(app, w);
    let url = format!("chrome-extension://{id}/{page}");
    let Some(win) = app.windows.get(&w) else { return false };
    if win.private {
        return false;
    }
    let profile = win
        .active
        .and_then(|a| win.tabs.get(&a))
        .and_then(|t| t.profile.clone().or_else(|| app.space_profile.as_ref().and_then(|f| f(&t.workspace))));
    let n = |k: &str| anchor[k].as_f64().unwrap_or(0.0);
    let a = Anchor { left: n("x"), right: n("x") + n("width"), top: n("y"), bottom: n("y") + n("height") };
    let (cw, ch) = popup_room(win);
    // Laid out at the largest size first, then fitted to the page (on load).
    let b = panel_bounds(cw, ch, Some(a), POPUP_MAX.0, POPUP_MAX.1, false);
    let key = ViewKey::Overlay(w, POPUP.into());
    let built = App::build_view_pub(&win.window, &app.proxy, &key, &url, b, &ViewOpts { preload: "", chrome: false, private: false, visible: false, page: false, profile });
    let view = match built {
        Ok(v) => v,
        Err(e) => {
            log::error!("extensions: popup {url}: {e}");
            return false;
        }
    };
    view.set_title("Extension");
    let Some(win) = app.windows.get_mut(&w) else { return false };
    win.overlays.insert(POPUP.into(), Overlay { view, visible: true, bounds: b, state: json!({"id": id, "anchor": anchor}), loaded: false, pending: Vec::new() });
    true
}

pub fn close_popup(app: &mut App, w: u32) -> bool {
    app.windows.get_mut(&w).and_then(|x| x.overlays.remove(POPUP)).is_some()
}

/// The height a popup may use: the window's, or down to the bottom of the
/// screen when that is lower — the popup is a window of its own, so (as in
/// Chrome) a short browser window does not cut a tall popup short.
fn popup_room(win: &crate::window::BrowserWindow) -> (f64, f64) {
    let (cw, ch) = win.content_size();
    let (ox, oy) = win.window.origin();
    let screen = ns_engine::work_areas().into_iter().find(|a| ox >= a.x && ox < a.x + a.w && oy >= a.y && oy < a.y + a.h);
    (cw, screen.map(|a| ch.max(a.y + a.h - oy)).unwrap_or(ch))
}

/// Size the popup to its page and show it under its button.
fn fit_popup(app: &mut App, w: u32, size: &Value) {
    let Some(win) = app.windows.get_mut(&w) else { return };
    let (cw, ch) = popup_room(win);
    let Some(o) = win.overlays.get_mut(POPUP) else { return };
    let dim = |i: usize, max: f64| size[i].as_f64().unwrap_or(max).clamp(POPUP_MIN, max);
    let (pw, ph) = (dim(0, POPUP_MAX.0), dim(1, POPUP_MAX.1));
    let n = |k: &str| o.state["anchor"][k].as_f64().unwrap_or(0.0);
    let a = Anchor { left: n("x"), right: n("x") + n("width"), top: n("y"), bottom: n("y") + n("height") };
    let b = panel_bounds(cw, ch, Some(a), pw, ph, false);
    o.bounds = b;
    let _ = o.view.set_bounds(b.rect());
    let _ = o.view.set_visible(true);
    let _ = o.view.focus();
}

// ── The puzzle panel ─────────────────────────────────────────────────────────

fn panel_rows(app: &mut App) -> Value {
    let mut rows = super::list_rows(app);
    if let Some(list) = rows.as_array_mut() {
        for r in list {
            let id = r["id"].as_str().unwrap_or("").to_string();
            r["pinned"] = json!(is_pinned(app, &id));
        }
    }
    rows
}

fn toggle_panel(app: &mut App, w: u32, anchor: &Value) -> bool {
    if app.overlay_visible(w, PANEL) {
        hide_panel(app, w);
        return false;
    }
    close_popup(app, w);
    let Some(a) = Anchor::from(anchor) else { return false };
    let Some((cw, ch)) = app.windows.get(&w).map(|x| x.content_size()) else { return false };
    let count = reg(app).len() as f64;
    // ipc/extensions.js boundsFor: head + foot + rows (or the empty state).
    let body = if count > 0.0 { count * 58.0 + 8.0 } else { 108.0 };
    let b = panel_bounds(cw, ch, Some(a), W_MD, (48.0 + 41.0 + body).min(PANEL_MAX_H), false);
    let rows = panel_rows(app);
    app.show_overlay(w, PANEL, b, crate::overlays::PANEL_RADIUS);
    if let Some(o) = app.windows.get_mut(&w).and_then(|x| x.overlays.get_mut(PANEL)) {
        o.state = json!({"anchor": anchor});
    }
    app.overlay_emit(w, PANEL, "extensions-data", vec![rows]);
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get(PANEL)) {
        let _ = o.view.focus();
    }
    true
}

fn hide_panel(app: &mut App, w: u32) -> bool {
    let hid = app.hide_overlay(w, PANEL);
    if hid {
        if let Some(win) = app.windows.get(&w) {
            win.emit("extensions-panel-closed", &[]);
        }
    }
    hid
}

/// The panel measured itself: fit the view to it.
fn panel_height(app: &mut App, w: u32, h: f64) -> bool {
    let Some(win) = app.windows.get(&w) else { return false };
    let (cw, ch) = win.content_size();
    let Some(anchor) = win.overlays.get(PANEL).and_then(|o| Anchor::from(&o.state["anchor"])) else { return false };
    if !h.is_finite() {
        return false;
    }
    let b = panel_bounds(cw, ch, Some(anchor), W_MD, (h.ceil() + 2.0).clamp(80.0, PANEL_MAX_H), false);
    if let Some(o) = app.windows.get_mut(&w).and_then(|x| x.overlays.get_mut(PANEL)) {
        o.bounds = b;
        let _ = o.view.set_bounds(b.rect());
    }
    true
}

fn set_pinned(app: &mut App, id: &str, on: bool) -> bool {
    let mut map = pinned_map(app);
    map[id] = json!(on);
    app.state.set("extPinned", map.clone());
    let rows = panel_rows(app);
    let ids: Vec<u32> = app.windows.keys().copied().collect();
    for w in ids {
        if let Some(win) = app.windows.get(&w) {
            win.emit("ext-pinned-changed", &[map.clone()]);
        }
        app.overlay_emit(w, PANEL, "extensions-data", vec![rows.clone()]);
    }
    true
}

// ── Hooks ────────────────────────────────────────────────────────────────────

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = super::window_of(app, call)?;
    Some(Ok(match call.channel.as_str() {
        "crx-msg-remote" => match call.str(1) {
            "browserAction.getState" => state(app, w),
            "browserAction.activate" => {
                let d = call.arg(2);
                json!(open_popup(app, w, d["extensionId"].as_str().unwrap_or(""), &d["anchorRect"]))
            }
            "browserAction.addObserver" | "browserAction.removeObserver" => Value::Null,
            other => {
                log::debug!("extensions: unsupported toolbar call {other}");
                Value::Null
            }
        },
        "extensions-panel-toggle" => json!(toggle_panel(app, w, call.arg(0))),
        "extensions-panel-close" => json!(hide_panel(app, w)),
        "extensions-panel-height" => json!(panel_height(app, w, call.arg(0).as_f64().unwrap_or(f64::NAN))),
        "extensions-set-pinned" => json!(set_pinned(app, call.str(0), call.arg(1).as_bool().unwrap_or(true))),
        "extensions-close-action-popup" => json!(close_popup(app, w)),
        "extensions-live-state" => json!(super::live::report(app, call)),
        "extensions-gone" => json!(super::live::gone(app, call)),
        "extensions-helper" => json!(super::helper::report(app, call)),
        "extensions-popup-size" if matches!(&call.from, ViewKey::Overlay(_, n) if n == POPUP) => {
            fit_popup(app, w, call.arg(0));
            Value::Null
        }
        // A panel row: the chrome clicks the real button, so the popup is
        // anchored to the toolbar.
        "extensions-activate" => {
            hide_panel(app, w);
            if let Some(win) = app.windows.get(&w) {
                win.emit("ext-activate-action", &[json!(call.str(0))]);
            }
            json!(true)
        }
        "ext:unsupported" => {
            log::info!("extensions: unsupported API {} ({})", call.arg(0)["api"], call.arg(0)["id"]);
            Value::Null
        }
        _ => return None,
    }))
}

pub fn on_event(app: &mut App, ev: &UserEvent) {
    match ev {
        UserEvent::LoadFinished(ViewKey::Overlay(_, n), _) if n.starts_with(super::live::PREFIX) || n.starts_with(super::live::GONE) => super::live::loaded(app, n),
        UserEvent::LoadFinished(ViewKey::Overlay(_, n), _) if n.starts_with(super::helper::PREFIX) => super::helper::loaded(app, n),
        UserEvent::LoadFinished(ViewKey::Overlay(w, n), _) if n == POPUP => {
            if let Some(o) = app.windows.get(w).and_then(|x| x.overlays.get(POPUP)) {
                if let Err(e) = o.view.evaluate_script(SETUP) {
                    log::warn!("extensions: popup setup: {e}");
                }
            }
        }
        _ => {}
    }
}

/// A popup hidden by a dismissal (a click away, another panel) is gone: the
/// next click opens it fresh, as Chrome does.
pub fn after_event(app: &mut App) {
    let stale: Vec<u32> = app.windows.iter().filter(|(_, x)| x.overlays.get(POPUP).is_some_and(|o| !o.visible)).map(|(w, _)| *w).collect();
    for w in stale {
        close_popup(app, w);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn action_from_manifest() {
        let d = std::env::temp_dir().join(format!("ns-ext-action-{}", std::process::id()));
        let _ = fs::create_dir_all(&d);
        fs::write(d.join("manifest.json"), r#"{"name":"X","action":{"default_title":"Do it","default_popup":"/ui/pop.html"}}"#).unwrap();
        let a = action_of(&d.to_string_lossy(), "X");
        assert_eq!((a.title.as_str(), a.popup.as_deref()), ("Do it", Some("ui/pop.html")));
        fs::write(d.join("manifest.json"), r#"{"name":"Y","browser_action":{}}"#).unwrap();
        let a = action_of(&d.to_string_lossy(), "Y");
        assert_eq!((a.title.as_str(), a.popup), ("Y", None));
        let _ = fs::remove_dir_all(&d);
    }
}
