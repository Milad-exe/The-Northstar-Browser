//! Tab folders (groups within a space) as pure operations on the window's
//! folder list. Port of the folder half of features/tabs/organize.js.
//!
//! A folder is `{ id, name, collapsed, workspace, parent?, icon? }`; ids are
//! `f<seq>`. Folders nest at most [`MAX_DEPTH`] levels below the root.

use serde_json::{json, Value};

/// Deepest nesting allowed (the reference's cap).
pub const MAX_DEPTH: usize = 4;

/// A folder id as a string (older files may hold numbers).
pub fn id_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

fn fid(f: &Value) -> String {
    id_of(&f["id"])
}

fn ws_of(f: &Value) -> String {
    match &f["workspace"] {
        Value::Null => "1".into(),
        v => id_of(v),
    }
}

fn parent_of(f: &Value) -> Option<String> {
    match &f["parent"] {
        Value::Null => None,
        v => Some(id_of(v)).filter(|s| !s.is_empty()),
    }
}

fn find<'a>(fs: &'a [Value], id: &str) -> Option<&'a Value> {
    fs.iter().find(|f| fid(f) == id)
}

fn find_mut<'a>(fs: &'a mut [Value], id: &str) -> Option<&'a mut Value> {
    fs.iter_mut().find(|f| fid(f) == id)
}

fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

pub fn exists(fs: &[Value], id: &str) -> bool {
    find(fs, id).is_some()
}

/// The first unused sequence number (`f<n>`), for a window whose folders came
/// from a saved session.
pub fn next_seq(fs: &[Value]) -> u64 {
    fs.iter().filter_map(|f| fid(f).trim_start_matches('f').parse::<u64>().ok()).max().map(|m| m + 1).unwrap_or(1)
}

/// How many ancestors `id` has.
pub fn depth(fs: &[Value], id: &str) -> usize {
    let mut d = 0;
    let mut cur = find(fs, id);
    while let Some(p) = cur.and_then(parent_of) {
        if d >= 10 {
            break;
        }
        cur = find(fs, &p);
        d += 1;
    }
    d
}

/// The folders of one space, in list order.
pub fn for_workspace(fs: &[Value], ws: &str) -> Vec<Value> {
    fs.iter().filter(|f| ws_of(f) == ws).cloned().collect()
}

/// Create a folder; one nested past the cap is created at the root instead.
pub fn create(fs: &mut Vec<Value>, seq: &mut u64, name: Option<&str>, ws: &str, parent: Option<&str>) -> String {
    let id = format!("f{seq}");
    *seq += 1;
    let pid = parent.filter(|p| !p.is_empty()).filter(|p| depth(fs, p) < MAX_DEPTH).map(String::from);
    let name = name.filter(|n| !n.is_empty()).unwrap_or("New Folder");
    let mut f = json!({"id": id, "name": clip(name, 40), "collapsed": false, "workspace": ws});
    if let Some(p) = pid {
        f["parent"] = json!(p);
    }
    fs.push(f);
    id
}

pub fn rename(fs: &mut [Value], id: &str, name: &str) -> bool {
    let n = name.trim();
    match find_mut(fs, id) {
        Some(f) if !n.is_empty() => {
            f["name"] = json!(clip(n, 40));
            true
        }
        _ => false,
    }
}

pub fn set_icon(fs: &mut [Value], id: &str, icon: &str) -> bool {
    let Some(f) = find_mut(fs, id) else { return false };
    let i = clip(icon, 8);
    f["icon"] = if i.is_empty() { Value::Null } else { json!(i) };
    true
}

/// `collapsed: None` flips it.
pub fn toggle(fs: &mut [Value], id: &str, collapsed: Option<bool>) -> bool {
    let Some(f) = find_mut(fs, id) else { return false };
    let next = collapsed.unwrap_or_else(|| !f["collapsed"].as_bool().unwrap_or(false));
    f["collapsed"] = json!(next);
    true
}

/// Reorder the folders of `ws`; other spaces keep their slots. A list that
/// doesn't name exactly this space's folders is stale and ignored.
pub fn reorder(fs: &mut [Value], ws: &str, ids: &[String]) -> bool {
    let mine: Vec<Value> = for_workspace(fs, ws);
    let ordered: Vec<Value> = ids.iter().filter_map(|id| mine.iter().find(|f| &fid(f) == id).cloned()).collect();
    if ordered.len() != mine.len() {
        return false;
    }
    let mut it = ordered.into_iter();
    for f in fs.iter_mut() {
        if ws_of(f) == ws {
            if let Some(n) = it.next() {
                *f = n;
            }
        }
    }
    true
}

/// Nest `id` under `parent` (None = back to the root). Refuses a cycle, a
/// parent in another space, or nesting past the cap.
pub fn reparent(fs: &mut [Value], id: &str, parent: Option<&str>) -> bool {
    let Some(f) = find(fs, id) else { return false };
    let pid = parent.filter(|p| !p.is_empty());
    if pid == Some(id) {
        return false;
    }
    let Some(pid) = pid else {
        if parent_of(f).is_none() {
            return false;
        }
        if let Some(o) = find_mut(fs, id).and_then(Value::as_object_mut) {
            o.remove("parent");
        }
        return true;
    };
    let Some(p) = find(fs, pid) else { return false };
    if ws_of(p) != ws_of(f) {
        return false;
    }
    let mut cur = Some(p);
    for _ in 0..20 {
        let Some(c) = cur else { break };
        if fid(c) == id {
            return false;
        }
        cur = parent_of(c).and_then(|x| find(fs, &x));
    }
    if depth(fs, pid) >= MAX_DEPTH {
        return false;
    }
    if let Some(f) = find_mut(fs, id) {
        f["parent"] = json!(pid);
    }
    true
}

/// Delete ("unpack") a folder: its children move up to its parent. The caller
/// takes its tabs out of it.
pub fn delete(fs: &mut Vec<Value>, id: &str) -> bool {
    let Some(gone) = find(fs, id).cloned() else { return false };
    let up = parent_of(&gone);
    for f in fs.iter_mut() {
        if parent_of(f).as_deref() == Some(id) {
            match &up {
                Some(p) => f["parent"] = json!(p),
                None => {
                    if let Some(o) = f.as_object_mut() {
                        o.remove("parent");
                    }
                }
            }
        }
    }
    fs.retain(|f| fid(f) != id);
    true
}

/// Move a folder to another space; true if it changed.
pub fn set_workspace(fs: &mut [Value], id: &str, ws: &str) -> bool {
    match find_mut(fs, id) {
        Some(f) if ws_of(f) != ws => {
            f["workspace"] = json!(ws);
            true
        }
        _ => false,
    }
}

/// Drop every folder of a space (the space was deleted).
pub fn drop_workspace(fs: &mut Vec<Value>, ws: &str) {
    fs.retain(|f| ws_of(f) != ws);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(fs: &[Value]) -> Vec<String> {
        fs.iter().map(fid).collect()
    }

    #[test]
    fn create_names_and_nests() {
        let mut fs = Vec::new();
        let mut seq = 1;
        let a = create(&mut fs, &mut seq, None, "1", None);
        assert_eq!(a, "f1");
        assert_eq!(fs[0], json!({"id": "f1", "name": "New Folder", "collapsed": false, "workspace": "1"}));
        let long = "x".repeat(50);
        let b = create(&mut fs, &mut seq, Some(&long), "1", Some("f1"));
        assert_eq!(fs[1]["name"].as_str().unwrap().len(), 40);
        assert_eq!(fs[1]["parent"], "f1");
        assert_eq!(depth(&fs, &b), 1);
        // Chain to the cap: the next one lands at the root.
        let mut last = b;
        for _ in 0..3 {
            last = create(&mut fs, &mut seq, Some("n"), "1", Some(&last));
        }
        assert_eq!(depth(&fs, &last), 4);
        let root = create(&mut fs, &mut seq, Some("deep"), "1", Some(&last));
        assert_eq!(depth(&fs, &root), 0);
        assert_eq!(next_seq(&fs), seq);
    }

    #[test]
    fn rename_icon_toggle() {
        let mut fs = vec![json!({"id": "f1", "name": "A", "collapsed": false, "workspace": "1"})];
        assert!(!rename(&mut fs, "f1", "   "));
        assert!(rename(&mut fs, "f1", "  Work "));
        assert_eq!(fs[0]["name"], "Work");
        assert!(set_icon(&mut fs, "f1", "123456789"));
        assert_eq!(fs[0]["icon"], "12345678");
        assert!(set_icon(&mut fs, "f1", ""));
        assert_eq!(fs[0]["icon"], Value::Null);
        assert!(toggle(&mut fs, "f1", None));
        assert_eq!(fs[0]["collapsed"], true);
        assert!(toggle(&mut fs, "f1", Some(true)));
        assert_eq!(fs[0]["collapsed"], true);
        assert!(!toggle(&mut fs, "nope", None));
    }

    #[test]
    fn reorder_keeps_other_spaces() {
        let mut fs = vec![
            json!({"id": "f1", "workspace": "1"}),
            json!({"id": "f2", "workspace": "2"}),
            json!({"id": "f3", "workspace": "1"}),
        ];
        assert!(!reorder(&mut fs, "1", &["f3".into()]), "stale list");
        assert!(reorder(&mut fs, "1", &["f3".into(), "f1".into()]));
        assert_eq!(ids(&fs), ["f3", "f2", "f1"]);
    }

    #[test]
    fn reparent_rules() {
        let mut fs = vec![
            json!({"id": "f1", "workspace": "1"}),
            json!({"id": "f2", "workspace": "1", "parent": "f1"}),
            json!({"id": "f3", "workspace": "2"}),
        ];
        assert!(!reparent(&mut fs, "f1", Some("f2")), "cycle");
        assert!(!reparent(&mut fs, "f1", Some("f1")), "self");
        assert!(!reparent(&mut fs, "f1", Some("f3")), "other space");
        assert!(reparent(&mut fs, "f2", None));
        assert!(fs[1].get("parent").is_none());
        assert!(!reparent(&mut fs, "f2", None), "already at root");
        assert!(reparent(&mut fs, "f1", Some("f2")));
        assert_eq!(fs[0]["parent"], "f2");
    }

    #[test]
    fn delete_unpacks_children() {
        let mut fs = vec![
            json!({"id": "f1", "workspace": "1"}),
            json!({"id": "f2", "workspace": "1", "parent": "f1"}),
            json!({"id": "f3", "workspace": "1", "parent": "f2"}),
        ];
        assert!(delete(&mut fs, "f2"));
        assert_eq!(ids(&fs), ["f1", "f3"]);
        assert_eq!(fs[1]["parent"], "f1");
        assert!(delete(&mut fs, "f1"));
        assert!(fs[0].get("parent").is_none());
        assert!(!delete(&mut fs, "f1"));
    }

    #[test]
    fn move_and_drop_space() {
        let mut fs = vec![json!({"id": "f1", "workspace": "1"}), json!({"id": 7, "workspace": 2})];
        assert!(set_workspace(&mut fs, "f1", "2"));
        assert!(!set_workspace(&mut fs, "f1", "2"));
        assert_eq!(for_workspace(&fs, "2")[1]["id"], 7);
        assert_eq!(for_workspace(&fs, "2").len(), 2);
        drop_workspace(&mut fs, "2");
        assert!(fs.is_empty());
    }
}
