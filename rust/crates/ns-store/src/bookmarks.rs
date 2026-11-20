//! Bookmarks (port of `features/bookmarks.js`).
//!
//! The tree is kept as JSON values so arbitrary fields set via `update_by_id`
//! survive, exactly like `Object.assign` in the JS. Node shapes:
//! - `{type:'bookmark', id, url, title, addedAt, profile?}`
//! - `{type:'folder', id, title, children:[…]}`
//! - `{type:'divider', id}`
//!
//! Files: `<dataDir>/bookmarks.json` (profile 1) or `bookmarks-p<id>.json`,
//! encrypted. Every mutation saves immediately (atomic write).

use crate::crypto::Crypto;
use crate::util::{now_ms, write_atomic};
use rand::Rng;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub fn file_name_for_profile(profile_id: &str) -> String {
    if profile_id.is_empty() || profile_id == "1" {
        "bookmarks.json".into()
    } else {
        format!("bookmarks-p{profile_id}.json")
    }
}

fn to_base36(mut n: u64) -> String {
    const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(D[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap()
}

/// `Date.now().toString(36) + Math.random().toString(36).slice(2)`.
pub fn gen_id() -> String {
    let mut rng = rand::thread_rng();
    let tail: String = (0..11).map(|_| to_base36(rng.gen_range(0..36))).collect();
    format!("{}{}", to_base36(now_ms().max(0) as u64), tail)
}

fn str_field<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn profile_of(v: &Value) -> Option<&str> {
    str_field(v, "profile").filter(|s| !s.is_empty())
}

fn is_type(v: &Value, t: &str) -> bool {
    str_field(v, "type") == Some(t)
}

fn id_eq(v: &Value, id: &str) -> bool {
    match v.get("id") {
        Some(Value::String(s)) => s == id,
        Some(Value::Number(n)) => n.to_string() == id,
        _ => false,
    }
}

/// Path of indices from the root array to a node.
type NodePath = Vec<usize>;

fn find_path(arr: &[Value], id: &str) -> Option<NodePath> {
    for (i, n) in arr.iter().enumerate() {
        if id_eq(n, id) {
            return Some(vec![i]);
        }
        if is_type(n, "folder") {
            if let Some(kids) = n.get("children").and_then(Value::as_array) {
                if let Some(mut p) = find_path(kids, id) {
                    p.insert(0, i);
                    return Some(p);
                }
            }
        }
    }
    None
}

fn parent_array_mut<'a>(root: &'a mut Vec<Value>, path: &[usize]) -> &'a mut Vec<Value> {
    let mut arr = root;
    for &i in &path[..path.len() - 1] {
        arr = arr[i].get_mut("children").and_then(Value::as_array_mut).expect("path through a folder");
    }
    arr
}

fn node_mut<'a>(root: &'a mut Vec<Value>, path: &[usize]) -> &'a mut Value {
    let last = *path.last().unwrap();
    &mut parent_array_mut(root, path)[last]
}

fn children_mut(node: &mut Value) -> &mut Vec<Value> {
    let obj = node.as_object_mut().expect("folder is an object");
    if !obj.get("children").is_some_and(Value::is_array) {
        obj.insert("children".into(), Value::Array(vec![]));
    }
    obj.get_mut("children").and_then(Value::as_array_mut).unwrap()
}

/// One node of an import tree.
#[derive(Debug, Clone, PartialEq)]
pub enum ImportNode {
    Bookmark { title: String, url: String },
    Folder { title: String, children: Vec<ImportNode> },
}

pub struct Bookmarks {
    file: PathBuf,
    crypto: Arc<Crypto>,
    cache: Option<Vec<Value>>,
}

impl Bookmarks {
    pub fn new(user_data: &Path, profile_id: &str, crypto: Arc<Crypto>) -> Self {
        Self::with_file(user_data.join(file_name_for_profile(profile_id)), crypto)
    }

    pub fn with_file(file: PathBuf, crypto: Arc<Crypto>) -> Self {
        Bookmarks { file, crypto, cache: None }
    }

    pub fn path(&self) -> &Path {
        &self.file
    }

    fn normalize(item: Value) -> Value {
        let mut item = match item {
            Value::Object(o) => o,
            other => {
                // A non-object entry: JS would spread it into an object with id/type.
                let _ = other;
                Map::new()
            }
        };
        let truthy = |v: Option<&Value>| v.is_some_and(crate::settings::truthy);
        if !truthy(item.get("id")) {
            item.insert("id".into(), Value::String(gen_id()));
        }
        if !truthy(item.get("type")) {
            item.insert("type".into(), Value::String("bookmark".into()));
        }
        Value::Object(item)
    }

    fn load(&mut self) -> &mut Vec<Value> {
        if self.cache.is_none() {
            let parsed = std::fs::read_to_string(&self.file)
                .ok()
                .and_then(|raw| self.crypto.read_text(&raw).ok())
                .and_then(|t| serde_json::from_str::<Value>(&t).ok());
            let mut list = match parsed {
                Some(Value::Array(a)) => a,
                _ => Vec::new(),
            };
            for b in list.iter_mut() {
                if let Some(o) = b.as_object_mut() {
                    if o.contains_key("persona") && !o.contains_key("profile") {
                        let p = o.remove("persona").unwrap();
                        o.insert("profile".into(), p);
                    }
                }
            }
            self.cache = Some(list.into_iter().map(Self::normalize).collect());
        }
        self.cache.as_mut().unwrap()
    }

    fn save(&self) {
        let Some(c) = &self.cache else { return };
        let text = serde_json::to_string_pretty(c).unwrap_or_else(|_| "[]".into());
        if let Err(e) = write_atomic(&self.file, self.crypto.encrypt(&text).as_bytes()) {
            log::debug!(target: "bookmarks", "save: {e}");
        }
    }

    pub fn get_all(&mut self) -> Vec<Value> {
        self.load().clone()
    }

    /// Add a top-level bookmark unless url+profile already exists. True if added.
    pub fn add(&mut self, url: &str, title: &str, profile: Option<&str>) -> bool {
        let p = profile.filter(|s| !s.is_empty());
        let list = self.load();
        let exists = list.iter().any(|b| is_type(b, "bookmark") && str_field(b, "url") == Some(url) && profile_of(b) == p);
        if !exists {
            let mut node = json!({
                "type": "bookmark", "id": gen_id(), "url": url,
                "title": if title.is_empty() { url } else { title }, "addedAt": now_ms(),
            });
            if let Some(p) = p {
                node["profile"] = Value::String(p.into());
            }
            list.push(node);
            self.save();
        }
        !exists
    }

    /// Remove the first top-level node with url+profile.
    pub fn remove(&mut self, url: &str, profile: Option<&str>) -> bool {
        let p = profile.filter(|s| !s.is_empty());
        let list = self.load();
        match list.iter().position(|b| str_field(b, "url") == Some(url) && profile_of(b) == p) {
            Some(i) => {
                list.remove(i);
                self.save();
                true
            }
            None => false,
        }
    }

    pub fn remove_by_id(&mut self, id: &str) -> bool {
        let list = self.load();
        let Some(path) = find_path(list, id) else { return false };
        let last = *path.last().unwrap();
        parent_array_mut(list, &path).remove(last);
        self.save();
        true
    }

    pub fn has(&mut self, url: &str, profile: Option<&str>) -> bool {
        let p = profile.filter(|s| !s.is_empty());
        self.load().iter().any(|b| is_type(b, "bookmark") && str_field(b, "url") == Some(url) && profile_of(b) == p)
    }

    /// Retitle the first top-level node with `url`.
    pub fn update_title(&mut self, url: &str, title: &str) {
        let list = self.load();
        if let Some(e) = list.iter_mut().find(|b| str_field(b, "url") == Some(url)) {
            if !title.is_empty() {
                e["title"] = Value::String(title.into());
                self.save();
            }
        }
    }

    /// `Object.assign(node, updates)`.
    pub fn update_by_id(&mut self, id: &str, updates: &Map<String, Value>) -> bool {
        let list = self.load();
        let Some(path) = find_path(list, id) else { return false };
        if let Some(o) = node_mut(list, &path).as_object_mut() {
            for (k, v) in updates {
                o.insert(k.clone(), v.clone());
            }
        }
        self.save();
        true
    }

    /// Insert an imported tree under one new top-level folder; urls already
    /// bookmarked anywhere are skipped. Returns the count of bookmarks added.
    pub fn import_tree(&mut self, folder_title: &str, tree: &[ImportNode]) -> usize {
        fn collect(arr: &[Value], out: &mut std::collections::HashSet<String>) {
            for b in arr {
                if is_type(b, "bookmark") {
                    if let Some(u) = str_field(b, "url").filter(|u| !u.is_empty()) {
                        out.insert(u.into());
                    }
                }
                if is_type(b, "folder") {
                    if let Some(k) = b.get("children").and_then(Value::as_array) {
                        collect(k, out);
                    }
                }
            }
        }
        fn trunc(s: &str, n: usize) -> String {
            // JS slices UTF-16 units; char count is the closest stable equivalent.
            s.chars().take(n).collect()
        }
        fn build(nodes: &[ImportNode], existing: &mut std::collections::HashSet<String>, count: &mut usize) -> Vec<Value> {
            let mut out = Vec::new();
            for n in nodes {
                match n {
                    ImportNode::Folder { title, children } => {
                        let kids = build(children, existing, count);
                        if !kids.is_empty() {
                            let t = if title.is_empty() { "Folder" } else { title };
                            out.push(json!({ "type": "folder", "id": gen_id(), "title": trunc(t, 200), "children": kids }));
                        }
                    }
                    ImportNode::Bookmark { title, url } => {
                        if !url.is_empty() && !existing.contains(url) {
                            existing.insert(url.clone());
                            let t = if title.is_empty() { url } else { title };
                            out.push(json!({ "type": "bookmark", "id": gen_id(), "url": url, "title": trunc(t, 300), "addedAt": now_ms() }));
                            *count += 1;
                        }
                    }
                }
            }
            out
        }
        let list = self.load();
        let mut existing = std::collections::HashSet::new();
        collect(list, &mut existing);
        let mut count = 0;
        let built = build(tree, &mut existing, &mut count);
        if !built.is_empty() {
            let t = if folder_title.is_empty() { "Imported" } else { folder_title };
            list.push(json!({ "type": "folder", "id": gen_id(), "title": t, "children": built }));
            self.save();
        }
        count
    }

    pub fn add_folder(&mut self, title: &str) -> String {
        let id = gen_id();
        let t = if title.is_empty() { "New Folder" } else { title };
        self.load().push(json!({ "type": "folder", "id": id, "title": t, "children": [] }));
        self.save();
        id
    }

    /// "Bookmark all tabs": a folder of `(url, title)` links. Returns its id.
    pub fn add_folder_of_links(&mut self, title: &str, items: &[(String, String)]) -> String {
        let id = gen_id();
        let children: Vec<Value> = items
            .iter()
            .filter(|(u, _)| !u.is_empty())
            .map(|(u, t)| json!({ "type": "bookmark", "id": gen_id(), "url": u, "title": if t.is_empty() { u } else { t }, "addedAt": now_ms() }))
            .collect();
        let t = if title.is_empty() { "Tabs" } else { title };
        self.load().push(json!({ "type": "folder", "id": id, "title": t, "children": children }));
        self.save();
        id
    }

    pub fn add_divider(&mut self) -> String {
        let id = gen_id();
        self.load().push(json!({ "type": "divider", "id": id }));
        self.save();
        id
    }

    fn folder_path(&mut self, folder_id: &str) -> Option<NodePath> {
        let list = self.load();
        let p = find_path(list, folder_id)?;
        let n = node_mut(list, &p);
        if is_type(n, "folder") {
            Some(p)
        } else {
            None
        }
    }

    pub fn add_folder_into(&mut self, title: &str, parent_folder_id: &str) -> Option<String> {
        let p = self.folder_path(parent_folder_id)?;
        let id = gen_id();
        let t = if title.is_empty() { "New Folder" } else { title };
        let list = self.cache.as_mut().unwrap();
        children_mut(node_mut(list, &p)).push(json!({ "type": "folder", "id": id, "title": t, "children": [] }));
        self.save();
        Some(id)
    }

    pub fn add_divider_into(&mut self, parent_folder_id: &str) -> Option<String> {
        let p = self.folder_path(parent_folder_id)?;
        let id = gen_id();
        let list = self.cache.as_mut().unwrap();
        children_mut(node_mut(list, &p)).push(json!({ "type": "divider", "id": id }));
        self.save();
        Some(id)
    }

    /// Move an item to the top level, before `insert_before_id` (wherever that
    /// node lives) or at the end. `_folder_id` is unused, as in the JS.
    pub fn move_out_of_folder(&mut self, item_id: &str, _folder_id: &str, insert_before_id: Option<&str>) -> bool {
        let list = self.load();
        let Some(src) = find_path(list, item_id) else { return false };
        let last = *src.last().unwrap();
        let item = parent_array_mut(list, &src).remove(last);
        match insert_before_id.filter(|s| !s.is_empty()).and_then(|b| find_path(list, b)) {
            Some(tp) => {
                let idx = *tp.last().unwrap();
                parent_array_mut(list, &tp).insert(idx, item);
            }
            None => list.push(item),
        }
        self.save();
        true
    }

    /// Move an item into a folder (before `insert_before_id` if found). Refuses
    /// to move a folder into itself or its own descendant.
    pub fn move_into_folder(&mut self, item_id: &str, folder_id: &str, insert_before_id: Option<&str>) -> bool {
        let list = self.load();
        let Some(src) = find_path(list, item_id) else { return false };
        if item_id == folder_id {
            return false;
        }
        let Some(fp) = find_path(list, folder_id) else { return false };
        if !is_type(node_mut(list, &fp), "folder") {
            return false;
        }
        let src_node = node_mut(list, &src);
        if is_type(src_node, "folder") {
            let kids = src_node.get("children").and_then(Value::as_array).cloned().unwrap_or_default();
            if find_path(&kids, folder_id).is_some() {
                return false;
            }
        }
        let last = *src.last().unwrap();
        let item = parent_array_mut(list, &src).remove(last);
        // Removal may shift the folder's path; look it up again.
        let fp = find_path(list, folder_id).expect("folder still present");
        let kids = children_mut(node_mut(list, &fp));
        let before = insert_before_id.filter(|s| !s.is_empty()).and_then(|b| kids.iter().position(|c| id_eq(c, b)));
        match before {
            Some(i) => kids.insert(i, item),
            None => kids.push(item),
        }
        self.save();
        true
    }

    /// Reorder the top level: listed ids first, the rest after in their order.
    pub fn reorder(&mut self, ids: &[String]) {
        let list = self.load();
        let taken: Vec<Value> = std::mem::take(list);
        *list = reorder_values(taken, ids);
        self.save();
    }

    pub fn reorder_in_folder(&mut self, folder_id: &str, ordered_ids: &[String]) -> bool {
        let Some(p) = self.folder_path(folder_id) else { return false };
        let list = self.cache.as_mut().unwrap();
        let kids = children_mut(node_mut(list, &p));
        let taken = std::mem::take(kids);
        *kids = reorder_values(taken, ordered_ids);
        self.save();
        true
    }
}

fn reorder_values(items: Vec<Value>, ids: &[String]) -> Vec<Value> {
    let key = |v: &Value| match v.get("id") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    };
    let mut slots: Vec<Option<Value>> = items.into_iter().map(Some).collect();
    let mut out = Vec::new();
    // Map semantics: the LAST item with a given id wins the lookup.
    for id in ids {
        if let Some(i) = slots.iter().rposition(|s| s.as_ref().is_some_and(|v| &key(v) == id)) {
            // JS `map.get` returns the same object for repeated ids; clone keeps that.
            out.push(slots[i].clone().unwrap());
        }
    }
    let wanted: std::collections::HashSet<&String> = ids.iter().collect();
    for s in slots.iter_mut() {
        if let Some(v) = s.take() {
            if !wanted.contains(&key(&v)) {
                out.push(v);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bm() -> (tempfile::TempDir, Bookmarks) {
        let d = tempfile::tempdir().unwrap();
        let b = Bookmarks::new(d.path(), "1", Arc::new(Crypto::ephemeral()));
        (d, b)
    }

    fn ids(v: &[Value]) -> Vec<String> {
        v.iter().map(|n| n["id"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn add_has_remove_per_profile() {
        let (_d, mut b) = bm();
        assert!(b.add("https://a/", "", None));
        assert!(!b.add("https://a/", "A", None), "duplicate");
        assert!(b.add("https://a/", "A", Some("2")), "same url, other profile");
        assert!(b.has("https://a/", None));
        assert!(b.has("https://a/", Some("2")));
        assert_eq!(b.get_all()[0]["title"], "https://a/", "title falls back to the url");
        assert!(b.remove("https://a/", Some("2")));
        assert!(!b.has("https://a/", Some("2")));
        assert!(!b.remove("https://nope/", None));
    }

    #[test]
    fn folders_dividers_and_nesting() {
        let (_d, mut b) = bm();
        let f = b.add_folder("");
        let sub = b.add_folder_into("Sub", &f).unwrap();
        let div = b.add_divider_into(&sub).unwrap();
        assert!(b.add_folder_into("x", &div).is_none(), "a divider is not a folder");
        let top_div = b.add_divider();
        let all = b.get_all();
        assert_eq!(all[0]["title"], "New Folder");
        assert_eq!(all[0]["children"][0]["children"][0]["type"], "divider");
        assert_eq!(all[1]["id"], top_div.as_str());
        assert!(b.remove_by_id(&div));
        assert!(b.get_all()[0]["children"][0]["children"].as_array().unwrap().is_empty());
        assert!(!b.remove_by_id("missing"));
    }

    #[test]
    fn update_by_id_assigns_fields_deep() {
        let (_d, mut b) = bm();
        let f = b.add_folder("F");
        let id = b.add_folder_into("Inner", &f).unwrap();
        let mut patch = Map::new();
        patch.insert("title".into(), json!("Renamed"));
        patch.insert("color".into(), json!("#fff"));
        assert!(b.update_by_id(&id, &patch));
        let all = b.get_all();
        assert_eq!(all[0]["children"][0]["title"], "Renamed");
        assert_eq!(all[0]["children"][0]["color"], "#fff");
    }

    #[test]
    fn move_into_and_out_of_folder() {
        let (_d, mut b) = bm();
        b.add("https://a/", "A", None);
        b.add("https://b/", "B", None);
        let f = b.add_folder("F");
        let a = b.get_all()[0]["id"].as_str().unwrap().to_string();
        let bb = b.get_all()[1]["id"].as_str().unwrap().to_string();
        assert!(b.move_into_folder(&bb, &f, None));
        assert!(b.move_into_folder(&a, &f, Some(&bb)), "insert before");
        let all = b.get_all();
        assert_eq!(all.len(), 1);
        assert_eq!(ids(all[0]["children"].as_array().unwrap()), vec![a.clone(), bb.clone()]);
        assert!(!b.move_into_folder(&f, &f, None), "into itself");
        assert!(!b.move_into_folder(&a, &bb, None), "not a folder");
        assert!(b.move_out_of_folder(&a, &f, None));
        assert_eq!(b.get_all()[1]["id"], a.as_str());
        assert!(b.move_out_of_folder(&a, &f, Some(&bb)), "before a node inside the folder");
        assert_eq!(ids(b.get_all()[0]["children"].as_array().unwrap()), vec![a, bb]);
    }

    #[test]
    fn folder_cannot_move_into_its_descendant() {
        let (_d, mut b) = bm();
        let outer = b.add_folder("O");
        let inner = b.add_folder_into("I", &outer).unwrap();
        assert!(!b.move_into_folder(&outer, &inner, None));
        let other = b.add_folder("X");
        assert!(b.move_into_folder(&other, &inner, None));
        assert_eq!(b.get_all()[0]["children"][0]["children"][0]["id"], other.as_str());
    }

    #[test]
    fn reorder_puts_unlisted_last() {
        let (_d, mut b) = bm();
        let x = b.add_folder("x");
        let y = b.add_folder("y");
        let z = b.add_folder("z");
        b.reorder(&[z.clone(), "ghost".into(), x.clone()]);
        assert_eq!(ids(&b.get_all()), vec![z.clone(), x.clone(), y.clone()]);
        let c1 = b.add_folder_into("c1", &x).unwrap();
        let c2 = b.add_folder_into("c2", &x).unwrap();
        assert!(b.reorder_in_folder(&x, std::slice::from_ref(&c2)));
        assert_eq!(ids(b.get_all()[1]["children"].as_array().unwrap()), vec![c2, c1]);
        assert!(!b.reorder_in_folder("ghost", &[]));
    }

    #[test]
    fn import_tree_skips_known_urls_and_empty_folders() {
        let (_d, mut b) = bm();
        b.add("https://known/", "K", None);
        let n = b.import_tree(
            "",
            &[
                ImportNode::Bookmark { title: "".into(), url: "https://known/".into() },
                ImportNode::Folder { title: "Empty".into(), children: vec![] },
                ImportNode::Folder {
                    title: "".into(),
                    children: vec![
                        ImportNode::Bookmark { title: "N".into(), url: "https://new/".into() },
                        ImportNode::Bookmark { title: "dup".into(), url: "https://new/".into() },
                    ],
                },
            ],
        );
        assert_eq!(n, 1);
        let all = b.get_all();
        assert_eq!(all[1]["title"], "Imported");
        assert_eq!(all[1]["children"].as_array().unwrap().len(), 1);
        assert_eq!(all[1]["children"][0]["title"], "Folder");
        assert_eq!(b.import_tree("again", &[ImportNode::Bookmark { title: "".into(), url: "https://new/".into() }]), 0);
        assert_eq!(b.get_all().len(), 2, "nothing new → no folder");
    }

    #[test]
    fn folder_of_links_and_persistence() {
        let d = tempfile::tempdir().unwrap();
        let c = Arc::new(Crypto::ephemeral());
        let mut b = Bookmarks::new(d.path(), "5", c.clone());
        b.add_folder_of_links("", &[("https://a/".into(), "".into()), ("".into(), "skip".into())]);
        let mut b2 = Bookmarks::new(d.path(), "5", c);
        let all = b2.get_all();
        assert!(d.path().join("bookmarks-p5.json").exists());
        assert_eq!(all[0]["title"], "Tabs");
        assert_eq!(all[0]["children"].as_array().unwrap().len(), 1);
        assert_eq!(all[0]["children"][0]["title"], "https://a/");
    }

    #[test]
    fn legacy_load_normalizes() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("bookmarks.json"), "[{\"url\":\"https://a/\",\"title\":\"A\",\"persona\":\"3\"}]").unwrap();
        let mut b = Bookmarks::new(d.path(), "1", Arc::new(Crypto::ephemeral()));
        let all = b.get_all();
        assert_eq!(all[0]["type"], "bookmark");
        assert!(all[0]["id"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(all[0]["profile"], "3");
        assert!(b.has("https://a/", Some("3")));
        b.update_title("https://a/", "New");
        assert_eq!(b.get_all()[0]["title"], "New");
    }

    #[test]
    fn gen_id_shape() {
        let a = gen_id();
        assert!(a.len() > 8 && a.chars().all(|c| c.is_ascii_alphanumeric()));
        assert_ne!(a, gen_id());
    }
}
