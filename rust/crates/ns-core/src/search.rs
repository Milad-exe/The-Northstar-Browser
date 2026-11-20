//! Search engines: three built-ins plus user-defined engines, each optionally
//! carrying a KEYWORD (`w electron` searches the engine with keyword `w`).
//! Custom engine URLs use the `%s` placeholder. Persistence is the caller's:
//! read [`SearchEngines::custom`] after a change and store it under
//! `customEngines`.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::web::encode_uri_component;

/// One search engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Engine {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub keyword: String,
    #[serde(default)]
    pub url: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub built_in: bool,
    #[serde(default)]
    pub suggest: String,
}

fn built_in(id: &str, name: &str, keyword: &str, url: &str) -> Engine {
    Engine {
        id: id.into(),
        name: name.into(),
        keyword: keyword.into(),
        url: url.into(),
        built_in: true,
        suggest: String::new(),
    }
}

/// The seeded engines, in display order. The first is the fallback.
pub fn built_ins() -> Vec<Engine> {
    vec![
        built_in("google", "Google", "g", "https://www.google.com/search?q=%s"),
        built_in("duckduckgo", "DuckDuckGo", "d", "https://duckduckgo.com/?q=%s"),
        built_in("bing", "Bing", "b", "https://www.bing.com/search?q=%s"),
    ]
}

/// Input to [`SearchEngines::upsert`].
#[derive(Debug, Clone, Default)]
pub struct EngineInput {
    pub id: Option<String>,
    pub name: String,
    pub keyword: Option<String>,
    pub url: String,
    pub suggest: Option<String>,
}

/// The result of turning typed text into a search.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub url: String,
    pub engine: Engine,
    pub query: String,
    pub via_keyword: bool,
}

/// A usable engine has a name and a URL containing `%s`.
pub fn is_usable(name: &str, url: &str) -> bool {
    url.contains("%s") && !name.is_empty()
}

/// Fill every `%s` in the engine URL with the encoded query.
pub fn build_url(engine: &Engine, query: &str) -> String {
    engine.url.replace("%s", &encode_uri_component(query))
}

/// Built-ins plus the user's own engines.
#[derive(Debug, Clone)]
pub struct SearchEngines {
    builtins: Vec<Engine>,
    custom: Vec<Engine>,
}

impl Default for SearchEngines {
    fn default() -> Self {
        Self { builtins: built_ins(), custom: Vec::new() }
    }
}

static ID_SEQ: AtomicU64 = AtomicU64::new(0);

fn base36(mut n: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

impl SearchEngines {
    /// Built-ins only.
    pub fn new() -> Self {
        Self::default()
    }

    /// From the persisted `customEngines` value; unusable rows are dropped and
    /// anything that is not an array yields no custom engines.
    pub fn from_stored(stored: &serde_json::Value) -> Self {
        let custom = stored
            .as_array()
            .map(|rows| {
                rows.iter()
                    .filter_map(|r| serde_json::from_value::<Engine>(r.clone()).ok())
                    .filter(|e| is_usable(&e.name, &e.url))
                    .collect()
            })
            .unwrap_or_default();
        Self { builtins: built_ins(), custom }
    }

    /// The user's engines (what to persist).
    pub fn custom(&self) -> &[Engine] {
        &self.custom
    }

    /// Built-ins then custom engines.
    pub fn all(&self) -> Vec<Engine> {
        self.builtins.iter().chain(self.custom.iter()).cloned().collect()
    }

    fn iter(&self) -> impl Iterator<Item = &Engine> {
        self.builtins.iter().chain(self.custom.iter())
    }

    /// The engine with `id`, else the first built-in.
    pub fn by_id(&self, id: &str) -> Engine {
        self.iter().find(|e| e.id == id).unwrap_or(&self.builtins[0]).clone()
    }

    /// Add or update a custom engine. A built-in id is never taken over: the
    /// engine gets a fresh id instead.
    pub fn upsert(&mut self, input: EngineInput) -> Result<Engine, String> {
        if !is_usable(&input.name, &input.url) {
            return Err("A search engine needs a name and a URL containing %s".into());
        }
        let id = match input.id {
            Some(id) if !id.is_empty() && !self.builtins.iter().any(|b| b.id == id) => id,
            _ => self.fresh_id(),
        };
        let keyword: String = input
            .keyword
            .unwrap_or_default()
            .trim()
            .to_lowercase()
            .chars()
            .take(12)
            .filter(|c| !c.is_whitespace())
            .collect();
        let clean = Engine {
            id,
            name: input.name.chars().take(40).collect(),
            keyword,
            url: input.url,
            built_in: false,
            suggest: input.suggest.unwrap_or_default(),
        };
        match self.custom.iter().position(|e| e.id == clean.id) {
            Some(i) => self.custom[i] = clean.clone(),
            None => self.custom.push(clean.clone()),
        }
        Ok(clean)
    }

    fn fresh_id(&self) -> String {
        let ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut n = ms.max(ID_SEQ.fetch_add(1, Ordering::Relaxed));
        loop {
            let id = format!("e{}", base36(n));
            if !self.custom.iter().any(|e| e.id == id) {
                ID_SEQ.fetch_max(n + 1, Ordering::Relaxed);
                return id;
            }
            n += 1;
        }
    }

    /// Remove a custom engine. True when one was removed.
    pub fn remove(&mut self, id: &str) -> bool {
        let before = self.custom.len();
        self.custom.retain(|e| e.id != id);
        self.custom.len() != before
    }

    /// Turn typed text (already known not to be a URL) into a search.
    /// `<keyword> <rest>` routes to that engine, but only when there IS a rest.
    pub fn resolve(&self, input: &str, default_id: &str) -> Resolved {
        let text = input.trim();
        let fallback = self.by_id(default_id);
        if text.is_empty() {
            return Resolved { url: build_url(&fallback, ""), engine: fallback, query: String::new(), via_keyword: false };
        }
        if let Some(space) = text.find(' ').filter(|&s| s > 0) {
            let head = text[..space].to_lowercase();
            let rest = text[space + 1..].trim();
            if !rest.is_empty() {
                if let Some(m) = self.iter().find(|e| !e.keyword.is_empty() && e.keyword == head) {
                    return Resolved { url: build_url(m, rest), engine: m.clone(), query: rest.into(), via_keyword: true };
                }
            }
        }
        Resolved { url: build_url(&fallback, text), engine: fallback, query: text.into(), via_keyword: false }
    }

    /// The engine a keyword prefix would use (the omnibox's inline hint).
    pub fn keyword_match(&self, input: &str) -> Option<Engine> {
        let space = input.find(' ').filter(|&s| s > 0)?;
        let head = input[..space].to_lowercase();
        if input[space + 1..].trim().is_empty() {
            return None;
        }
        self.iter().find(|e| !e.keyword.is_empty() && e.keyword == head).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_query_goes_to_default() {
        let s = SearchEngines::new();
        let r = s.resolve("electron docs", "duckduckgo");
        assert_eq!(r.url, "https://duckduckgo.com/?q=electron%20docs");
        assert!(!r.via_keyword);
    }

    #[test]
    fn keyword_prefix_routes_for_one_search() {
        let s = SearchEngines::new();
        let r = s.resolve("b electron docs", "google");
        assert_eq!(r.engine.id, "bing");
        assert_eq!(r.query, "electron docs");
        assert!(r.via_keyword);
    }

    #[test]
    fn bare_keyword_is_a_search_for_that_word() {
        let s = SearchEngines::new();
        let r = s.resolve("b", "google");
        assert_eq!(r.engine.id, "google");
        assert_eq!(r.query, "b");
    }

    #[test]
    fn custom_engines_add_use_remove() {
        let mut s = SearchEngines::new();
        let saved = s
            .upsert(EngineInput {
                name: "Wiki".into(),
                keyword: Some("w".into()),
                url: "https://en.wikipedia.org/w/index.php?search=%s".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(s.all().iter().any(|e| e.id == saved.id));
        let r = s.resolve("w electron", "google");
        assert_eq!(r.engine.name, "Wiki");
        assert_eq!(r.url, "https://en.wikipedia.org/w/index.php?search=electron");
        assert!(s.remove(&saved.id));
        assert!(!s.all().iter().any(|e| e.id == saved.id));
    }

    #[test]
    fn engine_without_placeholder_rejected() {
        let mut s = SearchEngines::new();
        assert!(s
            .upsert(EngineInput { name: "Bad".into(), url: "https://example.com/search".into(), ..Default::default() })
            .is_err());
    }

    #[test]
    fn custom_engine_cannot_hijack_builtin_id() {
        let mut s = SearchEngines::new();
        let saved = s
            .upsert(EngineInput {
                id: Some("google".into()),
                name: "Not Google".into(),
                url: "https://evil.example/?q=%s".into(),
                ..Default::default()
            })
            .unwrap();
        assert_ne!(saved.id, "google");
        assert_eq!(s.by_id("google").name, "Google");
    }

    #[test]
    fn query_encoding_survives_url_breaking_chars() {
        let s = SearchEngines::new();
        assert_eq!(s.resolve("a&b=c #d", "google").url, "https://www.google.com/search?q=a%26b%3Dc%20%23d");
    }

    #[test]
    fn keyword_is_normalised_and_ids_unique() {
        let mut s = SearchEngines::new();
        let a = s
            .upsert(EngineInput { name: "A".into(), keyword: Some("  My Key  ".into()), url: "x%s".into(), ..Default::default() })
            .unwrap();
        let b = s.upsert(EngineInput { name: "B".into(), url: "y%s".into(), ..Default::default() }).unwrap();
        assert_eq!(a.keyword, "mykey");
        assert_ne!(a.id, b.id);
    }

    #[test]
    fn keyword_match_and_stored() {
        let s = SearchEngines::from_stored(&serde_json::json!([
            {"id": "w1", "name": "Wiki", "keyword": "w", "url": "https://w/?q=%s"},
            {"id": "bad", "name": "", "url": "https://x/?q=%s"},
            "junk"
        ]));
        assert_eq!(s.custom().len(), 1);
        assert_eq!(s.keyword_match("w electron").unwrap().id, "w1");
        assert!(s.keyword_match("w ").is_none());
        assert!(s.keyword_match("w").is_none());
        assert_eq!(s.by_id("nope").id, "google");
        assert!(SearchEngines::from_stored(&serde_json::json!(null)).custom().is_empty());
    }
}
