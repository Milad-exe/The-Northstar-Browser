//! Recently closed tabs and windows, newest first, so any of them can be
//! brought back. Tabs come from the window's own closed-tab stack (owned by the
//! caller); windows closed BY HAND while others stay open are recorded here.
//! Private windows record nothing and list nothing. In memory only.

use crate::i18n::{fill, I18n};
use crate::web;

/// Closed windows kept.
pub const MAX_WINDOWS: usize = 10;
/// Rows in the menu.
pub const MAX_ROWS: usize = 10;

/// An entry of a window's closed-tab stack (oldest first).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ClosedTab {
    pub url: String,
    pub title: String,
    /// Milliseconds since the epoch.
    pub closed_at: u64,
}

/// A tab of a window being closed, in creation order.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OpenTab {
    pub url: String,
    /// The page title; empty falls back to the URL.
    pub title: String,
    pub private: bool,
}

/// A page saved with a closed window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedTab {
    pub url: String,
    pub title: String,
}

/// A recorded window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClosedWindow {
    /// Stable identity for reopening.
    pub id: u64,
    pub tabs: Vec<SavedTab>,
    pub closed_at: u64,
}

/// One row of the newest-first list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Entry<'a> {
    /// `index` is the position in the caller's closed-tab stack.
    Tab { index: usize, tab: &'a ClosedTab },
    Window(&'a ClosedWindow),
}

/// What a menu row does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MenuAction {
    /// Reopen the closed tab at this position of the stack.
    ReopenTab(usize),
    /// Reopen the recorded window with this id (see [`RecentlyClosed::take_window`]).
    ReopenWindow(u64),
}

/// A row of the "Recently closed" menu.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MenuRow {
    Item {
        label: String,
        accelerator: Option<&'static str>,
        enabled: bool,
        /// Host whose cached favicon to show (never fetched).
        icon_host: Option<String>,
        action: Option<MenuAction>,
    },
    Separator,
}

fn is_web(u: &str) -> bool {
    web::starts_with_ci(u, "http:") || web::starts_with_ci(u, "https:")
}

/// A title short enough for a menu row (`n` characters, ellipsis included).
pub fn clip(s: &str, n: usize) -> String {
    let t = s.trim();
    if t.chars().count() > n {
        let head: String = t.chars().take(n.saturating_sub(1)).collect();
        format!("{}…", head.trim_end())
    } else {
        t.to_string()
    }
}

fn tr(i18n: Option<&I18n>, key: &str, fallback: &str, vars: &[(&str, &str)]) -> String {
    if let Some(i) = i18n {
        let v = i.t_vars(key, vars);
        if !v.is_empty() && v != key {
            return v;
        }
    }
    fill(fallback, vars)
}

fn icon_host(url: &str) -> Option<String> {
    web::parse(url).map(|u| web::host(&u)).filter(|h| !h.is_empty())
}

/// The closed-window store.
#[derive(Debug, Clone, Default)]
pub struct RecentlyClosed {
    windows: Vec<ClosedWindow>,
    next_id: u64,
}

impl RecentlyClosed {
    pub fn new() -> Self {
        Self::default()
    }

    /// Recorded windows, oldest first.
    pub fn windows(&self) -> &[ClosedWindow] {
        &self.windows
    }

    /// Record a window being closed by hand. Private tabs and non-web pages are
    /// left out; a private window, or one with nothing left, records nothing.
    /// Returns the new window's id.
    pub fn record_window(&mut self, tabs: &[OpenTab], private_window: bool, now: u64) -> Option<u64> {
        if private_window {
            return None;
        }
        let list: Vec<SavedTab> = tabs
            .iter()
            .filter(|t| !t.private && is_web(&t.url))
            .map(|t| SavedTab {
                url: t.url.clone(),
                title: if t.title.is_empty() { t.url.clone() } else { t.title.clone() },
            })
            .collect();
        if list.is_empty() {
            return None;
        }
        self.next_id += 1;
        self.windows.push(ClosedWindow { id: self.next_id, tabs: list, closed_at: now });
        while self.windows.len() > MAX_WINDOWS {
            self.windows.remove(0);
        }
        Some(self.next_id)
    }

    /// Remove and return a recorded window, to reopen it.
    pub fn take_window(&mut self, id: u64) -> Option<ClosedWindow> {
        let at = self.windows.iter().position(|w| w.id == id)?;
        Some(self.windows.remove(at))
    }

    /// Newest-first rows for a window: its closed web tabs and every closed
    /// window, at most [`MAX_ROWS`]. Ties keep stack order (newest last → first).
    pub fn entries<'a>(&'a self, closed_tabs: &'a [ClosedTab], private_window: bool) -> Vec<Entry<'a>> {
        if private_window {
            return Vec::new();
        }
        let mut out: Vec<(u64, usize, Entry<'a>)> = Vec::new();
        for (index, tab) in closed_tabs.iter().enumerate().filter(|(_, t)| is_web(&t.url)) {
            out.push((tab.closed_at, out.len(), Entry::Tab { index, tab }));
        }
        for w in &self.windows {
            out.push((w.closed_at, out.len(), Entry::Window(w)));
        }
        out.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
        out.into_iter().take(MAX_ROWS).map(|(_, _, e)| e).collect()
    }

    /// The menu: "Reopen closed tab", then the list (or "Nothing closed yet").
    pub fn template(&self, closed_tabs: &[ClosedTab], private_window: bool, i18n: Option<&I18n>) -> Vec<MenuRow> {
        let rows = self.entries(closed_tabs, private_window);
        let last_tab = closed_tabs.iter().rposition(|t| is_web(&t.url));
        let mut out = vec![MenuRow::Item {
            label: tr(i18n, "closed.reopenTab", "Reopen closed tab", &[]),
            accelerator: Some("CmdOrCtrl+Shift+T"),
            enabled: last_tab.is_some(),
            icon_host: None,
            action: last_tab.map(MenuAction::ReopenTab),
        }];
        out.push(MenuRow::Separator);
        if rows.is_empty() {
            out.push(MenuRow::Item {
                label: tr(i18n, "closed.empty", "Nothing closed yet", &[]),
                accelerator: None,
                enabled: false,
                icon_host: None,
                action: None,
            });
            return out;
        }
        for e in rows {
            let row = match e {
                Entry::Tab { index, tab } => MenuRow::Item {
                    label: clip(if tab.title.is_empty() { &tab.url } else { &tab.title }, 48),
                    accelerator: None,
                    enabled: true,
                    icon_host: icon_host(&tab.url),
                    action: Some(MenuAction::ReopenTab(index)),
                },
                Entry::Window(w) => {
                    let n = w.tabs.len();
                    let label = if n == 1 {
                        let title = clip(&w.tabs[0].title, 44);
                        tr(i18n, "closed.window1", "Window: {title}", &[("title", &title)])
                    } else {
                        let title = clip(&w.tabs[0].title, 36);
                        let more = (n - 1).to_string();
                        tr(i18n, "closed.windowN", "Window: {title} and {more} more", &[("title", &title), ("more", &more)])
                    };
                    MenuRow::Item {
                        label,
                        accelerator: None,
                        enabled: true,
                        icon_host: icon_host(&w.tabs[0].url),
                        action: Some(MenuAction::ReopenWindow(w.id)),
                    }
                }
            };
            out.push(row);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(url: &str, title: &str) -> OpenTab {
        OpenTab { url: url.into(), title: title.into(), private: false }
    }
    fn closed(url: &str, at: u64) -> ClosedTab {
        ClosedTab { url: url.into(), title: String::new(), closed_at: at }
    }
    fn label(r: &MenuRow) -> &str {
        match r {
            MenuRow::Item { label, .. } => label,
            MenuRow::Separator => "-",
        }
    }

    #[test]
    fn records_web_tabs_only_and_caps() {
        let mut rc = RecentlyClosed::new();
        let mut p = open("https://p.com/", "P");
        p.private = true;
        assert!(rc.record_window(&[open("newtab", ""), p.clone()], false, 1).is_none());
        assert!(rc.record_window(&[open("https://a.com/", "")], true, 1).is_none());
        let id = rc.record_window(&[open("https://a.com/", ""), p, open("file:///x", "X")], false, 2).unwrap();
        assert_eq!(rc.windows()[0].tabs, vec![SavedTab { url: "https://a.com/".into(), title: "https://a.com/".into() }]);
        for i in 0..12 {
            rc.record_window(&[open("https://b.com/", "B")], false, 10 + i);
        }
        assert_eq!(rc.windows().len(), MAX_WINDOWS);
        assert!(rc.take_window(id).is_none(), "the oldest fell off");
    }

    #[test]
    fn entries_newest_first_with_stable_ties() {
        let mut rc = RecentlyClosed::new();
        let w = rc.record_window(&[open("https://w.com/", "W")], false, 5).unwrap();
        let tabs = [closed("https://a.com/", 3), closed("https://b.com/", 5), closed("newtab", 9), closed("https://c.com/", 5)];
        let got: Vec<String> = rc
            .entries(&tabs, false)
            .into_iter()
            .map(|e| match e {
                Entry::Tab { tab, .. } => tab.url.clone(),
                Entry::Window(win) => format!("window {}", win.id),
            })
            .collect();
        assert_eq!(got, vec![format!("window {w}"), "https://c.com/".into(), "https://b.com/".into(), "https://a.com/".into()]);
        assert!(rc.entries(&tabs, true).is_empty(), "a private window lists nothing");
    }

    #[test]
    fn template_rows() {
        let mut rc = RecentlyClosed::new();
        let empty = rc.template(&[], false, None);
        assert_eq!(empty.iter().map(label).collect::<Vec<_>>(), ["Reopen closed tab", "-", "Nothing closed yet"]);
        assert!(matches!(empty[0], MenuRow::Item { enabled: false, .. }));
        rc.record_window(&[open("https://w.com/", "Work"), open("https://x.com/", "X"), open("https://y.com/", "Y")], false, 9);
        rc.record_window(&[open("https://solo.com/", &"S".repeat(60))], false, 10);
        let tabs = [ClosedTab { url: "https://a.com/".into(), title: "Alpha".into(), closed_at: 1 }];
        let rows = rc.template(&tabs, false, None);
        let labels: Vec<_> = rows.iter().map(label).collect();
        assert_eq!(labels[2], format!("Window: {}…", "S".repeat(43)));
        assert_eq!(labels[3], "Window: Work and 2 more");
        assert_eq!(labels[4], "Alpha");
        assert!(matches!(&rows[0], MenuRow::Item { enabled: true, action: Some(MenuAction::ReopenTab(0)), .. }));
        assert!(matches!(&rows[4], MenuRow::Item { icon_host: Some(h), .. } if h == "a.com"));
    }

    #[test]
    fn template_uses_catalogue() {
        let (i18n, _) = I18n::load_dir(&std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../locales"));
        let rows = RecentlyClosed::new().template(&[], false, Some(&i18n));
        assert_eq!(label(&rows[0]), i18n.t("closed.reopenTab"));
    }

    #[test]
    fn clip_lengths() {
        assert_eq!(clip("  short ", 48), "short");
        assert_eq!(clip("abcdef", 4), "abc…");
        assert_eq!(clip("ab  cdef", 4), "ab…");
    }
}
