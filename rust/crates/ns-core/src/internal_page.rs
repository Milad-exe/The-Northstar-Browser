//! Internal pages (`northstar://settings`, `…/history`, `…/bookmarks`,
//! `…/home`) and the translations between a typed `northstar://` URL, the
//! short TOKEN stored for a tab (`settings/appearance`), and the URL the page
//! is actually served from.
//!
//! In the native build every internal page is served from
//! [`INTERNAL_ORIGIN`] at `/renderer/<Page>/index.html`; a Settings section
//! travels as the fragment (`#appearance`). The blank-tab sentinel `newtab` is
//! NOT a page.

use std::path::{Component, Path, PathBuf};

use crate::web;

/// Origin the native build serves internal pages from.
pub const INTERNAL_ORIGIN: &str = "http://northstar.localhost";

/// An internal page type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InternalPage {
    pub token: &'static str,
    /// Path relative to the app root, e.g. `renderer/Settings/index.html`.
    pub file: &'static str,
    pub title: &'static str,
}

/// All internal pages.
pub const INTERNAL_PAGES: [InternalPage; 4] = [
    InternalPage { token: "settings", file: "renderer/Settings/index.html", title: "Settings" },
    InternalPage { token: "history", file: "renderer/History/index.html", title: "History" },
    InternalPage { token: "bookmarks", file: "renderer/Bookmarks/index.html", title: "Bookmarks" },
    InternalPage { token: "home", file: "renderer/NewTab/index.html", title: "New tab" },
];

/// Settings sections, in sidebar order. `general` is the default.
pub const SETTINGS_SECTIONS: [&str; 10] =
    ["general", "appearance", "focus", "privacy", "profiles", "passwords", "extensions", "data", "import", "about"];

/// The page for a type token (`settings`, `home`, …).
pub fn page(kind: &str) -> Option<&'static InternalPage> {
    INTERNAL_PAGES.iter().find(|p| p.token == kind)
}

/// A parsed internal address: the page type and (Settings only) a section.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Parsed {
    pub kind: &'static str,
    pub section: Option<String>,
}

fn parse_type_section(body: &str) -> Option<Parsed> {
    let (a, b) = match body.split_once('/') {
        Some((a, b)) => (a, Some(b)),
        None => (body, None),
    };
    let letters = |s: &str| !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphabetic());
    if !letters(a) || b.is_some_and(|b| !letters(b)) {
        return None;
    }
    let p = page(&a.to_ascii_lowercase())?;
    let section = b
        .map(str::to_ascii_lowercase)
        .filter(|s| p.token == "settings" && SETTINGS_SECTIONS.contains(&s.as_str()));
    Some(Parsed { kind: p.token, section })
}

/// Parse a typed `northstar://type[/section][/]` URL (case-insensitive).
pub fn parse_northstar_url(raw: &str) -> Option<Parsed> {
    let s = raw.trim();
    if !web::starts_with_ci(s, "northstar://") {
        return None;
    }
    let body = &s["northstar://".len()..];
    // `([a-z]+)(?:/([a-z]+))?/?` — one optional trailing slash.
    let body = body.strip_suffix('/').unwrap_or(body);
    parse_type_section(body)
}

/// Parse a bare stored token (`history`, `settings/appearance`).
pub fn parse_internal_token(raw: &str) -> Option<Parsed> {
    parse_type_section(raw.trim())
}

/// The stored/display token for an internal tab from the URL it loaded
/// (`settings`, `settings/appearance`, `home`, …). Matches on the page's
/// `/<Page>/index.html` path; for Settings the fragment names the section and
/// `general` stays the bare `settings`.
pub fn internal_token_for(page_url: &str) -> Option<String> {
    let kind = if page_url.contains("/Settings/index.html") {
        "settings"
    } else if page_url.contains("/Bookmarks/index.html") {
        "bookmarks"
    } else if page_url.contains("/History/index.html") {
        "history"
    } else if page_url.contains("/NewTab/index.html") {
        "home"
    } else {
        return None;
    };
    let mut section = String::new();
    if kind == "settings" {
        if let Some(u) = web::parse(page_url) {
            section = web::hash(&u).trim_start_matches('#').to_lowercase();
            // `hash` stays percent-encoded but sections are plain letters.
        }
        if !SETTINGS_SECTIONS.contains(&section.as_str()) || section == "general" {
            section.clear();
        }
    }
    Some(if section.is_empty() { kind.to_string() } else { format!("{kind}/{section}") })
}

/// A history entry that is an internal page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryEntry {
    pub kind: &'static str,
    pub section: Option<String>,
    pub file: &'static str,
    /// The page runs on the general preload, so a tab can load it in its own
    /// view (Back onto the new-tab page). Settings cannot.
    pub in_place: bool,
}

/// Resolve a history-tree entry (`home`, `northstar://home`,
/// `settings/privacy`) to its page; `None` for web URLs and `newtab`.
pub fn internal_history_entry(raw: &str) -> Option<HistoryEntry> {
    let p = parse_northstar_url(raw).or_else(|| parse_internal_token(raw))?;
    let file = page(p.kind)?.file;
    Some(HistoryEntry { kind: p.kind, section: p.section, file, in_place: p.kind != "settings" })
}

/// The URL an internal page token is served from in the native build:
/// `settings/privacy` → `http://northstar.localhost/renderer/Settings/index.html#privacy`.
/// Accepts a token or a typed `northstar://` URL.
pub fn page_url(token: &str) -> Option<String> {
    let p = parse_northstar_url(token).or_else(|| parse_internal_token(token))?;
    let file = page(p.kind)?.file;
    Some(match p.section {
        Some(s) => format!("{INTERNAL_ORIGIN}/{file}#{s}"),
        None => format!("{INTERNAL_ORIGIN}/{file}"),
    })
}

/// The token for a URL served from [`INTERNAL_ORIGIN`]; `None` for any other
/// origin or a path that is not an internal page.
pub fn token_for_url(url: &str) -> Option<String> {
    let u = web::parse(url)?;
    if web::origin(&u) != INTERNAL_ORIGIN {
        return None;
    }
    let path = u.path().trim_start_matches('/');
    INTERNAL_PAGES.iter().find(|p| p.file == path)?;
    internal_token_for(u.as_str())
}

// ── Which preload a page gets ─────────────────────────────────────────────────

/// The script set a page view is created with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Preload {
    /// The privileged Settings bridge (passwords, extension management).
    Settings,
    /// The general, unprivileged bridge every other page gets.
    General,
}

fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn is_inside(child: &Path, dir: &Path) -> bool {
    let (c, d) = (normalize(child), normalize(dir));
    if cfg!(windows) {
        let lc = c.to_string_lossy().to_lowercase().replace('/', "\\");
        let ld = d.to_string_lossy().to_lowercase().replace('/', "\\");
        let ld = ld.trim_end_matches('\\');
        lc == ld || lc.starts_with(&format!("{ld}\\"))
    } else {
        c.starts_with(&d)
    }
}

/// Which preload a page gets. The privileged one goes ONLY to the Settings
/// page: the `settings` type token, the Settings page on [`INTERNAL_ORIGIN`],
/// or (when `app_root` is given) a `file:` URL / absolute path inside
/// `<app_root>/renderer/Settings`. Never from a substring of an arbitrary URL.
pub fn preload_for_page(kind: &str, app_root: Option<&Path>) -> Preload {
    if kind == "settings" {
        return Preload::Settings;
    }
    if let Some(u) = web::parse(kind) {
        if u.scheme() == "http" && web::origin(&u) == INTERNAL_ORIGIN {
            // The parser has already resolved any `..` / `%2e%2e` segments.
            if u.path() == "/renderer/Settings" || u.path().starts_with("/renderer/Settings/") {
                return Preload::Settings;
            }
            return Preload::General;
        }
    }
    let Some(root) = app_root else { return Preload::General };
    let settings_dir = root.join("renderer").join("Settings");
    let file_path: Option<PathBuf> = if kind.starts_with("file:") {
        web::parse(kind).and_then(|u| u.to_file_path().ok())
    } else if Path::new(kind).is_absolute() {
        Some(PathBuf::from(kind))
    } else {
        None
    };
    match file_path {
        Some(p) if is_inside(&p, &settings_dir) => Preload::Settings,
        _ => Preload::General,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_routes_to_ntp_newtab_untouched() {
        assert_eq!(parse_northstar_url("northstar://home"), Some(Parsed { kind: "home", section: None }));
        assert_eq!(parse_internal_token("home"), Some(Parsed { kind: "home", section: None }));
        assert!(page("home").unwrap().file.contains("NewTab"));
        assert_eq!(parse_internal_token("newtab"), None);
        assert_eq!(internal_token_for("file:///x/renderer/NewTab/index.html").as_deref(), Some("home"));
    }

    #[test]
    fn northstar_urls_parse() {
        assert_eq!(
            parse_northstar_url(" NorthStar://Settings/Appearance/ "),
            Some(Parsed { kind: "settings", section: Some("appearance".into()) })
        );
        assert_eq!(parse_northstar_url("northstar://history/privacy"), Some(Parsed { kind: "history", section: None }));
        assert_eq!(parse_northstar_url("northstar://settings/bogus").unwrap().section, None);
        assert_eq!(parse_northstar_url("northstar://nope"), None);
        assert_eq!(parse_northstar_url("northstar://settings//"), None);
        assert_eq!(parse_internal_token("settings/privacy/x"), None);
    }

    #[test]
    fn history_entries_resolve() {
        let h = internal_history_entry("home").unwrap();
        assert_eq!(h.kind, "home");
        assert!(h.file.contains("NewTab/index.html"));
        assert!(h.in_place);
        assert!(internal_history_entry("history").unwrap().in_place);
        let s = internal_history_entry("settings/privacy").unwrap();
        assert!(!s.in_place);
        assert_eq!(s.section.as_deref(), Some("privacy"));
        assert_eq!(internal_history_entry("northstar://home").unwrap().kind, "home");
        assert_eq!(internal_history_entry("https://example.com"), None);
        assert_eq!(internal_history_entry("newtab"), None);
    }

    #[test]
    fn tokens_round_trip_through_page_urls() {
        assert_eq!(page_url("home").as_deref(), Some("http://northstar.localhost/renderer/NewTab/index.html"));
        assert_eq!(
            page_url("settings/privacy").as_deref(),
            Some("http://northstar.localhost/renderer/Settings/index.html#privacy")
        );
        assert_eq!(page_url("northstar://bookmarks").as_deref(), Some("http://northstar.localhost/renderer/Bookmarks/index.html"));
        assert_eq!(page_url("newtab"), None);
        for t in ["home", "history", "bookmarks", "settings", "settings/privacy"] {
            assert_eq!(token_for_url(&page_url(t).unwrap()).as_deref(), Some(t));
        }
        assert_eq!(token_for_url("http://northstar.localhost/renderer/Settings/index.html#general").as_deref(), Some("settings"));
        assert_eq!(token_for_url("http://northstar.localhost/renderer/NewTab/index.html#private").as_deref(), Some("home"));
        assert_eq!(token_for_url("https://evil.com/renderer/Settings/index.html"), None);
        assert_eq!(token_for_url("http://northstar.localhost/renderer/Other/index.html"), None);
    }

    #[test]
    fn only_settings_gets_privileged_preload() {
        let root = std::env::temp_dir().join("ns-app-root");
        assert_eq!(preload_for_page("settings", Some(&root)), Preload::Settings);
        let file = url::Url::from_file_path(root.join("renderer").join("Settings").join("index.html")).unwrap();
        assert_eq!(preload_for_page(file.as_str(), Some(&root)), Preload::Settings);
        assert_eq!(
            preload_for_page("http://northstar.localhost/renderer/Settings/index.html", None),
            Preload::Settings
        );
    }

    #[test]
    fn remote_settings_path_never_privileged() {
        let root = std::env::temp_dir().join("ns-app-root");
        for k in [
            "https://evil.com/Settings/",
            "https://example.com/",
            "newtab",
            "http://evil.localhost/renderer/Settings/index.html",
            "http://northstar.localhost/renderer/Settings/../History/index.html",
            "http://northstar.localhost/renderer/Settingsx/index.html",
        ] {
            assert_eq!(preload_for_page(k, Some(&root)), Preload::General, "{k}");
        }
        let outside = url::Url::from_file_path(std::env::temp_dir().join("evil").join("renderer").join("Settings").join("index.html")).unwrap();
        assert_eq!(preload_for_page(outside.as_str(), Some(&root)), Preload::General);
        let escape = root.join("renderer").join("Settings").join("..").join("History").join("index.html");
        assert_eq!(preload_for_page(&escape.to_string_lossy(), Some(&root)), Preload::General);
    }
}
