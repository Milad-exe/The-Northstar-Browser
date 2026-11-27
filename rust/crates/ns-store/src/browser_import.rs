//! Import from another browser — detection and readers (features/import.js).
//!
//! Covers the browsers an import page is expected to find (each OS's own
//! folders: [`chromium_table`], [`firefox_bases`]; macOS and Linux written
//! but untested — no build there yet):
//! - **Chromium family** — Chrome (+ Beta/Dev/Canary), Edge (+ Beta/Dev),
//!   Brave (+ Beta), Vivaldi, Chromium, Opera, Opera GX. Every profile is
//!   listed with its display name from the browser's `Local State`.
//! - **Firefox** — every profile in `profiles.ini`, the active one first;
//!   bookmarks and history both come from `places.sqlite`.
//! - **Safari** (macOS) — `~/Library/Safari/Bookmarks.plist` and
//!   `History.db`. macOS shows that folder only to an app the user gave Full
//!   Disk Access; without it Safari is simply not listed.
//!
//! Bookmarks, history and (Chromium) user-added search engines are read off
//! disk. Passwords are deliberately not decrypted: every browser wraps them
//! with the OS keystore, so they come in through the CSV import instead.
//! A browser may hold a lock on its SQLite stores, so each is copied (with
//! its `-wal`/`-shm` sidecars) to a temp file, read, and the copies deleted.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};

use crate::{bookmarks::ImportNode, history::ImportVisit};

/// Whose folder layout to look in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Os {
    Windows,
    MacOs,
    Linux,
}

impl Os {
    pub const CURRENT: Os = if cfg!(windows) {
        Os::Windows
    } else if cfg!(target_os = "macos") {
        Os::MacOs
    } else {
        Os::Linux
    };
}

/// Where browsers keep their data. `from_env` for the real machine; tests
/// point it at a temp folder.
#[derive(Clone, Debug)]
pub struct Roots {
    /// Windows: %LOCALAPPDATA%; macOS: ~/Library/Application Support;
    /// Linux: $XDG_CONFIG_HOME (~/.config).
    pub local: PathBuf,
    /// Windows: %APPDATA%; macOS and Linux: the home folder.
    pub roaming: PathBuf,
    pub os: Os,
}

impl Roots {
    pub fn from_env() -> Roots {
        let os = Os::CURRENT;
        // A stand-in machine for tests and the smoke run, so they never read
        // the real browsers' data.
        if let Some(root) = std::env::var_os("NORTHSTAR_IMPORT_ROOT").map(PathBuf::from) {
            // Laid out as on Windows, whatever the OS: the fixtures are.
            return Roots { local: root.join("local"), roaming: root.join("roaming"), os: Os::Windows };
        }
        let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
        match os {
            Os::Windows => {
                let home = var("USERPROFILE").unwrap_or_default();
                Roots {
                    local: var("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData").join("Local")),
                    roaming: var("APPDATA").unwrap_or_else(|| home.join("AppData").join("Roaming")),
                    os,
                }
            }
            Os::MacOs => {
                let home = var("HOME").unwrap_or_default();
                Roots { local: home.join("Library").join("Application Support"), roaming: home, os }
            }
            Os::Linux => {
                let home = var("HOME").unwrap_or_default();
                Roots { local: var("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config")), roaming: home, os }
            }
        }
    }

    fn at(&self, base: Base, rel: &[&str]) -> PathBuf {
        let start = match base {
            Base::Local => self.local.clone(),
            Base::Roaming => self.roaming.clone(),
        };
        rel.iter().fold(start, |a, s| a.join(s))
    }
}

/// Which of [`Roots`]' folders a path starts from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Base {
    Local,
    Roaming,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Chromium { bookmarks: Option<PathBuf>, history: Option<PathBuf>, web_data: Option<PathBuf> },
    Firefox { places: PathBuf },
    /// macOS only: `Bookmarks.plist` and `History.db` in ~/Library/Safari.
    Safari { bookmarks: Option<PathBuf>, history: Option<PathBuf> },
}

/// One importable profile of one browser.
#[derive(Clone, Debug)]
pub struct Source {
    pub id: String,
    pub browser: String,
    pub profile: String,
    pub bookmarks: usize,
    pub history: bool,
    pub passwords: bool,
    pub engines: bool,
    pub kind: Kind,
}

impl Source {
    /// What a page may see: no on-disk paths.
    pub fn public(&self) -> Value {
        json!({
            "id": self.id,
            "kind": match self.kind { Kind::Chromium { .. } => "chromium", Kind::Firefox { .. } => "firefox", Kind::Safari { .. } => "safari" },
            "browser": self.browser,
            "profile": self.profile,
            "bookmarks": self.bookmarks,
            "history": self.history,
            "passwords": self.passwords,
            "engines": self.engines,
        })
    }
}

/// A search engine read from another browser (`%s` marks the query).
#[derive(Clone, Debug, PartialEq)]
pub struct ImportedEngine {
    pub name: String,
    pub keyword: String,
    pub url: String,
}

fn is_web(url: &str) -> bool {
    let u = url.to_ascii_lowercase();
    u.starts_with("http://") || u.starts_with("https://")
}

fn opt(p: PathBuf) -> Option<PathBuf> {
    p.exists().then_some(p)
}

// ── SQLite on a copy ─────────────────────────────────────────────────────────

fn with_sqlite_copy<T>(db: &Path, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
    let stamp = format!("{}-{}", std::process::id(), rand::random::<u64>());
    let tmp = std::env::temp_dir().join(format!("ns-imp-{stamp}"));
    let mut copies = Vec::new();
    let result = (|| {
        fs::copy(db, &tmp).map_err(|e| format!("copy {}: {e}", db.display()))?;
        copies.push(tmp.clone());
        for ext in ["-wal", "-shm"] {
            let side = PathBuf::from(format!("{}{ext}", db.display()));
            if side.exists() {
                let to = PathBuf::from(format!("{}{ext}", tmp.display()));
                fs::copy(&side, &to).map_err(|e| format!("copy {}: {e}", side.display()))?;
                copies.push(to);
            }
        }
        let conn = Connection::open_with_flags(&tmp, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)
            .map_err(|e| format!("open: {e}"))?;
        let r = f(&conn).map_err(|e| format!("read: {e}"));
        drop(conn);
        r
    })();
    for c in copies {
        if let Err(e) = fs::remove_file(&c) {
            log::debug!("import: temp cleanup {}: {e}", c.display());
        }
    }
    result
}

// ── Chromium family ──────────────────────────────────────────────────────────

type Place = (&'static str, Base, &'static [&'static str]);

/// Each Chromium-family browser's "User Data" folder on `os` (several
/// places when packagings differ: snaps and Flatpaks on Linux).
pub fn chromium_table(os: Os) -> &'static [Place] {
    use Base::{Local as L, Roaming as R};
    match os {
        Os::Windows => &[
            ("Google Chrome", L, &["Google", "Chrome", "User Data"]),
            ("Chrome Beta", L, &["Google", "Chrome Beta", "User Data"]),
            ("Chrome Dev", L, &["Google", "Chrome Dev", "User Data"]),
            ("Chrome Canary", L, &["Google", "Chrome SxS", "User Data"]),
            ("Microsoft Edge", L, &["Microsoft", "Edge", "User Data"]),
            ("Edge Beta", L, &["Microsoft", "Edge Beta", "User Data"]),
            ("Edge Dev", L, &["Microsoft", "Edge Dev", "User Data"]),
            ("Brave", L, &["BraveSoftware", "Brave-Browser", "User Data"]),
            ("Brave Beta", L, &["BraveSoftware", "Brave-Browser-Beta", "User Data"]),
            ("Vivaldi", L, &["Vivaldi", "User Data"]),
            ("Chromium", L, &["Chromium", "User Data"]),
            ("Opera", R, &["Opera Software", "Opera Stable"]),
            ("Opera GX", R, &["Opera Software", "Opera GX Stable"]),
        ],
        // ~/Library/Application Support/…
        Os::MacOs => &[
            ("Google Chrome", L, &["Google", "Chrome"]),
            ("Chrome Beta", L, &["Google", "Chrome Beta"]),
            ("Chrome Dev", L, &["Google", "Chrome Dev"]),
            ("Chrome Canary", L, &["Google", "Chrome Canary"]),
            ("Microsoft Edge", L, &["Microsoft Edge"]),
            ("Edge Beta", L, &["Microsoft Edge Beta"]),
            ("Edge Dev", L, &["Microsoft Edge Dev"]),
            ("Brave", L, &["BraveSoftware", "Brave-Browser"]),
            ("Brave Beta", L, &["BraveSoftware", "Brave-Browser-Beta"]),
            ("Vivaldi", L, &["Vivaldi"]),
            ("Chromium", L, &["Chromium"]),
            ("Opera", L, &["com.operasoftware.Opera"]),
            ("Opera GX", L, &["com.operasoftware.OperaGX"]),
        ],
        // ~/.config/…, then the snap's and Flatpak's own homes.
        Os::Linux => &[
            ("Google Chrome", L, &["google-chrome"]),
            ("Google Chrome", R, &[".var", "app", "com.google.Chrome", "config", "google-chrome"]),
            ("Chrome Beta", L, &["google-chrome-beta"]),
            ("Chrome Dev", L, &["google-chrome-unstable"]),
            ("Microsoft Edge", L, &["microsoft-edge"]),
            ("Microsoft Edge", R, &[".var", "app", "com.microsoft.Edge", "config", "microsoft-edge"]),
            ("Edge Beta", L, &["microsoft-edge-beta"]),
            ("Edge Dev", L, &["microsoft-edge-dev"]),
            ("Brave", L, &["BraveSoftware", "Brave-Browser"]),
            ("Brave", R, &["snap", "brave", "current", ".config", "BraveSoftware", "Brave-Browser"]),
            ("Brave", R, &[".var", "app", "com.brave.Browser", "config", "BraveSoftware", "Brave-Browser"]),
            ("Brave Beta", L, &["BraveSoftware", "Brave-Browser-Beta"]),
            ("Vivaldi", L, &["vivaldi"]),
            ("Chromium", L, &["chromium"]),
            ("Chromium", R, &["snap", "chromium", "common", "chromium"]),
            ("Chromium", R, &[".var", "app", "org.chromium.Chromium", "config", "chromium"]),
            ("Opera", L, &["opera"]),
        ],
    }
}

/// Where Firefox keeps `profiles.ini` on `os`.
pub fn firefox_bases(os: Os) -> &'static [(Base, &'static [&'static str])] {
    match os {
        Os::Windows => &[(Base::Roaming, &["Mozilla", "Firefox"])],
        Os::MacOs => &[(Base::Local, &["Firefox"])],
        Os::Linux => &[
            (Base::Roaming, &[".mozilla", "firefox"]),
            (Base::Roaming, &["snap", "firefox", "common", ".mozilla", "firefox"]),
            (Base::Roaming, &[".var", "app", "org.mozilla.firefox", ".mozilla", "firefox"]),
        ],
    }
}

/// The Chromium-family folders present here; a browser found in two
/// packagings is listed for the first.
fn chromium_browsers(r: &Roots) -> Vec<(&'static str, PathBuf)> {
    let mut out: Vec<(&'static str, PathBuf)> = Vec::new();
    for (name, base, rel) in chromium_table(r.os) {
        let p = r.at(*base, rel);
        if p.is_dir() && !out.iter().any(|(n, _)| n == name) {
            out.push((name, p));
        }
    }
    out
}

/// The profiles in one Chromium "User Data" folder: (folder, display name).
fn chromium_profiles(base: &Path) -> Vec<(String, String)> {
    let info: serde_json::Map<String, Value> = fs::read_to_string(base.join("Local State"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["profile"]["info_cache"].as_object().cloned())
        .unwrap_or_default();
    let mut dirs: Vec<String> = fs::read_dir(base)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.path().is_dir())
                .filter_map(|e| e.file_name().to_str().map(String::from))
                .filter(|n| n == "Default" || n.starts_with("Profile "))
                .collect()
        })
        .unwrap_or_default();
    // Opera keeps Bookmarks/History in the base folder itself.
    if dirs.is_empty() && (base.join("Bookmarks").exists() || base.join("History").exists()) {
        return vec![(String::new(), "Default".into())];
    }
    for k in info.keys() {
        if !k.is_empty() && !dirs.contains(k) {
            dirs.push(k.clone());
        }
    }
    dirs.sort();
    if dirs.is_empty() {
        return vec![("Default".into(), "Default".into())];
    }
    dirs.into_iter()
        .map(|d| {
            let name = info.get(&d).and_then(|i| i["name"].as_str()).filter(|n| !n.is_empty()).unwrap_or(&d).to_string();
            (d, name)
        })
        .collect()
}

/// A Chromium `Bookmarks` file (plain JSON) → an import tree: the bar at the
/// top level, "Other" and "Mobile" as folders.
pub fn read_chromium_bookmarks(path: &Path) -> Result<Vec<ImportNode>, String> {
    let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let data: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    fn conv(n: &Value) -> Option<ImportNode> {
        if n["type"] == "folder" || n["children"].is_array() {
            let kids = n["children"].as_array().map(|c| c.iter().filter_map(conv).collect()).unwrap_or_default();
            return Some(ImportNode::Folder { title: n["name"].as_str().unwrap_or("Folder").to_string(), children: kids });
        }
        let url = n["url"].as_str()?;
        (n["type"] == "url" && is_web(url)).then(|| ImportNode::Bookmark { title: n["name"].as_str().filter(|t| !t.is_empty()).unwrap_or(url).to_string(), url: url.to_string() })
    }
    let kids = |root: &Value| -> Vec<ImportNode> { root["children"].as_array().map(|c| c.iter().filter_map(conv).collect()).unwrap_or_default() };
    let roots = &data["roots"];
    let mut tree = kids(&roots["bookmark_bar"]);
    for (key, title) in [("other", "Other bookmarks"), ("synced", "Mobile bookmarks")] {
        let k = kids(&roots[key]);
        if !k.is_empty() {
            tree.push(ImportNode::Folder { title: title.into(), children: k });
        }
    }
    Ok(tree)
}

/// Microseconds since 1601 (Chromium's clock) → ms since 1970.
pub fn chromium_time_to_ms(t: i64) -> i64 {
    const EPOCH_1601_TO_1970_MS: i64 = 11_644_473_600_000;
    if t <= 0 {
        return 0;
    }
    t / 1000 - EPOCH_1601_TO_1970_MS
}

pub fn read_chromium_history(path: &Path, limit: usize) -> Result<Vec<ImportVisit>, String> {
    with_sqlite_copy(path, |db| {
        let mut st = db.prepare(
            "SELECT url, title, last_visit_time FROM urls WHERE url LIKE 'http://%' OR url LIKE 'https://%' ORDER BY last_visit_time DESC LIMIT ?1",
        )?;
        let rows = st.query_map([limit as i64], |r| {
            Ok(ImportVisit {
                url: r.get(0)?,
                title: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                last_visit: chromium_time_to_ms(r.get::<_, Option<i64>>(2)?.unwrap_or(0)),
            })
        })?;
        rows.collect()
    })
}

/// A Chromium search-engine template → ours, or None for a built-in engine or
/// one this browser cannot use.
pub fn convert_engine(name: &str, keyword: &str, url: &str, prepopulate_id: i64) -> Option<ImportedEngine> {
    if prepopulate_id > 0 || !url.contains("{searchTerms}") {
        return None;
    }
    let mut out = url.replace("{searchTerms}", "%s");
    // Drop the other template parameters ({inputEncoding}, {google:…}, …).
    while let (Some(a), Some(b)) = (out.find('{'), out.find('}')) {
        if b < a {
            break;
        }
        out.replace_range(a..=b, "");
    }
    if !is_web(&out) {
        return None;
    }
    let shown = if !name.is_empty() { name } else if !keyword.is_empty() { keyword } else { &out };
    Some(ImportedEngine {
        name: shown.chars().take(40).collect(),
        keyword: keyword.trim().to_lowercase().chars().take(12).collect(),
        url: out,
    })
}

pub fn read_chromium_engines(path: &Path) -> Vec<ImportedEngine> {
    let r = with_sqlite_copy(path, |db| {
        let mut st = db.prepare("SELECT short_name, keyword, url, prepopulate_id FROM keywords")?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                r.get::<_, Option<i64>>(3)?.unwrap_or(0),
            ))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
    });
    match r {
        Ok(rows) => rows.iter().filter_map(|(n, k, u, p)| convert_engine(n, k, u, *p)).collect(),
        Err(e) => {
            log::debug!("import: engines: {e}");
            Vec::new()
        }
    }
}

// ── Firefox ──────────────────────────────────────────────────────────────────

pub fn parse_ini(text: &str) -> BTreeMap<String, HashMap<String, String>> {
    let mut out: BTreeMap<String, HashMap<String, String>> = BTreeMap::new();
    let mut cur: Option<String> = None;
    for line in text.lines().map(str::trim) {
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            let name = line[1..line.len() - 1].to_string();
            out.entry(name.clone()).or_default();
            cur = Some(name);
            continue;
        }
        if let (Some(c), Some(eq)) = (&cur, line.find('=')) {
            if eq > 0 {
                out.entry(c.clone()).or_default().insert(line[..eq].trim().to_string(), line[eq + 1..].trim().to_string());
            }
        }
    }
    out
}

/// Firefox profiles: (folder, name), the active one first.
fn firefox_profiles(r: &Roots) -> Vec<(PathBuf, String)> {
    let Some(base) = firefox_bases(r.os).iter().map(|(b, rel)| r.at(*b, rel)).find(|p| p.join("profiles.ini").is_file()) else { return Vec::new() };
    let Ok(text) = fs::read_to_string(base.join("profiles.ini")) else { return Vec::new() };
    let cfg = parse_ini(&text);
    // The genuinely active profile is the one named in [InstallXXXX] Default.
    let installed = cfg.iter().filter(|(s, _)| s.to_ascii_lowercase().starts_with("install")).find_map(|(_, v)| v.get("Default").cloned());
    let mut out: Vec<(PathBuf, String, bool)> = cfg
        .iter()
        .filter(|(s, v)| s.to_ascii_lowercase().starts_with("profile") && s[7..].chars().all(|c| c.is_ascii_digit()) && v.contains_key("Path"))
        .map(|(_, v)| {
            let p = &v["Path"];
            let relative = v.get("IsRelative").map(|x| x == "1").unwrap_or(true);
            let dir = if !relative {
                PathBuf::from(p)
            } else if r.os == Os::Windows {
                base.join(p.replace('/', "\\"))
            } else {
                base.join(p)
            };
            let default = match &installed {
                Some(d) => d == p,
                None => v.get("Default").map(|x| x == "1").unwrap_or(false),
            };
            let name = v.get("Name").cloned().unwrap_or_else(|| dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
            (dir, name, default)
        })
        .collect();
    out.sort_by_key(|(_, _, d)| !*d);
    out.into_iter().map(|(d, n, _)| (d, n)).collect()
}

/// Firefox keeps bookmarks in `places.sqlite`; the roots are the fixed ids
/// toolbar (3), menu (2) and unfiled (5); mobile is found by its guid.
pub fn read_firefox_bookmarks(places: &Path) -> Result<Vec<ImportNode>, String> {
    with_sqlite_copy(places, |db| {
        let mut urls: HashMap<i64, String> = HashMap::new();
        {
            let mut st = db.prepare("SELECT id, url FROM moz_places")?;
            for r in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?)))? {
                let (id, u) = r?;
                if let Some(u) = u {
                    urls.insert(id, u);
                }
            }
        }
        type Row = (i64, i64, Option<String>, Option<i64>);
        let mut by_parent: HashMap<i64, Vec<Row>> = HashMap::new();
        {
            let mut st = db.prepare("SELECT id, parent, type, title, fk FROM moz_bookmarks ORDER BY parent, position")?;
            for r in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, Option<i64>>(4)?)))? {
                let (id, parent, ty, title, fk) = r?;
                by_parent.entry(parent).or_default().push((id, ty, title, fk));
            }
        }
        fn build(parent: i64, by_parent: &HashMap<i64, Vec<Row>>, urls: &HashMap<i64, String>) -> Vec<ImportNode> {
            let mut out = Vec::new();
            for (id, ty, title, fk) in by_parent.get(&parent).map(Vec::as_slice).unwrap_or(&[]) {
                match ty {
                    2 => out.push(ImportNode::Folder { title: title.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| "Folder".into()), children: build(*id, by_parent, urls) }),
                    1 => {
                        if let Some(u) = fk.and_then(|f| urls.get(&f)).filter(|u| is_web(u)) {
                            out.push(ImportNode::Bookmark { title: title.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| u.clone()), url: u.clone() });
                        }
                    }
                    _ => {}
                }
            }
            out
        }
        let mut tree = build(3, &by_parent, &urls);
        for (root, title) in [(2, "Bookmarks Menu"), (5, "Other Bookmarks")] {
            let k = build(root, &by_parent, &urls);
            if !k.is_empty() {
                tree.push(ImportNode::Folder { title: title.into(), children: k });
            }
        }
        let mobile: Option<i64> = db.query_row("SELECT id FROM moz_bookmarks WHERE guid = 'mobile______'", [], |r| r.get(0)).ok();
        if let Some(m) = mobile {
            let k = build(m, &by_parent, &urls);
            if !k.is_empty() {
                tree.push(ImportNode::Folder { title: "Mobile Bookmarks".into(), children: k });
            }
        }
        Ok(tree)
    })
}

/// Firefox `last_visit_date` is microseconds since 1970.
pub fn read_firefox_history(places: &Path, limit: usize) -> Result<Vec<ImportVisit>, String> {
    with_sqlite_copy(places, |db| {
        let mut st = db.prepare(
            "SELECT url, title, last_visit_date FROM moz_places WHERE last_visit_date IS NOT NULL AND (url LIKE 'http://%' OR url LIKE 'https://%') ORDER BY last_visit_date DESC LIMIT ?1",
        )?;
        let rows = st.query_map([limit as i64], |r| {
            Ok(ImportVisit {
                url: r.get(0)?,
                title: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                last_visit: r.get::<_, Option<i64>>(2)?.unwrap_or(0) / 1000,
            })
        })?;
        rows.collect()
    })
}

// ── Safari (macOS) ───────────────────────────────────────────────────────────

/// Seconds from 1970 to 2001-01-01, Safari's (Core Data's) epoch.
const SAFARI_EPOCH_S: f64 = 978_307_200.0;

/// Safari's `Bookmarks.plist`, already turned into JSON, → an import tree:
/// the Favourites bar at the top level, the menu and the Reading List as
/// folders. `WebBookmarkTypeProxy` entries (History) are left out.
pub fn safari_tree(root: &Value) -> Vec<ImportNode> {
    fn conv(n: &Value) -> Option<ImportNode> {
        match n["WebBookmarkType"].as_str()? {
            "WebBookmarkTypeLeaf" => {
                let url = n["URLString"].as_str().filter(|u| is_web(u))?;
                let title = n["URIDictionary"]["title"].as_str().filter(|t| !t.is_empty()).unwrap_or(url);
                Some(ImportNode::Bookmark { title: title.to_string(), url: url.to_string() })
            }
            "WebBookmarkTypeList" => Some(ImportNode::Folder { title: n["Title"].as_str().unwrap_or("Folder").to_string(), children: kids(n) }),
            _ => None,
        }
    }
    fn kids(n: &Value) -> Vec<ImportNode> {
        n["Children"].as_array().map(|c| c.iter().filter_map(conv).collect()).unwrap_or_default()
    }
    let mut tree = Vec::new();
    let mut folders = Vec::new();
    for c in root["Children"].as_array().into_iter().flatten() {
        match (c["WebBookmarkType"].as_str(), c["Title"].as_str()) {
            (Some("WebBookmarkTypeList"), Some("BookmarksBar")) => tree.extend(kids(c)),
            (Some("WebBookmarkTypeList"), Some("BookmarksMenu")) => folders.push(("Bookmarks menu", kids(c))),
            (Some("WebBookmarkTypeList"), Some("com.apple.ReadingList")) => folders.push(("Reading List", kids(c))),
            _ => tree.extend(conv(c)),
        }
    }
    tree.extend(folders.into_iter().filter(|(_, k)| !k.is_empty()).map(|(t, k)| ImportNode::Folder { title: t.into(), children: k }));
    tree
}

/// A plist value as JSON (dates and data, which bookmarks do not need, as null).
#[cfg(target_os = "macos")]
fn plist_json(v: &plist::Value) -> Value {
    match v {
        plist::Value::Dictionary(d) => Value::Object(d.iter().map(|(k, v)| (k.clone(), plist_json(v))).collect()),
        plist::Value::Array(a) => Value::Array(a.iter().map(plist_json).collect()),
        plist::Value::String(s) => Value::String(s.clone()),
        plist::Value::Boolean(b) => Value::Bool(*b),
        plist::Value::Integer(i) => i.as_signed().map(Value::from).unwrap_or(Value::Null),
        plist::Value::Real(r) => serde_json::Number::from_f64(*r).map(Value::Number).unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

pub fn read_safari_bookmarks(path: &Path) -> Result<Vec<ImportNode>, String> {
    #[cfg(target_os = "macos")]
    {
        let v = plist::Value::from_file(path).map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(safari_tree(&plist_json(&v)))
    }
    #[cfg(not(target_os = "macos"))]
    Err(format!("{}: Safari's bookmarks are read on macOS only", path.display()))
}

/// Safari's `History.db`: each page's last visit (`visit_time` is seconds
/// since 2001) with the title it had then.
pub fn read_safari_history(path: &Path, limit: usize) -> Result<Vec<ImportVisit>, String> {
    with_sqlite_copy(path, |db| {
        let mut st = db.prepare(
            "SELECT i.url, v.title, MAX(v.visit_time) AS t FROM history_items i JOIN history_visits v ON v.history_item = i.id \
             WHERE i.url LIKE 'http://%' OR i.url LIKE 'https://%' GROUP BY i.id ORDER BY t DESC LIMIT ?1",
        )?;
        let rows = st.query_map([limit as i64], |r| {
            Ok(ImportVisit {
                url: r.get(0)?,
                title: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                last_visit: ((r.get::<_, Option<f64>>(2)?.unwrap_or(0.0) + SAFARI_EPOCH_S) * 1000.0) as i64,
            })
        })?;
        rows.collect()
    })
}

fn safari_source(r: &Roots) -> Option<Source> {
    if r.os != Os::MacOs {
        return None;
    }
    let dir = r.at(Base::Roaming, &["Library", "Safari"]);
    let bookmarks = opt(dir.join("Bookmarks.plist"));
    let history = opt(dir.join("History.db"));
    let count = bookmarks.as_deref().and_then(|b| read_safari_bookmarks(b).map_err(|e| log::debug!("import: safari: {e}")).ok()).map(|t| count_bookmarks(&t)).unwrap_or(0);
    if count == 0 && history.is_none() {
        return None;
    }
    Some(Source {
        id: "safari|default".into(),
        browser: "Safari".into(),
        profile: "Default".into(),
        bookmarks: count,
        history: history.is_some(),
        passwords: false,
        engines: false,
        kind: Kind::Safari { bookmarks, history },
    })
}

// ── Detection ────────────────────────────────────────────────────────────────

pub fn count_bookmarks(tree: &[ImportNode]) -> usize {
    tree.iter()
        .map(|n| match n {
            ImportNode::Bookmark { .. } => 1,
            ImportNode::Folder { children, .. } => count_bookmarks(children),
        })
        .sum()
}

pub fn detect(r: &Roots) -> Vec<Source> {
    let mut out = Vec::new();
    for (browser, base) in chromium_browsers(r) {
        for (dir, name) in chromium_profiles(&base) {
            let p = if dir.is_empty() { base.clone() } else { base.join(&dir) };
            let bookmarks = opt(p.join("Bookmarks"));
            let history = opt(p.join("History"));
            let count = bookmarks.as_deref().and_then(|b| read_chromium_bookmarks(b).ok()).map(|t| count_bookmarks(&t)).unwrap_or(0);
            if count == 0 && history.is_none() {
                continue;
            }
            let web_data = opt(p.join("Web Data"));
            out.push(Source {
                id: format!("chromium|{browser}|{dir}"),
                browser: browser.to_string(),
                profile: name,
                bookmarks: count,
                history: history.is_some(),
                passwords: p.join("Login Data").exists(),
                engines: web_data.is_some(),
                kind: Kind::Chromium { bookmarks, history, web_data },
            });
        }
    }
    for (dir, name) in firefox_profiles(r) {
        let places = dir.join("places.sqlite");
        if !places.exists() {
            continue;
        }
        let count = with_sqlite_copy(&places, |db| db.query_row("SELECT COUNT(*) FROM moz_bookmarks WHERE type = 1", [], |r| r.get::<_, i64>(0)))
            .map(|n| n.max(0) as usize)
            .unwrap_or_else(|e| {
                log::debug!("import: firefox count: {e}");
                0
            });
        out.push(Source {
            id: format!("firefox|{}", dir.display()),
            browser: "Firefox".into(),
            profile: if name.is_empty() { "default".into() } else { name },
            bookmarks: count,
            history: true,
            passwords: dir.join("logins.json").exists(),
            engines: false,
            kind: Kind::Firefox { places },
        });
    }
    out.extend(safari_source(r));
    out
}

// Detection copies SQLite stores, so it is cached briefly: the page lists the
// sources and, a moment later, imports from one of them.
static CACHE: Mutex<Option<(Instant, Vec<Source>)>> = Mutex::new(None);

pub fn sources() -> Vec<Source> {
    let mut c = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, list)) = c.as_ref() {
        if at.elapsed() < Duration::from_secs(4) {
            return list.clone();
        }
    }
    let list = detect(&Roots::from_env());
    *c = Some((Instant::now(), list.clone()));
    list
}

pub fn find(id: &str) -> Option<Source> {
    sources().into_iter().find(|s| s.id == id)
}

// ── Readers by source ────────────────────────────────────────────────────────

pub fn bookmarks_of(s: &Source) -> Result<Vec<ImportNode>, String> {
    match &s.kind {
        Kind::Chromium { bookmarks: Some(p), .. } => read_chromium_bookmarks(p),
        Kind::Chromium { .. } => Ok(Vec::new()),
        Kind::Firefox { places } => read_firefox_bookmarks(places),
        Kind::Safari { bookmarks: Some(p), .. } => read_safari_bookmarks(p),
        Kind::Safari { .. } => Ok(Vec::new()),
    }
}

pub fn history_of(s: &Source, limit: usize) -> Result<Vec<ImportVisit>, String> {
    match &s.kind {
        Kind::Chromium { history: Some(p), .. } => read_chromium_history(p, limit),
        Kind::Chromium { .. } => Ok(Vec::new()),
        Kind::Firefox { places } => read_firefox_history(places, limit),
        Kind::Safari { history: Some(p), .. } => read_safari_history(p, limit),
        Kind::Safari { .. } => Ok(Vec::new()),
    }
}

pub fn engines_of(s: &Source) -> Vec<ImportedEngine> {
    match &s.kind {
        Kind::Chromium { web_data: Some(p), .. } => read_chromium_engines(p),
        _ => Vec::new(),
    }
}

/// Where a browser's executable usually lives (for its icon).
pub fn browser_exe(browser: &str) -> Option<PathBuf> {
    let rel: &[&str] = match browser {
        "Google Chrome" => &["Google\\Chrome\\Application\\chrome.exe"],
        "Chrome Beta" => &["Google\\Chrome Beta\\Application\\chrome.exe"],
        "Chrome Dev" => &["Google\\Chrome Dev\\Application\\chrome.exe"],
        "Chrome Canary" => &["Google\\Chrome SxS\\Application\\chrome.exe"],
        "Microsoft Edge" => &["Microsoft\\Edge\\Application\\msedge.exe"],
        "Edge Beta" => &["Microsoft\\Edge Beta\\Application\\msedge.exe"],
        "Edge Dev" => &["Microsoft\\Edge Dev\\Application\\msedge.exe"],
        "Brave" => &["BraveSoftware\\Brave-Browser\\Application\\brave.exe"],
        "Brave Beta" => &["BraveSoftware\\Brave-Browser-Beta\\Application\\brave.exe"],
        "Vivaldi" => &["Vivaldi\\Application\\vivaldi.exe"],
        "Chromium" => &["Chromium\\Application\\chrome.exe"],
        "Opera" => &["Programs\\Opera\\opera.exe", "Programs\\Opera\\launcher.exe"],
        "Opera GX" => &["Programs\\Opera GX\\opera.exe", "Programs\\Opera GX\\launcher.exe"],
        "Firefox" => &["Mozilla Firefox\\firefox.exe"],
        _ => &[],
    };
    let roots: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"].iter().filter_map(|v| std::env::var_os(v).map(PathBuf::from)).collect();
    rel.iter().flat_map(|r| roots.iter().map(move |root| root.join(r))).find(|p| p.exists())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_os_has_the_main_browsers() {
        for os in [Os::Windows, Os::MacOs, Os::Linux] {
            let names: Vec<&str> = chromium_table(os).iter().map(|(n, _, _)| *n).collect();
            for b in ["Google Chrome", "Microsoft Edge", "Brave", "Chromium"] {
                assert!(names.contains(&b), "{os:?} lacks {b}");
            }
            assert!(!firefox_bases(os).is_empty());
        }
    }

    #[test]
    fn linux_finds_a_snap_chromium_and_firefox() {
        let d = tempfile::tempdir().unwrap();
        let roots = Roots { local: d.path().join(".config"), roaming: d.path().to_path_buf(), os: Os::Linux };
        let chromium = d.path().join("snap/chromium/common/chromium/Default");
        fs::create_dir_all(&chromium).unwrap();
        fs::write(chromium.join("Bookmarks"), r#"{"roots":{"bookmark_bar":{"children":[{"type":"url","name":"A","url":"https://a.example/"}]}}}"#).unwrap();
        let ff = d.path().join(".mozilla/firefox");
        fs::create_dir_all(ff.join("abc.default")).unwrap();
        fs::write(ff.join("profiles.ini"), "[Profile0]\nName=default\nIsRelative=1\nPath=abc.default\nDefault=1\n").unwrap();
        assert_eq!(chromium_browsers(&roots).iter().map(|(n, _)| *n).collect::<Vec<_>>(), ["Chromium"]);
        assert_eq!(firefox_profiles(&roots), vec![(ff.join("abc.default"), "default".to_string())]);
    }

    #[test]
    fn safari_bookmarks_tree() {
        let plist = json!({"Children": [
            {"WebBookmarkType": "WebBookmarkTypeProxy", "Title": "History"},
            {"WebBookmarkType": "WebBookmarkTypeList", "Title": "BookmarksBar", "Children": [
                {"WebBookmarkType": "WebBookmarkTypeLeaf", "URLString": "https://a.example/", "URIDictionary": {"title": "A"}},
                {"WebBookmarkType": "WebBookmarkTypeList", "Title": "Work", "Children": [
                    {"WebBookmarkType": "WebBookmarkTypeLeaf", "URLString": "javascript:void(0)", "URIDictionary": {"title": "JS"}}]}]},
            {"WebBookmarkType": "WebBookmarkTypeList", "Title": "BookmarksMenu", "Children": [
                {"WebBookmarkType": "WebBookmarkTypeLeaf", "URLString": "https://m.example/", "URIDictionary": {}}]},
            {"WebBookmarkType": "WebBookmarkTypeList", "Title": "com.apple.ReadingList", "Children": []}]});
        let tree = safari_tree(&plist);
        assert_eq!(tree.len(), 3);
        assert!(matches!(&tree[0], ImportNode::Bookmark { title, url } if title == "A" && url == "https://a.example/"));
        assert!(matches!(&tree[1], ImportNode::Folder { title, children } if title == "Work" && children.is_empty()));
        assert!(matches!(&tree[2], ImportNode::Folder { title, children } if title == "Bookmarks menu" && matches!(&children[0], ImportNode::Bookmark { title, .. } if title == "https://m.example/")));
    }

    #[test]
    fn safari_history_reads_the_last_visit() {
        let d = tempfile::tempdir().unwrap();
        let db = d.path().join("History.db");
        let c = Connection::open(&db).unwrap();
        c.execute_batch(
            "CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT);
             CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, visit_time REAL, title TEXT);
             INSERT INTO history_items VALUES (1, 'https://a.example/'), (2, 'file:///x');
             INSERT INTO history_visits VALUES (1, 1, 700000000.0, 'Old'), (2, 1, 700000100.0, 'New'), (3, 2, 1.0, 'F');",
        )
        .unwrap();
        drop(c);
        let v = read_safari_history(&db, 10).unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!((v[0].url.as_str(), v[0].title.as_str(), v[0].last_visit), ("https://a.example/", "New", 1_678_307_300_000));
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ns-import-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn chrome_profile(roots: &Roots) -> PathBuf {
        let base = roots.local.join("Google").join("Chrome").join("User Data");
        let p = base.join("Default");
        fs::create_dir_all(&p).unwrap();
        fs::create_dir_all(base.join("Profile 1")).unwrap();
        fs::write(base.join("Local State"), r#"{"profile":{"info_cache":{"Default":{"name":"Work"},"Profile 1":{"name":"Home"}}}}"#).unwrap();
        fs::write(
            p.join("Bookmarks"),
            r#"{"roots":{
                "bookmark_bar":{"children":[
                    {"type":"url","name":"Rust","url":"https://www.rust-lang.org/"},
                    {"type":"url","name":"Local","url":"chrome://settings"},
                    {"type":"folder","name":"Docs","children":[{"type":"url","name":"","url":"https://doc.rust-lang.org/"}]}
                ]},
                "other":{"children":[{"type":"url","name":"Other one","url":"https://example.org/"}]},
                "synced":{"children":[]}
            }}"#,
        )
        .unwrap();
        let db = Connection::open(p.join("History")).unwrap();
        db.execute_batch(
            "CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);
             INSERT INTO urls(url,title,visit_count,last_visit_time) VALUES
               ('https://www.rust-lang.org/','Rust',3,13300000000000000),
               ('file:///C:/secret.txt','Secret',1,13300000000000001),
               ('https://example.org/','Example',1,13200000000000000);",
        )
        .unwrap();
        let wd = Connection::open(p.join("Web Data")).unwrap();
        wd.execute_batch(
            "CREATE TABLE keywords(id INTEGER PRIMARY KEY, short_name TEXT, keyword TEXT, url TEXT, prepopulate_id INTEGER);
             INSERT INTO keywords(short_name,keyword,url,prepopulate_id) VALUES
               ('Built in','b','https://search.example/?q={searchTerms}',1),
               ('Docs','RS','https://docs.rs/releases/search?query={searchTerms}&ie={inputEncoding}',0),
               ('No terms','n','https://example.com/',0);",
        )
        .unwrap();
        p
    }

    fn firefox_profile(roots: &Roots) -> PathBuf {
        let base = roots.roaming.join("Mozilla").join("Firefox");
        let dir = base.join("Profiles").join("abc.default-release");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            base.join("profiles.ini"),
            "[Profile1]\nName=old\nIsRelative=1\nPath=Profiles/old.default\nDefault=1\n\n[Profile0]\nName=default-release\nIsRelative=1\nPath=Profiles/abc.default-release\n\n[Install308046B0AF4A39CB]\nDefault=Profiles/abc.default-release\n",
        )
        .unwrap();
        let db = Connection::open(dir.join("places.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE moz_places(id INTEGER PRIMARY KEY, url TEXT, title TEXT, last_visit_date INTEGER, visit_count INTEGER);
             CREATE TABLE moz_bookmarks(id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, parent INTEGER, position INTEGER, title TEXT, guid TEXT);
             INSERT INTO moz_places VALUES (1,'https://mozilla.org/','Mozilla',1700000000000000,2),(2,'https://example.net/','Net',NULL,0),(3,'place:sort=8','Query',NULL,0);
             INSERT INTO moz_bookmarks VALUES
               (1,2,NULL,0,0,'','root________'),
               (2,2,NULL,1,0,'menu','menu________'),
               (3,2,NULL,1,1,'toolbar','toolbar_____'),
               (5,2,NULL,1,3,'unfiled','unfiled_____'),
               (10,1,1,3,0,'Mozilla','a'),
               (11,1,3,3,1,'Smart','b'),
               (12,2,NULL,2,0,'Reading','c'),
               (13,1,2,12,0,'','d');",
        )
        .unwrap();
        dir
    }

    #[test]
    fn detects_and_reads_chromium() {
        let d = tmp("chromium");
        let roots = Roots { local: d.join("local"), roaming: d.join("roaming"), os: Os::Windows };
        chrome_profile(&roots);
        let found = detect(&roots);
        assert_eq!(found.len(), 1, "the empty Profile 1 is skipped");
        let s = &found[0];
        assert_eq!((s.browser.as_str(), s.profile.as_str(), s.bookmarks, s.history, s.engines), ("Google Chrome", "Work", 3, true, true));
        assert_eq!(s.id, "chromium|Google Chrome|Default");
        assert!(s.public().get("kind").is_some() && !s.public().to_string().contains("User Data"), "no paths leak");
        let tree = bookmarks_of(s).unwrap();
        assert_eq!(count_bookmarks(&tree), 3);
        assert!(matches!(&tree[1], ImportNode::Folder { title, children } if title == "Docs" && matches!(&children[0], ImportNode::Bookmark { title, .. } if title == "https://doc.rust-lang.org/")));
        assert!(matches!(tree.last(), Some(ImportNode::Folder { title, .. }) if title == "Other bookmarks"));
        let hist = history_of(s, 100).unwrap();
        assert_eq!(hist.len(), 2, "non-web history is skipped");
        assert_eq!(hist[0].url, "https://www.rust-lang.org/");
        assert_eq!(hist[0].last_visit, chromium_time_to_ms(13_300_000_000_000_000));
        let eng = engines_of(s);
        assert_eq!(eng, vec![ImportedEngine { name: "Docs".into(), keyword: "rs".into(), url: "https://docs.rs/releases/search?query=%s&ie=".into() }]);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn detects_and_reads_firefox() {
        let d = tmp("firefox");
        let roots = Roots { local: d.join("local"), roaming: d.join("roaming"), os: Os::Windows };
        firefox_profile(&roots);
        let found = detect(&roots);
        assert_eq!(found.len(), 1, "a profile without places.sqlite is skipped");
        let s = &found[0];
        assert_eq!((s.browser.as_str(), s.profile.as_str(), s.bookmarks), ("Firefox", "default-release", 3));
        let tree = bookmarks_of(s).unwrap();
        assert_eq!(count_bookmarks(&tree), 2, "place: queries are not bookmarks");
        assert!(matches!(&tree[0], ImportNode::Bookmark { title, .. } if title == "Mozilla"));
        assert!(matches!(&tree[1], ImportNode::Folder { title, children } if title == "Bookmarks Menu" && children.len() == 1));
        let hist = history_of(s, 10).unwrap();
        assert_eq!(hist.len(), 1);
        assert_eq!(hist[0].last_visit, 1_700_000_000_000);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn engine_templates() {
        assert!(convert_engine("x", "x", "https://a/?q={searchTerms}", 3).is_none());
        assert!(convert_engine("x", "x", "javascript:{searchTerms}", 0).is_none());
        assert_eq!(convert_engine("", "KW", "https://a/?q={searchTerms}{google:RLZ}", 0).unwrap().name, "KW");
    }

    #[test]
    fn ini() {
        let c = parse_ini("; c\n[A]\nk = v\nbad\n[B]\nx=1=2\n");
        assert_eq!(c["A"]["k"], "v");
        assert_eq!(c["B"]["x"], "1=2");
    }

    #[test]
    fn time_conversion() {
        assert_eq!(chromium_time_to_ms(11_644_473_600_000_000), 0);
        assert_eq!(chromium_time_to_ms(0), 0);
    }
}
