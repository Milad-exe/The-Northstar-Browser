//! Saved passwords (port of `features/password-store.js`).
//!
//! `<dataDir>/passwords.dat`, encrypted: `{records:[{id,origin,username,
//! password,updatedAt}], never:[origin…]}`. Loaded lazily; every mutation
//! saves immediately and notifies listeners.

use crate::crypto::Crypto;
use crate::util::{now_ms, write_atomic};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PasswordRecord {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub origin: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(rename = "updatedAt", default)]
    pub updated_at: i64,
}

/// A record without its password (the settings list).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PasswordSummary {
    pub id: String,
    pub origin: String,
    pub username: String,
    pub updated_at: i64,
}

/// What autofill receives for an origin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Credential {
    pub id: String,
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SaveStatus {
    Exists,
    Update,
    New,
    Never,
}

impl SaveStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            SaveStatus::Exists => "exists",
            SaveStatus::Update => "update",
            SaveStatus::New => "new",
            SaveStatus::Never => "never",
        }
    }
}

type Listener = Box<dyn Fn() + Send + Sync>;

pub struct PasswordStore {
    file: PathBuf,
    crypto: Arc<Crypto>,
    records: Vec<PasswordRecord>,
    never: Vec<String>,
    loaded: bool,
    listeners: Vec<Listener>,
}

impl PasswordStore {
    pub fn new(user_data: &Path, crypto: Arc<Crypto>) -> Self {
        PasswordStore {
            file: user_data.join("passwords.dat"),
            crypto,
            records: Vec::new(),
            never: Vec::new(),
            loaded: false,
            listeners: Vec::new(),
        }
    }

    pub fn on_changed(&mut self, f: impl Fn() + Send + Sync + 'static) {
        self.listeners.push(Box::new(f));
    }

    fn emit(&self) {
        for f in &self.listeners {
            f();
        }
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
        let Some(obj) = parsed else {
            self.records.clear();
            self.never.clear();
            return;
        };
        self.records = obj
            .get("records")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|r| serde_json::from_value(r.clone()).ok()).collect())
            .unwrap_or_default();
        self.never = obj
            .get("never")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
    }

    fn save(&self) {
        let json = serde_json::json!({ "records": self.records, "never": self.never }).to_string();
        if let Err(e) = write_atomic(&self.file, self.crypto.encrypt(&json).as_bytes()) {
            log::error!(target: "password-store", "saved passwords could not be written: {e}");
        }
    }

    pub fn get_for_origin(&mut self, origin: &str) -> Vec<Credential> {
        self.load();
        self.records
            .iter()
            .filter(|r| r.origin == origin)
            .map(|r| Credential { id: r.id.clone(), username: r.username.clone(), password: r.password.clone() })
            .collect()
    }

    pub fn status(&mut self, origin: &str, username: &str, password: &str) -> SaveStatus {
        self.load();
        if self.never.iter().any(|o| o == origin) {
            return SaveStatus::Never;
        }
        match self.records.iter().find(|r| r.origin == origin && r.username == username) {
            None => SaveStatus::New,
            Some(r) if r.password == password => SaveStatus::Exists,
            Some(_) => SaveStatus::Update,
        }
    }

    pub fn upsert(&mut self, origin: &str, username: &str, password: &str) {
        self.load();
        match self.records.iter_mut().find(|r| r.origin == origin && r.username == username) {
            Some(r) => {
                r.password = password.into();
                r.updated_at = now_ms();
            }
            None => self.records.push(PasswordRecord {
                id: uuid::Uuid::new_v4().to_string(),
                origin: origin.into(),
                username: username.into(),
                password: password.into(),
                updated_at: now_ms(),
            }),
        }
        self.save();
        self.emit();
    }

    pub fn add_never(&mut self, origin: &str) {
        self.load();
        if !self.never.iter().any(|o| o == origin) {
            self.never.push(origin.into());
            self.save();
            self.emit();
        }
    }

    pub fn never_list(&mut self) -> Vec<String> {
        self.load();
        self.never.clone()
    }

    /// Records sorted by origin (stable), without passwords.
    pub fn list(&mut self) -> Vec<PasswordSummary> {
        self.load();
        let mut v: Vec<&PasswordRecord> = self.records.iter().collect();
        v.sort_by(|a, b| a.origin.cmp(&b.origin));
        v.into_iter()
            .map(|r| PasswordSummary { id: r.id.clone(), origin: r.origin.clone(), username: r.username.clone(), updated_at: r.updated_at })
            .collect()
    }

    /// Every record including passwords (export).
    pub fn all_records(&mut self) -> Vec<PasswordRecord> {
        self.load();
        self.records.clone()
    }

    pub fn get_password(&mut self, id: &str) -> Option<String> {
        self.load();
        self.records.iter().find(|r| r.id == id).map(|r| r.password.clone()).filter(|p| !p.is_empty())
    }

    pub fn delete(&mut self, id: &str) -> bool {
        self.load();
        match self.records.iter().position(|r| r.id == id) {
            Some(i) => {
                self.records.remove(i);
                self.save();
                self.emit();
                true
            }
            None => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn save_flow_statuses_and_persistence() {
        let d = tempfile::tempdir().unwrap();
        let c = Arc::new(Crypto::ephemeral());
        let mut s = PasswordStore::new(d.path(), c.clone());
        let hits = Arc::new(AtomicUsize::new(0));
        let h = hits.clone();
        s.on_changed(move || {
            h.fetch_add(1, Ordering::SeqCst);
        });
        assert_eq!(s.status("https://a", "al", "pw"), SaveStatus::New);
        s.upsert("https://a", "al", "pw");
        assert_eq!(s.status("https://a", "al", "pw"), SaveStatus::Exists);
        assert_eq!(s.status("https://a", "al", "pw2"), SaveStatus::Update);
        s.upsert("https://a", "al", "pw2");
        assert_eq!(s.get_for_origin("https://a").len(), 1);
        s.add_never("https://b");
        s.add_never("https://b");
        assert_eq!(s.status("https://b", "x", "y"), SaveStatus::Never);
        assert_eq!(hits.load(Ordering::SeqCst), 3);
        let raw = std::fs::read_to_string(d.path().join("passwords.dat")).unwrap();
        assert!(crate::crypto::is_encrypted(&raw));
        assert!(!raw.contains("pw2"));
        let mut s2 = PasswordStore::new(d.path(), c);
        let id = s2.list()[0].id.clone();
        assert_eq!(s2.get_password(&id).as_deref(), Some("pw2"));
        assert_eq!(s2.never_list(), vec!["https://b"]);
        assert!(s2.delete(&id));
        assert!(!s2.delete(&id));
        assert!(s2.list().is_empty());
    }

    #[test]
    fn list_sorts_by_origin() {
        let d = tempfile::tempdir().unwrap();
        let mut s = PasswordStore::new(d.path(), Arc::new(Crypto::ephemeral()));
        s.upsert("https://z", "1", "p");
        s.upsert("https://a", "2", "p");
        s.upsert("https://m", "3", "p");
        let o: Vec<_> = s.list().into_iter().map(|r| r.origin).collect();
        assert_eq!(o, vec!["https://a", "https://m", "https://z"]);
    }

    #[test]
    fn unreadable_file_reads_empty() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("passwords.dat"), "garbage").unwrap();
        let mut s = PasswordStore::new(d.path(), Arc::new(Crypto::ephemeral()));
        assert!(s.list().is_empty());
    }
}
