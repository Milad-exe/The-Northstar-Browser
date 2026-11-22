//! Per-origin site permissions + per-site protection toggles (port of
//! `features/site-permissions.js`).
//!
//! `<dataDir>/site-permissions.dat`, encrypted:
//! `{ perms: { origin: { name: 'allow'|'block' } }, sitesOff: { site: true } }`.
//! Unset = 'ask'. The original flat shape (`{origin:{perm:val}}`) migrates.

use crate::crypto::Crypto;
use crate::util::write_atomic;
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Permissions this store manages, with their labels.
pub const MANAGED: &[(&str, &str)] =
    &[("location", "Location"), ("camera", "Camera"), ("microphone", "Microphone"), ("notifications", "Notifications")];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionRow {
    pub name: &'static str,
    pub label: &'static str,
    pub state: String,
}

type ChangeListener = Box<dyn Fn(&str, &str, &str) + Send + Sync>;

pub struct SitePermissions {
    file: PathBuf,
    crypto: Arc<Crypto>,
    perms: Map<String, Value>,
    sites_off: Map<String, Value>,
    loaded: bool,
    any_off: Option<bool>,
    listeners: Vec<ChangeListener>,
}

/// `new URL(url).origin`, or None.
pub fn origin_of(url: &str) -> Option<String> {
    url::Url::parse(url).ok().map(|u| u.origin().ascii_serialization())
}

/// eTLD+1 "site" (private suffixes included) for a URL or bare hostname.
pub fn site_of(url_or_host: &str) -> Option<String> {
    let host = if url_or_host.contains("://") {
        url::Url::parse(url_or_host).ok()?.host_str()?.to_string()
    } else {
        url_or_host.to_string()
    };
    Some(crate::favicons::registrable_domain(&host).unwrap_or(host))
}

impl SitePermissions {
    pub fn new(user_data: &Path, crypto: Arc<Crypto>) -> Self {
        SitePermissions {
            file: user_data.join("site-permissions.dat"),
            crypto,
            perms: Map::new(),
            sites_off: Map::new(),
            loaded: false,
            any_off: None,
            listeners: Vec::new(),
        }
    }

    /// Called with (origin, name, value) whenever a stored decision changes.
    pub fn on_change(&mut self, f: impl Fn(&str, &str, &str) + Send + Sync + 'static) {
        self.listeners.push(Box::new(f));
    }

    fn load(&mut self) {
        if self.loaded {
            return;
        }
        self.loaded = true;
        if !self.file.exists() {
            return;
        }
        let parsed = self.crypto.read_file(&self.file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
        let obj = match parsed {
            Some(Value::Object(o)) => o,
            Some(_) => Map::new(),
            None => {
                self.perms = Map::new();
                self.sites_off = Map::new();
                return;
            }
        };
        let truthy = |v: Option<&Value>| v.is_some_and(crate::settings::truthy);
        if truthy(obj.get("perms")) || truthy(obj.get("sitesOff")) {
            self.perms = obj.get("perms").and_then(Value::as_object).cloned().unwrap_or_default();
            self.sites_off = obj.get("sitesOff").and_then(Value::as_object).cloned().unwrap_or_default();
        } else {
            self.perms = obj;
            self.sites_off = Map::new();
        }
    }

    fn save(&self) {
        let doc = serde_json::json!({ "perms": self.perms, "sitesOff": self.sites_off }).to_string();
        if let Err(e) = write_atomic(&self.file, self.crypto.encrypt(&doc).as_bytes()) {
            log::debug!(target: "site-permissions", "_save: {e}");
        }
    }

    /// 'allow' | 'block' | 'ask'.
    pub fn state(&mut self, origin: &str, name: &str) -> String {
        self.load();
        self.perms
            .get(origin)
            .and_then(|m| m.get(name))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("ask")
            .to_string()
    }

    /// Store 'allow'/'block'; anything else clears back to 'ask'.
    pub fn set(&mut self, origin: &str, name: &str, value: &str) {
        self.load();
        if origin.is_empty() || !MANAGED.iter().any(|(n, _)| *n == name) {
            return;
        }
        let entry = self.perms.entry(origin.to_string()).or_insert_with(|| Value::Object(Map::new()));
        if !entry.is_object() {
            *entry = Value::Object(Map::new());
        }
        let m = entry.as_object_mut().unwrap();
        if value == "allow" || value == "block" {
            m.insert(name.into(), Value::String(value.into()));
        } else {
            m.remove(name);
        }
        if m.is_empty() {
            self.perms.remove(origin);
        }
        self.save();
        for f in &self.listeners {
            f(origin, name, value);
        }
    }

    /// Every stored decision: (origin, name, 'allow' | 'block').
    pub fn decisions(&mut self) -> Vec<(String, String, String)> {
        self.load();
        let mut out = Vec::new();
        for (origin, m) in &self.perms {
            for (name, v) in m.as_object().into_iter().flatten() {
                if let Some(v) = v.as_str().filter(|v| *v == "allow" || *v == "block") {
                    out.push((origin.clone(), name.clone(), v.to_string()));
                }
            }
        }
        out
    }

    pub fn list(&mut self, origin: &str) -> Vec<PermissionRow> {
        MANAGED
            .iter()
            .map(|(name, label)| PermissionRow { name, label, state: self.state(origin, name) })
            .collect()
    }

    pub fn is_protection_off(&mut self, site: &str) -> bool {
        self.load();
        !site.is_empty() && self.sites_off.get(site).is_some_and(crate::settings::truthy)
    }

    /// The sites with protections off.
    pub fn sites_off(&mut self) -> Vec<String> {
        self.load();
        self.sites_off.iter().filter(|(_, v)| crate::settings::truthy(v)).map(|(k, _)| k.clone()).collect()
    }

    pub fn has_any_protection_off(&mut self) -> bool {
        self.load();
        if self.any_off.is_none() {
            self.any_off = Some(!self.sites_off.is_empty());
        }
        self.any_off.unwrap()
    }

    pub fn set_protection(&mut self, site: &str, off: bool) {
        self.load();
        if site.is_empty() {
            return;
        }
        if off {
            self.sites_off.insert(site.into(), Value::Bool(true));
        } else {
            self.sites_off.remove(site);
        }
        self.any_off = Some(!self.sites_off.is_empty());
        self.save();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn set_state_list_and_clear() {
        let d = tempfile::tempdir().unwrap();
        let c = Arc::new(Crypto::ephemeral());
        let mut p = SitePermissions::new(d.path(), c.clone());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s2 = seen.clone();
        p.on_change(move |o, n, v| s2.lock().unwrap().push(format!("{o} {n} {v}")));
        assert_eq!(p.state("https://a", "camera"), "ask");
        p.set("https://a", "camera", "allow");
        p.set("https://a", "bogus", "allow");
        p.set("", "camera", "allow");
        assert_eq!(p.state("https://a", "camera"), "allow");
        let l = p.list("https://a");
        assert_eq!(l.len(), 4);
        assert_eq!(l[1].state, "allow");
        let mut p2 = SitePermissions::new(d.path(), c.clone());
        assert_eq!(p2.state("https://a", "camera"), "allow");
        assert_eq!(p2.decisions(), vec![("https://a".to_string(), "camera".to_string(), "allow".to_string())]);
        p.set("https://a", "camera", "ask");
        assert!(p.perms.is_empty(), "empty origin entries are dropped");
        assert_eq!(seen.lock().unwrap().len(), 2);
    }

    #[test]
    fn protection_toggles() {
        let d = tempfile::tempdir().unwrap();
        let mut p = SitePermissions::new(d.path(), Arc::new(Crypto::ephemeral()));
        assert!(!p.has_any_protection_off());
        p.set_protection("example.com", true);
        assert!(p.is_protection_off("example.com"));
        assert!(p.has_any_protection_off());
        p.set_protection("example.com", false);
        assert!(!p.has_any_protection_off());
    }

    #[test]
    fn flat_legacy_shape_migrates() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("site-permissions.dat"), "{\"https://a\":{\"location\":\"block\"}}").unwrap();
        let mut p = SitePermissions::new(d.path(), Arc::new(Crypto::ephemeral()));
        assert_eq!(p.state("https://a", "location"), "block");
        assert!(!p.has_any_protection_off());
    }

    #[test]
    fn site_and_origin() {
        assert_eq!(site_of("https://foo.github.io/x").as_deref(), Some("foo.github.io"));
        assert_eq!(site_of("www.bbc.co.uk").as_deref(), Some("bbc.co.uk"));
        assert_eq!(site_of("localhost").as_deref(), Some("localhost"));
        assert_eq!(origin_of("https://a.example:8443/p?q").as_deref(), Some("https://a.example:8443"));
        assert_eq!(origin_of("nope"), None);
    }
}
