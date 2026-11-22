//! The session snapshot of one window, as pure data: what
//! `Tabs.buildSerializableState()` (features/tabs.js) saves and what the
//! restore in features/window-manager.js brings back.

use ns_store::session::{Folder, TabState, WindowState};
use serde_json::Value;

/// What the snapshot needs to know about one tab.
#[derive(Debug, Clone, Default)]
pub struct SnapTab {
    pub idx: u32,
    /// A web URL or an internal token (`newtab`, `home`, `settings/…`).
    pub url: String,
    /// The title the row shows.
    pub title: String,
    pub pinned: bool,
    pub private: bool,
    pub workspace: String,
    pub folder: Option<String>,
    pub label: Option<String>,
    pub icon: Option<String>,
    pub home: Option<String>,
    /// Set when an Essential owns the tab: it comes back at this page.
    pub essential_home: Option<String>,
    /// The container the tab was opened in.
    pub container: Option<String>,
    /// Back/forward entries (url, title) and the current one (features/nav).
    pub history: Option<(Vec<(String, Option<String>)>, usize)>,
    /// The reading position (scrollY) the page last reported.
    pub scroll: u32,
}

/// A blank page carries nothing worth restoring.
pub fn is_blank(url: &str) -> bool {
    url.is_empty() || url == "newtab" || url == "home"
}

/// Build the window's saved state. `tabs` is in strip order. Only pinned tabs
/// are kept unless `persist_all`; private and blank tabs never are.
pub fn build(tabs: &[SnapTab], active: Option<u32>, persist_all: bool, workspace: &str, folders: &[Value]) -> WindowState {
    let selected: Vec<&SnapTab> = tabs
        .iter()
        .filter(|t| !t.private)
        .filter(|t| persist_all || t.pinned)
        .filter(|t| t.essential_home.is_some() || !is_blank(&t.url))
        .collect();
    let out: Vec<TabState> = selected
        .iter()
        .map(|t| TabState {
            url: t.essential_home.clone().unwrap_or_else(|| t.url.clone()),
            title: if t.title.is_empty() { "Untitled".into() } else { t.title.clone() },
            pinned: t.pinned,
            container: t.container.clone(),
            workspace: if t.workspace.is_empty() { "1".into() } else { t.workspace.clone() },
            folder: t.folder.clone().map(Value::String),
            label: t.label.clone(),
            icon: t.icon.clone(),
            home: t.home.clone(),
            // An Essential comes back at its home, not where its page was.
            scroll: if t.essential_home.is_some() { 0.0 } else { t.scroll as f64 },
            // An Essential comes back at its home, so its history does not.
            history: t.history.as_ref().filter(|_| t.essential_home.is_none()).map(|(e, _)| {
                e.iter().map(|(url, title)| ns_store::session::NavEntry { url: url.clone(), title: title.clone() }).collect()
            }),
            history_index: t.history.as_ref().filter(|_| t.essential_home.is_none()).map(|(_, i)| *i),
        })
        .collect();
    // The active tab's position within the SAVED list.
    let active_index = active.and_then(|a| selected.iter().position(|t| t.idx == a)).unwrap_or(0);
    WindowState {
        tabs: out,
        active_index,
        persist_all_tabs: persist_all,
        profile: Some(workspace.to_string()),
        active_workspace: Some(workspace.to_string()),
        folders: folders.iter().filter_map(|f| serde_json::from_value::<Folder>(f.clone()).ok()).collect(),
    }
}

/// The tabs of a saved window that should come back (blank pages dropped,
/// even from a file an older build wrote).
pub fn restorable(state: &WindowState) -> Vec<TabState> {
    state.tabs.iter().filter(|t| !is_blank(&t.url)).cloned().collect()
}

/// A saved tab's folder id, as a string.
pub fn folder_of(t: &TabState) -> Option<String> {
    t.folder.as_ref().map(super::folders::id_of).filter(|s| !s.is_empty())
}

/// Which restored tab to show: the saved active one if it is in the active
/// space, else that space's first. `created[i]` is the tab made for saved
/// tab `i`; `spaces[i]` its space.
pub fn focus(created: &[Option<u32>], spaces: &[String], active_index: usize, ws: &str) -> Option<u32> {
    let saved = created.get(active_index).copied().flatten().filter(|_| spaces.get(active_index).map(|s| s == ws).unwrap_or(false));
    saved.or_else(|| created.iter().zip(spaces).find(|(c, s)| c.is_some() && s.as_str() == ws).and_then(|(c, _)| *c))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tab(idx: u32, url: &str) -> SnapTab {
        SnapTab { idx, url: url.into(), title: format!("T{idx}"), workspace: "1".into(), ..Default::default() }
    }

    #[test]
    fn pinned_only_unless_persist_mode() {
        let mut a = tab(1, "https://a.example/");
        a.pinned = true;
        a.home = Some("https://a.example/home".into());
        let b = tab(2, "https://b.example/");
        let s = build(&[a.clone(), b.clone()], Some(2), false, "1", &[]);
        assert_eq!(s.tabs.len(), 1);
        assert_eq!(s.tabs[0].url, "https://a.example/");
        assert_eq!(s.tabs[0].home.as_deref(), Some("https://a.example/home"));
        assert!(s.tabs[0].pinned);
        assert_eq!(s.active_index, 0, "active tab not saved → 0");
        assert!(!s.persist_all_tabs);
        let s = build(&[a, b], Some(2), true, "1", &[]);
        assert_eq!(s.tabs.len(), 2);
        assert_eq!(s.active_index, 1);
        assert!(s.persist_all_tabs);
    }

    #[test]
    fn keeps_reading_position() {
        let mut a = tab(1, "https://a.example/");
        a.scroll = 640;
        let s = build(&[a], None, true, "1", &[]);
        assert_eq!(s.tabs[0].scroll, 640.0);
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["tabs"][0]["scroll"], 640.0);
    }

    #[test]
    fn never_private_or_blank() {
        let mut p = tab(1, "https://p.example/");
        p.private = true;
        p.pinned = true;
        let blank = tab(2, "newtab");
        let ntp = tab(3, "home");
        let mut ess = tab(4, "newtab");
        ess.essential_home = Some("https://mail.example/".into());
        let s = build(&[p, blank, ntp, ess], None, true, "2", &[]);
        assert_eq!(s.tabs.len(), 1);
        assert_eq!(s.tabs[0].url, "https://mail.example/", "an Essential comes back at its home");
        assert_eq!(s.tabs[0].scroll, 0.0);
        assert_eq!(s.active_workspace.as_deref(), Some("2"));
        assert_eq!(s.profile.as_deref(), Some("2"));
    }

    #[test]
    fn carries_folders_labels_and_spaces() {
        let mut a = tab(1, "https://a.example/");
        a.folder = Some("f2".into());
        a.label = Some("Mine".into());
        a.icon = Some("★".into());
        a.workspace = "3".into();
        let folders = [json!({"id": "f2", "name": "Work", "collapsed": true, "workspace": "3", "icon": "x"})];
        let s = build(&[a], Some(1), true, "3", &folders);
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["tabs"][0]["folder"], "f2");
        assert_eq!(v["tabs"][0]["label"], "Mine");
        assert_eq!(v["tabs"][0]["workspace"], "3");
        assert_eq!(v["folders"][0]["name"], "Work");
        assert_eq!(v["folders"][0]["icon"], "x", "unknown folder fields survive");
        assert_eq!(v["activeWorkspace"], "3");
        // And it reads back the way the restore sees it.
        let back: WindowState = serde_json::from_value(v).unwrap();
        assert_eq!(folder_of(&back.tabs[0]).as_deref(), Some("f2"));
        assert_eq!(back.space(), "3");
    }

    #[test]
    fn restore_drops_blank_and_focuses_in_space() {
        let st: WindowState = serde_json::from_value(json!({
            "tabs": [{"url": "newtab"}, {"url": "https://a/", "workspace": "2"}, {"url": "https://b/", "workspace": "1"}],
            "activeIndex": 0, "activeWorkspace": "1"
        }))
        .unwrap();
        let r = restorable(&st);
        assert_eq!(r.len(), 2);
        let created = [Some(10), Some(11)];
        let spaces: Vec<String> = r.iter().map(|t| t.workspace.clone()).collect();
        assert_eq!(focus(&created, &spaces, 0, "1"), Some(11), "saved active is in another space");
        assert_eq!(focus(&created, &spaces, 1, "1"), Some(11));
        assert_eq!(focus(&created, &spaces, 0, "2"), Some(10));
        assert_eq!(focus(&created, &spaces, 0, "9"), None);
    }
}
