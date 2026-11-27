//! Permission requests: block by default, ask before anything sensitive,
//! remember only when asked to (features/permission-prompt.js) — shown as the
//! doorhanger under the address-bar lock (features/permission-ui.js).

use std::collections::{HashMap, HashSet, VecDeque};

use serde_json::{json, Value};

use super::com;
use crate::{
    app::App,
    ipc::{Call, Reply, ViewKey},
    overlays::{panel_bounds, Anchor, PANEL_RADIUS, W_MD},
};

/// How a request kind is handled.
#[derive(Debug, Clone, PartialEq)]
pub enum Class {
    /// Low-risk engine feature: granted.
    Allow,
    /// Never granted.
    Deny,
    /// A managed site permission (location, camera, microphone, notifications).
    Managed(&'static str),
    /// Asked every time, never remembered: (action, icon).
    Once(&'static str, &'static str),
}

pub fn classify(kind: &str) -> Class {
    match kind {
        "camera" => Class::Managed("camera"),
        "microphone" => Class::Managed("microphone"),
        "location" => Class::Managed("location"),
        "notifications" => Class::Managed("notifications"),
        "clipboard-read" => Class::Once("read your clipboard contents", "clipboard"),
        "midi" => Class::Once("use your MIDI devices", "midi"),
        // Asked every time; on Allow the engine shares the primary screen.
        "screen" => Class::Once("share your screen", "screen"),
        // Games and full-screen apps need these; neither reads anything.
        "pointer-lock" | "keyboard-lock" => Class::Allow,
        // Media playback and multi-file downloads aren't capture gates.
        "autoplay" | "automatic-downloads" => Class::Allow,
        _ => Class::Deny,
    }
}

/// A camera and microphone asked for together: one prompt names both, and
/// its answer covers both (permission-prompt.js `labelFor`).
pub const CAMERA_AND_MIC: &str = "camera+microphone";

/// The managed permissions a request's name stands for.
fn parts(name: &str) -> impl Iterator<Item = &str> {
    name.split('+')
}

pub fn label_for(name: &str) -> &'static str {
    match name {
        CAMERA_AND_MIC => "use your camera and microphone",
        "location" => "see your location",
        "camera" => "use your camera",
        "microphone" => "use your microphone",
        "notifications" => "send you notifications",
        _ => "access this device",
    }
}

pub fn live_use(name: &str) -> bool {
    matches!(name, "camera" | "microphone" | "location")
}

#[derive(Clone, Debug)]
pub struct Item {
    pub id: u64,
    pub tab: u32,
    pub origin: String,
    /// Managed name or the raw kind for a prompt-once request.
    pub name: String,
    pub action: String,
    pub icon: String,
    pub persist: bool,
    pub once: bool,
}

#[derive(Default)]
pub struct Perms {
    pub queue: HashMap<u32, VecDeque<Item>>,
    /// The request on screen per window, and whether it has been presented yet.
    pub showing: HashMap<u32, (u64, bool)>,
    pub parked: HashMap<(u32, u32), Item>,
    pub anchor: HashMap<u32, Anchor>,
    /// Private-context overrides set from the site-info panel: "origin|name" → state.
    pub overrides: HashMap<String, String>,
    /// Doorhanger answers without "Remember": (window, tab) → [(origin, name, allowed)].
    pub temp: HashMap<(u32, u32), Vec<(String, String, bool)>>,
    /// Answers the store does not hold (for one page, or a denial on the way
    /// out) that the engine still remembers: (origin, name, private). Taken
    /// back once no page holds them (see `release`).
    pub loose: HashSet<(String, String, bool)>,
    /// The engine has the stored decisions and follows their changes.
    pub synced: bool,
}

fn chip(app: &App, w: u32, payload: Value) {
    if let Some(win) = app.windows.get(&w) {
        win.emit("perm-chip", &[payload]);
    }
}

fn stored_state(app: &mut App, origin: &str, name: &str, persist: bool) -> String {
    if let Some(o) = app.ext.panels.perms.overrides.get(&format!("{origin}|{name}")) {
        if !persist {
            return o.clone();
        }
    }
    if persist {
        app.state.store.site_permissions.state(origin, name)
    } else {
        "ask".into()
    }
}

pub fn effective_state(app: &mut App, origin: &str, name: &str, private: bool) -> String {
    stored_state(app, origin, name, !private)
}

/// Whether `origin`, in tab `i` of window `w`, may use `name` now: its
/// stored decision (a private tab's override), or an answer given to this
/// tab without "Remember".
pub fn allows(app: &mut App, w: u32, i: u32, origin: &str, name: &str, private: bool) -> bool {
    if let Some((_, _, a)) = app.ext.panels.perms.temp.get(&(w, i)).and_then(|v| v.iter().find(|(o, n, _)| o == origin && parts(n).any(|p| p == name))) {
        return *a;
    }
    effective_state(app, origin, name, private) == "allow"
}

pub fn list_private(app: &mut App, origin: &str) -> Value {
    Value::Array(
        ns_store::site_permissions::MANAGED
            .iter()
            .map(|(n, l)| json!({"name": n, "label": l, "state": stored_state(app, origin, n, false)}))
            .collect(),
    )
}

pub fn has_temp_allow(app: &App, origin: &str, name: &str) -> bool {
    app.ext.panels.perms.temp.values().flatten().any(|(o, n, a)| *a && o == origin && parts(n).any(|p| p == name))
}

fn clear_temp_origin(app: &mut App, origin: &str) {
    for v in app.ext.panels.perms.temp.values_mut() {
        v.retain(|(o, _, _)| o != origin);
    }
}

/// A change from the site-info panel: an override in private, the store otherwise.
pub fn set_decision(app: &mut App, origin: &str, name: &str, value: &str, private: bool) {
    if private {
        let k = format!("{origin}|{name}");
        if value == "allow" || value == "block" {
            app.ext.panels.perms.overrides.insert(k, value.into());
        } else {
            app.ext.panels.perms.overrides.remove(&k);
        }
        // What private pages were told before is the engine's to forget.
        ns_engine::set_site_permission(origin, name, None, true);
    } else {
        app.state.store.site_permissions.set(origin, name, value);
    }
    clear_temp_origin(app, origin);
}

/// macOS also asks the user itself, once per app, before any page gets the
/// camera or microphone: ask it now (its prompt shows beside ours), or say
/// why the page will get nothing (untested; no macOS build yet).
#[cfg(target_os = "macos")]
fn system_media_access(kind: &str, both: bool) {
    for (video, wanted) in [(true, both || kind == "camera"), (false, both || kind == "microphone")] {
        if !wanted {
            continue;
        }
        match ns_engine::media_access(video) {
            ns_engine::MediaAccess::Undetermined => ns_engine::request_media_access(video),
            ns_engine::MediaAccess::Denied => log::warn!("permission: macOS denies Northstar the {} (System Settings › Privacy & Security)", if video { "camera" } else { "microphone" }),
            ns_engine::MediaAccess::Granted => {}
        }
    }
}

/// A request from a tab (com.rs `perm-request`).
pub fn on_request(app: &mut App, d: &Value) {
    let id = d["id"].as_u64().unwrap_or(0);
    let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
    let kind = d["kind"].as_str().unwrap_or("other");
    let origin = ns_store::site_permissions::origin_of(d["uri"].as_str().unwrap_or("")).filter(|o| o != "null");
    let Some(win) = app.windows.get(&w) else {
        com::permission_finish(id, false);
        return;
    };
    let persist = !(win.private || win.tabs.get(&i).map(|t| t.private).unwrap_or(false));
    let both = ["camera", "microphone"].iter().all(|k| d["kinds"].as_array().is_some_and(|a| a.iter().any(|v| v == k)));
    #[cfg(target_os = "macos")]
    system_media_access(kind, both);
    let class = if both { Class::Managed(CAMERA_AND_MIC) } else { classify(kind) };
    let (name, action, icon, once) = match class {
        Class::Allow => {
            com::permission_finish(id, true);
            return;
        }
        Class::Deny => {
            log::info!("permission {kind} denied for {:?}", origin);
            com::permission_finish(id, false);
            return;
        }
        // The camera's icon stands for a combined request.
        Class::Managed(n) => (n.to_string(), label_for(n).to_string(), parts(n).next().unwrap_or(n).to_string(), false),
        Class::Once(a, ic) => (kind.to_string(), a.to_string(), ic.to_string(), true),
    };
    let Some(origin) = origin else {
        com::permission_finish(id, false);
        return;
    };
    if !once {
        // One blocked part vetoes a combined request; all must be allowed.
        let states: Vec<String> = parts(&name).map(|p| stored_state(app, &origin, p, persist)).collect();
        if states.iter().any(|s| s == "block") {
            com::permission_finish(id, false);
            return;
        }
        if states.iter().all(|s| s == "allow") {
            com::permission_finish(id, true);
            return;
        }
    }
    if let Some((_, _, a)) = app.ext.panels.perms.temp.get(&(w, i)).and_then(|v| v.iter().find(|(o, n, _)| *o == origin && *n == name)) {
        com::permission_finish(id, *a);
        return;
    }
    let item = Item { id, tab: i, origin, name, action, icon, persist, once };
    app.ext.panels.perms.queue.entry(w).or_default().push_back(item);
    show_next(app, w);
}

const ANCHOR_JS: &str = "(() => { const el = document.getElementById('omni-icon') || document.querySelector('.omnibox') || document.getElementById('searchBar'); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.bottom) }; })()";

fn show_next(app: &mut App, w: u32) {
    if app.ext.panels.perms.showing.contains_key(&w) {
        return;
    }
    let Some(item) = app.ext.panels.perms.queue.get(&w).and_then(|q| q.front()).cloned() else { return };
    app.ext.panels.perms.showing.insert(w, (item.id, false));
    // Hang it from the lock glyph: ask the chrome where that is.
    let proxy = app.proxy.clone();
    let id = item.id;
    let asked = app.windows.get(&w).map(|win| {
        win.chrome.evaluate_script_with_callback(ANCHOR_JS, move |res| {
            let v: Value = serde_json::from_str(&res).unwrap_or(Value::Null);
            crate::app::post(&proxy, crate::event::UserEvent::Feature("panels", "perm-anchor".into(), json!({"w": w, "id": id, "at": v})));
        })
    });
    if !matches!(asked, Some(Ok(()))) {
        present(app, w, id, &Value::Null);
    }
}

/// The anchor is known: show the doorhanger for request `id`.
pub fn present(app: &mut App, w: u32, id: u64, at: &Value) {
    match app.ext.panels.perms.showing.get_mut(&w) {
        Some(s) if s.0 == id => s.1 = true,
        _ => return,
    }
    let Some(item) = app.ext.panels.perms.queue.get(&w).and_then(|q| q.iter().find(|x| x.id == id)).cloned() else { return };
    let (x, y) = (at["x"].as_f64().unwrap_or(12.0), at["y"].as_f64().unwrap_or(86.0));
    let a = Anchor { left: x.round(), right: x.round(), top: y.round(), bottom: y.round() };
    app.ext.panels.perms.anchor.insert(w, a);
    let Some((cw, ch)) = app.windows.get(&w).map(|x| x.content_size()) else { return };
    app.show_overlay(w, "permission", panel_bounds(cw, ch, Some(a), W_MD, 150.0, true), PANEL_RADIUS);
    let data = json!({"id": item.id, "origin": item.origin, "action": item.action, "checkbox": item.persist && !item.once, "iconType": item.icon});
    app.overlay_emit(w, "permission", "permission-data", vec![data]);
    app.overlay_emit(w, "permission", "overlay:enter", vec![]);
    chip(app, w, json!({"tab": item.tab, "state": "pending", "iconType": item.icon}));
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get("permission")) {
        let _ = o.view.focus();
    }
}

/// The engine was told an answer the store does not hold.
fn note_loose(app: &mut App, item: &Item) {
    if !item.once {
        app.ext.panels.perms.loose.insert((item.origin.clone(), item.name.clone(), !item.persist));
    }
}

/// Take back from the engine the loose answers no page holds any more (all
/// of them when `all`), so the site asks again; a stored decision stands.
fn release(app: &mut App, all: bool) {
    let p = &app.ext.panels.perms;
    let held = |o: &str, n: &str| p.temp.values().flatten().any(|(to, tn, _)| to == o && tn == n);
    let free: Vec<(String, String, bool)> = p.loose.iter().filter(|(o, n, _)| all || !held(o, n)).cloned().collect();
    for k in free {
        app.ext.panels.perms.loose.remove(&k);
        let (origin, name, private) = k;
        if private || app.state.store.site_permissions.state(&origin, &name) == "ask" {
            ns_engine::set_site_permission(&origin, &name, None, private);
        }
    }
}

/// Once: the engine gets every stored decision, then follows each change
/// (Settings, site info, a remembered doorhanger answer).
fn sync_engine(app: &mut App) {
    if app.ext.panels.perms.synced {
        return;
    }
    app.ext.panels.perms.synced = true;
    let sp = &mut app.state.store.site_permissions;
    for (origin, name, value) in sp.decisions() {
        ns_engine::set_site_permission(&origin, &name, Some(value == "allow"), false);
    }
    sp.on_change(|origin, name, value| {
        let (origin, name) = (origin.to_string(), name.to_string());
        let allow = match value {
            "allow" => Some(true),
            "block" => Some(false),
            _ => None,
        };
        ns_engine::post(move || ns_engine::set_site_permission(&origin, &name, allow, false));
    });
}

/// The app is quitting: nothing loose outlives it.
pub fn on_quit(app: &mut App) {
    release(app, true);
}

fn settle_parked(app: &mut App, w: u32, tab: u32) {
    if let Some(item) = app.ext.panels.perms.parked.remove(&(w, tab)) {
        note_loose(app, &item);
        com::permission_finish(item.id, false);
        chip(app, w, json!({"tab": item.tab, "state": "clear"}));
    }
}

pub fn decide(app: &mut App, w: u32, id: u64, allowed: bool, remember: bool, dismissed: bool) {
    let item = app.ext.panels.perms.queue.get(&w).and_then(|q| q.iter().find(|x| x.id == id)).cloned();
    if let Some(q) = app.ext.panels.perms.queue.get_mut(&w) {
        q.retain(|x| x.id != id);
    }
    if app.ext.panels.perms.showing.get(&w).map(|s| s.0) == Some(id) {
        app.ext.panels.perms.showing.remove(&w);
        app.hide_overlay(w, "permission");
    }
    let Some(item) = item else { return };
    let tab_alive = app.windows.get(&w).map(|x| x.tabs.contains_key(&item.tab)).unwrap_or(false);
    if dismissed && tab_alive {
        // Park it: the chip brings it back; navigating away denies it.
        settle_parked(app, w, item.tab);
        chip(app, w, json!({"tab": item.tab, "state": "parked", "iconType": item.icon}));
        app.ext.panels.perms.parked.insert((w, item.tab), item);
        show_next(app, w);
        return;
    }
    com::permission_finish(id, allowed);
    if remember && item.persist && !item.once {
        for p in parts(&item.name) {
            app.state.store.site_permissions.set(&item.origin, p, if allowed { "allow" } else { "block" });
        }
        clear_temp_origin(app, &item.origin);
    } else if !dismissed {
        app.ext.panels.perms.temp.entry((w, item.tab)).or_default().push((item.origin.clone(), item.name.clone(), allowed));
        note_loose(app, &item);
    }
    chip(
        app,
        w,
        if dismissed {
            json!({"tab": item.tab, "state": "clear"})
        } else {
            json!({"tab": item.tab, "state": "decided", "allowed": allowed, "iconType": item.icon})
        },
    );
    show_next(app, w);
}

/// A tab started a new navigation: its temporary answers and any parked
/// request go with the page it was made on.
pub fn on_navigate(app: &mut App, key: &ViewKey) {
    if let ViewKey::Tab(w, i) = key {
        app.ext.panels.perms.temp.remove(&(*w, *i));
        settle_parked(app, *w, *i);
    }
}

pub fn tick(app: &mut App) {
    sync_engine(app);
    // Click-away hid the doorhanger (popup dismissal): park what it showed.
    let showing: Vec<(u32, u64)> = app.ext.panels.perms.showing.iter().filter(|(_, s)| s.1).map(|(w, s)| (*w, s.0)).collect();
    for (w, id) in showing {
        if !app.overlay_visible(w, "permission") {
            decide(app, w, id, false, false, true);
        }
    }
    // Requests whose tab or window is gone are denied.
    let gone: Vec<(u32, u32)> = app
        .ext
        .panels
        .perms
        .parked
        .keys()
        .filter(|(w, t)| !app.windows.get(w).map(|x| x.tabs.contains_key(t)).unwrap_or(false))
        .copied()
        .collect();
    for (w, t) in gone {
        if let Some(item) = app.ext.panels.perms.parked.remove(&(w, t)) {
            note_loose(app, &item);
            com::permission_finish(item.id, false);
        }
        app.ext.panels.perms.temp.remove(&(w, t));
    }
    let dead: Vec<u32> = app.ext.panels.perms.queue.keys().filter(|w| !app.windows.contains_key(w)).copied().collect();
    for w in dead {
        for item in app.ext.panels.perms.queue.remove(&w).unwrap_or_default() {
            note_loose(app, &item);
            com::permission_finish(item.id, false);
        }
        app.ext.panels.perms.showing.remove(&w);
    }
    release(app, false);
    // Private overrides die with the last private window.
    if !app.ext.panels.perms.overrides.is_empty() && !app.windows.values().any(super::downloads::sees_private) {
        app.ext.panels.perms.overrides.clear();
    }
}

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    Some(match call.channel.as_str() {
        "permission-decide" => {
            let p = call.arg(0);
            let b = |k: &str| p[k].as_bool().unwrap_or(false);
            decide(app, w, p["id"].as_u64().unwrap_or(0), b("allowed"), b("remember"), b("dismissed"));
            Ok(json!(true))
        }
        "permission-ui-resize" => {
            let h = call.arg(0).as_f64().unwrap_or(150.0).round().max(70.0);
            if let (Some(a), Some((cw, ch))) = (app.ext.panels.perms.anchor.get(&w).copied(), app.windows.get(&w).map(|x| x.content_size())) {
                if app.overlay_visible(w, "permission") {
                    app.show_overlay(w, "permission", panel_bounds(cw, ch, Some(a), W_MD, h, true), PANEL_RADIUS);
                }
            }
            Ok(json!(true))
        }
        "permission-chip-click" => {
            let Some(active) = app.windows.get(&w).and_then(|x| x.active) else { return Some(Ok(json!(false))) };
            let Some(item) = app.ext.panels.perms.parked.remove(&(w, active)) else { return Some(Ok(json!(false))) };
            app.ext.panels.perms.queue.entry(w).or_default().push_front(item);
            show_next(app, w);
            Ok(json!(true))
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn classes() {
        assert_eq!(classify("camera"), Class::Managed("camera"));
        assert_eq!(classify("location"), Class::Managed("location"));
        assert_eq!(classify("clipboard-read"), Class::Once("read your clipboard contents", "clipboard"));
        assert_eq!(classify("autoplay"), Class::Allow);
        assert_eq!(classify("screen"), Class::Once("share your screen", "screen"));
        assert_eq!(classify("pointer-lock"), Class::Allow);
        assert_eq!(classify("keyboard-lock"), Class::Allow);
        assert_eq!(classify("window-management"), Class::Deny);
        assert_eq!(classify("other"), Class::Deny);
        assert_eq!(label_for("notifications"), "send you notifications");
        assert!(live_use("microphone") && !live_use("notifications"));
        assert_eq!(label_for(CAMERA_AND_MIC), "use your camera and microphone");
        assert_eq!(parts(CAMERA_AND_MIC).collect::<Vec<_>>(), ["camera", "microphone"]);
    }
}
