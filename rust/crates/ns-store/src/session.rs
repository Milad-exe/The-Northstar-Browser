//! Session snapshot (port of the tab-state half of `features/persistence.js`
//! plus the shape `Tabs.buildSerializableState()` writes).
//!
//! File: `<dataDir>/northstar/tabs-state.json`, encrypted.
//! v2: `{ v: 2, windows: [WindowState…], ...windows[0] }` — the first window's
//! fields are mirrored at the top level for older readers.
//! v1: a single `WindowState` at the top level; still loads as one window.

use crate::crypto::Crypto;
use crate::util::write_atomic;
use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Accept a string, a number (stringified) or null.
fn de_opt_string<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::String(s) => Some(s),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    })
}

fn de_lenient_bool<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    Ok(crate::settings::truthy(&Value::deserialize(d)?))
}

fn de_lenient_usize<'de, D: Deserializer<'de>>(d: D) -> Result<usize, D::Error> {
    Ok(Value::deserialize(d)?.as_f64().filter(|f| *f >= 0.0).map(|f| f as usize).unwrap_or(0))
}

fn de_lenient_f64<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    Ok(Value::deserialize(d)?.as_f64().unwrap_or(0.0))
}

fn de_opt_usize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<usize>, D::Error> {
    Ok(Value::deserialize(d)?.as_f64().filter(|f| *f >= 0.0).map(|f| f as usize))
}

fn default_workspace() -> String {
    "1".into()
}
fn de_workspace<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    Ok(de_opt_string(d)?.filter(|s| !s.is_empty()).unwrap_or_else(default_workspace))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NavEntry {
    #[serde(default)]
    pub url: String,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TabState {
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default, deserialize_with = "de_lenient_bool")]
    pub pinned: bool,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub container: Option<String>,
    #[serde(default = "default_workspace", deserialize_with = "de_workspace")]
    pub workspace: String,
    /// Folder id (whatever type the folder record uses).
    #[serde(default)]
    pub folder: Option<Value>,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub label: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub icon: Option<String>,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub home: Option<String>,
    #[serde(default, deserialize_with = "de_lenient_f64")]
    pub scroll: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<Vec<NavEntry>>,
    #[serde(rename = "historyIndex", default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_usize")]
    pub history_index: Option<usize>,
}

impl Default for TabState {
    fn default() -> Self {
        TabState {
            url: "newtab".into(),
            title: String::new(),
            pinned: false,
            container: None,
            workspace: default_workspace(),
            folder: None,
            label: None,
            icon: None,
            home: None,
            scroll: 0.0,
            history: None,
            history_index: None,
        }
    }
}

/// A tab folder: `{ id, name, collapsed, workspace }` (+ anything else kept).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Folder {
    #[serde(default)]
    pub id: Value,
    #[serde(default)]
    pub name: String,
    #[serde(default, deserialize_with = "de_lenient_bool")]
    pub collapsed: bool,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub workspace: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct WindowState {
    #[serde(default)]
    pub tabs: Vec<TabState>,
    #[serde(rename = "activeIndex", default, deserialize_with = "de_lenient_usize")]
    pub active_index: usize,
    #[serde(rename = "persistAllTabs", default, deserialize_with = "de_lenient_bool")]
    pub persist_all_tabs: bool,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub profile: Option<String>,
    #[serde(rename = "activeWorkspace", default, deserialize_with = "de_opt_string")]
    pub active_workspace: Option<String>,
    #[serde(default)]
    pub folders: Vec<Folder>,
}

impl WindowState {
    /// The space this window shows (`activeWorkspace || profile || '1'`).
    pub fn space(&self) -> String {
        crate::util::opt_nonempty(self.active_workspace.as_deref())
            .or_else(|| crate::util::opt_nonempty(self.profile.as_deref()))
            .unwrap_or_else(|| "1".into())
    }
}

/// Compose the on-disk v2 document from window states in open order.
pub fn compose(windows: &[WindowState]) -> Value {
    let mut out = Map::new();
    out.insert("v".into(), Value::from(2));
    out.insert("windows".into(), serde_json::to_value(windows).unwrap_or(Value::Array(vec![])));
    match windows.first() {
        Some(w) => {
            if let Ok(Value::Object(m)) = serde_json::to_value(w) {
                for (k, v) in m {
                    out.insert(k, v);
                }
            }
        }
        None => {
            out.insert("tabs".into(), Value::Array(vec![]));
            out.insert("activeIndex".into(), Value::from(0));
        }
    }
    Value::Object(out)
}

fn parse_window(v: &Value) -> Option<WindowState> {
    serde_json::from_value(v.clone()).ok()
}

/// Every saved window from a parsed document (v2 or v1); empty windows dropped.
pub fn windows_from_doc(doc: &Value) -> Vec<WindowState> {
    if let Some(ws) = doc.get("windows").and_then(Value::as_array) {
        return ws
            .iter()
            .filter(|w| w.get("tabs").and_then(Value::as_array).is_some_and(|t| !t.is_empty()))
            .filter_map(parse_window)
            .collect();
    }
    if doc.get("tabs").and_then(Value::as_array).is_some_and(|t| !t.is_empty()) {
        return parse_window(doc).into_iter().collect();
    }
    Vec::new()
}

pub struct SessionStore {
    path: PathBuf,
    crypto: Arc<Crypto>,
    window_states: IndexMap<u64, WindowState>,
    pending: Option<Value>,
    frozen: bool,
}

impl SessionStore {
    /// `dir` is the `northstar` folder.
    pub fn new(dir: &Path, crypto: Arc<Crypto>) -> Self {
        SessionStore {
            path: dir.join("tabs-state.json"),
            crypto,
            window_states: IndexMap::new(),
            pending: None,
            frozen: false,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn has_state(&self) -> bool {
        self.path.exists()
    }

    fn read_doc(&self) -> Option<Value> {
        if !self.path.exists() {
            return None;
        }
        self.crypto.decrypt_json::<Value>(&std::fs::read_to_string(&self.path).ok()?).ok()
    }

    /// The first window (v2), or the v1 top-level window.
    pub fn load_state(&self) -> Option<WindowState> {
        let doc = self.read_doc()?;
        if let Some(ws) = doc.get("windows").and_then(Value::as_array) {
            if let Some(first) = ws.first() {
                return parse_window(first);
            }
        }
        doc.get("tabs").and_then(Value::as_array)?;
        parse_window(&doc)
    }

    /// Every saved window with at least one tab.
    pub fn load_all_window_states(&self) -> Vec<WindowState> {
        self.read_doc().map(|d| windows_from_doc(&d)).unwrap_or_default()
    }

    /// Stop accepting updates: the quit snapshot is final.
    pub fn freeze(&mut self) {
        self.frozen = true;
    }

    pub fn is_frozen(&self) -> bool {
        self.frozen
    }

    /// Record (or with `None`, drop) one window's state and queue a save.
    pub fn save_window_state(&mut self, window_id: u64, state: Option<WindowState>) {
        if self.frozen {
            return;
        }
        match state {
            Some(s) => {
                self.window_states.insert(window_id, s);
            }
            None => {
                self.window_states.shift_remove(&window_id);
            }
        }
        let doc = self.compose_state();
        self.save_state(doc);
    }

    pub fn forget_window_state(&mut self, window_id: u64, flush: bool) {
        if self.frozen || !self.window_states.contains_key(&window_id) {
            return;
        }
        self.window_states.shift_remove(&window_id);
        let doc = self.compose_state();
        if flush {
            self.save_state_sync(doc);
        } else {
            self.save_state(doc);
        }
    }

    pub fn compose_state(&self) -> Value {
        let ws: Vec<WindowState> = self.window_states.values().cloned().collect();
        compose(&ws)
    }

    /// Queue a document for the next flush (newest wins).
    pub fn save_state(&mut self, doc: Value) {
        if self.frozen {
            return;
        }
        self.pending = Some(doc);
    }

    pub fn has_pending(&self) -> bool {
        self.pending.is_some()
    }

    /// Write the pending document now.
    pub fn flush_state_sync(&mut self) {
        let Some(doc) = self.pending.take() else { return };
        let text = serde_json::to_string(&doc).unwrap_or_else(|_| "{}".into());
        if let Err(e) = write_atomic(&self.path, self.crypto.encrypt(&text).as_bytes()) {
            log::error!(target: "persistence", "session state could not be written: {e}");
        }
    }

    pub fn save_state_sync(&mut self, doc: Value) {
        self.pending = Some(doc);
        self.flush_state_sync();
    }
}

impl Drop for SessionStore {
    fn drop(&mut self) {
        self.flush_state_sync();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tab(url: &str) -> TabState {
        TabState { url: url.into(), title: url.into(), ..Default::default() }
    }

    fn win(urls: &[&str], profile: &str) -> WindowState {
        WindowState {
            tabs: urls.iter().map(|u| tab(u)).collect(),
            active_index: 0,
            persist_all_tabs: true,
            profile: Some(profile.into()),
            active_workspace: Some(profile.into()),
            folders: vec![],
        }
    }

    fn store() -> (tempfile::TempDir, SessionStore) {
        let d = tempfile::tempdir().unwrap();
        let s = SessionStore::new(d.path(), Arc::new(Crypto::ephemeral()));
        (d, s)
    }

    #[test]
    fn tab_field_names_match_js() {
        let mut t = tab("https://a.example");
        t.history = Some(vec![NavEntry { url: "https://z".into(), title: None }]);
        t.history_index = Some(0);
        let v = serde_json::to_value(&t).unwrap();
        for k in ["url", "title", "pinned", "container", "workspace", "folder", "label", "icon", "home", "scroll", "history", "historyIndex"] {
            assert!(v.get(k).is_some(), "missing {k}");
        }
        let plain = serde_json::to_value(tab("x")).unwrap();
        assert!(plain.get("history").is_none() && plain.get("historyIndex").is_none());
    }

    #[test]
    fn v2_round_trip_with_top_level_mirror() {
        let (_d, mut s) = store();
        s.save_window_state(1, Some(win(&["https://a"], "1")));
        s.save_window_state(2, Some(win(&["https://b", "https://c"], "2")));
        s.flush_state_sync();
        let doc = s.crypto.decrypt_json::<Value>(&std::fs::read_to_string(s.path()).unwrap()).unwrap();
        assert_eq!(doc["v"], 2);
        assert_eq!(doc["windows"].as_array().unwrap().len(), 2);
        assert_eq!(doc["tabs"][0]["url"], "https://a", "first window mirrored at top level");
        assert_eq!(doc["activeWorkspace"], "1");
        let all = s.load_all_window_states();
        assert_eq!(all.len(), 2);
        assert_eq!(all[1].tabs.len(), 2);
        assert_eq!(s.load_state().unwrap().tabs[0].url, "https://a");
    }

    #[test]
    fn re_saving_a_window_keeps_its_position() {
        let (_d, mut s) = store();
        s.save_window_state(1, Some(win(&["https://a"], "1")));
        s.save_window_state(2, Some(win(&["https://b"], "1")));
        s.save_window_state(1, Some(win(&["https://a2"], "1")));
        let doc = s.compose_state();
        assert_eq!(doc["windows"][0]["tabs"][0]["url"], "https://a2");
    }

    #[test]
    fn v1_file_loads_as_one_window() {
        let (_d, s) = store();
        let v1 = json!({ "tabs": [{ "url": "https://old", "title": "Old", "pinned": true }], "activeIndex": 0, "persistAllTabs": false });
        std::fs::write(s.path(), s.crypto.encrypt(&v1.to_string())).unwrap();
        let all = s.load_all_window_states();
        assert_eq!(all.len(), 1);
        assert!(all[0].tabs[0].pinned);
        assert_eq!(all[0].tabs[0].workspace, "1", "missing workspace defaults to space 1");
        assert_eq!(s.load_state().unwrap().tabs[0].url, "https://old");
    }

    #[test]
    fn legacy_plaintext_and_garbage() {
        let (_d, s) = store();
        std::fs::write(s.path(), "{\"tabs\":[{\"url\":\"https://p\"}],\"activeIndex\":3}").unwrap();
        assert_eq!(s.load_state().unwrap().active_index, 3);
        std::fs::write(s.path(), "garbage").unwrap();
        assert!(s.load_state().is_none());
        assert!(s.load_all_window_states().is_empty());
    }

    #[test]
    fn freeze_blocks_later_writes() {
        let (_d, mut s) = store();
        s.save_window_state(1, Some(win(&["https://a", "https://b"], "1")));
        s.flush_state_sync();
        s.freeze();
        s.save_window_state(1, Some(win(&["https://a"], "1")));
        s.forget_window_state(1, true);
        assert!(!s.has_pending());
        assert_eq!(s.load_all_window_states()[0].tabs.len(), 2);
    }

    #[test]
    fn forget_with_flush_writes_now() {
        let (_d, mut s) = store();
        s.save_window_state(1, Some(win(&["https://a"], "1")));
        s.save_window_state(2, Some(win(&["https://b"], "1")));
        s.forget_window_state(1, true);
        let all = s.load_all_window_states();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].tabs[0].url, "https://b");
    }

    #[test]
    fn empty_compose_has_minimal_top_level() {
        let doc = compose(&[]);
        assert_eq!(doc, json!({ "v": 2, "windows": [], "tabs": [], "activeIndex": 0 }));
    }

    #[test]
    fn lenient_fields() {
        let w: WindowState = serde_json::from_value(json!({
            "tabs": [{ "url": "u", "container": 5, "workspace": null, "folder": "f1", "scroll": 12.5,
                        "history": [{ "url": "a", "title": null }, { "url": "b" }], "historyIndex": 1 }],
            "profile": 2, "folders": [{ "id": "f1", "name": "Work", "collapsed": true, "workspace": "2", "color": "#fff" }]
        }))
        .unwrap();
        assert_eq!(w.tabs[0].container.as_deref(), Some("5"));
        assert_eq!(w.tabs[0].workspace, "1");
        assert_eq!(w.tabs[0].history_index, Some(1));
        assert_eq!(w.space(), "2");
        assert_eq!(w.folders[0].extra["color"], "#fff");
    }
}
