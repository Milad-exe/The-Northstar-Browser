//! What an extension sets on its action while it runs (`chrome.action`
//! setBadgeText / setBadgeBackgroundColor / setTitle / setPopup, globally
//! or per tab), read back for the toolbar.
//!
//! The engine keeps that state but tells the shell nothing, and DevTools
//! calls get no answer from an extension's pages. So each extension with an
//! action gets a hidden view on its own `manifest.json` — an extension page
//! with the extension's APIs that runs none of its code — where a small
//! script reads the getters and reports changes over IPC.
//!
//! Per-tab values need the extension's tab ids. Chromium numbers tabs in
//! the order it creates browsers, as the engine numbers its browsers, so
//! the two differ by a constant: the hidden page knows its own tab id
//! (`chrome.tabs.getCurrent`) and we know its browser id, which gives every
//! tab's. Only the active tab of each window is asked about.
//!
//! Side panels the same way (`chrome.sidePanel.getOptions` /
//! `getPanelBehavior`, for extensions allowed the API).
//!
//! The icon an extension sets with `setIcon` has no getter and stays the
//! manifest's.

use std::collections::HashMap;

use serde_json::{json, Value};

use super::{reg, toolbar::action_of};
use crate::{
    app::{App, ViewOpts},
    ipc::{Call, ViewKey},
    view::WebView,
    window::Bounds,
};

/// The name prefix of the hidden views (`ViewKey::Overlay(w, "extlive:…")`).
pub const PREFIX: &str = "extlive:";
/// The prefix of a hidden view that takes its extension out (`uninstall`).
pub const GONE: &str = "extgone:";

/// Run in an extension's own page: it uninstalls itself (no prompt) and says
/// how that went.
const UNINSTALL: &str = r#"(() => {
  const ipc = window.__nsBridge && window.__nsBridge.ipcRenderer;
  if (!ipc || !chrome.management) return;
  chrome.management.uninstallSelf({ showConfirmDialog: false })
    .then(() => ipc.send('extensions-gone', ''), (e) => ipc.send('extensions-gone', String(e && e.message || e)));
})();"#;

/// Reads the action's state every 1.5 s and reports it when it changes.
/// `window.__nsLiveTabs` (set from Rust): `[[key, browserId], …]`;
/// `window.__nsLiveSelf`: this view's browser id.
const SCRIPT: &str = r#"(() => {
  const ipc = window.__nsBridge && window.__nsBridge.ipcRenderer;
  if (!ipc || window.__nsLive || !(chrome.action && chrome.tabs)) return;
  window.__nsLive = true;
  let last = '';
  const read = async (d) => {
    const [text, color, title, popup] = await Promise.all([
      chrome.action.getBadgeText(d), chrome.action.getBadgeBackgroundColor(d), chrome.action.getTitle(d), chrome.action.getPopup(d),
    ]);
    const out = { text, color: 'rgba(' + color.slice(0, 3).join(',') + ',' + (color[3] / 255) + ')', title, popup };
    if (chrome.sidePanel) out.panel = await chrome.sidePanel.getOptions(d);
    return out;
  };
  const poll = async () => {
    try {
      const me = await chrome.tabs.getCurrent();
      const offset = me.id - window.__nsLiveSelf;
      const out = { global: await read({}), tabs: {}, offset, windowId: me.windowId };
      if (chrome.sidePanel) out.behavior = await chrome.sidePanel.getPanelBehavior();
      for (const [key, bid] of window.__nsLiveTabs || []) {
        // Not a tab (yet): which id was tried shows when the offset is off.
        try { out.tabs[key] = await read({ tabId: bid + offset }); } catch (e) { (out.missed = out.missed || {})[key] = [bid, offset]; }
      }
      const s = JSON.stringify(out);
      if (s !== last) { last = s; ipc.send('extensions-live-state', out); }
    } catch (e) { console.error('[live action] ' + e); }
    setTimeout(poll, 1500);
  };
  poll();
})();"#;

pub struct Live {
    view: WebView,
    window: u32,
    profile: Option<String>,
    /// The last report: `{global: {...}, tabs: {"w:i": {...}}}`.
    state: Value,
    tabs_sent: String,
}

/// Hidden views by `profile|id`.
pub type Views = HashMap<String, Live>;

fn key_of(profile: &Option<String>, id: &str) -> String {
    format!("{}|{id}", profile.as_deref().unwrap_or(""))
}

/// The profile a tab's extensions run in.
pub fn profile_of(app: &App, t: &crate::window::Tab) -> Option<String> {
    t.profile.clone().or_else(|| app.space_profile.as_ref().and_then(|f| f(&t.workspace)))
}

/// Each window's active tab: (window, tab, profile, browser id — none for
/// our own pages).
fn active_tabs(app: &App) -> Vec<(u32, u32, Option<String>, Option<i32>)> {
    let mut out = Vec::new();
    for (w, win) in &app.windows {
        if win.private {
            continue;
        }
        let Some(a) = win.active else { continue };
        let Some(t) = win.tabs.get(&a) else { continue };
        if t.private {
            continue;
        }
        // One of our own pages: the space's extensions, no tab of theirs.
        if t.ui {
            out.push((*w, a, app.space_profile.as_ref().and_then(|f| f(&t.workspace)), None));
            continue;
        }
        let bid = t.view.as_ref().and_then(|v| ns_engine::browser_id(v.id()));
        out.push((*w, a, profile_of(app, t), bid));
    }
    out
}

/// Keep one hidden view per (profile in use, extension with an action)
/// running, and hand each the active tabs of its profile.
pub fn on_tick(app: &mut App) {
    app.ext.extensions.gone.retain(|(_, _, at)| at.elapsed() < std::time::Duration::from_secs(10));
    if !app.ext.extensions.toolbar_seen {
        return;
    }
    let tabs = active_tabs(app);
    let loaded = app.ext.extensions.loaded.clone();
    let exts: Vec<String> = reg(app)
        .iter()
        .filter(|e| e.enabled && loaded.contains(&e.path) && action_of(&e.path, &e.name).present)
        .filter_map(|e| e.id.clone())
        .collect();
    // One being switched on has no pages until the switch lands.
    let exts: Vec<String> = exts.into_iter().filter(|id| !app.ext.extensions.helper.switching.contains(id)).collect();
    let mut profiles: Vec<Option<String>> = tabs.iter().map(|t| t.2.clone()).collect();
    profiles.sort();
    profiles.dedup();
    let wanted: Vec<(Option<String>, String)> = profiles.iter().flat_map(|p| exts.iter().map(move |id| (p.clone(), id.clone()))).collect();
    let windows: Vec<u32> = app.windows.keys().copied().collect();
    // Gone: views for an extension or profile no longer in use, or whose window closed.
    app.ext.extensions.live.retain(|k, l| windows.contains(&l.window) && wanted.iter().any(|(p, id)| &key_of(p, id) == k));
    for (p, id) in wanted {
        let k = key_of(&p, &id);
        if !app.ext.extensions.live.contains_key(&k) {
            let Some(&w) = windows.first() else { return };
            let Some(win) = app.windows.get(&w) else { return };
            let key = ViewKey::Overlay(w, format!("{PREFIX}{k}"));
            let url = format!("chrome-extension://{id}/manifest.json");
            let opts = ViewOpts { preload: "", chrome: false, private: false, visible: false, page: false, profile: p.clone() };
            match App::build_view_pub(&win.window, &app.proxy, &key, &url, Bounds { x: 0.0, y: 0.0, w: 1.0, h: 1.0 }, &opts) {
                Ok(view) => {
                    app.ext.extensions.live.insert(k.clone(), Live { view, window: w, profile: p.clone(), state: Value::Null, tabs_sent: String::new() });
                }
                Err(e) => {
                    log::warn!("extensions: live view for {id}: {e}");
                    continue;
                }
            }
        }
        // The active tabs of this profile, and the view's own browser id.
        let Some(l) = app.ext.extensions.live.get_mut(&k) else { continue };
        let Some(me) = ns_engine::browser_id(l.view.id()) else { continue };
        let list: Vec<Value> = tabs.iter().filter(|t| t.2 == l.profile).filter_map(|t| Some(json!([format!("{}:{}", t.0, t.1), t.3?]))).collect();
        let js = format!("window.__nsLiveSelf = {me}; window.__nsLiveTabs = {};", Value::Array(list));
        if js != l.tabs_sent {
            match l.view.evaluate_script(&js) {
                Ok(()) => l.tabs_sent = js,
                Err(e) => log::warn!("extensions: live tabs for {id}: {e}"),
            }
        }
    }
}

/// The profiles whose extensions run in a normal window's tabs (our own
/// pages count for their space's).
pub(super) fn profiles_in_use(app: &App) -> Vec<Option<String>> {
    let mut profiles: Vec<Option<String>> = Vec::new();
    for win in app.windows.values().filter(|x| !x.private) {
        for t in win.tabs.values().filter(|t| !t.private) {
            let p = if t.ui { app.space_profile.as_ref().and_then(|f| f(&t.workspace)) } else { profile_of(app, t) };
            if !profiles.contains(&p) {
                profiles.push(p);
            }
        }
    }
    profiles
}

/// Take extension `id` out of the running engine now, in every profile in
/// use: `chrome.management.uninstallSelf`, which any extension may call,
/// run in a page of its own (its live view's, when it has one).
pub fn uninstall(app: &mut App, id: &str) {
    let profiles = profiles_in_use(app);
    let Some((&w, win)) = app.windows.iter().next() else { return };
    for p in profiles {
        // Its live view, when it has one, is already a page of its own.
        if let Some(l) = app.ext.extensions.live.get(&key_of(&p, id)) {
            match l.view.evaluate_script(UNINSTALL) {
                Ok(()) => continue,
                Err(e) => log::warn!("extensions: remove {id} now: {e}"),
            }
        }
        let key = ViewKey::Overlay(w, format!("{GONE}{}", key_of(&p, id)));
        let opts = ViewOpts { preload: "", chrome: false, private: false, visible: false, page: false, profile: p };
        match App::build_view_pub(&win.window, &app.proxy, &key, &format!("chrome-extension://{id}/manifest.json"), Bounds { x: 0.0, y: 0.0, w: 1.0, h: 1.0 }, &opts) {
            Ok(v) => {
                app.ext.extensions.gone.push((key, v, std::time::Instant::now()));
            }
            Err(e) => log::warn!("extensions: remove {id} now: {e}"),
        }
    }
}

/// A removal view said it failed. (On success the engine closes the page
/// with its extension before it can say so; `on_tick` lets it go.)
pub fn gone(app: &mut App, call: &Call) -> bool {
    if !matches!(&call.from, ViewKey::Overlay(_, n) if n.starts_with(GONE)) {
        return false;
    }
    let err = call.str(0);
    if !err.is_empty() {
        log::warn!("extensions: could not remove {:?} until the next start: {err}", call.from);
    }
    app.ext.extensions.gone.retain(|(k, _, _)| *k != call.from);
    true
}

/// A hidden view finished loading: start its script (again after a reload).
pub fn loaded(app: &mut App, name: &str) {
    if name.starts_with(GONE) {
        if let Some((_, v, _)) = app.ext.extensions.gone.iter().find(|(k, _, _)| matches!(k, ViewKey::Overlay(_, n) if n == name)) {
            if let Err(e) = v.evaluate_script(UNINSTALL) {
                log::warn!("extensions: remove script: {e}");
            }
        }
        return;
    }
    let Some(k) = name.strip_prefix(PREFIX) else { return };
    if let Some(l) = app.ext.extensions.live.get_mut(k) {
        l.tabs_sent.clear();
        l.state = Value::Null;
        if let Err(e) = l.view.evaluate_script(SCRIPT) {
            log::warn!("extensions: live script: {e}");
        }
    }
}

/// A hidden view reported (channel `extensions-live-state`).
pub fn report(app: &mut App, call: &Call) -> bool {
    let ViewKey::Overlay(_, name) = &call.from else { return false };
    let Some(k) = name.strip_prefix(PREFIX) else { return false };
    let Some(l) = app.ext.extensions.live.get_mut(k) else { return false };
    l.state = call.arg(0).clone();
    super::toolbar::changed(app);
    true
}

/// The live view of extension `id` for window `w` (its active tab's profile;
/// for one of our own pages, the space's), with that tab.
fn view_for<'a>(app: &'a App, w: u32, id: &str) -> Option<(&'a Live, u32)> {
    let win = app.windows.get(&w)?;
    let a = win.active?;
    let t = win.tabs.get(&a)?;
    let profile = if t.ui { app.space_profile.as_ref().and_then(|f| f(&t.workspace)) } else { profile_of(app, t) };
    Some((app.ext.extensions.live.get(&key_of(&profile, id))?, a))
}

/// What extension `id` set for its side panel, for window `w`'s active tab:
/// (page path — `None` when switched off — and whether a toolbar click opens
/// it, when it said).
pub fn side_panel(app: &App, w: u32, id: &str) -> Option<(Option<String>, Option<bool>)> {
    let (l, a) = view_for(app, w, id)?;
    let tab = &l.state["tabs"][format!("{w}:{a}")]["panel"];
    let p = if tab.is_object() { tab } else { &l.state["global"]["panel"] };
    if !p.is_object() {
        return None;
    }
    let path = (p["enabled"].as_bool() != Some(false)).then(|| p["path"].as_str().map(|s| s.trim_start_matches('/').to_string())).flatten();
    Some((path, l.state["behavior"]["openPanelOnActionClick"].as_bool()))
}

/// The live state of extension `id` for window `w`'s active tab: the
/// global values with that tab's on top.
/// The hidden view's last report as it came (smoke diagnostics).
#[cfg(feature = "dev")]
pub fn raw_state(app: &App, w: u32, id: &str) -> Value {
    view_for(app, w, id).map(|(l, _)| l.state.clone()).unwrap_or_default()
}

/// Extension `id`'s tab id for window `w`'s active tab (its profile's live
/// view knows the offset), and the window id it gives its own tabs.
pub fn tab_id(app: &App, w: u32, id: &str) -> Option<(i64, i64)> {
    let (l, a) = view_for(app, w, id)?;
    let bid = app.windows.get(&w)?.tabs.get(&a)?.view.as_ref().and_then(|v| ns_engine::browser_id(v.id()))?;
    Some((i64::from(bid) + l.state["offset"].as_i64()?, l.state["windowId"].as_i64().unwrap_or(-1)))
}

pub fn state_for(app: &App, w: u32, id: &str) -> Option<Value> {
    let (l, a) = view_for(app, w, id)?;
    let mut out = l.state["global"].clone();
    if let (Some(o), Some(tab)) = (out.as_object_mut(), l.state["tabs"][format!("{w}:{a}")].as_object()) {
        for (k, v) in tab {
            o.insert(k.clone(), v.clone());
        }
    }
    out.is_object().then_some(out)
}
