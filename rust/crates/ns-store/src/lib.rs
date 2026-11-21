//! Northstar's on-disk user data: settings, session, history, bookmarks,
//! favicons, passwords, site permissions, profiles, containers and the log.
//!
//! Layout under a data dir (mirrors the Electron build's userData so a profile
//! copy can be opened as-is):
//! ```text
//! <data>/northstar/{.key.enc|.key, settings.json, tabs-state.json,
//!                   profiles.json, containers.json, favicons.json}
//! <data>/browsing-history[-p<id>].json, bookmarks[-p<id>].json
//! <data>/passwords.dat, site-permissions.dat, logs/northstar.log
//! ```

#![recursion_limit = "256"]

pub mod bookmarks;
pub mod browser_import;
pub mod containers;
pub mod crypto;
pub mod electron_import;
pub mod favicons;
pub mod history;
pub mod logfile;
pub mod passwords;
pub mod profiles;
pub mod session;
pub mod settings;
pub mod site_permissions;
pub mod user_data;
pub mod util;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub use crypto::{Crypto, CryptoError, KeyProtection};

#[derive(Debug)]
pub enum StoreError {
    /// Refused: the directory belongs to the Electron build (import-only).
    ElectronProfile(PathBuf),
    Crypto(CryptoError),
    Io(std::io::Error),
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StoreError::ElectronProfile(p) => write!(f, "refusing to write into the Electron profile at {}", p.display()),
            StoreError::Crypto(e) => write!(f, "{e}"),
            StoreError::Io(e) => write!(f, "{e}"),
        }
    }
}
impl std::error::Error for StoreError {}
impl From<CryptoError> for StoreError {
    fn from(e: CryptoError) -> Self {
        StoreError::Crypto(e)
    }
}
impl From<std::io::Error> for StoreError {
    fn from(e: std::io::Error) -> Self {
        StoreError::Io(e)
    }
}

/// Everything persisted, owned in one place. Per-profile history and
/// bookmarks open lazily on first use.
pub struct Store {
    data_dir: PathBuf,
    crypto: Arc<Crypto>,
    pub settings: settings::Settings,
    pub session: session::SessionStore,
    pub containers: containers::Containers,
    pub profiles: profiles::Profiles,
    pub favicons: favicons::FaviconStore,
    pub passwords: passwords::PasswordStore,
    pub site_permissions: site_permissions::SitePermissions,
    histories: HashMap<String, history::History>,
    bookmarks: HashMap<String, bookmarks::Bookmarks>,
}

impl Store {
    /// Open (creating as needed) the store at `data_dir`, with the key wrapped
    /// by the OS secure store where available. Refuses the Electron profile.
    pub fn open(data_dir: &Path) -> Result<Store, StoreError> {
        if util::is_inside_electron_profile(data_dir) {
            return Err(StoreError::ElectronProfile(data_dir.to_path_buf()));
        }
        std::fs::create_dir_all(data_dir.join("northstar"))?;
        let crypto = Arc::new(Crypto::open(&data_dir.join("northstar"))?);
        Ok(Self::with_crypto(data_dir, crypto))
    }

    /// Open with an explicit crypto object (tests, or a key from elsewhere).
    /// Also refuses the Electron profile.
    pub fn with_crypto(data_dir: &Path, crypto: Arc<Crypto>) -> Store {
        assert!(!util::is_inside_electron_profile(data_dir), "refusing to write into the Electron profile");
        let ns = data_dir.join("northstar");
        let settings = settings::Settings::open(&ns, crypto.clone());
        let mut containers = containers::Containers::open(&ns);
        let profiles = profiles::Profiles::open(data_dir, &mut containers);
        Store {
            data_dir: data_dir.to_path_buf(),
            session: session::SessionStore::new(&ns, crypto.clone()),
            favicons: favicons::FaviconStore::new(&ns),
            passwords: passwords::PasswordStore::new(data_dir, crypto.clone()),
            site_permissions: site_permissions::SitePermissions::new(data_dir, crypto.clone()),
            settings,
            containers,
            profiles,
            crypto,
            histories: HashMap::new(),
            bookmarks: HashMap::new(),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn crypto(&self) -> &Arc<Crypto> {
        &self.crypto
    }

    pub fn log_dir(&self) -> PathBuf {
        self.data_dir.join("logs")
    }

    fn norm_profile(profile_id: &str) -> String {
        if profile_id.is_empty() {
            "1".into()
        } else {
            profile_id.to_string()
        }
    }

    /// The history store for a profile ('' = '1'), retention from settings.
    pub fn history_for(&mut self, profile_id: &str) -> &mut history::History {
        let pid = Self::norm_profile(profile_id);
        let days = self.settings.get("historyDays").as_f64();
        let max = self.settings.get("historyMaxEntries").as_f64();
        let (dir, crypto) = (self.data_dir.clone(), self.crypto.clone());
        let h = self.histories.entry(pid.clone()).or_insert_with(|| history::History::new(&dir, &pid, crypto));
        h.set_retention(max, days);
        h
    }

    pub fn bookmarks_for(&mut self, profile_id: &str) -> &mut bookmarks::Bookmarks {
        let pid = Self::norm_profile(profile_id);
        let (dir, crypto) = (self.data_dir.clone(), self.crypto.clone());
        self.bookmarks.entry(pid.clone()).or_insert_with(|| bookmarks::Bookmarks::new(&dir, &pid, crypto))
    }

    /// Run due debounced writes (call periodically from the event loop).
    pub fn tick(&mut self) {
        self.settings.tick();
        self.favicons.tick();
        for h in self.histories.values_mut() {
            h.tick();
        }
        self.session.flush_state_sync();
    }

    /// Write everything pending now (quit path).
    pub fn flush(&mut self) {
        self.settings.flush();
        self.favicons.flush();
        for h in self.histories.values_mut() {
            h.flush();
        }
        self.session.flush_state_sync();
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        self.flush();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn store_round_trip() {
        let d = tempfile::tempdir().unwrap();
        let crypto = Arc::new(Crypto::ephemeral());
        {
            let mut s = Store::with_crypto(d.path(), crypto.clone());
            s.settings.set("theme", json!("dusk"));
            s.settings.set("historyMaxEntries", json!(1));
            s.history_for("1").add("https://a/", "A", None, None);
            s.history_for("").add("https://b/", "B", None, None);
            s.history_for("2").add("https://c/", "C", Some("2"), None);
            s.bookmarks_for("2").add("https://bm/", "BM", None);
            s.passwords.upsert("https://a", "u", "p");
            s.site_permissions.set("https://a", "camera", "block");
            s.favicons.insert("a.com", "data:x");
            let w = session::WindowState { tabs: vec![session::TabState::default()], ..Default::default() };
            s.session.save_window_state(1, Some(w));
        }
        let mut s = Store::with_crypto(d.path(), crypto);
        assert_eq!(s.settings.get("theme"), "dusk");
        assert_eq!(s.history_for("1").load_history().len(), 1, "retention from settings");
        assert_eq!(s.history_for("1").load_history()[0].url, "https://b/");
        assert_eq!(s.history_for("2").load_history()[0].url, "https://c/");
        assert!(s.bookmarks_for("2").has("https://bm/", None));
        assert!(!s.bookmarks_for("1").has("https://bm/", None));
        assert_eq!(s.passwords.list().len(), 1);
        assert_eq!(s.site_permissions.state("https://a", "camera"), "block");
        assert_eq!(s.favicons.get_for_host("www.a.com"), "data:x");
        assert_eq!(s.session.load_all_window_states().len(), 1);
        assert_eq!(s.profiles.list()[0].id, "1");
        assert!(d.path().join("browsing-history-p2.json").exists());
        assert!(d.path().join("bookmarks-p2.json").exists());
    }

    #[test]
    fn open_creates_a_key_in_a_fresh_dir() {
        let d = tempfile::tempdir().unwrap();
        let s = Store::open(d.path()).unwrap();
        let ns = d.path().join("northstar");
        assert!(ns.join(".key.enc").exists() || ns.join(".key").exists());
        assert_ne!(s.crypto().protection(), KeyProtection::Memory);
    }

    #[test]
    fn open_refuses_the_electron_profile() {
        // Only the guard runs: it returns before anything touches the disk.
        for dir in util::electron_profile_dirs() {
            assert!(matches!(Store::open(&dir), Err(StoreError::ElectronProfile(_))));
            assert!(matches!(Store::open(&dir.join("northstar")), Err(StoreError::ElectronProfile(_))));
        }
    }
}
