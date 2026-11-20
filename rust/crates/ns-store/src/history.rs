//! Browsing history (port of `features/history.js` + the `history-search`
//! ranking in `ipc/history.js`).
//!
//! Newest-first list, loaded once, mutated in memory, persisted with a
//! write-behind: a change schedules one coalesced write `WRITE_DELAY_MS` later
//! and writes are at least `MIN_WRITE_GAP_MS` apart. There is no timer thread:
//! the owner calls [`History::tick`] periodically and [`History::flush`] on
//! quit (Drop flushes too). Deletions flush immediately.
//!
//! Files: `<dataDir>/browsing-history.json` for profile 1,
//! `<dataDir>/browsing-history-p<id>.json` for the others.

use crate::crypto::Crypto;
use crate::util::{iso_from_ms, now_iso, now_ms, parse_iso_ms, write_atomic};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const DEFAULT_MAX_ENTRIES: usize = 50000;
pub const DEFAULT_MAX_DAYS: i64 = 90;
pub const WRITE_DELAY_MS: i64 = 500;
pub const MIN_WRITE_GAP_MS: i64 = 5000;
pub const TITLE_LEARN_MS: i64 = 60000;
const DAY_MS: i64 = 86_400_000;

fn de_string_or_empty<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::String(s) => s,
        Value::Null => String::new(),
        other => other.to_string(),
    })
}

fn de_opt_string<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::String(s) => Some(s),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    })
}

/// `profileName` is written as `null` alongside a profile and absent otherwise.
fn de_profile_name<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Ok(Some(de_opt_string(d)?))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryEntry {
    #[serde(default, deserialize_with = "de_string_or_empty")]
    pub url: String,
    #[serde(default, deserialize_with = "de_string_or_empty")]
    pub title: String,
    #[serde(default, deserialize_with = "de_string_or_empty")]
    pub timestamp: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_string")]
    pub profile: Option<String>,
    #[serde(rename = "profileName", default, skip_serializing_if = "Option::is_none", deserialize_with = "de_profile_name")]
    pub profile_name: Option<Option<String>>,
    /// Pre-rename name for `profile`; migrated on load, never written.
    #[serde(default, skip_serializing, deserialize_with = "de_opt_string")]
    persona: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl HistoryEntry {
    pub fn new(url: &str, title: &str, timestamp: &str, profile: Option<&str>, profile_name: Option<&str>) -> Self {
        HistoryEntry {
            url: url.into(),
            title: title.into(),
            timestamp: timestamp.into(),
            profile: profile.map(str::to_string),
            profile_name: profile.map(|_| profile_name.map(str::to_string)),
            persona: None,
            extra: Map::new(),
        }
    }

    fn profile_key(&self) -> Option<&str> {
        self.profile.as_deref().filter(|s| !s.is_empty())
    }
}

/// An imported visit (from another browser).
#[derive(Debug, Clone, Default)]
pub struct ImportVisit {
    pub url: String,
    pub title: String,
    /// ms since epoch; 0 = now.
    pub last_visit: i64,
}

/// The file name for a profile's history store.
pub fn file_name_for_profile(profile_id: &str) -> String {
    if profile_id.is_empty() || profile_id == "1" {
        "browsing-history.json".into()
    } else {
        format!("browsing-history-p{profile_id}.json")
    }
}

pub struct History {
    file: PathBuf,
    crypto: Arc<Crypto>,
    cache: Option<Vec<HistoryEntry>>,
    max_entries: usize,
    max_days: i64,
    write_due: Option<i64>,
    last_write_at: i64,
}

impl History {
    /// `user_data` is the data dir root; `profile_id` picks the file.
    pub fn new(user_data: &Path, profile_id: &str, crypto: Arc<Crypto>) -> Self {
        Self::with_file(user_data.join(file_name_for_profile(profile_id)), crypto)
    }

    pub fn with_file(file: PathBuf, crypto: Arc<Crypto>) -> Self {
        History {
            file,
            crypto,
            cache: None,
            max_entries: DEFAULT_MAX_ENTRIES,
            max_days: DEFAULT_MAX_DAYS,
            write_due: None,
            last_write_at: 0,
        }
    }

    pub fn path(&self) -> &Path {
        &self.file
    }

    /// Apply retention settings (0 days = only the entry cap applies).
    pub fn set_retention(&mut self, max_entries: Option<f64>, max_days: Option<f64>) {
        if let Some(n) = max_entries.filter(|n| n.is_finite() && *n > 0.0) {
            self.max_entries = (n.floor() as usize).min(500_000);
        }
        if let Some(d) = max_days.filter(|d| d.is_finite() && *d >= 0.0) {
            self.max_days = d.floor() as i64;
        }
    }

    fn load(&mut self) -> &mut Vec<HistoryEntry> {
        if self.cache.is_none() {
            if !self.file.exists() {
                if let Err(e) = write_atomic(&self.file, self.crypto.encrypt("[]").as_bytes()) {
                    log::debug!(target: "history", "could not create history file: {e}");
                }
            }
            let entries = std::fs::read_to_string(&self.file)
                .ok()
                .and_then(|raw| self.crypto.read_text(&raw).ok())
                .and_then(|t| serde_json::from_str::<Value>(&t).ok())
                .map(|v| match v {
                    Value::Array(a) => a.into_iter().filter_map(|e| serde_json::from_value::<HistoryEntry>(e).ok()).collect(),
                    _ => Vec::new(),
                })
                .unwrap_or_default()
                .into_iter()
                .map(|mut e: HistoryEntry| {
                    if e.persona.is_some() && e.profile.is_none() {
                        e.profile = e.persona.take();
                    }
                    e.persona = None;
                    e
                })
                .collect();
            self.cache = Some(entries);
        }
        self.cache.as_mut().unwrap()
    }

    fn schedule_write(&mut self) {
        if self.write_due.is_none() {
            let since = now_ms() - self.last_write_at;
            let delay = WRITE_DELAY_MS.max(MIN_WRITE_GAP_MS - since);
            self.write_due = Some(now_ms() + delay);
        }
    }

    pub fn is_dirty(&self) -> bool {
        self.write_due.is_some()
    }

    /// Write if the scheduled write-behind is due. Returns true if it wrote.
    pub fn tick(&mut self) -> bool {
        match self.write_due {
            Some(t) if now_ms() >= t => {
                self.write_now();
                true
            }
            _ => false,
        }
    }

    /// Write any pending change now (quit path).
    pub fn flush(&mut self) {
        if self.write_due.is_some() {
            self.write_now();
        }
    }

    fn write_now(&mut self) -> bool {
        self.write_due = None;
        let Some(cache) = &self.cache else { return true };
        self.last_write_at = now_ms();
        let text = serde_json::to_string(cache).unwrap_or_else(|_| "[]".into());
        match write_atomic(&self.file, self.crypto.encrypt(&text).as_bytes()) {
            Ok(()) => true,
            Err(e) => {
                log::warn!(target: "history", "history write failed: {e}");
                false
            }
        }
    }

    fn prune(entries: &mut Vec<HistoryEntry>, max_days: i64, max_entries: usize) {
        if max_days > 0 {
            let cutoff = now_ms() - max_days * DAY_MS;
            let mut i = entries.len();
            while i > 0 {
                i -= 1;
                if let Some(t) = parse_iso_ms(&entries[i].timestamp) {
                    if t >= cutoff {
                        entries.truncate(i + 1);
                        break;
                    }
                }
                if i == 0 {
                    entries.clear();
                }
            }
        }
        if entries.len() > max_entries {
            entries.truncate(max_entries);
        }
    }

    /// Every entry, newest first (brought inside the retention window).
    pub fn load_history(&mut self) -> Vec<HistoryEntry> {
        let (d, m) = (self.max_days, self.max_entries);
        let h = self.load();
        let before = h.len();
        Self::prune(h, d, m);
        let changed = h.len() != before;
        let out = h.clone();
        if changed {
            self.schedule_write();
        }
        out
    }

    /// Record a visit (deduped by url + profile; moved to the front).
    pub fn add(&mut self, url: &str, title: &str, profile: Option<&str>, profile_name: Option<&str>) {
        if is_search_result_url(url) {
            return;
        }
        let p = profile.filter(|s| !s.is_empty());
        let (d, m) = (self.max_days, self.max_entries);
        let h = self.load();
        let prev = h.iter().position(|e| e.url == url && e.profile_key() == p).map(|i| h.remove(i));
        let clean = if is_placeholder_title(title, url) { String::new() } else { title.trim().to_string() };
        let kept = match &prev {
            Some(pe) if clean.is_empty() && !pe.title.is_empty() => pe.title.clone(),
            _ => clean,
        };
        h.insert(0, HistoryEntry::new(url, &kept, &now_iso(), p, profile_name));
        Self::prune(h, d, m);
        self.schedule_write();
    }

    /// Bulk-add imported visits; deduped by url+profile. Returns the count added.
    pub fn import_entries(&mut self, entries: &[ImportVisit], profile: Option<&str>) -> usize {
        let p = profile.filter(|s| !s.is_empty());
        let (d, m) = (self.max_days, self.max_entries);
        let h = self.load();
        let mut seen: std::collections::HashSet<String> =
            h.iter().map(|e| format!("{}|{}", e.url, e.profile.as_deref().unwrap_or(""))).collect();
        let mut added = 0;
        for e in entries {
            if e.url.is_empty() || is_search_result_url(&e.url) {
                continue;
            }
            let key = format!("{}|{}", e.url, p.unwrap_or(""));
            if !seen.insert(key) {
                continue;
            }
            let title = if is_placeholder_title(&e.title, &e.url) { String::new() } else { e.title.trim().to_string() };
            let ts = if e.last_visit != 0 { iso_from_ms(e.last_visit) } else { now_iso() };
            let mut entry = HistoryEntry::new(&e.url, &title, &ts, p, None);
            if p.is_some() {
                entry.profile_name = Some(None);
            }
            h.push(entry);
            added += 1;
        }
        h.sort_by(|a, b| b.timestamp.cmp(&a.timestamp));
        Self::prune(h, d, m);
        self.schedule_write();
        added
    }

    /// Learn a page's real title while the visit is young. Returns whether it changed.
    pub fn update_title(&mut self, url: &str, title: &str, profile: Option<&str>) -> bool {
        if url.is_empty() || is_placeholder_title(title, url) {
            return false;
        }
        let p = profile.filter(|s| !s.is_empty());
        let t = title.trim().to_string();
        let h = self.load();
        let Some(entry) = h.iter_mut().find(|e| e.url == url && e.profile_key() == p) else { return false };
        if entry.title == t {
            return false;
        }
        if !entry.title.is_empty() {
            // NaN age (unparseable timestamp) never exceeds the window in JS.
            if let Some(ts) = parse_iso_ms(&entry.timestamp) {
                if now_ms() - ts > TITLE_LEARN_MS {
                    return false;
                }
            }
        }
        entry.title = t;
        self.schedule_write();
        true
    }

    /// Remove one visit (with `timestamp`) or every visit to `url`. Flushes now.
    pub fn remove(&mut self, url: &str, timestamp: Option<&str>) -> bool {
        let h = self.load();
        h.retain(|e| !(e.url == url && timestamp.is_none_or(|t| e.timestamp == t)));
        self.write_now()
    }

    /// Forget everything. Flushes now.
    pub fn clear(&mut self) -> bool {
        self.cache = Some(Vec::new());
        self.write_now()
    }

    /// Remove entries at or newer than `since_ms` (0 clears all). Flushes now.
    pub fn clear_since(&mut self, since_ms: i64) -> bool {
        if since_ms == 0 {
            return self.clear();
        }
        let h = self.load();
        h.retain(|e| match parse_iso_ms(&e.timestamp) {
            None => true,
            Some(t) => t < since_ms,
        });
        self.write_now()
    }

    /// Ranked search (`history-search`). Placeholder titles are blanked on output.
    pub fn search(&mut self, query: &str, limit: usize) -> Vec<HistoryEntry> {
        let items = self.load_history();
        let q = query.trim().to_lowercase();
        if q.is_empty() {
            return Vec::new();
        }
        let now = now_ms();
        let mut scored: Vec<(i64, HistoryEntry)> = items
            .into_iter()
            .filter(|e| !is_search_result_url(&e.url))
            .filter(|e| e.title.to_lowercase().contains(&q) || e.url.to_lowercase().contains(&q))
            .map(|e| (relevance_score(&e, &q, now), e))
            .collect();
        scored.sort_by_key(|s| std::cmp::Reverse(s.0));
        scored
            .into_iter()
            .take(limit)
            .map(|(_, mut e)| {
                if is_placeholder_title(&e.title, &e.url) {
                    e.title.clear();
                }
                e
            })
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn entries_mut(&mut self) -> &mut Vec<HistoryEntry> {
        self.load()
    }
}

impl Drop for History {
    fn drop(&mut self) {
        self.flush();
    }
}

/// JS `url.pathname + url.search` (search is empty for an empty query).
fn path_and_search(u: &url::Url) -> String {
    let mut s = u.path().to_string();
    if let Some(q) = u.query().filter(|q| !q.is_empty()) {
        s.push('?');
        s.push_str(q);
    }
    s
}

/// The rank `ipc/history.js` gives an entry for query `q` (already lowercased).
pub fn relevance_score(entry: &HistoryEntry, q: &str, now: i64) -> i64 {
    let t = entry.title.to_lowercase();
    let u = entry.url.to_lowercase();
    let (host, pq) = match url::Url::parse(&entry.url) {
        Ok(p) => {
            let h = p.host_str().unwrap_or("").to_lowercase();
            let h = h.strip_prefix("www.").map(str::to_string).unwrap_or(h);
            (h, path_and_search(&p).to_lowercase())
        }
        Err(_) => (u.clone(), String::new()),
    };
    let mut bare = q.to_string();
    for pre in ["https://", "http://"] {
        if let Some(r) = bare.strip_prefix(pre) {
            bare = r.to_string();
            break;
        }
    }
    if let Some(r) = bare.strip_prefix("www.") {
        bare = r.to_string();
    }
    if let Some(r) = bare.strip_suffix('/') {
        bare = r.to_string();
    }
    let mut score: i64 = 0;
    if host == bare {
        score += 600;
    } else if host.starts_with(&bare) {
        score += 450;
    } else if host.contains(&bare) {
        score += 250;
    }
    if t.starts_with(q) {
        score += 120;
    } else if t.contains(q) {
        score += 60;
    }
    if score == 0 && pq.contains(q) {
        score += 30;
    }
    let depth = pq.split('/').filter(|s| !s.is_empty()).count() as i64;
    score -= depth.min(6) * 25;
    if pq.is_empty() || pq == "/" {
        score += 90;
    }
    if pq.contains('?') {
        score -= 30;
    }
    if entry.title.is_empty() {
        score -= 15;
    }
    if let Some(ts) = parse_iso_ms(&entry.timestamp) {
        let days = (now - ts) as f64 / DAY_MS as f64;
        if days < 1.0 {
            score += 12;
        } else if days < 7.0 {
            score += 6;
        }
    }
    score
}

/// Is `title` Chromium's URL-shaped stand-in rather than the page's own?
pub fn is_placeholder_title(title: &str, url: &str) -> bool {
    let t = title.trim();
    let t = t.strip_suffix('/').unwrap_or(t);
    if t.is_empty() {
        return true;
    }
    if t == url.trim() {
        return true;
    }
    if let Ok(u) = url::Url::parse(url) {
        let host = u.host_str().unwrap_or("").to_string();
        let bare_full = format!("{host}{}", path_and_search(&u));
        let bare = bare_full.strip_suffix('/').unwrap_or(&bare_full).to_string();
        let strip_www = |s: &str| s.strip_prefix("www.").unwrap_or(s).to_string();
        for c in [bare.clone(), strip_www(&bare), host.clone(), strip_www(&host)] {
            if t == c {
                return true;
            }
        }
    }
    false
}

/// A search engine results page (never recorded in history).
pub fn is_search_result_url(raw: &str) -> bool {
    if raw.is_empty() {
        return false;
    }
    let Ok(u) = url::Url::parse(raw) else { return false };
    let host = u.host_str().unwrap_or("").to_lowercase();
    let p = u.path().to_lowercase();
    let has_q = u.query_pairs().any(|(k, _)| k == "q");
    if host.contains("google.") && (p.starts_with("/search") || p.starts_with("/url") || has_q) {
        return true;
    }
    if host.contains("bing.com") && (p.starts_with("/search") || has_q) {
        return true;
    }
    if host.contains("duckduckgo.com") && has_q {
        return true;
    }
    p.contains("/search") && has_q
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hist() -> (tempfile::TempDir, History) {
        let d = tempfile::tempdir().unwrap();
        let h = History::new(d.path(), "1", Arc::new(Crypto::ephemeral()));
        (d, h)
    }

    #[test]
    fn file_names_per_profile() {
        assert_eq!(file_name_for_profile("1"), "browsing-history.json");
        assert_eq!(file_name_for_profile("4"), "browsing-history-p4.json");
    }

    #[test]
    fn newest_first_and_dedup_by_url_and_profile() {
        let (_d, mut h) = hist();
        h.add("https://a.example/", "A", None, None);
        h.add("https://b.example/", "B", None, None);
        h.add("https://a.example/", "A", None, None);
        h.add("https://a.example/", "A work", Some("2"), Some("Work"));
        let all = h.load_history();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].profile.as_deref(), Some("2"));
        assert_eq!(all[1].url, "https://a.example/");
        assert_eq!(all[2].url, "https://b.example/");
        let v = serde_json::to_value(&all[0]).unwrap();
        assert_eq!(v["profileName"], "Work");
        let v = serde_json::to_value(&all[1]).unwrap();
        assert!(v.get("profile").is_none() && v.get("profileName").is_none());
    }

    #[test]
    fn placeholder_titles_are_not_stored_and_real_ones_survive_revisits() {
        let (_d, mut h) = hist();
        h.add("https://www.youtube.com/shorts/x", "youtube.com/shorts/x", None, None);
        assert_eq!(h.load_history()[0].title, "");
        assert!(h.update_title("https://www.youtube.com/shorts/x", "Cats", None));
        h.add("https://www.youtube.com/shorts/x", "www.youtube.com/shorts/x", None, None);
        assert_eq!(h.load_history()[0].title, "Cats");
    }

    #[test]
    fn title_learning_window() {
        let (_d, mut h) = hist();
        h.add("https://a.example/", "First", None, None);
        assert!(h.update_title("https://a.example/", "Second", None), "young visit learns");
        h.entries_mut()[0].timestamp = iso_from_ms(now_ms() - TITLE_LEARN_MS - 1000);
        assert!(!h.update_title("https://a.example/", "(3) Ticking", None), "old visit keeps its title");
        // An untitled old entry still learns.
        h.entries_mut()[0].title.clear();
        assert!(h.update_title("https://a.example/", "Real", None));
        assert!(!h.update_title("https://a.example/", "a.example", None), "placeholder never overwrites");
    }

    #[test]
    fn search_urls_are_filtered() {
        assert!(is_search_result_url("https://www.google.com/search?q=x"));
        assert!(is_search_result_url("https://www.bing.com/search?q=x"));
        assert!(is_search_result_url("https://duckduckgo.com/?q=x"));
        assert!(is_search_result_url("https://example.com/search?q=x"));
        assert!(!is_search_result_url("https://example.com/search"));
        assert!(!is_search_result_url("https://example.com/?q=x"));
        let (_d, mut h) = hist();
        h.add("https://www.google.com/search?q=x", "x", None, None);
        assert!(h.load_history().is_empty());
    }

    #[test]
    fn placeholder_title_rules() {
        assert!(is_placeholder_title("", "https://a.example"));
        assert!(is_placeholder_title("https://a.example", "https://a.example"));
        assert!(is_placeholder_title("a.example", "https://www.a.example/"));
        assert!(is_placeholder_title("www.a.example/p?q=1", "https://www.a.example/p?q=1"));
        assert!(!is_placeholder_title("Example", "https://a.example"));
    }

    #[test]
    fn prune_by_days_and_cap() {
        let (_d, mut h) = hist();
        h.set_retention(Some(2.0), Some(1.0));
        h.add("https://a/", "A", None, None);
        h.add("https://b/", "B", None, None);
        h.add("https://c/", "C", None, None);
        assert_eq!(h.load_history().len(), 2, "entry cap");
        h.entries_mut()[1].timestamp = iso_from_ms(now_ms() - 2 * DAY_MS);
        let all = h.load_history();
        assert_eq!(all.len(), 1, "age cut");
        assert_eq!(all[0].url, "https://c/");
        h.set_retention(Some(1e9), None);
        assert_eq!(h.max_entries, 500_000);
    }

    #[test]
    fn remove_clear_and_clear_since() {
        let (d, mut h) = hist();
        h.add("https://a/", "A", None, None);
        h.add("https://b/", "B", None, None);
        let ts = h.load_history()[0].timestamp.clone();
        assert!(h.remove("https://b/", Some("not-it")));
        assert_eq!(h.load_history().len(), 2);
        assert!(h.remove("https://b/", Some(&ts)));
        assert_eq!(h.load_history().len(), 1);
        h.entries_mut()[0].timestamp = iso_from_ms(now_ms() - 10 * DAY_MS);
        h.add("https://c/", "C", None, None);
        assert!(h.clear_since(now_ms() - 60_000));
        assert_eq!(h.load_history().len(), 1);
        assert!(h.clear());
        drop(h);
        let mut h2 = History::new(d.path(), "1", Arc::new(Crypto::ephemeral()));
        // Different key: the file is unreadable, so it reads as empty.
        assert!(h2.load_history().is_empty());
    }

    #[test]
    fn write_behind_flushes_and_reloads() {
        let d = tempfile::tempdir().unwrap();
        let c = Arc::new(Crypto::ephemeral());
        let mut h = History::new(d.path(), "3", c.clone());
        h.add("https://a/", "A", Some("3"), None);
        assert!(h.is_dirty());
        assert!(!h.tick(), "write-behind not due yet");
        h.flush();
        assert!(!h.is_dirty());
        let raw = std::fs::read_to_string(d.path().join("browsing-history-p3.json")).unwrap();
        assert!(crate::crypto::is_encrypted(&raw));
        let mut h2 = History::new(d.path(), "3", c);
        assert_eq!(h2.load_history()[0].title, "A");
    }

    #[test]
    fn legacy_persona_and_plaintext() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            d.path().join("browsing-history.json"),
            format!("[{{\"url\":\"https://a/\",\"title\":\"A\",\"timestamp\":\"{}\",\"persona\":\"7\"}}]", now_iso()),
        )
        .unwrap();
        let mut h = History::new(d.path(), "1", Arc::new(Crypto::ephemeral()));
        let all = h.load_history();
        assert_eq!(all[0].profile.as_deref(), Some("7"));
        assert!(serde_json::to_value(&all[0]).unwrap().get("persona").is_none());
    }

    #[test]
    fn import_dedups_and_sorts() {
        let (_d, mut h) = hist();
        h.add("https://a/", "A", None, None);
        let n = h.import_entries(
            &[
                ImportVisit { url: "https://a/".into(), title: "dup".into(), last_visit: 1000 },
                ImportVisit { url: "https://old/".into(), title: "Old".into(), last_visit: now_ms() - DAY_MS },
                ImportVisit { url: "https://www.google.com/search?q=1".into(), title: "s".into(), last_visit: 0 },
            ],
            None,
        );
        assert_eq!(n, 1);
        let all = h.load_history();
        assert_eq!(all[0].url, "https://a/");
        assert_eq!(all[1].url, "https://old/");
    }

    #[test]
    fn search_ranks_host_matches_first() {
        let (_d, mut h) = hist();
        h.add("https://example.com/youtube/deep/link", "Some page", None, None);
        h.add("https://www.youtube.com/", "YouTube", None, None);
        h.add("https://m.youtube.com/watch?v=1", "", None, None);
        let r = h.search("youtube", 10);
        assert_eq!(r.len(), 3);
        assert_eq!(r[0].url, "https://www.youtube.com/");
        assert!(h.search("   ", 10).is_empty());
        assert_eq!(h.search("youtube", 1).len(), 1);
    }
}
