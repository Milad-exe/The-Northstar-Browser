//! Northstar's own helper extension (`assets/helper-ext`): what the engine
//! offers only to extensions, done for the browser.
//!
//! - **Switching extensions on and off at run time.** CEF 156 has no call
//!   for it, but `chrome.management.setEnabled` does it for any extension
//!   holding the `management` permission. So every installed extension is
//!   loaded at startup, switched-off ones included, and the helper switches
//!   them. At startup the helper's worker brings the engine in line with
//!   `state.json` (written here on every change) on `runtime.onStartup`, and
//!   the hidden page below does it again for each profile when the profile's
//!   first tab appears. Chromium also keeps a switch in the profile's own
//!   prefs, so a profile normally starts with its extensions already as
//!   they were left.
//! - **Clearing the cache by time range** (`chrome.browsingData.removeCache
//!   ({since})`), which no CEF or DevTools call takes.
//!
//! The helper is loaded first, in every profile (as every extension is),
//! and is in no list: not the registry, the toolbar, Settings or the store.
//! The shell drives it through a hidden view per profile on its own
//! `manifest.json` (an extension page with its APIs that runs no code of
//! its own), as live.rs does; the view reports back over IPC.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
};

use serde_json::{json, Value};

use crate::{
    app::{App, ViewOpts},
    ipc::{Call, ViewKey},
    view::WebView,
    window::Bounds,
};

/// The helper's id (fixed by the key in its manifest).
pub const ID: &str = "jefdfijakmjlnampligkmopaolffjhjf";
/// The name prefix of its hidden views (`ViewKey::Overlay(w, "exthelper:<profile>")`).
pub const PREFIX: &str = "exthelper:";

const MANIFEST: &str = include_str!("../../../assets/helper-ext/manifest.json");
const WORKER: &str = include_str!("../../../assets/helper-ext/bg.js");

/// Run in the hidden page once loaded: the calls the shell makes, each
/// answering over IPC with its op.
const SETUP: &str = r#"(() => {
  const ipc = window.__nsBridge && window.__nsBridge.ipcRenderer;
  if (!ipc || window.__nsHelper) return;
  const answer = (op, p) => p.then((r) => ipc.send('extensions-helper', Object.assign({ op, ok: true }, r || {})),
    (e) => ipc.send('extensions-helper', { op, ok: false, error: String(e && e.message || e) }));
  window.__nsHelper = {
    setEnabled: (op, id, on) => answer(op, chrome.management.setEnabled(id, on)),
    sync: (op, want) => answer(op, (async () => {
      const changed = [];
      for (const [id, on] of Object.entries(want)) {
        try {
          const e = await chrome.management.get(id);
          if (e.enabled !== on) { await chrome.management.setEnabled(id, on); changed.push(id); }
        } catch (e) { console.warn('[helper] ' + id + ': ' + (e && e.message)); }
      }
      return { changed };
    })()),
    removeCache: (op, since) => answer(op, chrome.browsingData.removeCache({ since }).then(() => ({ since }))),
  };
})();"#;

struct Page {
    view: WebView,
    window: u32,
    loaded: bool,
    /// Calls made before the page loaded.
    pending: Vec<String>,
}

/// What a call asked for, kept until its answer comes.
enum Op {
    Switch { id: String, on: bool },
    Sync,
    Cache { profile: Option<String>, since: i64 },
}

#[derive(Default)]
pub struct Helper {
    /// The helper was loaded at startup (its folder was written).
    pub loaded: bool,
    pages: HashMap<Option<String>, Page>,
    ops: HashMap<u64, Op>,
    next: u64,
    /// Extensions with a switch in flight (live views wait for it).
    pub switching: std::collections::HashSet<String>,
    /// Ranged cache clears the helper did: (profile, since).
    pub cleared: Vec<(Option<String>, i64)>,
    /// Whole-cache clears done instead (no helper, or it failed).
    pub whole_cache: u32,
}

pub fn dir(data_dir: &Path) -> PathBuf {
    data_dir.join("helper-extension")
}

/// Write the helper's files before the engine starts; its folder, or none
/// when it could not be written (then switches wait for the next start
/// and the cache is cleared whole, as before).
pub fn install(data_dir: &Path) -> Option<PathBuf> {
    let d = dir(data_dir);
    // Written only when changed: an untouched extension loads as it is.
    let put = |name: &str, text: &str| -> std::io::Result<()> {
        let p = d.join(name);
        if fs::read_to_string(&p).is_ok_and(|old| old == text) {
            return Ok(());
        }
        fs::write(p, text)
    };
    let write = || -> std::io::Result<()> {
        fs::create_dir_all(&d)?;
        put("manifest.json", MANIFEST)?;
        put("bg.js", WORKER)?;
        Ok(())
    };
    match write() {
        Ok(()) => {
            let list: Vec<super::Ext> = fs::read_to_string(data_dir.join("extensions.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
            write_state(data_dir, &list);
            Some(d)
        }
        Err(e) => {
            log::error!("extensions: helper extension: {e}");
            None
        }
    }
}

/// Whether each installed extension should be on, by engine id.
fn wanted(list: &[super::Ext]) -> Value {
    let map: serde_json::Map<String, Value> =
        list.iter().map(|e| (e.id.clone().unwrap_or_else(|| super::com::unpacked_id(&e.path)), json!(e.enabled))).collect();
    Value::Object(map)
}

/// Keep `state.json` (read by the helper's worker at startup) in line with
/// the registry.
pub fn write_state(data_dir: &Path, list: &[super::Ext]) {
    let d = dir(data_dir);
    if !d.is_dir() {
        return;
    }
    let (p, text) = (d.join("state.json"), json!({"enabled": wanted(list)}).to_string());
    if fs::read_to_string(&p).is_ok_and(|old| old == text) {
        return;
    }
    if let Err(e) = fs::write(p, text) {
        log::error!("extensions: helper state: {e}");
    }
}

/// Keep a hidden page per profile in use; a new one syncs its profile's
/// switches once it loads.
pub fn on_tick(app: &mut App) {
    if !app.ext.extensions.helper.loaded {
        return;
    }
    let windows: Vec<u32> = app.windows.keys().copied().collect();
    let profiles = super::live::profiles_in_use(app);
    let h = &mut app.ext.extensions.helper;
    h.pages.retain(|p, page| windows.contains(&page.window) && profiles.contains(p));
    for p in profiles {
        if app.ext.extensions.helper.pages.contains_key(&p) {
            continue;
        }
        let Some((&w, win)) = app.windows.iter().find(|(_, x)| !x.private) else { return };
        let key = ViewKey::Overlay(w, format!("{PREFIX}{}", p.as_deref().unwrap_or("")));
        let opts = ViewOpts { preload: "", chrome: false, private: false, visible: false, page: false, profile: p.clone() };
        match App::build_view_pub(&win.window, &app.proxy, &key, &format!("chrome-extension://{ID}/manifest.json"), Bounds { x: 0.0, y: 0.0, w: 1.0, h: 1.0 }, &opts) {
            Ok(view) => {
                let want = wanted(super::reg(app));
                let h = &mut app.ext.extensions.helper;
                let op = h.op(Op::Sync);
                h.pages.insert(p, Page { view, window: w, loaded: false, pending: vec![format!("__nsHelper.sync({op}, {want})")] });
            }
            Err(e) => log::warn!("extensions: helper page: {e}"),
        }
    }
}

impl Helper {
    fn op(&mut self, o: Op) -> u64 {
        self.next += 1;
        self.ops.insert(self.next, o);
        self.next
    }

    fn run(&mut self, profile: &Option<String>, js: String) {
        let Some(page) = self.pages.get_mut(profile) else { return };
        if !page.loaded {
            page.pending.push(js);
        } else if let Err(e) = page.view.evaluate_script(&js) {
            log::warn!("extensions: helper call: {e}");
        }
    }
}

/// Switch extension `id` on or off now in every profile in use (profiles
/// that come into use later sync when they do). False when the helper is
/// not running, so the switch waits for the next start.
pub fn set_enabled(app: &mut App, id: &str, on: bool) -> bool {
    if !app.ext.extensions.helper.loaded {
        return false;
    }
    on_tick(app);
    let h = &mut app.ext.extensions.helper;
    let profiles: Vec<Option<String>> = h.pages.keys().cloned().collect();
    for p in profiles {
        let op = h.op(Op::Switch { id: id.to_string(), on });
        h.switching.insert(id.to_string());
        h.run(&p, format!("__nsHelper.setEnabled({op}, {}, {on})", json!(id)));
    }
    true
}

/// Clear profile `profile`'s cache from `since` (Unix ms) on. False when
/// its helper page has not loaded: the caller clears the whole cache.
pub fn remove_cache(app: &mut App, profile: &Option<String>, since: i64) -> bool {
    let h = &mut app.ext.extensions.helper;
    if !h.pages.get(profile).is_some_and(|p| p.loaded) {
        return false;
    }
    let op = h.op(Op::Cache { profile: profile.clone(), since });
    h.run(profile, format!("__nsHelper.removeCache({op}, {since})"));
    true
}

/// A hidden page loaded: set it up and make the calls that waited.
pub fn loaded(app: &mut App, name: &str) {
    let Some(p) = name.strip_prefix(PREFIX) else { return };
    let p = (!p.is_empty()).then(|| p.to_string());
    let Some(page) = app.ext.extensions.helper.pages.get_mut(&p) else { return };
    page.loaded = true;
    for js in std::iter::once(SETUP.to_string()).chain(page.pending.drain(..)) {
        if let Err(e) = page.view.evaluate_script(&js) {
            log::warn!("extensions: helper call: {e}");
        }
    }
}

/// A hidden page answered (channel `extensions-helper`).
pub fn report(app: &mut App, call: &Call) -> bool {
    if !matches!(&call.from, ViewKey::Overlay(_, n) if n.starts_with(PREFIX)) {
        return false;
    }
    let d = call.arg(0);
    let ok = d["ok"].as_bool() == Some(true);
    let Some(op) = d["op"].as_u64().and_then(|n| app.ext.extensions.helper.ops.remove(&n)) else { return false };
    match op {
        Op::Switch { id, on } => {
            let h = &mut app.ext.extensions.helper;
            if !h.ops.values().any(|o| matches!(o, Op::Switch { id: x, .. } if *x == id)) {
                h.switching.remove(&id);
            }
            if ok {
                log::info!("extensions: {id} switched {}", if on { "on" } else { "off" });
            } else {
                log::warn!("extensions: could not switch {id} {}: {}", if on { "on" } else { "off" }, d["error"]);
            }
            super::toolbar::changed(app);
        }
        Op::Sync => {
            if !ok {
                log::warn!("extensions: helper sync: {}", d["error"]);
            } else if d["changed"].as_array().is_some_and(|a| !a.is_empty()) {
                log::info!("extensions: brought in line with the list at startup: {}", d["changed"]);
            }
        }
        Op::Cache { profile, since } => {
            if ok {
                app.ext.extensions.helper.cleared.push((profile, since));
            } else {
                log::warn!("extensions: ranged cache clear failed ({}); clearing the whole cache", d["error"]);
                crate::features::tools::clear::whole_cache(app, &profile);
            }
        }
    }
    true
}
