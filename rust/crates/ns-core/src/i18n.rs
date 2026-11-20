//! Localisation: `locales/<lang>.json` catalogues (`{ name, coverage,
//! strings: { key: text } }`), a BCP-47 tag resolved to the best catalogue
//! (`es-419` → `es` → `en`), and `t(key)` falling back to English and then to
//! the key itself — never a blank label.

use std::collections::HashMap;
use std::path::Path;

/// The fallback language.
pub const FALLBACK: &str = "en";

/// A catalogue the user can pick.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocaleInfo {
    pub id: String,
    pub name: String,
    /// `full` or `partial`.
    pub coverage: String,
}

/// Loaded catalogues plus the current language.
#[derive(Debug, Clone)]
pub struct I18n {
    catalogues: HashMap<String, HashMap<String, String>>,
    available: Vec<LocaleInfo>,
    current: String,
}

impl Default for I18n {
    fn default() -> Self {
        Self::from_catalogues(HashMap::new())
    }
}

impl I18n {
    /// Load every `*.json` in `dir`. Unreadable files are skipped (and
    /// returned as warnings); an English catalogue always exists.
    pub fn load_dir(dir: &Path) -> (Self, Vec<String>) {
        let mut me = Self::default();
        let mut warnings = Vec::new();
        let mut files: Vec<_> = match std::fs::read_dir(dir) {
            Ok(rd) => rd.filter_map(Result::ok).map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")).collect(),
            Err(e) => {
                warnings.push(format!("no locales directory: {e}"));
                Vec::new()
            }
        };
        files.sort();
        for path in files {
            let id = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            let parsed = std::fs::read_to_string(&path)
                .map_err(|e| e.to_string())
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).map_err(|e| e.to_string()));
            match parsed {
                Ok(v) => me.add_catalogue(&id, &v),
                Err(e) => warnings.push(format!("could not read locale {id}: {e}")),
            }
        }
        (me, warnings)
    }

    /// From in-memory string tables (`lang → key → text`).
    pub fn from_catalogues(catalogues: HashMap<String, HashMap<String, String>>) -> Self {
        let mut available: Vec<LocaleInfo> =
            catalogues.keys().map(|id| LocaleInfo { id: id.clone(), name: id.clone(), coverage: "partial".into() }).collect();
        available.sort_by(|a, b| a.id.cmp(&b.id));
        let mut me = Self { catalogues, available, current: FALLBACK.into() };
        me.catalogues.entry(FALLBACK.into()).or_default();
        me
    }

    /// Add one catalogue from its parsed JSON file.
    pub fn add_catalogue(&mut self, id: &str, data: &serde_json::Value) {
        let strings = data
            .get("strings")
            .and_then(|s| s.as_object())
            .map(|o| o.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string()))).collect())
            .unwrap_or_default();
        self.catalogues.insert(id.into(), strings);
        self.available.retain(|l| l.id != id);
        let text = |k: &str, d: &str| data.get(k).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(d).to_string();
        self.available.push(LocaleInfo { id: id.into(), name: text("name", id), coverage: text("coverage", "partial") });
    }

    /// Best catalogue for a BCP-47 tag: exact, then its base language, then English.
    pub fn resolve(&self, tag: &str) -> String {
        let want = tag.to_lowercase();
        if self.catalogues.contains_key(&want) {
            return want;
        }
        let base = want.split('-').next().unwrap_or("");
        if self.catalogues.contains_key(base) {
            return base.into();
        }
        FALLBACK.into()
    }

    /// Switch language (`system`/empty means `system_locale`). Returns the
    /// resolved catalogue id.
    pub fn set_language(&mut self, setting: &str, system_locale: &str) -> &str {
        let tag = if setting.is_empty() || setting == "system" { system_locale } else { setting };
        self.current = self.resolve(tag);
        &self.current
    }

    pub fn current_locale(&self) -> &str {
        &self.current
    }

    /// Translate: current language, then English, then the key.
    pub fn t(&self, key: &str) -> String {
        self.lookup(key).unwrap_or(key).to_string()
    }

    fn lookup(&self, key: &str) -> Option<&str> {
        self.catalogues
            .get(&self.current)
            .and_then(|c| c.get(key))
            .or_else(|| self.catalogues.get(FALLBACK).and_then(|c| c.get(key)))
            .map(String::as_str)
    }

    /// Translate and fill `{name}` placeholders; unknown names stay as written.
    pub fn t_vars(&self, key: &str, vars: &[(&str, &str)]) -> String {
        fill(&self.t(key), vars)
    }

    /// The merged catalogue for a renderer (English overlaid with the current).
    pub fn catalogue(&self) -> HashMap<String, String> {
        let mut out = self.catalogues.get(FALLBACK).cloned().unwrap_or_default();
        if let Some(c) = self.catalogues.get(&self.current) {
            out.extend(c.iter().map(|(k, v)| (k.clone(), v.clone())));
        }
        out
    }

    /// Available languages, English first, the rest by name.
    pub fn locales(&self) -> Vec<LocaleInfo> {
        let mut v = self.available.clone();
        v.sort_by(|a, b| match (a.id == FALLBACK, b.id == FALLBACK) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.name.cmp(&b.name),
        });
        v
    }
}

/// Replace `{word}` placeholders whose name is in `vars`.
pub fn fill(template: &str, vars: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let name_len = after.bytes().take_while(|c| c.is_ascii_alphanumeric() || *c == b'_').count();
        if name_len > 0 && after.as_bytes().get(name_len) == Some(&b'}') {
            let name = &after[..name_len];
            match vars.iter().find(|(k, _)| *k == name) {
                Some((_, v)) => out.push_str(v),
                None => out.push_str(&rest[open..open + name_len + 2]),
            }
            rest = &after[name_len + 1..];
        } else {
            out.push('{');
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn locales_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../locales")
    }

    fn strings(lang: &str) -> serde_json::Map<String, serde_json::Value> {
        let s = std::fs::read_to_string(locales_dir().join(format!("{lang}.json"))).unwrap();
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        v["strings"].as_object().unwrap().clone()
    }

    fn holes(s: &str) -> Vec<String> {
        let mut v = Vec::new();
        let mut rest = s;
        while let Some(i) = rest.find('{') {
            let after = &rest[i + 1..];
            let n = after.bytes().take_while(|c| c.is_ascii_alphanumeric() || *c == b'_').count();
            if n > 0 && after.as_bytes().get(n) == Some(&b'}') {
                v.push(after[..n].to_string());
            }
            rest = after;
        }
        v.sort();
        v
    }

    #[test]
    fn every_english_string_has_spanish() {
        let (en, es) = (strings("en"), strings("es"));
        let missing: Vec<_> = en.keys().filter(|k| !es.contains_key(*k)).collect();
        assert!(missing.is_empty(), "{missing:?}");
        let extra: Vec<_> = es.keys().filter(|k| !en.contains_key(*k)).collect();
        assert!(extra.is_empty(), "{extra:?}");
    }

    #[test]
    fn placeholders_survive_translation() {
        let (en, es) = (strings("en"), strings("es"));
        for (k, v) in &en {
            let theirs = es.get(k).and_then(|v| v.as_str()).unwrap_or("");
            assert_eq!(holes(theirs), holes(v.as_str().unwrap()), "{k}");
        }
    }

    #[test]
    fn missing_key_renders_as_key() {
        let mut cats = HashMap::new();
        cats.insert("en".to_string(), HashMap::from([("a.b".to_string(), "Hello".to_string())]));
        let i = I18n::from_catalogues(cats);
        assert_eq!(i.t("a.b"), "Hello");
        assert_eq!(i.t("nope.missing"), "nope.missing");
    }

    #[test]
    fn fills_placeholders() {
        let mut cats = HashMap::new();
        cats.insert("en".to_string(), HashMap::from([("greet".to_string(), "Continue to {host} anyway {other}".to_string())]));
        let i = I18n::from_catalogues(cats);
        assert_eq!(i.t_vars("greet", &[("host", "example.com")]), "Continue to example.com anyway {other}");
        assert_eq!(fill("{ {a} {b-} }", &[("a", "1")]), "{ 1 {b-} }");
    }

    #[test]
    fn resolution_falls_back() {
        let (i, warnings) = I18n::load_dir(&locales_dir());
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(i.resolve("es-419"), "es");
        assert_eq!(i.resolve("es"), "es");
        assert_eq!(i.resolve("sv-SE"), "en");
        assert_eq!(i.locales()[0].id, "en");
    }

    #[test]
    fn spanish_then_english_then_key() {
        let (mut i, _) = I18n::load_dir(&locales_dir());
        assert_eq!(i.set_language("system", "es-ES"), "es");
        let es = strings("es");
        let (k, v) = es.iter().next().unwrap();
        assert_eq!(i.t(k), v.as_str().unwrap());
        assert_eq!(i.t("zz.none"), "zz.none");
        assert_eq!(i.catalogue().len(), strings("en").len());
        i.set_language("en", "es");
        assert_eq!(i.current_locale(), "en");
    }
}
