//! Essentials: the global tiles (ns-store Profiles) and the per-window,
//! per-space binding between a tile and the live tab it owns. Port of
//! features/tabs/essentials.js and the essentials half of ipc/tabs.js; the
//! rules themselves are ns_core::essentials.

use std::collections::HashMap;

use ns_core::essentials::{binding_key, identity, key_of_binding, url_of_identity};
use ns_store::profiles::Essential;
use serde_json::{json, Value};

use super::opt_str;
use crate::{
    app::{App, TabOpts},
    ipc::{Call, Reply},
};

fn is_web(url: &str) -> bool {
    let l = url.to_ascii_lowercase();
    l.starts_with("http:") || l.starts_with("https:")
}

fn stored(app: &mut App) -> Vec<Essential> {
    app.state.store.profiles.essentials()
}

fn find<'a>(list: &'a [Essential], url: &str, profile: Option<&str>) -> Option<&'a Essential> {
    list.iter().find(|e| e.url == url && e.profile.as_deref().filter(|s| !s.is_empty()) == profile)
}

fn space_of(app: &App, w: u32) -> String {
    app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_else(|| "1".into())
}

fn bindings(app: &mut App, w: u32) -> &mut HashMap<String, u32> {
    app.ext.session.bindings.entry(w).or_default()
}

/// The live tab this Essential owns in the window's current space.
fn bound(app: &App, w: u32, key: &str) -> Option<u32> {
    let k = binding_key(Some(&space_of(app, w)), key);
    let idx = *app.ext.session.bindings.get(&w)?.get(&k)?;
    app.windows.get(&w)?.tabs.contains_key(&idx).then_some(idx)
}

fn bind(app: &mut App, w: u32, key: &str, idx: u32) {
    let k = binding_key(Some(&space_of(app, w)), key);
    bindings(app, w).insert(k, idx);
    sync_live(app);
}

fn unbind_everywhere(app: &mut App, key: &str) {
    for map in app.ext.session.bindings.values_mut() {
        map.retain(|k, _| key_of_binding(k) != key);
    }
    sync_live(app);
}

/// A tab already sitting on this Essential's page that no other tile owns.
fn adopt(app: &mut App, w: u32, key: &str, home: &str) -> Option<u32> {
    if let Some(b) = bound(app, w, key) {
        return Some(b);
    }
    let own = url_of_identity(key).to_string();
    let space = space_of(app, w);
    let taken: Vec<u32> = app.ext.session.bindings.get(&w).map(|m| m.values().copied().collect()).unwrap_or_default();
    let win = app.windows.get(&w)?;
    let hit = win.order.iter().copied().find(|i| {
        let Some(t) = win.tabs.get(i) else { return false };
        !taken.contains(i) && t.workspace == space && !t.private && (t.url == home || t.url == own)
    })?;
    bind(app, w, key, hit);
    Some(hit)
}

/// Land in an Essential's tab, creating it if it has none.
fn open(app: &mut App, w: u32, key: &str, home: &str) -> Option<u32> {
    if let Some(b) = bound(app, w, key) {
        let here = app.windows.get(&w).map(|x| x.active == Some(b)).unwrap_or(false);
        let wandered = app.windows.get(&w).and_then(|x| x.tabs.get(&b)).map(|t| t.url != home).unwrap_or(false);
        app.activate(w, b);
        // Clicking the one you are already in is the "take me back" gesture.
        if here && wandered && !home.is_empty() {
            app.load_in_tab(w, b, home);
        }
        sync_live(app);
        return Some(b);
    }
    if let Some(a) = adopt(app, w, key, home) {
        app.activate(w, a);
        sync_live(app);
        return Some(a);
    }
    let idx = app.create_tab(w, home, TabOpts { active: true, ..Default::default() })?;
    bind(app, w, key, idx);
    Some(idx)
}

fn broadcast(app: &App) {
    for win in app.windows.values() {
        win.emit("essentials-changed", &[]);
    }
}

/// The page each Essential-owned tab of window `w` goes back to.
pub fn homes_of_tabs(app: &mut App, w: u32) -> HashMap<u32, String> {
    let Some(map) = app.ext.session.bindings.get(&w).filter(|m| !m.is_empty()).cloned() else { return HashMap::new() };
    let list = stored(app);
    map.iter()
        .filter_map(|(k, idx)| {
            let key = key_of_binding(k);
            let e = list.iter().find(|e| identity(&e.url, e.profile.as_deref().filter(|s| !s.is_empty())) == key)?;
            Some((*idx, e.home.clone().filter(|h| !h.is_empty()).unwrap_or_else(|| e.url.clone())))
        })
        .collect()
}

/// Send each chrome the Essentials that have a tab in its current space,
/// when that changed. Bindings whose tab is gone are dropped.
pub fn sync_live(app: &mut App) {
    let ids: Vec<u32> = app.windows.keys().copied().collect();
    for w in ids {
        let Some(win) = app.windows.get(&w) else { continue };
        let map = app.ext.session.bindings.entry(w).or_default();
        map.retain(|_, idx| win.tabs.contains_key(idx));
        let prefix = binding_key(Some(&win.workspace), "");
        let mut live: Vec<Value> = map
            .iter()
            .filter(|(k, _)| k.starts_with(&prefix))
            .map(|(k, idx)| json!({"key": &k[prefix.len()..], "index": idx, "active": win.active == Some(*idx)}))
            .collect();
        live.sort_by_key(|v| v["index"].as_u64());
        let live = Value::Array(live);
        let sent = app.ext.session.live_sent.get(&w);
        if sent != Some(&live) && !(sent.is_none() && live.as_array().map(|a| a.is_empty()).unwrap_or(false)) {
            win.emit("essential-tabs", &[live.clone()]);
            app.ext.session.live_sent.insert(w, live);
        }
    }
}

/// Re-bind the tabs a session restore brought back (they are saved at their
/// Essential's own page, so the match is exact).
pub fn rebind_restored(app: &mut App, w: u32) {
    let items = stored(app);
    if items.is_empty() {
        return;
    }
    let Some(win) = app.windows.get(&w) else { return };
    let mut map = app.ext.session.bindings.get(&w).cloned().unwrap_or_default();
    for i in win.order.clone() {
        let Some(t) = win.tabs.get(&i) else { continue };
        if t.private || map.values().any(|v| *v == i) || super::snapshot::is_blank(&t.url) {
            continue;
        }
        let hit = items.iter().find(|e| {
            let home = e.home.as_deref().filter(|h| !h.is_empty()).unwrap_or(&e.url);
            (t.url == home || t.url == e.url)
                && !map.contains_key(&binding_key(Some(&t.workspace), &identity(&e.url, e.profile.as_deref().filter(|s| !s.is_empty()))))
        });
        if let Some(e) = hit {
            map.insert(binding_key(Some(&t.workspace), &identity(&e.url, e.profile.as_deref().filter(|s| !s.is_empty()))), i);
        }
    }
    app.ext.session.bindings.insert(w, map);
    sync_live(app);
}

pub fn route(app: &mut App, call: &Call, w: u32) -> Option<Reply> {
    let ch = call.channel.as_str();
    if !ch.starts_with("essentials:") {
        return None;
    }
    let url = call.str(0).to_string();
    let profile = opt_str(call.arg(1));
    let key = identity(&url, profile.as_deref());
    let home_of = |app: &mut App| {
        let list = stored(app);
        find(&list, &url, profile.as_deref()).and_then(|e| e.home.clone()).filter(|h| !h.is_empty()).unwrap_or_else(|| url.clone())
    };
    let r = match ch {
        "essentials:list" => Ok(serde_json::to_value(stored(app)).unwrap_or_else(|_| json!([]))),
        "essentials:add" => {
            if !is_web(&url) {
                return Some(Ok(json!(false)));
            }
            let title = if !call.str(1).is_empty() {
                call.str(1).to_string()
            } else {
                ns_core::web::parse(&url).map(|u| ns_core::web::strip_www(&ns_core::web::hostname(&u)).to_string()).unwrap_or_else(|| url.clone())
            };
            // add(url, title, profile): the profile is the THIRD argument here.
            let profile = opt_str(call.arg(2));
            let key = identity(&url, profile.as_deref());
            let ok = app.state.store.profiles.add_essential(&url, &title, profile.as_deref());
            if ok {
                // The tab it was made from becomes the tile's tab.
                adopt(app, w, &key, &url);
                broadcast(app);
            }
            Ok(json!(ok))
        }
        "essentials:open" => {
            if !is_web(&url) {
                return Some(Ok(Value::Null));
            }
            let home = home_of(app);
            Ok(json!(open(app, w, &key, &home)))
        }
        "essentials:goHome" => {
            let home = home_of(app);
            match open(app, w, &key, &home) {
                Some(idx) => {
                    if app.windows.get(&w).and_then(|x| x.tabs.get(&idx)).map(|t| t.url != home).unwrap_or(false) {
                        app.load_in_tab(w, idx, &home);
                    }
                    Ok(json!(true))
                }
                None => Ok(json!(false)),
            }
        }
        "essentials:setHome" => {
            let mut next = call.str(2).to_string();
            if next.is_empty() {
                if let Some(b) = bound(app, w, &key) {
                    next = app.windows.get(&w).and_then(|x| x.tabs.get(&b)).map(|t| t.url.clone()).unwrap_or_default();
                }
            }
            let ok = app.state.store.profiles.set_essential_home(&url, profile.as_deref(), &next);
            if ok {
                broadcast(app);
            }
            Ok(json!(ok))
        }
        "essentials:rename" => {
            let ok = app.state.store.profiles.rename_essential(&url, profile.as_deref(), call.str(2));
            if ok {
                broadcast(app);
            }
            Ok(json!(ok))
        }
        "essentials:icon" => {
            let ok = app.state.store.profiles.set_essential_icon(&url, profile.as_deref(), call.str(2));
            if ok {
                broadcast(app);
            }
            Ok(json!(ok))
        }
        "essentials:remove" => {
            let ok = app.state.store.profiles.remove_essential(&url, profile.as_deref());
            // Its tab stays open, but goes back to being an ordinary row.
            if ok {
                unbind_everywhere(app, &key);
            }
            broadcast(app);
            Ok(json!(ok))
        }
        _ => return None,
    };
    Some(r)
}
