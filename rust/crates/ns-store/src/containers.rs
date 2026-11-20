//! Container (isolated instance) registry — the persisted half of
//! `features/containers.js`. Sessions/partitions are created by the engine
//! layer; this keeps the identities.
//!
//! `<dataDir>/northstar/containers.json` (plaintext):
//! `{ nextId, list: [{ id, name, color, site, space?, tenantHost?, named?, partition? }] }`.

use crate::util::write_atomic;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

pub const COLORS: [&str; 8] = ["#e0894a", "#4a9eff", "#3fbf7f", "#c86fe0", "#e05a7a", "#e0c341", "#5ad0d0", "#9a7bff"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Container {
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space: Option<String>,
    #[serde(rename = "tenantHost", default, skip_serializing_if = "Option::is_none")]
    pub tenant_host: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub named: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub partition: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Container {
    fn space_or_default(&self) -> &str {
        self.space.as_deref().filter(|s| !s.is_empty()).unwrap_or("1")
    }
}

#[derive(Debug, Serialize)]
struct Registry<'a> {
    #[serde(rename = "nextId")]
    next_id: u64,
    list: &'a [Container],
}

pub struct Containers {
    file: PathBuf,
    next_id: u64,
    list: Vec<Container>,
}

fn chars_take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn domain_parts(host: &str) -> Option<(String, String)> {
    // (registrable domain, its public suffix)
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    if h.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    let d = psl::domain(h.as_bytes())?;
    let dom = std::str::from_utf8(d.as_bytes()).ok()?.to_string();
    let suf = std::str::from_utf8(d.suffix().as_bytes()).ok()?.to_string();
    Some((dom, suf))
}

fn host_of(url_or_host: &str) -> String {
    match url::Url::parse(url_or_host) {
        Ok(u) if u.host_str().is_some() => u.host_str().unwrap().to_string(),
        _ => url_or_host.split(['/', '?', '#']).next().unwrap_or("").split(':').next().unwrap_or("").to_string(),
    }
}

/// The site's own name, Title-cased ("Successfactors" from
/// perf.successfactors.com); "Instance" for blanks/IPs.
pub fn label_for_url(url: &str) -> String {
    if let Some((dom, suf)) = domain_parts(&host_of(url)) {
        let base = dom.strip_suffix(&format!(".{suf}")).unwrap_or(&dom).to_string();
        if base.chars().any(|c| c.is_ascii_alphabetic()) {
            let mut c = base.chars();
            if let Some(f) = c.next() {
                return f.to_uppercase().collect::<String>() + c.as_str();
            }
        }
    }
    "Instance".into()
}

/// The tenant subdomain of a host ("acme" from acme.successfactors.com),
/// ignoring a leading `www`.
pub fn subdomain_of(host: &str) -> String {
    let Some((dom, _)) = domain_parts(host) else { return String::new() };
    let h = host.to_ascii_lowercase();
    let sub = h.strip_suffix(&dom).unwrap_or("").trim_end_matches('.').to_string();
    let sub = if let Some(r) = sub.strip_prefix("www.") {
        r.to_string()
    } else if let Some(r) = sub.strip_prefix("www") {
        r.to_string()
    } else {
        sub
    };
    sub
}

fn sanitize_color(c: &str) -> Option<String> {
    (c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|x| x.is_ascii_hexdigit())).then(|| c.to_string())
}

impl Containers {
    /// `dir` is the `northstar` folder.
    pub fn open(dir: &Path) -> Self {
        let file = dir.join("containers.json");
        let mut c = Containers { file, next_id: 1, list: Vec::new() };
        let raw = std::fs::read_to_string(&c.file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
        if let Some(raw) = raw {
            if let Some(list) = raw.get("list").and_then(Value::as_array) {
                let mut items: Vec<Container> = Vec::new();
                for item in list {
                    let mut item = item.clone();
                    if let Some(o) = item.as_object_mut() {
                        if o.contains_key("profile") && !o.contains_key("space") {
                            let p = o.remove("profile").unwrap();
                            o.insert("space".into(), p);
                        }
                        if let Some(Value::Number(n)) = o.get("id").cloned() {
                            o.insert("id".into(), Value::String(n.to_string()));
                        }
                    }
                    match serde_json::from_value(item) {
                        Ok(x) => items.push(x),
                        Err(e) => log::debug!(target: "containers", "load: skipped record: {e}"),
                    }
                }
                let next = raw.get("nextId").and_then(Value::as_f64).filter(|n| *n > 0.0).map(|n| n as u64);
                c.next_id = next.unwrap_or(list.len() as u64 + 1);
                c.list = items;
            }
        }
        c
    }

    fn save(&self) {
        let text = serde_json::to_string_pretty(&Registry { next_id: self.next_id, list: &self.list }).unwrap_or_default();
        if let Err(e) = write_atomic(&self.file, text.as_bytes()) {
            log::debug!(target: "containers", "save: {e}");
        }
    }

    pub fn next_id(&self) -> u64 {
        self.next_id
    }

    pub fn list(&self) -> Vec<Container> {
        self.list.clone()
    }

    pub fn meta(&self, id: &str) -> Option<Container> {
        self.list.iter().find(|c| c.id == id).cloned()
    }

    fn unique_name(&self, base: &str, space: &str) -> String {
        let prefix = format!("{base} · ");
        let n = self
            .list
            .iter()
            .filter(|c| c.space_or_default() == space && (c.name == base || c.name.starts_with(&prefix)))
            .count();
        if n == 0 {
            base.to_string()
        } else {
            format!("{base} · {}", n + 1)
        }
    }

    fn create(&mut self, name: &str, site: Option<&str>, space: &str) -> Container {
        let id = self.next_id.to_string();
        self.next_id += 1;
        let site_host = site
            .filter(|s| s.to_ascii_lowercase().starts_with("http:") || s.to_ascii_lowercase().starts_with("https:"))
            .and_then(|s| url::Url::parse(s).ok())
            .and_then(|u| u.host_str().map(str::to_string));
        let c = Container {
            id,
            name: chars_take(if name.is_empty() { "Instance" } else { name }, 32),
            color: COLORS[self.list.len() % COLORS.len()].into(),
            site: site_host,
            space: (space != "1").then(|| space.to_string()),
            tenant_host: None,
            named: false,
            partition: None,
            extra: Map::new(),
        };
        self.list.push(c.clone());
        self.save();
        c
    }

    /// A fresh container auto-named from `url`, scoped to `space`.
    pub fn create_for_url(&mut self, url: &str, space: &str) -> Container {
        let name = self.unique_name(&label_for_url(url), space);
        self.create(&name, Some(url), space)
    }

    /// Reuse or create the tenant-keyed instance for a url's hostname in `space`.
    pub fn instance_for_host(&mut self, url: &str, space: &str) -> Container {
        let host = url::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)).filter(|h| !h.is_empty());
        let Some(host) = host else { return self.create_for_url(url, space) };
        if let Some(c) = self.list.iter().find(|c| c.tenant_host.as_deref() == Some(&host) && c.space_or_default() == space) {
            return c.clone();
        }
        let label = label_for_url(url);
        let sub = subdomain_of(&host);
        let base = if sub.is_empty() { label } else { format!("{label} — {sub}") };
        let name = self.unique_name(&base, space);
        let c = self.create(&name, Some(url), space);
        let rec = self.list.iter_mut().find(|x| x.id == c.id).unwrap();
        rec.tenant_host = Some(host);
        let out = rec.clone();
        self.save();
        out
    }

    /// A user-named container (Space Profile candidate), not space-scoped.
    pub fn create_named(&mut self, name: &str) -> Container {
        let t = chars_take(name.trim(), 32);
        let base = if t.is_empty() { "Container".to_string() } else { t };
        let name = self.unique_name(&base, "1");
        let c = self.create(&name, None, "1");
        let rec = self.list.iter_mut().find(|x| x.id == c.id).unwrap();
        rec.named = true;
        let out = rec.clone();
        self.save();
        out
    }

    pub fn list_named(&self) -> Vec<Container> {
        self.list.iter().filter(|c| c.named).cloned().collect()
    }

    /// Adopt an existing cookie jar (partition) as a named container.
    pub fn adopt_named(&mut self, name: &str, partition: &str) -> Container {
        let t = chars_take(name.trim(), 32);
        let base = if t.is_empty() { "Profile".to_string() } else { t };
        let name = self.unique_name(&base, "1");
        let c = self.create(&name, None, "1");
        let rec = self.list.iter_mut().find(|x| x.id == c.id).unwrap();
        rec.named = true;
        rec.partition = Some(partition.to_string());
        let out = rec.clone();
        self.save();
        out
    }

    /// The partition a container's jar lives on.
    pub fn partition_of(&self, id: &str) -> String {
        self.list
            .iter()
            .find(|c| c.id == id)
            .and_then(|c| c.partition.clone())
            .unwrap_or_else(|| format!("persist:container-{id}"))
    }

    /// Rename / recolour. None if unknown.
    pub fn update(&mut self, id: &str, name: Option<&str>, color: Option<&str>) -> Option<Container> {
        let c = self.list.iter_mut().find(|c| c.id == id)?;
        if let Some(n) = name.map(str::trim).filter(|n| !n.is_empty()) {
            c.name = chars_take(n, 32);
        }
        if let Some(col) = color.and_then(sanitize_color) {
            c.color = col;
        }
        let out = c.clone();
        self.save();
        Some(out)
    }

    /// Drop from the registry. Returns the partition whose storage the caller
    /// must wipe, or None if unknown.
    pub fn remove(&mut self, id: &str) -> Option<String> {
        let i = self.list.iter().position(|c| c.id == id)?;
        let partition = self.partition_of(id);
        self.list.remove(i);
        self.save();
        Some(partition)
    }

    /// Auto-minted containers eligible for GC (not named, not in `active_ids`).
    /// The caller removes the ones whose jar holds no cookies.
    pub fn gc_candidates(&self, active_ids: &[String]) -> Vec<String> {
        self.list.iter().filter(|c| !c.named && !active_ids.contains(&c.id)).map(|c| c.id.clone()).collect()
    }

    pub fn color_for(&self, id: &str) -> String {
        if let Some(c) = self.list.iter().find(|c| c.id == id) {
            return c.color.clone();
        }
        let digits: String = id.chars().filter(|c| c.is_ascii_digit()).collect();
        let n = digits.parse::<u64>().unwrap_or(0);
        COLORS[(n % COLORS.len() as u64) as usize].into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_and_subdomains() {
        assert_eq!(label_for_url("https://perf.successfactors.com/x"), "Successfactors");
        assert_eq!(label_for_url("https://192.168.0.1/"), "Instance");
        assert_eq!(label_for_url(""), "Instance");
        assert_eq!(subdomain_of("acme.successfactors.com"), "acme");
        assert_eq!(subdomain_of("www.example.com"), "");
        assert_eq!(subdomain_of("example.com"), "");
    }

    #[test]
    fn create_unique_names_and_persist() {
        let d = tempfile::tempdir().unwrap();
        let mut c = Containers::open(d.path());
        let a = c.create_for_url("https://mail.example.com", "1");
        let b = c.create_for_url("https://example.com", "1");
        let other = c.create_for_url("https://example.com", "2");
        assert_eq!(a.name, "Example");
        assert_eq!(b.name, "Example · 2");
        assert_eq!(other.name, "Example", "names are unique within a space");
        assert_eq!(other.space.as_deref(), Some("2"));
        assert_eq!(a.space, None);
        assert_eq!(a.site.as_deref(), Some("mail.example.com"));
        assert_eq!(a.color, COLORS[0]);
        assert_eq!(b.color, COLORS[1]);
        let c2 = Containers::open(d.path());
        assert_eq!(c2.list().len(), 3);
        assert_eq!(c2.next_id(), 4);
    }

    #[test]
    fn tenant_instances_are_reused_per_space() {
        let d = tempfile::tempdir().unwrap();
        let mut c = Containers::open(d.path());
        let a = c.instance_for_host("https://acme.successfactors.com/login", "1");
        assert_eq!(a.name, "Successfactors — acme");
        assert_eq!(a.tenant_host.as_deref(), Some("acme.successfactors.com"));
        let again = c.instance_for_host("https://acme.successfactors.com/other", "1");
        assert_eq!(again.id, a.id);
        let w = c.instance_for_host("https://acme.successfactors.com/", "2");
        assert_ne!(w.id, a.id);
    }

    #[test]
    fn named_adopt_update_remove() {
        let d = tempfile::tempdir().unwrap();
        let mut c = Containers::open(d.path());
        let n = c.create_named("  Work  ");
        assert!(n.named);
        assert_eq!(n.name, "Work");
        let ad = c.adopt_named("Work", "persist:profile-3");
        assert_eq!(ad.name, "Work · 2");
        assert_eq!(c.partition_of(&ad.id), "persist:profile-3");
        assert_eq!(c.partition_of(&n.id), format!("persist:container-{}", n.id));
        assert_eq!(c.list_named().len(), 2);
        let u = c.update(&n.id, Some("Bank"), Some("not-a-colour")).unwrap();
        assert_eq!(u.name, "Bank");
        assert_eq!(u.color, n.color);
        let u = c.update(&n.id, None, Some("#AbCdEf")).unwrap();
        assert_eq!(u.color, "#AbCdEf");
        assert!(c.update("99", Some("x"), None).is_none());
        assert_eq!(c.remove(&ad.id).as_deref(), Some("persist:profile-3"));
        assert!(c.remove(&ad.id).is_none());
        assert_eq!(c.color_for("17"), COLORS[1]);
        assert_eq!(c.color_for(&n.id), "#AbCdEf");
    }

    #[test]
    fn legacy_profile_field_becomes_space() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            d.path().join("containers.json"),
            r##"{"nextId":5,"list":[{"id":"4","name":"X","color":"#e0894a","site":null,"profile":"2"}]}"##,
        )
        .unwrap();
        let c = Containers::open(d.path());
        assert_eq!(c.meta("4").unwrap().space.as_deref(), Some("2"));
        assert_eq!(c.gc_candidates(&[]), vec!["4"]);
        assert!(c.gc_candidates(&["4".into()]).is_empty());
    }
}
