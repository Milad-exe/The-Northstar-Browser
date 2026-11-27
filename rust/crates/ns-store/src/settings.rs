//! Settings (port of the settings half of `features/persistence.js`).
//!
//! `<dataDir>/northstar/settings.json`, encrypted. Loaded as
//! `{...DEFAULTS, ...stored}`; `set()` drops keys not in DEFAULTS. A file that
//! exists but cannot be decrypted is never overwritten with defaults.
//!
//! Writes are debounced: `set()` marks the store dirty, `tick()` writes once the
//! debounce has elapsed, `flush()` writes now. Every write is atomic.

use crate::crypto::Crypto;
use crate::util::{now_ms, write_atomic};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Debounce for settings writes.
pub const SAVE_DEBOUNCE_MS: i64 = 250;

/// The full DEFAULTS table, key for key.
pub fn defaults() -> Map<String, Value> {
    let v = json!({
        "theme": "default",
        "customThemes": [],
        "persistAllTabs": false,
        "searchEngine": "google",
        "searchSuggestions": true,
        "bookmarkBarVisible": false,
        "blockShortform": false,
        "adBlockEnabled": true,
        "blockThirdPartyCookies": true,
        "httpsUpgrade": true,
        "stripTrackingParams": true,
        "privacySignals": true,
        "trimReferrer": true,
        "tabSleepEnabled": true,
        "spellcheck": { "enabled": true, "languages": [] },
        "tabSleepMinutes": 30,
        "hardwareAcceleration": true,
        "miniPlayerEnabled": true,
        "essentialsPeek": true,
        "dismissedNotices": [],
        "seenWelcome": false,
        "importPrompted": false,
        "settingsPage": "general",
        "windowBounds": null,
        "windowState": null,
        "pomWork": 25,
        "pomShortBreak": 5,
        "pomLongBreak": 15,
        "pomSessions": 4,
        "utilityBar": {},
        "extPinned": {},
        "isolationHintSeen": false,
        "tabBarSide": "side",
        "sidebarWidth": 256,
        "historyDays": 90,
        "historyMaxEntries": 50000,
        "siteZoom": {},
        "customEngines": [],
        "restoreTabHistory": true,
        "restoreAllWindows": true,
        "language": "system",
        "newTabPage": { "shortcuts": true, "recent": true, "tiles": [], "hidden": [] },
        "autoUpdate": true,
        "restoreAfterUpdate": false,
        // Native build only: render pages off-screen (true), windowed
        // (false), or as the build decides (null; ns-app process.rs).
        "offscreenPages": null
    });
    match v {
        Value::Object(m) => m,
        _ => unreachable!(),
    }
}

pub struct Settings {
    path: PathBuf,
    crypto: Arc<Crypto>,
    values: Map<String, Value>,
    defaults: Map<String, Value>,
    load_failed: bool,
    dirty_since: Option<i64>,
}

impl Settings {
    /// `dir` is the `northstar` folder (`<dataDir>/northstar`).
    pub fn open(dir: &Path, crypto: Arc<Crypto>) -> Self {
        if let Err(e) = std::fs::create_dir_all(dir) {
            log::error!(target: "persistence", "profile directory could not be created: {e}");
        }
        let mut s = Settings {
            path: dir.join("settings.json"),
            crypto,
            values: Map::new(),
            defaults: defaults(),
            load_failed: false,
            dirty_since: None,
        };
        s.values = s.load();
        s
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn read_stored(&self) -> Result<Option<Map<String, Value>>, String> {
        // A zero-byte file holds nothing to protect: treat it as fresh. (In the
        // JS it failed to parse, set the load-failed guard, and blocked every
        // later save for good.)
        match std::fs::metadata(&self.path) {
            Err(_) => return Ok(None),
            Ok(m) if m.len() == 0 => return Ok(None),
            Ok(_) => {}
        }
        let text = self.crypto.read_file(&self.path).map_err(|e| e.to_string())?;
        match serde_json::from_str::<Value>(&text).map_err(|e| e.to_string())? {
            Value::Object(m) => Ok(Some(m)),
            // `{...DEFAULTS, ...nonObject}` adds nothing in JS.
            _ => Ok(Some(Map::new())),
        }
    }

    fn merged(&self, stored: Map<String, Value>) -> Map<String, Value> {
        let mut out = self.defaults.clone();
        for (k, v) in stored {
            out.insert(k, v);
        }
        out
    }

    fn load(&mut self) -> Map<String, Value> {
        self.load_failed = false;
        match self.read_stored() {
            Ok(Some(m)) => self.merged(m),
            Ok(None) => self.defaults.clone(),
            Err(e) => {
                self.load_failed = true;
                log::warn!(target: "persistence", "settings unreadable — keeping the file, retrying later: {e}");
                self.defaults.clone()
            }
        }
    }

    /// Retry a failed decrypt. True once the real settings are in hand.
    pub fn reload_if_failed(&mut self) -> bool {
        if !self.load_failed {
            return true;
        }
        match self.read_stored() {
            Ok(Some(m)) => {
                self.values = self.merged(m);
                self.load_failed = false;
                true
            }
            Ok(None) => {
                self.load_failed = false;
                true
            }
            Err(e) => {
                log::debug!(target: "persistence", "reload_if_failed still failing: {e}");
                false
            }
        }
    }

    pub fn load_failed(&self) -> bool {
        self.load_failed
    }

    /// Write now (skipped while the stored file is unreadable).
    pub fn save(&mut self) {
        if self.load_failed && !self.reload_if_failed() {
            return;
        }
        let pretty = serde_json::to_string_pretty(&self.values).unwrap_or_else(|_| "{}".into());
        match write_atomic(&self.path, self.crypto.encrypt(&pretty).as_bytes()) {
            Ok(()) => self.dirty_since = None,
            Err(e) => log::error!(target: "persistence", "settings could not be written — changes will be lost on restart: {e}"),
        }
    }

    fn schedule(&mut self) {
        if self.dirty_since.is_none() {
            self.dirty_since = Some(now_ms());
        }
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty_since.is_some()
    }

    /// Write if a debounced save is due. Returns true if it wrote.
    pub fn tick(&mut self) -> bool {
        match self.dirty_since {
            Some(t) if now_ms() - t >= SAVE_DEBOUNCE_MS => {
                self.save();
                true
            }
            _ => false,
        }
    }

    /// Write any pending change synchronously.
    pub fn flush(&mut self) {
        if self.dirty_since.is_some() {
            self.save();
        }
    }

    pub fn get_all(&mut self) -> Map<String, Value> {
        self.reload_if_failed();
        self.values.clone()
    }

    /// `settings[key] ?? DEFAULTS[key]` (null falls back to the default).
    pub fn get(&mut self, key: &str) -> Value {
        self.reload_if_failed();
        match self.values.get(key) {
            Some(v) if !v.is_null() => v.clone(),
            _ => self.defaults.get(key).cloned().unwrap_or(Value::Null),
        }
    }

    pub fn get_bool(&mut self, key: &str) -> bool {
        truthy(&self.get(key))
    }

    /// Set a declared key; unknown keys are dropped. Returns whether it applied.
    pub fn set(&mut self, key: &str, value: Value) -> bool {
        if !self.defaults.contains_key(key) {
            return false;
        }
        self.reload_if_failed();
        self.values.insert(key.to_string(), value);
        self.schedule();
        true
    }

    pub fn get_persist_mode(&mut self) -> bool {
        self.reload_if_failed();
        truthy(self.values.get("persistAllTabs").unwrap_or(&Value::Null))
            || truthy(self.values.get("restoreAfterUpdate").unwrap_or(&Value::Null))
    }

    pub fn set_persist_mode(&mut self, enabled: bool) {
        self.reload_if_failed();
        self.values.insert("persistAllTabs".into(), Value::Bool(enabled));
        self.schedule();
    }
}

impl Drop for Settings {
    fn drop(&mut self) {
        self.flush();
    }
}

/// JavaScript truthiness of a JSON value.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh() -> (tempfile::TempDir, Arc<Crypto>) {
        (tempfile::tempdir().unwrap(), Arc::new(Crypto::ephemeral()))
    }

    #[test]
    fn defaults_are_complete() {
        let d = defaults();
        assert_eq!(d.len(), 45);
        assert_eq!(d["historyMaxEntries"], 50000);
        assert_eq!(d["newTabPage"]["shortcuts"], true);
        assert!(d["windowBounds"].is_null());
    }

    #[test]
    fn fresh_profile_gets_defaults_and_set_persists() {
        let (dir, c) = fresh();
        let mut s = Settings::open(dir.path(), c.clone());
        assert_eq!(s.get("theme"), "default");
        assert!(s.set("theme", json!("dusk")));
        assert!(!s.set("notAKey", json!(1)), "unknown keys are dropped");
        s.flush();
        let raw = std::fs::read_to_string(dir.path().join("settings.json")).unwrap();
        assert!(crate::crypto::is_encrypted(&raw));
        let mut s2 = Settings::open(dir.path(), c);
        assert_eq!(s2.get("theme"), "dusk");
        assert!(!s2.get_all().contains_key("notAKey"));
    }

    #[test]
    fn stored_values_merge_over_defaults_and_keep_unknowns() {
        let (dir, c) = fresh();
        std::fs::write(dir.path().join("settings.json"), "{\"sidebarWidth\":300,\"legacy\":1}").unwrap();
        let mut s = Settings::open(dir.path(), c);
        assert_eq!(s.get("sidebarWidth"), 300);
        assert_eq!(s.get("historyDays"), 90);
        assert_eq!(s.get_all()["legacy"], 1, "stored extras survive like the JS spread");
    }

    #[test]
    fn undecryptable_file_is_never_overwritten() {
        let (dir, _) = fresh();
        let other = Crypto::ephemeral();
        let blob = other.encrypt("{\"theme\":\"real\"}");
        std::fs::write(dir.path().join("settings.json"), &blob).unwrap();
        let mut s = Settings::open(dir.path(), Arc::new(Crypto::ephemeral()));
        assert!(s.load_failed());
        assert_eq!(s.get("theme"), "default");
        s.set("theme", json!("clobber"));
        s.flush();
        assert_eq!(std::fs::read_to_string(dir.path().join("settings.json")).unwrap(), blob);
    }

    #[test]
    fn persist_mode_honours_restore_after_update() {
        let (dir, c) = fresh();
        let mut s = Settings::open(dir.path(), c);
        assert!(!s.get_persist_mode());
        s.set("restoreAfterUpdate", json!(true));
        assert!(s.get_persist_mode());
        s.set("restoreAfterUpdate", json!(false));
        s.set_persist_mode(true);
        assert!(s.get_persist_mode());
    }

    #[test]
    fn debounce_and_tick() {
        let (dir, c) = fresh();
        let mut s = Settings::open(dir.path(), c);
        s.set("pomWork", json!(30));
        assert!(s.is_dirty());
        assert!(!s.tick(), "not yet due");
        s.dirty_since = Some(now_ms() - SAVE_DEBOUNCE_MS - 1);
        assert!(s.tick());
        assert!(!s.is_dirty());
        assert!(dir.path().join("settings.json").exists());
    }

    #[test]
    fn empty_file_is_a_fresh_profile() {
        let (dir, c) = fresh();
        std::fs::write(dir.path().join("settings.json"), "").unwrap();
        let mut s = Settings::open(dir.path(), c);
        assert!(!s.load_failed());
        s.set("theme", json!("x"));
        s.flush();
        assert!(std::fs::metadata(dir.path().join("settings.json")).unwrap().len() > 0);
    }

    #[test]
    fn null_falls_back_to_default() {
        let (dir, c) = fresh();
        let mut s = Settings::open(dir.path(), c);
        s.set("historyDays", Value::Null);
        assert_eq!(s.get("historyDays"), 90);
    }
}
