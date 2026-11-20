//! One tab's back/forward history. Entries are indexed `0..=max_index` with a
//! cursor at the page being shown; a new entry after going back drops the
//! forward branch. Redirect-like changes (`/` ↔ `/index.html`, tracking-only
//! queries, a changed fragment) REPLACE the current entry unless the page
//! pushed it itself (`exact`). The blank-tab sentinel `newtab` at the root is
//! never offered as a Back target.

use std::collections::HashMap;

use crate::web;

/// The blank-tab sentinel.
pub const NEWTAB: &str = "newtab";

/// One entry of a [`HistorySnapshot`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryEntry {
    /// The URL or internal token.
    pub data: String,
    pub index: usize,
    pub title: Option<String>,
}

/// What `getHistory` returns (for the back/forward long-press list).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistorySnapshot {
    pub current_index: usize,
    pub max_index: usize,
    pub entries: Vec<HistoryEntry>,
    pub size: usize,
}

/// An entry to restore from a saved session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreEntry {
    pub url: String,
    pub title: Option<String>,
}

impl From<&str> for RestoreEntry {
    fn from(url: &str) -> Self {
        Self { url: url.into(), title: None }
    }
}

/// A tab's history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TabHistory {
    entries: Vec<String>,
    current: usize,
    titles: HashMap<usize, String>,
}

impl Default for TabHistory {
    fn default() -> Self {
        Self::new(NEWTAB)
    }
}

impl TabHistory {
    /// A fresh history holding one entry.
    pub fn new(initial_url: &str) -> Self {
        Self { entries: vec![initial_url.into()], current: 0, titles: HashMap::new() }
    }

    /// Rebuild from a saved session (oldest first). Empty entries are skipped;
    /// `None` when nothing is left. The current index is clamped.
    pub fn restore(entries: &[RestoreEntry], current_index: i64) -> Option<Self> {
        let list: Vec<&RestoreEntry> = entries.iter().filter(|e| !e.url.is_empty()).collect();
        if list.is_empty() {
            return None;
        }
        let mut titles = HashMap::new();
        for (i, e) in list.iter().enumerate() {
            if let Some(t) = e.title.as_ref().filter(|t| !t.is_empty()) {
                titles.insert(i, t.clone());
            }
        }
        let current = current_index.clamp(0, list.len() as i64 - 1) as usize;
        Some(Self { entries: list.iter().map(|e| e.url.clone()).collect(), current, titles })
    }

    /// Record the title of the entry being shown.
    pub fn set_current_title(&mut self, title: &str) {
        if !title.is_empty() {
            self.titles.insert(self.current, title.into());
        }
    }

    /// Record a navigation. `exact`: the page pushed this entry itself
    /// (pushState / a `#fragment` link), so it is its own step even when it
    /// looks like the current address.
    pub fn add_entry(&mut self, url: &str, exact: bool) {
        let current = &self.entries[self.current];
        if current == url {
            return;
        }
        if !exact && is_similar_url(current, url) {
            self.replace_current_entry(url);
            return;
        }
        if self.current < self.max_index() {
            self.entries.truncate(self.current + 1);
            self.titles.retain(|&i, _| i <= self.current);
        }
        self.entries.push(url.into());
        self.current += 1;
    }

    /// Replace the entry being shown (its title is kept).
    pub fn replace_current_entry(&mut self, url: &str) {
        self.entries[self.current] = url.into();
    }

    /// Back is offered unless the entry behind is the `newtab` root.
    pub fn can_go_back(&self) -> bool {
        self.current > 0 && self.entries[self.current - 1] != NEWTAB
    }

    pub fn can_go_forward(&self) -> bool {
        self.current < self.max_index()
    }

    /// Step back; returns the entry to load.
    pub fn go_back(&mut self) -> Option<String> {
        if !self.can_go_back() {
            return None;
        }
        self.current -= 1;
        Some(self.entries[self.current].clone())
    }

    /// Step forward; returns the entry to load.
    pub fn go_forward(&mut self) -> Option<String> {
        if !self.can_go_forward() {
            return None;
        }
        self.current += 1;
        Some(self.entries[self.current].clone())
    }

    /// Jump straight to an entry (the long-press list).
    pub fn go_to_index(&mut self, index: usize) -> Option<String> {
        let url = self.entries.get(index)?.clone();
        self.current = index;
        Some(url)
    }

    pub fn current_url(&self) -> &str {
        &self.entries[self.current]
    }

    pub fn current_index(&self) -> usize {
        self.current
    }

    pub fn max_index(&self) -> usize {
        self.entries.len() - 1
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Never true: a history always holds at least one entry.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn title(&self, index: usize) -> Option<&str> {
        self.titles.get(&index).map(String::as_str)
    }

    /// Snapshot of every entry with its title.
    pub fn get_history(&self) -> HistorySnapshot {
        HistorySnapshot {
            current_index: self.current,
            max_index: self.max_index(),
            entries: self
                .entries
                .iter()
                .enumerate()
                .map(|(i, d)| HistoryEntry { data: d.clone(), index: i, title: self.titles.get(&i).cloned() })
                .collect(),
            size: self.entries.len(),
        }
    }
}

fn is_tracking_only(search: &str) -> bool {
    let b = search.as_bytes();
    if b.is_empty() || !(b[0] == b'?' || b[0] == b'&') {
        return false;
    }
    ["utm_", "fbclid", "gclid", "ref=", "source="].iter().any(|p| search[1..].starts_with(p))
}

/// Whether `b` is a redirect-like variant of `a` that should replace it rather
/// than become its own history step.
pub fn is_similar_url(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() || a == b {
        return a == b;
    }
    let (Some(u1), Some(u2)) = (web::parse(a), web::parse(b)) else { return false };
    let h1 = web::hostname(&u1);
    let h2 = web::hostname(&u2);
    if web::strip_www(&h1) != web::strip_www(&h2) {
        return false;
    }
    let (p1, p2) = (web::pathname(&u1), web::pathname(&u2));
    let (s1, s2) = (web::search(&u1), web::search(&u2));
    if s1.contains("q=") || s2.contains("q=") {
        return false;
    }
    if p1 != p2 {
        return matches!((p1.as_str(), p2.as_str()), ("/", "") | ("", "/") | ("/", "/index.html") | ("/index.html", "/"));
    }
    if s1.is_empty() && s2.is_empty() {
        return true;
    }
    if s1 != s2 {
        return (s1.is_empty() && is_tracking_only(&s2)) || (s2.is_empty() && is_tracking_only(&s1));
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn titled(u: &str, t: &str) -> RestoreEntry {
        RestoreEntry { url: u.into(), title: Some(t.into()) }
    }

    #[test]
    fn restore_rebuilds_walkable_tree() {
        let mut h = TabHistory::restore(
            &[titled("https://a.example", "A"), titled("https://b.example", "B"), titled("https://c.example", "C")],
            2,
        )
        .unwrap();
        assert_eq!(h.current_url(), "https://c.example");
        assert!(h.can_go_back());
        assert!(!h.can_go_forward());
        assert_eq!(h.go_back().as_deref(), Some("https://b.example"));
        assert_eq!(h.go_back().as_deref(), Some("https://a.example"));
        assert_eq!(h.go_back(), None);
        assert_eq!(h.go_forward().as_deref(), Some("https://b.example"));
    }

    #[test]
    fn restore_clamps_index() {
        let h = TabHistory::restore(&["https://a.example".into(), "https://b.example".into()], 99).unwrap();
        assert_eq!(h.current_url(), "https://b.example");
        assert!(TabHistory::restore(&["".into()], 0).is_none());
    }

    #[test]
    fn restore_keeps_titles() {
        let h = TabHistory::restore(&[titled("https://a.example", "Alpha"), titled("https://b.example", "Beta")], 1).unwrap();
        let titles: Vec<_> = h.get_history().entries.into_iter().map(|e| e.title.unwrap()).collect();
        assert_eq!(titles, ["Alpha", "Beta"]);
    }

    #[test]
    fn new_entry_truncates_forward() {
        let mut h = TabHistory::restore(&["https://a.example".into(), "https://b.example".into(), "https://c.example".into()], 2).unwrap();
        h.go_back();
        h.add_entry("https://d.example", false);
        assert!(!h.can_go_forward());
        assert_eq!(h.current_url(), "https://d.example");
        assert_eq!(h.len(), 3);
    }

    #[test]
    fn fragment_push_is_own_entry_redirect_folds() {
        let mut h = TabHistory::new("newtab");
        h.add_entry("https://app.example/p", false);
        h.add_entry("https://app.example/p#a", true);
        h.add_entry("https://app.example/p#b", true);
        let data: Vec<_> = h.get_history().entries.into_iter().map(|e| e.data).collect();
        assert_eq!(data, ["newtab", "https://app.example/p", "https://app.example/p#a", "https://app.example/p#b"]);
        assert_eq!(h.go_back().as_deref(), Some("https://app.example/p#a"));

        let mut g = TabHistory::new("newtab");
        g.add_entry("https://site.example/", false);
        g.add_entry("https://site.example/index.html", false);
        assert_eq!(g.get_history().entries.len(), 2);
    }

    #[test]
    fn newtab_root_is_not_a_back_target() {
        let mut h = TabHistory::new("newtab");
        h.add_entry("https://a.example/", false);
        assert!(!h.can_go_back());
        assert_eq!(h.go_back(), None);
        assert_eq!(h.go_to_index(0).as_deref(), Some("newtab"));
        assert!(h.can_go_forward());
        assert_eq!(h.go_to_index(9), None);
    }

    #[test]
    fn similar_url_rules() {
        assert!(is_similar_url("https://www.x.com/", "https://x.com/index.html"));
        assert!(is_similar_url("https://x.com/a", "https://x.com/a?utm_source=y"));
        assert!(!is_similar_url("https://x.com/a?b=1", "https://x.com/a?b=2"));
        assert!(!is_similar_url("https://x.com/s", "https://x.com/s?q=cats"));
        assert!(!is_similar_url("https://x.com/a", "https://x.com/b"));
        assert!(!is_similar_url("https://x.com/", "https://y.com/"));
        assert!(!is_similar_url("newtab", "https://x.com/"));
        assert!(is_similar_url("https://x.com/a#1", "https://x.com/a#2"));
    }

    #[test]
    fn titles_follow_entries() {
        let mut h = TabHistory::new("https://a.example/");
        h.set_current_title("A");
        h.add_entry("https://b.example/", false);
        h.set_current_title("B");
        h.go_back();
        h.add_entry("https://c.example/", false);
        assert_eq!(h.title(0), Some("A"));
        assert_eq!(h.title(1), None, "a stale title never sticks to a new page");
    }
}
