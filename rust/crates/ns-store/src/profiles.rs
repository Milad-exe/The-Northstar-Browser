//! Profile (space) registry — the persisted half of `features/profiles.js`.
//!
//! `<dataDir>/northstar/profiles.json` (plaintext):
//! `{ nextId, list: [{ id, name, color, emoji, container, theme? }], essentials: [...] }`.
//! Profile '1' is the default session and can never be deleted.

use crate::containers::Containers;
use crate::util::write_atomic;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

pub const COLORS: [&str; 8] = crate::containers::COLORS;
pub const EMOJIS: [&str; 8] = ["🏠", "💼", "🎨", "🚀", "🌙", "🎧", "💡", "🔥"];
pub const ESSENTIALS_MAX: usize = 12;

fn de_opt_string<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::String(s) => Some(s),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    })
}

fn de_id<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    Ok(de_opt_string(d)?.unwrap_or_default())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProfileRecord {
    #[serde(deserialize_with = "de_id")]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub color: String,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub emoji: Option<String>,
    /// Legacy per-profile essentials (migrated into the global list).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub essentials: Option<Vec<Value>>,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub container: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_string")]
    pub theme: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// The public view of a profile (`_pub` in JS).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub color: String,
    pub emoji: Option<String>,
    pub container: Option<String>,
    pub theme: Option<String>,
}

impl From<&ProfileRecord> for Profile {
    fn from(p: &ProfileRecord) -> Self {
        let ne = |s: &Option<String>| s.clone().filter(|s| !s.is_empty());
        Profile { id: p.id.clone(), name: p.name.clone(), color: p.color.clone(), emoji: ne(&p.emoji), container: ne(&p.container), theme: ne(&p.theme) }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Essential {
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
    #[serde(default, deserialize_with = "de_opt_string")]
    pub profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_string")]
    pub jar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_string")]
    pub home: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_string")]
    pub icon: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Essential {
    fn profile_key(&self) -> Option<&str> {
        self.profile.as_deref().filter(|s| !s.is_empty())
    }
    fn identity(&self) -> String {
        format!("{}|{}", self.url, self.profile_key().unwrap_or(""))
    }
    fn is(&self, url: &str, profile: Option<&str>) -> bool {
        self.url == url && self.profile_key() == profile.filter(|s| !s.is_empty())
    }
}

#[derive(Serialize)]
struct Doc<'a> {
    #[serde(rename = "nextId")]
    next_id: u64,
    list: &'a [ProfileRecord],
    #[serde(skip_serializing_if = "Option::is_none")]
    essentials: Option<&'a Vec<Essential>>,
}

pub struct Profiles {
    file: PathBuf,
    next_id: u64,
    list: Vec<ProfileRecord>,
    essentials: Option<Vec<Essential>>,
}

fn chars_take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn parse_essential(v: &Value) -> Option<Essential> {
    let mut v = v.clone();
    if let Some(o) = v.as_object_mut() {
        if o.contains_key("container") && !o.contains_key("profile") {
            let c = o.remove("container").unwrap();
            o.insert("profile".into(), c);
        }
    }
    serde_json::from_value(v).ok()
}

impl Profiles {
    /// Load (or create) the registry. `user_data` is the data dir root (used
    /// to see whether an unbound space's own jar holds data); `containers`
    /// receives adopted jars.
    pub fn open(user_data: &Path, containers: &mut Containers) -> Self {
        let file = user_data.join("northstar").join("profiles.json");
        let mut p = Profiles { file, next_id: 2, list: Vec::new(), essentials: None };
        let raw = std::fs::read_to_string(&p.file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
        if let Some(raw) = raw {
            let list: Vec<ProfileRecord> = raw
                .get("list")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|x| serde_json::from_value(x.clone()).ok()).collect())
                .unwrap_or_default();
            if !list.is_empty() {
                p.next_id = raw
                    .get("nextId")
                    .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                    .filter(|n| *n > 0.0)
                    .map(|n| n as u64)
                    .unwrap_or(list.len() as u64 + 1);
                p.list = list;
                if let Some(es) = raw.get("essentials").and_then(Value::as_array) {
                    p.essentials = Some(es.iter().filter_map(parse_essential).collect());
                }
                p.adopt_own_jars(user_data, containers);
                return p;
            }
        }
        p.list = vec![ProfileRecord {
            id: "1".into(),
            name: "Personal".into(),
            color: COLORS[0].into(),
            emoji: Some(EMOJIS[0].into()),
            essentials: Some(vec![]),
            container: Some("default".into()),
            theme: None,
            extra: Map::new(),
        }];
        p.save();
        p
    }

    fn adopt_own_jars(&mut self, user_data: &Path, containers: &mut Containers) {
        let mut changed = false;
        for i in 0..self.list.len() {
            if self.list[i].container.as_deref().is_some_and(|c| !c.is_empty()) {
                continue;
            }
            changed = true;
            let id = self.list[i].id.clone();
            if id == "1" {
                self.list[i].container = Some("default".into());
                continue;
            }
            let used = user_data.join("Partitions").join(format!("profile-{id}")).exists();
            if !used {
                self.list[i].container = Some("default".into());
                continue;
            }
            let name = self.list[i].name.clone();
            let c = containers.adopt_named(&name, &format!("persist:profile-{id}"));
            self.list[i].container = Some(c.id);
        }
        if changed {
            self.save();
        }
    }

    fn save(&self) {
        let doc = Doc { next_id: self.next_id, list: &self.list, essentials: self.essentials.as_ref() };
        let text = serde_json::to_string_pretty(&doc).unwrap_or_default();
        if let Err(e) = write_atomic(&self.file, text.as_bytes()) {
            log::debug!(target: "profiles", "save: {e}");
        }
    }

    fn find_mut(&mut self, id: &str) -> Option<&mut ProfileRecord> {
        self.list.iter_mut().find(|p| p.id == id)
    }

    pub fn list(&self) -> Vec<Profile> {
        self.list.iter().map(Profile::from).collect()
    }

    pub fn meta(&self, id: &str) -> Option<Profile> {
        self.list.iter().find(|p| p.id == id).map(Profile::from)
    }

    pub fn next_id(&self) -> u64 {
        self.next_id
    }

    pub fn create(&mut self, name: Option<&str>) -> Profile {
        let id = self.next_id.to_string();
        self.next_id += 1;
        let n = self.list.len();
        let nm = name.map(str::trim).filter(|s| !s.is_empty()).map(|s| chars_take(s, 24)).unwrap_or_else(|| format!("Profile {id}"));
        let p = ProfileRecord {
            id,
            name: nm,
            color: COLORS[n % COLORS.len()].into(),
            emoji: Some(EMOJIS[n % EMOJIS.len()].into()),
            essentials: Some(vec![]),
            container: Some("default".into()),
            theme: None,
            extra: Map::new(),
        };
        let out = Profile::from(&p);
        self.list.push(p);
        self.save();
        out
    }

    /// Patch name / emoji / theme / container. Each `Some` field applies:
    /// `emoji: Some("")` clears it, `theme: Some(None)` follows the global
    /// theme, `container: Some(None)` keeps the space's own jar.
    pub fn update(&mut self, id: &str, patch: &ProfilePatch) -> Option<Profile> {
        let p = self.find_mut(id)?;
        if let Some(n) = patch.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            p.name = chars_take(n, 24);
        }
        if let Some(e) = &patch.emoji {
            let t = chars_take(e.trim(), 8);
            p.emoji = (!t.is_empty()).then_some(t);
        }
        if let Some(t) = &patch.theme {
            p.theme = t.clone().filter(|s| !s.is_empty());
        }
        if let Some(c) = &patch.container {
            p.container = c.clone().filter(|s| !s.is_empty());
        }
        let out = Profile::from(&*p);
        self.save();
        Some(out)
    }

    pub fn rename(&mut self, id: &str, name: &str) -> Option<Profile> {
        let p = self.find_mut(id)?;
        if !name.trim().is_empty() {
            p.name = chars_take(name.trim(), 24);
        }
        let out = Profile::from(&*p);
        self.save();
        Some(out)
    }

    /// Set the display order; a list that doesn't name every profile is ignored.
    pub fn reorder(&mut self, ids: &[String]) -> bool {
        let ordered: Vec<ProfileRecord> = ids.iter().filter_map(|id| self.list.iter().find(|p| &p.id == id).cloned()).collect();
        if ordered.len() != self.list.len() {
            return false;
        }
        self.list = ordered;
        self.save();
        true
    }

    /// Delete a space. Refuses '1' and the last one. On success returns the
    /// removed record; if its `container` is None the caller must clear the
    /// `persist:profile-<id>` partition.
    pub fn remove(&mut self, id: &str) -> Option<Profile> {
        if id == "1" || self.list.len() <= 1 {
            return None;
        }
        let i = self.list.iter().position(|p| p.id == id)?;
        let gone = self.list.remove(i);
        self.save();
        Some(Profile::from(&gone))
    }

    /// The partition the engine should use for a space: `None` = the default
    /// session, else a partition name. `containers` resolves bound jars.
    pub fn partition_for(&self, id: &str, containers: &Containers) -> Option<String> {
        let bound = self.list.iter().find(|p| p.id == id).and_then(|p| p.container.clone()).filter(|s| !s.is_empty());
        match bound {
            Some(b) if b == "default" => None,
            Some(b) => containers.meta(&b).map(|_| containers.partition_of(&b)),
            None if id == "1" => None,
            None => Some(format!("persist:profile-{id}")),
        }
    }

    /// A space's cookie jar as a stable string.
    pub fn jar_of(&self, id: &str) -> String {
        let key = if id.is_empty() { "1" } else { id };
        let bound = self.list.iter().find(|p| p.id == key).and_then(|p| p.container.clone()).filter(|s| !s.is_empty());
        match bound {
            Some(b) => format!("c:{b}"),
            None if key == "1" => "c:default".into(),
            None => format!("s:{key}"),
        }
    }

    fn essentials_mut(&mut self) -> &mut Vec<Essential> {
        if self.essentials.is_none() {
            let mut seen = std::collections::HashSet::new();
            let mut out = Vec::new();
            for p in self.list.iter_mut() {
                for e in p.essentials.take().unwrap_or_default() {
                    if let Some(e) = parse_essential(&e) {
                        if seen.insert(e.identity()) {
                            out.push(e);
                        }
                    }
                }
            }
            self.essentials = Some(out);
            self.save();
        }
        if self.essentials.as_ref().unwrap().iter().any(|e| e.jar.as_deref().is_none_or(str::is_empty)) {
            let mut jars: Vec<String> = Vec::new();
            for p in &self.list {
                let j = self.jar_of(&p.id);
                if !jars.contains(&j) {
                    jars.push(j);
                }
            }
            let all = self.essentials.take().unwrap();
            let (legacy, mut keep): (Vec<_>, Vec<_>) = all.into_iter().partition(|e| e.jar.as_deref().is_none_or(str::is_empty));
            for e in legacy {
                for j in &jars {
                    let mut c = e.clone();
                    c.jar = Some(j.clone());
                    keep.push(c);
                }
            }
            self.essentials = Some(keep);
            self.save();
        }
        self.essentials.as_mut().unwrap()
    }

    fn unique_count(&mut self) -> usize {
        self.essentials_mut().iter().map(Essential::identity).collect::<std::collections::HashSet<_>>().len()
    }

    /// The global Essentials, deduped by url+profile, `home` defaulted to url.
    pub fn essentials(&mut self) -> Vec<Essential> {
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for e in self.essentials_mut().iter() {
            if seen.insert(e.identity()) {
                let mut c = e.clone();
                if c.home.as_deref().is_none_or(str::is_empty) {
                    c.home = Some(c.url.clone());
                }
                out.push(c);
            }
        }
        out
    }

    pub fn add_essential(&mut self, url: &str, title: &str, profile: Option<&str>) -> bool {
        if url.is_empty() {
            return false;
        }
        if self.essentials_mut().iter().any(|x| x.is(url, profile)) {
            return false;
        }
        if self.unique_count() >= ESSENTIALS_MAX {
            return false;
        }
        let e = Essential {
            url: url.into(),
            title: if title.is_empty() { url.into() } else { title.into() },
            profile: profile.filter(|s| !s.is_empty()).map(str::to_string),
            jar: Some("global".into()),
            home: None,
            icon: None,
            extra: Map::new(),
        };
        self.essentials_mut().push(e);
        self.save();
        true
    }

    /// Point an Essential's home elsewhere ("" resets to its own url).
    pub fn set_essential_home(&mut self, url: &str, profile: Option<&str>, home: &str) -> bool {
        let next = home.trim().to_string();
        let list = self.essentials_mut();
        if !list.iter().any(|x| x.is(url, profile)) {
            return false;
        }
        let l = next.to_ascii_lowercase();
        if !next.is_empty() && !(l.starts_with("http://") || l.starts_with("https://")) {
            return false;
        }
        for e in list.iter_mut().filter(|x| x.is(url, profile)) {
            e.home = (!next.is_empty()).then(|| next.clone());
        }
        self.save();
        true
    }

    pub fn rename_essential(&mut self, url: &str, profile: Option<&str>, title: &str) -> bool {
        let t = chars_take(title.trim(), 60);
        let next = if t.is_empty() { url.to_string() } else { t };
        let list = self.essentials_mut();
        if !list.iter().any(|x| x.is(url, profile)) {
            return false;
        }
        for e in list.iter_mut().filter(|x| x.is(url, profile)) {
            e.title = next.clone();
        }
        self.save();
        true
    }

    pub fn set_essential_icon(&mut self, url: &str, profile: Option<&str>, icon: &str) -> bool {
        let t = chars_take(icon.trim(), 8);
        let val = (!t.is_empty()).then_some(t);
        let list = self.essentials_mut();
        if !list.iter().any(|x| x.is(url, profile)) {
            return false;
        }
        for e in list.iter_mut().filter(|x| x.is(url, profile)) {
            e.icon = val.clone();
        }
        self.save();
        true
    }

    pub fn remove_essential(&mut self, url: &str, profile: Option<&str>) -> bool {
        let list = self.essentials_mut();
        let before = list.len();
        list.retain(|x| !x.is(url, profile));
        if list.len() == before {
            return false;
        }
        self.save();
        true
    }
}

/// Fields for [`Profiles::update`]; `None` leaves a field untouched.
#[derive(Debug, Clone, Default)]
pub struct ProfilePatch {
    pub name: Option<String>,
    pub emoji: Option<String>,
    pub theme: Option<Option<String>>,
    pub container: Option<Option<String>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open() -> (tempfile::TempDir, Containers, Profiles) {
        let d = tempfile::tempdir().unwrap();
        let mut c = Containers::open(&d.path().join("northstar"));
        let p = Profiles::open(d.path(), &mut c);
        (d, c, p)
    }

    #[test]
    fn fresh_registry_has_personal() {
        let (d, _c, p) = open();
        let l = p.list();
        assert_eq!(l.len(), 1);
        assert_eq!(l[0].id, "1");
        assert_eq!(l[0].name, "Personal");
        assert_eq!(l[0].emoji.as_deref(), Some("🏠"));
        assert_eq!(l[0].container.as_deref(), Some("default"));
        assert!(d.path().join("northstar/profiles.json").exists());
    }

    #[test]
    fn create_update_rename_reorder_remove() {
        let (d, mut c, mut p) = open();
        let w = p.create(Some("  A very long profile name that is cut  "));
        assert_eq!(w.id, "2");
        assert_eq!(w.name.chars().count(), 24);
        assert_eq!(w.color, COLORS[1]);
        assert_eq!(w.emoji.as_deref(), Some("💼"));
        let x = p.create(None);
        assert_eq!(x.name, "Profile 3");
        let u = p
            .update(&w.id, &ProfilePatch { emoji: Some("".into()), theme: Some(Some("dusk".into())), ..Default::default() })
            .unwrap();
        assert_eq!(u.emoji, None);
        assert_eq!(u.theme.as_deref(), Some("dusk"));
        assert_eq!(p.rename(&w.id, "Work").unwrap().name, "Work");
        assert!(!p.reorder(&["3".into(), "1".into()]), "stale list ignored");
        assert!(p.reorder(&["3".into(), "1".into(), "2".into()]));
        assert_eq!(p.list()[0].id, "3");
        assert!(p.remove("1").is_none(), "profile 1 is undeletable");
        assert!(p.remove("3").is_some());
        assert!(p.remove("3").is_none());
        let p2 = Profiles::open(d.path(), &mut c);
        assert_eq!(p2.list().len(), 2);
        assert_eq!(p2.next_id(), 4);
        assert_eq!(p2.meta("2").unwrap().name, "Work");
    }

    #[test]
    fn last_profile_cannot_be_removed() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("northstar")).unwrap();
        std::fs::write(
            d.path().join("northstar/profiles.json"),
            r##"{"nextId":3,"list":[{"id":"2","name":"Only","color":"#fff","emoji":null,"container":"default"}]}"##,
        )
        .unwrap();
        let mut c = Containers::open(&d.path().join("northstar"));
        let mut p = Profiles::open(d.path(), &mut c);
        assert!(p.remove("2").is_none());
    }

    #[test]
    fn unbound_spaces_adopt_their_jars() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("northstar")).unwrap();
        std::fs::create_dir_all(d.path().join("Partitions/profile-3")).unwrap();
        std::fs::write(
            d.path().join("northstar/profiles.json"),
            r##"{"nextId":4,"list":[{"id":"1","name":"P","color":"#e0894a"},{"id":"2","name":"Empty","color":"#4a9eff"},{"id":"3","name":"Used","color":"#3fbf7f"}]}"##,
        )
        .unwrap();
        let mut c = Containers::open(&d.path().join("northstar"));
        let p = Profiles::open(d.path(), &mut c);
        assert_eq!(p.meta("1").unwrap().container.as_deref(), Some("default"));
        assert_eq!(p.meta("2").unwrap().container.as_deref(), Some("default"));
        let cid = p.meta("3").unwrap().container.unwrap();
        let ct = c.meta(&cid).unwrap();
        assert!(ct.named);
        assert_eq!(ct.name, "Used");
        assert_eq!(c.partition_of(&cid), "persist:profile-3");
        assert_eq!(p.partition_for("3", &c).as_deref(), Some("persist:profile-3"));
        assert_eq!(p.partition_for("1", &c), None);
        assert_eq!(p.jar_of("3"), format!("c:{cid}"));
    }

    #[test]
    fn jar_and_partition_rules() {
        let (_d, c, mut p) = open();
        let s = p.create(Some("S"));
        p.update(&s.id, &ProfilePatch { container: Some(None), ..Default::default() });
        assert_eq!(p.jar_of(&s.id), "s:2");
        assert_eq!(p.partition_for(&s.id, &c).as_deref(), Some("persist:profile-2"));
        p.update(&s.id, &ProfilePatch { container: Some(Some("77".into())), ..Default::default() });
        assert_eq!(p.partition_for(&s.id, &c), None, "deleted container → default, never a fresh jar");
        assert_eq!(p.jar_of(""), "c:default");
    }

    #[test]
    fn essentials_are_global_and_capped() {
        let (_d, _c, mut p) = open();
        assert!(p.add_essential("https://mail/", "", None));
        assert!(!p.add_essential("https://mail/", "Mail", None), "duplicate identity");
        assert!(p.add_essential("https://mail/", "Work mail", Some("4")), "other container is distinct");
        let e = p.essentials();
        assert_eq!(e.len(), 2);
        assert_eq!(e[0].title, "https://mail/");
        assert_eq!(e[0].home.as_deref(), Some("https://mail/"));
        assert_eq!(e[0].jar.as_deref(), Some("global"));
        for i in 0..20 {
            p.add_essential(&format!("https://s{i}/"), "", None);
        }
        assert_eq!(p.essentials().len(), ESSENTIALS_MAX);
        assert!(p.rename_essential("https://mail/", None, "  "));
        assert_eq!(p.essentials()[0].title, "https://mail/");
        assert!(p.rename_essential("https://mail/", None, "Mail"));
        assert!(!p.set_essential_home("https://mail/", None, "javascript:x"));
        assert!(p.set_essential_home("https://mail/", None, "https://mail/inbox"));
        assert_eq!(p.essentials()[0].home.as_deref(), Some("https://mail/inbox"));
        assert!(p.set_essential_home("https://mail/", None, ""));
        assert_eq!(p.essentials()[0].home.as_deref(), Some("https://mail/"));
        assert!(p.set_essential_icon("https://mail/", None, "📧"));
        assert_eq!(p.essentials()[0].icon.as_deref(), Some("📧"));
        assert!(p.remove_essential("https://mail/", Some("4")));
        assert!(!p.remove_essential("https://mail/", Some("4")));
        assert!(!p.rename_essential("https://none/", None, "x"));
    }

    #[test]
    fn legacy_per_profile_essentials_migrate_to_every_jar() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("northstar")).unwrap();
        std::fs::write(
            d.path().join("northstar/profiles.json"),
            r##"{"nextId":3,"list":[
                {"id":"1","name":"P","color":"#e0894a","container":"default","essentials":[{"url":"https://a/","title":"A","container":"5"}]},
                {"id":"2","name":"W","color":"#4a9eff","container":"9","essentials":[{"url":"https://a/","title":"A","container":"5"},{"url":"https://b/","title":"B"}]}
            ]}"##,
        )
        .unwrap();
        let mut c = Containers::open(&d.path().join("northstar"));
        let mut p = Profiles::open(d.path(), &mut c);
        let e = p.essentials();
        assert_eq!(e.len(), 2, "deduped by url+profile on read");
        assert_eq!(e[0].profile.as_deref(), Some("5"), "legacy `container` becomes `profile`");
        let raw: Value = serde_json::from_str(&std::fs::read_to_string(d.path().join("northstar/profiles.json")).unwrap()).unwrap();
        assert_eq!(raw["essentials"].as_array().unwrap().len(), 4, "one copy per jar (c:default, c:9)");
        assert!(raw["list"][0].get("essentials").is_none());
    }
}
