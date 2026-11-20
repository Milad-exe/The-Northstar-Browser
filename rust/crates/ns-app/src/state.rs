//! Process-wide browser state shared by every window: settings, spaces,
//! stores. A thin facade so handlers don't depend on storage details.

use std::path::PathBuf;

use serde_json::{json, Map, Value};

pub struct State {
    pub data_dir: PathBuf,
    pub settings: Map<String, Value>,
    pub profiles: Vec<Value>,
    pub catalogue: Value,
}

impl State {
    pub fn open(data_dir: PathBuf) -> State {
        let _ = std::fs::create_dir_all(&data_dir);
        let catalogue = std::fs::read(crate::assets::root().join("locales/en.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .map(|v| v["strings"].clone())
            .unwrap_or_else(|| json!({}));
        let settings = json!({
            "theme": "default", "customThemes": [], "searchEngine": "google", "searchSuggestions": true,
            "bookmarkBarVisible": false, "adBlockEnabled": true, "tabBarSide": "side", "sidebarWidth": 256,
            "newTabPage": {"shortcuts": true, "recent": true, "tiles": [], "hidden": []}, "utilityBar": {},
            "extPinned": {}, "language": "system",
        });
        State {
            data_dir,
            settings: settings.as_object().cloned().unwrap_or_default(),
            profiles: vec![json!({"id": "1", "name": "Home", "color": "#7fb0ff", "emoji": "🏠", "container": "default"})],
            catalogue,
        }
    }

    pub fn get(&self, key: &str) -> Value {
        self.settings.get(key).cloned().unwrap_or(Value::Null)
    }

    pub fn set(&mut self, key: &str, value: Value) -> bool {
        self.settings.insert(key.to_string(), value);
        true
    }

    pub fn engines(&self) -> Value {
        json!([
            {"id": "google", "name": "Google", "keyword": "g", "url": "https://www.google.com/search?q=%s", "builtIn": true},
            {"id": "duckduckgo", "name": "DuckDuckGo", "keyword": "d", "url": "https://duckduckgo.com/?q=%s", "builtIn": true},
            {"id": "bing", "name": "Bing", "keyword": "b", "url": "https://www.bing.com/search?q=%s", "builtIn": true},
        ])
    }

    pub fn i18n(&self) -> Value {
        json!({"locale": "en", "catalogue": self.catalogue})
    }

    /// settings-get-sync: settings + engines + the language catalogue.
    pub fn settings_payload(&self) -> Value {
        let mut s = self.settings.clone();
        s.insert("engines".into(), self.engines());
        s.insert("i18n".into(), self.i18n());
        Value::Object(s)
    }

    /// Typed text → URL to load (temporary rules until ns-core lands).
    pub fn resolve_input(&self, input: &str) -> String {
        let t = input.trim();
        if t.contains("://") || t.starts_with("about:") {
            return t.to_string();
        }
        if !t.contains(' ') && (t.contains('.') || t.starts_with("localhost")) {
            return format!("https://{t}");
        }
        let q: String = t.bytes().map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        }).collect();
        format!("https://www.google.com/search?q={q}")
    }
}
