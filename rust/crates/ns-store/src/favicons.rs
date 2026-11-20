//! Persistent host → favicon data-URL cache (port of `features/favicon-store.js`,
//! storage half only — fetching lives with the network layer).
//!
//! Keyed by registrable domain (eTLD+1) so `www.`/`m.` share one icon; IPs and
//! names without a registrable domain key by host. Bounded at `MAX_HOSTS` with
//! rough LRU by insertion order. File: `<dataDir>/northstar/favicons.json`
//! (plaintext object), written on `flush()`/`tick()` after a 3 s debounce.

use crate::util::{now_ms, write_atomic};
use indexmap::IndexMap;
use std::path::{Path, PathBuf};

pub const MAX_HOSTS: usize = 1000;
pub const FETCH_CAP: usize = 256 * 1024;
pub const SAVE_DEBOUNCE_MS: i64 = 3000;

/// Strip a `:port` (leaving bracketed IPv6 alone apart from its port).
fn strip_port(host: &str) -> &str {
    if let Some(rest) = host.strip_prefix('[') {
        return rest.split(']').next().unwrap_or(rest);
    }
    match host.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') && p.chars().all(|c| c.is_ascii_digit()) => h,
        _ => host,
    }
}

/// eTLD+1 of a host (ICANN + private rules), or None for IPs / bare suffixes.
pub fn registrable_domain(host: &str) -> Option<String> {
    let h = strip_port(host).trim_end_matches('.').to_ascii_lowercase();
    if h.is_empty() || h.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    psl::domain_str(&h).map(str::to_string)
}

/// Cache key for a host: registrable domain, else the host itself.
pub fn key_for(host: &str) -> String {
    if host.is_empty() {
        return String::new();
    }
    registrable_domain(host).unwrap_or_else(|| strip_port(host).to_string())
}

/// What a `remember()` call should fetch when the host is not cached yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchRequest {
    pub key: String,
    pub icon_url: String,
}

pub struct FaviconStore {
    file: PathBuf,
    store: IndexMap<String, String>,
    loaded: bool,
    inflight: std::collections::HashSet<String>,
    remote_misses: std::collections::HashSet<String>,
    dirty_since: Option<i64>,
}

impl FaviconStore {
    /// `dir` is the `northstar` folder.
    pub fn new(dir: &Path) -> Self {
        FaviconStore {
            file: dir.join("favicons.json"),
            store: IndexMap::new(),
            loaded: false,
            inflight: Default::default(),
            remote_misses: Default::default(),
            dirty_since: None,
        }
    }

    fn load(&mut self) {
        if self.loaded {
            return;
        }
        self.loaded = true;
        match std::fs::read_to_string(&self.file) {
            Ok(text) => match serde_json::from_str::<IndexMap<String, serde_json::Value>>(&text) {
                Ok(m) => {
                    for (k, v) in m {
                        if let serde_json::Value::String(s) = v {
                            self.store.insert(k, s);
                        }
                    }
                }
                Err(e) => log::debug!(target: "favicon-store", "load: {e}"),
            },
            Err(e) => log::debug!(target: "favicon-store", "load: {e}"),
        }
    }

    pub fn len(&mut self) -> usize {
        self.load();
        self.store.len()
    }

    pub fn is_empty(&mut self) -> bool {
        self.len() == 0
    }

    /// Cached favicon for a host, or "" — never fetches.
    pub fn get_for_host(&mut self, host: &str) -> String {
        self.load();
        let k = key_for(host);
        if k.is_empty() {
            return String::new();
        }
        self.store.get(&k).cloned().unwrap_or_default()
    }

    /// Store a fetched data URL under `key` (evicting the oldest past the cap).
    pub fn insert(&mut self, key: &str, data_url: &str) {
        self.load();
        self.inflight.remove(key);
        if key.is_empty() || data_url.is_empty() {
            return;
        }
        self.store.shift_remove(key);
        self.store.insert(key.to_string(), data_url.to_string());
        while self.store.len() > MAX_HOSTS {
            self.store.shift_remove_index(0);
        }
        if self.dirty_since.is_none() {
            self.dirty_since = Some(now_ms());
        }
    }

    /// A page was visited: touch its entry for LRU, or say what to fetch
    /// (`favicon_url` if http(s), else `<origin>/favicon.ico`). The caller
    /// fetches and hands the result to [`insert`](Self::insert) or
    /// [`fetch_failed`](Self::fetch_failed).
    pub fn remember(&mut self, page_url: &str, favicon_url: Option<&str>) -> Option<FetchRequest> {
        let u = url::Url::parse(page_url).ok()?;
        if u.scheme() != "http" && u.scheme() != "https" {
            return None;
        }
        let host = match u.port() {
            Some(p) => format!("{}:{p}", u.host_str()?),
            None => u.host_str()?.to_string(),
        };
        let icon_url = match favicon_url {
            Some(f) if {
                let l = f.to_ascii_lowercase();
                l.starts_with("http://") || l.starts_with("https://")
            } =>
            {
                f.to_string()
            }
            _ => format!("{}/favicon.ico", u.origin().ascii_serialization()),
        };
        let key = key_for(&host);
        if key.is_empty() {
            return None;
        }
        self.load();
        if let Some(v) = self.store.shift_remove(&key) {
            self.store.insert(key, v);
            return None;
        }
        if !self.inflight.insert(key.clone()) {
            return None;
        }
        Some(FetchRequest { key, icon_url })
    }

    /// Lookup for a not-visited domain (omnibox): cached icon, or the key to
    /// fetch from a favicon service. `Err(())` = known miss / already fetching.
    pub fn remote_lookup(&mut self, host: &str) -> Result<String, Option<String>> {
        self.load();
        let key = key_for(host);
        if key.is_empty() {
            return Err(None);
        }
        if let Some(v) = self.store.get(&key) {
            return Ok(v.clone());
        }
        if self.remote_misses.contains(&key) || self.inflight.contains(&key) {
            return Err(None);
        }
        self.inflight.insert(key.clone());
        Err(Some(key))
    }

    /// A fetch for `key` produced nothing; with `remote`, don't retry it this session.
    pub fn fetch_failed(&mut self, key: &str, remote: bool) {
        self.inflight.remove(key);
        if remote {
            self.remote_misses.insert(key.to_string());
        }
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty_since.is_some()
    }

    pub fn tick(&mut self) -> bool {
        match self.dirty_since {
            Some(t) if now_ms() - t >= SAVE_DEBOUNCE_MS => {
                self.flush();
                true
            }
            _ => false,
        }
    }

    pub fn flush(&mut self) {
        if self.dirty_since.take().is_none() {
            return;
        }
        let text = serde_json::to_string(&self.store).unwrap_or_else(|_| "{}".into());
        if let Err(e) = write_atomic(&self.file, text.as_bytes()) {
            log::warn!(target: "favicon-store", "favicon cache could not be written: {e}");
        }
    }
}

impl Drop for FaviconStore {
    fn drop(&mut self) {
        self.flush();
    }
}

/// Wrap fetched bytes as a data URL (`data:<mime>;base64,…`); empty or
/// oversize bodies and non-image types give "".
pub fn to_data_url(content_type: &str, body: &[u8]) -> String {
    use base64::Engine;
    if body.is_empty() || body.len() > FETCH_CAP || !content_type.contains("image") {
        return String::new();
    }
    let mime = content_type.split(';').next().unwrap_or("").trim();
    let mime = if mime.is_empty() { "image/x-icon" } else { mime };
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_by_registrable_domain() {
        assert_eq!(key_for("www.youtube.com"), "youtube.com");
        assert_eq!(key_for("m.youtube.com"), "youtube.com");
        assert_eq!(key_for("news.bbc.co.uk"), "bbc.co.uk");
        assert_eq!(key_for("127.0.0.1"), "127.0.0.1");
        assert_eq!(key_for("example.com:8080"), "example.com");
        assert_eq!(key_for(""), "");
    }

    #[test]
    fn remember_insert_get_and_persist() {
        let d = tempfile::tempdir().unwrap();
        let mut s = FaviconStore::new(d.path());
        let req = s.remember("https://www.example.com/page", None).unwrap();
        assert_eq!(req, FetchRequest { key: "example.com".into(), icon_url: "https://www.example.com/favicon.ico".into() });
        assert!(s.remember("https://example.com/", None).is_none(), "already in flight");
        s.insert(&req.key, "data:image/png;base64,AAAA");
        assert_eq!(s.get_for_host("m.example.com"), "data:image/png;base64,AAAA");
        assert!(s.remember("https://example.com/", Some("https://cdn/x.png")).is_none(), "cached → touch only");
        assert!(s.remember("file:///c:/x", None).is_none());
        let custom = s.remember("https://other.org", Some("https://cdn.other.org/i.png")).unwrap();
        assert_eq!(custom.icon_url, "https://cdn.other.org/i.png");
        s.fetch_failed(&custom.key, false);
        s.flush();
        let mut s2 = FaviconStore::new(d.path());
        assert_eq!(s2.get_for_host("example.com"), "data:image/png;base64,AAAA");
    }

    #[test]
    fn lru_cap_evicts_oldest_and_touch_refreshes() {
        let d = tempfile::tempdir().unwrap();
        let mut s = FaviconStore::new(d.path());
        for i in 0..MAX_HOSTS {
            s.insert(&format!("h{i}.com"), "data:x");
        }
        // Touch the oldest so it survives the next eviction.
        assert!(s.remember("https://h0.com/", None).is_none());
        s.insert("new.com", "data:y");
        assert_eq!(s.len(), MAX_HOSTS);
        assert_eq!(s.get_for_host("h0.com"), "data:x");
        assert_eq!(s.get_for_host("h1.com"), "", "oldest untouched entry evicted");
    }

    #[test]
    fn remote_lookup_misses_are_remembered() {
        let d = tempfile::tempdir().unwrap();
        let mut s = FaviconStore::new(d.path());
        assert_eq!(s.remote_lookup("a.com"), Err(Some("a.com".into())));
        assert_eq!(s.remote_lookup("a.com"), Err(None), "in flight");
        s.fetch_failed("a.com", true);
        assert_eq!(s.remote_lookup("a.com"), Err(None), "known miss");
        s.insert("b.com", "data:b");
        assert_eq!(s.remote_lookup("www.b.com"), Ok("data:b".into()));
    }

    #[test]
    fn data_url_wrapping() {
        assert_eq!(to_data_url("image/png; charset=x", b"ab"), "data:image/png;base64,YWI=");
        assert_eq!(to_data_url("text/html", b"ab"), "");
        assert_eq!(to_data_url("image/png", b""), "");
    }
}
