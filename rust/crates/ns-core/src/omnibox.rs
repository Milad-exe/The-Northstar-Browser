//! Omnibox judgements: is typed text a URL or a search, how a URL is shown in a
//! list (`display_url`), how history/bookmark rows rank against a query, and
//! the new-tab page's local suggestion/tile lists. All pure, all local — no
//! network is consulted here.

use std::collections::HashSet;

use crate::search::Engine;
use crate::web::{self, decode_uri_component, encode_uri_component};

pub use crate::geometry::{clamp_sidebar_width, sidebar_limits, SidebarLimits};

/// A page reference: what history, bookmarks and tiles hold.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Link {
    pub url: String,
    pub title: String,
}

impl Link {
    pub fn new(url: &str, title: &str) -> Self {
        Self { url: url.into(), title: title.into() }
    }
}

/// An open tab, as the new-tab page sees it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TabRef {
    pub index: i64,
    pub url: String,
    pub title: String,
}

// ── URL or search ─────────────────────────────────────────────────────────────

/// Does the typed text look like a URL/domain rather than a search?
pub fn looks_like_url(q: &str) -> bool {
    if web::starts_with_ci(q, "http://") || web::starts_with_ci(q, "https://") {
        return true;
    }
    if q.chars().any(char::is_whitespace) {
        return false;
    }
    // bare domain / host[:port][/path] — needs a dot with a TLD-ish tail
    let b = q.as_bytes();
    for (i, &c) in b.iter().enumerate() {
        if c == b'/' {
            break; // the part before the dot may not contain a slash
        }
        if c != b'.' || i == 0 {
            continue;
        }
        let letters = b[i + 1..].iter().take_while(|c| c.is_ascii_alphabetic()).count();
        let j = i + 1 + letters;
        if letters >= 2 && (j == b.len() || b[j] == b':' || b[j] == b'/') {
            return true;
        }
    }
    if web::starts_with_ci(q, "localhost") {
        let rest = &q[9..];
        return rest.is_empty() || rest.starts_with(':') || rest.starts_with('/');
    }
    false
}

/// The engine a leading keyword selects (`w electron`), or `None`. A bare
/// keyword with no query is a search for that word.
pub fn keyword_engine<'a>(text: &str, engines: &'a [Engine]) -> Option<&'a Engine> {
    let i = text.find(' ').filter(|&i| i > 0)?;
    if text[i + 1..].trim().is_empty() {
        return None;
    }
    let head = text[..i].to_lowercase();
    engines.iter().find(|e| !e.keyword.is_empty() && e.keyword == head)
}

/// Search URL for typed text, honouring a leading engine keyword.
pub fn search_url(text: &str, engines: &[Engine], default_id: &str) -> String {
    let raw = text.trim();
    let via = keyword_engine(raw, engines);
    let Some(engine) = via.or_else(|| engines.iter().find(|e| e.id == default_id)).or(engines.first()) else {
        return String::new();
    };
    let query = if via.is_some() { raw[raw.find(' ').map_or(0, |i| i + 1)..].trim() } else { raw };
    engine.url.replace("%s", &encode_uri_component(query))
}

/// Typed omnibox / new-tab-page input → a loadable URL: real URLs pass, a bare
/// domain gets `https://`, internal/file schemes pass, anything else searches.
/// A leading `?` forces a search. Empty input → `""`.
pub fn to_navigable_url(text: &str, engines: &[Engine], default_id: &str) -> String {
    let t = text.trim();
    if t.is_empty() {
        return String::new();
    }
    if let Some(q) = t.strip_prefix('?') {
        let q = q.trim();
        return if q.is_empty() { String::new() } else { search_url(q, engines, default_id) };
    }
    if web::starts_with_ci(t, "http://") || web::starts_with_ci(t, "https://") || web::starts_with_ci(t, "northstar://") {
        return t.into();
    }
    if ["file:", "data:", "blob:"].iter().any(|p| web::starts_with_ci(t, p)) || t.eq_ignore_ascii_case("about:blank") {
        return t.into();
    }
    // Any other about: page is the engine's own (about:version is its
    // chrome://version), carrying its name: searched for, like chrome://.
    // A web page's source (Ctrl+U opens one).
    if web::starts_with_ci(t, "view-source:") && ["http://", "https://"].iter().any(|p| web::starts_with_ci(&t[12..], p)) {
        return t.into();
    }
    // localhost[:port] and a bare IPv4 address are local servers, which
    // rarely speak TLS: plain http, as other browsers do ("localhost:3000"
    // was searched for).
    if is_local_host(t) {
        return format!("http://{t}");
    }
    if t.contains('.') && !t.chars().any(char::is_whitespace) {
        return format!("https://{t}");
    }
    search_url(t, engines, default_id)
}

/// `localhost` or a dotted IPv4 address, optionally with `:port` or `/path`.
fn is_local_host(t: &str) -> bool {
    let host = t.split([':', '/']).next().unwrap_or("");
    let rest = &t[host.len()..];
    if !(rest.is_empty() || rest.starts_with(':') || rest.starts_with('/')) {
        return false;
    }
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4 && parts.iter().all(|p| !p.is_empty() && p.len() <= 3 && p.bytes().all(|b| b.is_ascii_digit()))
}

// ── Ranking ───────────────────────────────────────────────────────────────────

/// Dedup key: host (without www) + path, lowercased, no trailing slash.
pub fn normalize_url(u: &str) -> String {
    match web::parse(u) {
        Some(n) => {
            let s = format!("{}{}", web::strip_www(&web::hostname(&n)), web::pathname(&n)).to_lowercase();
            s.strip_suffix('/').map(str::to_string).unwrap_or(s)
        }
        None => u.to_lowercase(),
    }
}

fn is_title_sep(c: char) -> bool {
    c.is_whitespace() || matches!(c, '-' | '–' | '—' | '_' | '/' | '|' | ':' | '.' | '(' | ')')
}

/// Relevance of a link for the lower-cased query `ql`. Lower is better; `-1`
/// hides it. A bare substring only counts from 3 characters.
pub fn link_score(item: &Link, ql: &str) -> i32 {
    let title = item.title.to_lowercase();
    let (host, path) = match web::parse(&item.url) {
        Some(u) => (
            web::strip_www(&web::hostname(&u)).to_lowercase(),
            format!("{}{}", web::pathname(&u), web::search(&u)).to_lowercase(),
        ),
        None => (item.url.to_lowercase(), String::new()),
    };
    if host.starts_with(ql) {
        return 0;
    }
    if host.split('.').any(|l| l.starts_with(ql)) {
        return 1;
    }
    if title.split(is_title_sep).filter(|w| !w.is_empty()).any(|w| w.starts_with(ql)) {
        return 2;
    }
    if ql.chars().count() >= 3 && (host.contains(ql) || title.contains(ql) || path.contains(ql)) {
        return 3;
    }
    -1
}

fn is_word_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// A weak match (score ≥ 2) on a sign-in redirect or a long, param-heavy URL
/// is dropped. Strong host matches are always kept.
pub fn is_low_value_match(url: &str, score: i32) -> bool {
    if score < 2 {
        return false;
    }
    if web::js_len(url) > 90 {
        return true;
    }
    let lower = url.to_ascii_lowercase();
    const PARAMS: [&str; 9] =
        ["continue", "dsh", "ifkv", "flowname", "flowentry", "checkconnection", "gclid", "gclsrc", "gad_"];
    let b = lower.as_bytes();
    for (i, &c) in b.iter().enumerate() {
        if c == b'?' || c == b'&' {
            if PARAMS.iter().any(|p| lower[i + 1..].starts_with(p)) {
                return true;
            }
        } else if c == b'/' {
            const WORDS: [&str; 6] = ["signin", "oauth2", "oauth", "auth", "login", "challenge"];
            for w in WORDS {
                if lower[i + 1..].starts_with(w) {
                    let end = i + 1 + w.len();
                    if end == b.len() || !is_word_char(b[end]) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Lower = cleaner: short URLs with a real title sort first.
pub fn cleanliness(item: &Link) -> usize {
    let has_title = !item.title.is_empty() && item.title != item.url;
    web::js_len(&item.url) + if has_title { 0 } else { 40 }
}

/// `[dimmed prefix, host, dimmed rest]` of a plain http(s) URL for the resting
/// address bar, split from the RAW string; `None` otherwise.
pub fn url_display_parts(url: &str) -> Option<[String; 3]> {
    let u = web::parse(url)?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    let b = url.as_bytes();
    if !b.first()?.is_ascii_alphabetic() {
        return None;
    }
    let scheme_len = b.iter().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'.' | b'-')).count();
    if !url[scheme_len..].starts_with("://") {
        return None;
    }
    let after = scheme_len + 3;
    let split = |prefix_end: usize| -> Option<[String; 3]> {
        let host_len = url[prefix_end..].find(['/', '?', '#']).unwrap_or(url.len() - prefix_end);
        if host_len == 0 {
            return None;
        }
        Some([url[..prefix_end].into(), url[prefix_end..prefix_end + host_len].into(), url[prefix_end + host_len..].into()])
    };
    // optional userinfo: [^/?#@]*@
    if let Some(p) = url[after..].find(['/', '?', '#', '@']) {
        if b[after + p] == b'@' {
            if let Some(parts) = split(after + p + 1) {
                return Some(parts);
            }
        }
    }
    split(after)
}

// ── Suggestion rows ───────────────────────────────────────────────────────────

/// A row of the address-bar dropdown, reduced to what identity, preconnect and
/// re-selection need. `kind` is the JS `type` (`action`, `navigate`,
/// `switch-tab`, an engine id for engine suggestions, …).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SuggestionRow {
    pub url: Option<String>,
    pub kind: Option<String>,
    pub query: Option<String>,
    pub profile: Option<String>,
}

/// Stable identity of a row: its URL, else `type:query`.
pub fn suggestion_key(item: Option<&SuggestionRow>) -> String {
    let Some(item) = item else { return String::new() };
    match item.url.as_deref().filter(|u| !u.is_empty()) {
        Some(u) => u.into(),
        None => format!("{}:{}", item.kind.as_deref().unwrap_or(""), item.query.as_deref().unwrap_or("")),
    }
}

/// Where the active row went after a rebuild: matched by identity, else 0 (the
/// base row), or -1 for an empty list.
pub fn reindex_active(prev: &[SuggestionRow], prev_index: isize, next: &[SuggestionRow]) -> isize {
    if next.is_empty() {
        return -1;
    }
    let Some(p) = usize::try_from(prev_index).ok().and_then(|i| prev.get(i)) else { return 0 };
    let key = suggestion_key(Some(p));
    next.iter().position(|it| suggestion_key(Some(it)) == key).map_or(0, |i| i as isize)
}

/// The origin to pre-connect for a highlighted row, or `None` when nothing is
/// safe to warm (tab switch, container row, non-web scheme).
pub fn preconnect_origin(item: Option<&SuggestionRow>, engine_origin: Option<&str>) -> Option<String> {
    let item = item?;
    if item.kind.as_deref() == Some("switch-tab") || item.profile.as_deref().is_some_and(|p| !p.is_empty()) {
        return None;
    }
    if let Some(url) = item.url.as_deref().filter(|u| !u.is_empty()) {
        let u = web::parse(url)?;
        return matches!(u.scheme(), "http" | "https").then(|| web::origin(&u));
    }
    match item.kind.as_deref() {
        Some("navigate") => {
            let q = item.query.as_deref().filter(|q| !q.is_empty())?.trim();
            let full = if web::starts_with_ci(q, "http://") || web::starts_with_ci(q, "https://") {
                q.to_string()
            } else {
                format!("https://{q}")
            };
            let u = web::parse(&full)?;
            Some(if matches!(u.scheme(), "http" | "https") { web::origin(&u) } else { u.origin().ascii_serialization() })
        }
        Some("action") => engine_origin.filter(|o| !o.is_empty()).map(str::to_string),
        _ => None,
    }
}

/// Kind of a new-tab-page suggestion.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SuggestionKind {
    Tab,
    Bookmark,
    History,
}

/// A new-tab-page suggestion row. `index` is set for tab rows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NtpSuggestion {
    pub kind: SuggestionKind,
    pub url: String,
    pub title: String,
    pub index: Option<i64>,
}

/// Rows under the new-tab page's field: open tabs, then bookmarks, then
/// history, matched on title or URL, deduped by URL.
pub fn ntp_suggestions(query: &str, tabs: &[TabRef], bookmarks: &[Link], history: &[Link], limit: usize) -> Vec<NtpSuggestion> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |kind, url: &str, title: &str, index: Option<i64>| {
        if out.len() >= limit || url.is_empty() || seen.contains(url) {
            return;
        }
        if !(title.to_lowercase().contains(&q) || url.to_lowercase().contains(&q)) {
            return;
        }
        seen.insert(url.to_string());
        out.push(NtpSuggestion { kind, url: url.into(), title: title.into(), index });
    };
    for t in tabs {
        add(SuggestionKind::Tab, &t.url, &t.title, Some(t.index));
    }
    for b in bookmarks {
        add(SuggestionKind::Bookmark, &b.url, &b.title, None);
    }
    for h in history {
        add(SuggestionKind::History, &h.url, &h.title, None);
    }
    out
}

/// Tab-search rows: every tab when blank, else those whose title or URL
/// contains the query. Not deduped.
pub fn tab_search_rows(query: &str, tabs: &[TabRef], limit: usize) -> Vec<TabRef> {
    let q = query.trim().to_lowercase();
    tabs.iter()
        .filter(|t| q.is_empty() || t.title.to_lowercase().contains(&q) || t.url.to_lowercase().contains(&q))
        .take(limit)
        .cloned()
        .collect()
}

/// Where a new-tab-page tile came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TileSource {
    Custom,
    Essential,
    Frequent,
}

/// A new-tab-page shortcut tile.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tile {
    pub source: TileSource,
    pub url: String,
    pub title: String,
}

/// The NTP tiles: the user's own (always shown), then Essentials, then
/// most-visited, up to `max`; `hidden` hides only the last two kinds.
pub fn ntp_tiles(custom: &[Link], hidden: &[String], essentials: &[Link], frequent: &[Link], max: usize) -> Vec<Tile> {
    let hidden: HashSet<&str> = hidden.iter().map(String::as_str).collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut add = |source, it: &Link, honour_hidden: bool| {
        if out.len() >= max || it.url.is_empty() || seen.contains(&it.url) {
            return;
        }
        if honour_hidden && hidden.contains(it.url.as_str()) {
            return;
        }
        seen.insert(it.url.clone());
        out.push(Tile { source, url: it.url.clone(), title: it.title.clone() });
    };
    custom.iter().for_each(|t| add(TileSource::Custom, t, false));
    essentials.iter().for_each(|t| add(TileSource::Essential, t, true));
    frequent.iter().for_each(|t| add(TileSource::Frequent, t, true));
    out
}

/// Normalise "Add shortcut" input to an http(s) tile URL, or `""`.
pub fn tile_url(text: &str) -> String {
    let t = text.trim();
    if t.is_empty() {
        return String::new();
    }
    let b = t.as_bytes();
    let scheme_len = if b[0].is_ascii_alphabetic() {
        b.iter().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'.' | b'-')).count()
    } else {
        0
    };
    let has_scheme = scheme_len > 0 && b.get(scheme_len) == Some(&b':');
    let candidate = if has_scheme {
        t.to_string()
    } else {
        if t.chars().any(char::is_whitespace) || !t.contains('.') {
            return String::new();
        }
        format!("https://{t}")
    };
    match web::parse(&candidate) {
        Some(u) if matches!(u.scheme(), "http" | "https") && !web::hostname(&u).is_empty() => u.as_str().into(),
        _ => String::new(),
    }
}

/// Apply a reorder of SOME tabs to the full order: the slots `partial`'s
/// members occupy are refilled in `partial`'s order; unknowns and repeats are
/// ignored.
pub fn merge_order(full: &[i64], partial: &[i64]) -> Vec<i64> {
    let in_full: HashSet<i64> = full.iter().copied().collect();
    let mut seen = HashSet::new();
    let mut wanted = Vec::new();
    for &i in partial {
        if in_full.contains(&i) && seen.insert(i) {
            wanted.push(i);
        }
    }
    let mut k = 0;
    full.iter()
        .map(|&i| {
            if seen.contains(&i) {
                k += 1;
                wanted[k - 1]
            } else {
                i
            }
        })
        .collect()
}

/// Error-page copy for a Chromium net error code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ErrorCopy {
    pub key: &'static str,
    pub title: &'static str,
    pub detail: &'static str,
}

/// Map a net error code (as its decimal string, e.g. `"-105"`) to copy.
pub fn error_copy(code: &str) -> ErrorCopy {
    let key = match code {
        "-105" | "-3" => "notFound",
        "-106" | "-2" | "-100" => "offline",
        "-7" | "-118" => "timedOut",
        "-102" | "-101" | "-6" => "interrupted",
        "-310" => "redirects",
        _ => "default",
    };
    let (title, detail) = match key {
        "notFound" => ("This site can’t be found", "Check the address for typos, or try again in a moment."),
        "offline" => ("You’re offline", "Check your Wi-Fi or network cable, then try again."),
        "timedOut" => ("This site took too long to respond", "It may be busy. Try again in a moment."),
        "interrupted" => ("The connection was interrupted", "Try again. If it keeps happening, the site may be down."),
        "redirects" => ("This page keeps redirecting", "Clearing this site’s cookies sometimes fixes it."),
        _ => ("This page couldn’t load", "Try again."),
    };
    ErrorCopy { key, title, detail }
}

/// Most-visited from newest-first history: one tile per site (host without
/// `www.`) showing its most-visited page, sites ranked by all their visits,
/// ties by recency; search-result pages skipped, `exclude` left out.
pub fn most_visited(history: &[Link], n: usize, exclude: Option<&HashSet<String>>) -> Vec<Link> {
    struct Stat {
        url: String,
        title: String,
        host: String,
        count: usize,
        first: usize,
    }
    let mut stats: Vec<Stat> = Vec::new();
    for (i, e) in history.iter().enumerate() {
        if !(web::starts_with_ci(&e.url, "http:") || web::starts_with_ci(&e.url, "https:")) {
            continue;
        }
        if exclude.is_some_and(|x| x.contains(&e.url)) {
            continue;
        }
        let Some(u) = web::parse(&e.url) else { continue };
        if u.path().ends_with("/search") && u.query_pairs().any(|(k, _)| k == "q") {
            continue;
        }
        let host = u.host_str().unwrap_or("").to_ascii_lowercase();
        let host = host.strip_prefix("www.").unwrap_or(&host).to_string();
        match stats.iter_mut().find(|s| s.url == e.url) {
            Some(s) => s.count += 1,
            None => stats.push(Stat { url: e.url.clone(), title: e.title.clone(), host, count: 1, first: i }),
        }
    }
    let by_count = |a: &Stat, b: &Stat| b.count.cmp(&a.count).then(a.first.cmp(&b.first));
    stats.sort_by(by_count);
    let mut sites: Vec<Stat> = Vec::new();
    for p in stats {
        match sites.iter_mut().find(|s| s.host == p.host) {
            // The site's visits rank it; its best page stays the tile.
            Some(s) => {
                s.count += p.count;
                s.first = s.first.min(p.first);
            }
            None => sites.push(p),
        }
    }
    sites.sort_by(by_count);
    sites.into_iter().take(n).map(|s| Link { url: s.url, title: s.title }).collect()
}

// ── Display ───────────────────────────────────────────────────────────────────

/// How a URL is shown in lists: host (no `www.`) + first path segment, decoded.
/// Non-web and unparseable input comes back unchanged (trimmed).
pub fn display_url(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    let Some(u) = web::parse(s) else { return s.into() };
    if !matches!(u.scheme(), "http" | "https") {
        return s.into();
    }
    let host = web::strip_www(&web::host(&u).to_lowercase()).to_string();
    let first = u.path().split('/').find(|p| !p.is_empty()).unwrap_or("");
    let seg = decode_uri_component(first).unwrap_or_else(|_| first.to_string());
    if seg.is_empty() {
        host
    } else {
        format!("{host}/{seg}")
    }
}

/// A list row's two lines.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowText {
    pub primary: String,
    pub secondary: String,
}

/// Title + display URL; with no real title the host is the title and the path
/// the second line — a URL is never a title.
pub fn row_text(title: &str, url: &str) -> RowText {
    let d = display_url(url);
    let t = title.trim();
    if !t.is_empty() && t != url && t != d {
        return RowText { primary: t.into(), secondary: d };
    }
    let host = web::parse(url)
        .filter(|u| matches!(u.scheme(), "http" | "https"))
        .map(|u| web::strip_www(&web::host(&u).to_lowercase()).to_string())
        .unwrap_or_default();
    if host.is_empty() {
        return RowText { primary: if d.is_empty() { url.into() } else { d }, secondary: String::new() };
    }
    let secondary = d.strip_prefix(host.as_str()).map(str::to_string).unwrap_or(d);
    RowText { primary: host, secondary }
}

/// A run of suggestion text, bold or not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub text: String,
    pub strong: bool,
}

/// Emphasis mode for [`emphasis`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmphasisMode {
    /// Page row: the typed characters are bold.
    Match,
    /// Search row: what the suggestion adds is bold.
    Completion,
}

fn lower_char(c: char) -> char {
    let mut l = c.to_lowercase();
    match (l.next(), l.next()) {
        (Some(x), None) => x,
        _ => c,
    }
}

/// Split `text` into bold/regular segments for `query` (case-insensitive,
/// first occurrence only).
pub fn emphasis(text: &str, query: &str, mode: EmphasisMode) -> Vec<Segment> {
    let t: Vec<char> = text.chars().collect();
    let q: Vec<char> = query.trim().chars().map(lower_char).collect();
    let completion = mode == EmphasisMode::Completion;
    let tl: Vec<char> = t.iter().copied().map(lower_char).collect();
    let found = if q.is_empty() || q.len() > tl.len() {
        None
    } else {
        (0..=tl.len() - q.len()).find(|&i| tl[i..i + q.len()] == q[..])
    };
    let Some(i) = found else {
        return if t.is_empty() {
            Vec::new()
        } else {
            vec![Segment { text: text.into(), strong: completion && !q.is_empty() }]
        };
    };
    let mut out = Vec::new();
    let mut push = |s: &[char], strong| {
        if !s.is_empty() {
            out.push(Segment { text: s.iter().collect(), strong });
        }
    };
    push(&t[..i], completion);
    push(&t[i..i + q.len()], !completion);
    push(&t[i + q.len()..], completion);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn engine(id: &str, keyword: &str, url: &str) -> Engine {
        Engine { id: id.into(), name: id.into(), keyword: keyword.into(), url: url.into(), built_in: false, suggest: String::new() }
    }

    fn row(url: Option<&str>, kind: Option<&str>, query: Option<&str>) -> SuggestionRow {
        SuggestionRow { url: url.map(Into::into), kind: kind.map(Into::into), query: query.map(Into::into), profile: None }
    }

    #[test]
    fn typed_text_is_url_or_search() {
        for u in ["https://example.com", "example.com", "example.co.uk/path", "localhost:3000", "sub.domain.io"] {
            assert!(looks_like_url(u), "{u} should look like a URL");
        }
        for q in ["how to tie a tie", "electron", "why is the sky blue", "a.b c"] {
            assert!(!looks_like_url(q), "{q} should look like a search");
        }
        assert!(!looks_like_url("a/b.com"));
        assert!(!looks_like_url("localhostx"));
    }

    #[test]
    fn dedup_key_ignores_www_scheme_slash() {
        assert_eq!(normalize_url("https://www.example.com/path/"), normalize_url("http://example.com/path"));
    }

    #[test]
    fn ranking_prefers_host_over_title() {
        let host = Link::new("https://youtube.com/", "Nothing relevant");
        let title = Link::new("https://other.example/x", "You Tube fan page");
        assert!(link_score(&host, "you") < link_score(&title, "you"));
    }

    #[test]
    fn one_letter_query_no_substring() {
        assert_eq!(link_score(&Link::new("https://gymshark.com/", "Gymshark"), "y"), -1);
        assert_eq!(link_score(&Link::new("https://youtube.com/", "YouTube"), "y"), 0);
        assert_eq!(link_score(&Link::new("https://m.youtube.com/", ""), "you"), 1);
        assert_eq!(link_score(&Link::new("https://x.com/a/tubes", ""), "tub"), 3);
    }

    #[test]
    fn low_value_matches_dropped() {
        assert!(is_low_value_match("https://accounts.example.com/signin?continue=x", 2));
        assert!(is_low_value_match(&format!("https://example.com/{}", "a".repeat(120)), 2));
        assert!(!is_low_value_match("https://accounts.example.com/signin", 0));
        assert!(is_low_value_match("https://x.com/oauth2/x", 2));
        assert!(!is_low_value_match("https://x.com/authors", 2));
    }

    #[test]
    fn cleanliness_prefers_titled() {
        let titled = Link::new("https://a.example/x", "A page");
        let untitled = Link::new("https://a.example/x", "https://a.example/x");
        assert!(cleanliness(&titled) < cleanliness(&untitled));
    }

    #[test]
    fn resting_display_parts() {
        let p = |a: &str, b: &str, c: &str| Some([a.to_string(), b.to_string(), c.to_string()]);
        assert_eq!(url_display_parts("https://example.com/a?b=1"), p("https://", "example.com", "/a?b=1"));
        assert_eq!(url_display_parts("file:///tmp/x"), None);
        assert_eq!(url_display_parts("https://user:pw@example.com/x"), p("https://user:pw@", "example.com", "/x"));
    }

    #[test]
    fn suggestion_keys() {
        assert_eq!(suggestion_key(Some(&row(Some("https://youtube.com/"), Some("history"), None))), "https://youtube.com/");
        assert_eq!(suggestion_key(Some(&row(None, Some("google"), Some("cats")))), "google:cats");
        assert_eq!(suggestion_key(Some(&row(None, Some("action"), Some("cats")))), "action:cats");
    }

    #[test]
    fn active_row_survives_by_identity() {
        let prev = vec![row(None, Some("action"), Some("you")), row(Some("https://youtube.com/"), None, None), row(Some("https://you.com/"), None, None)];
        let next = vec![row(None, Some("action"), Some("you")), row(None, Some("google"), Some("you tube")), row(Some("https://youtube.com/"), None, None)];
        assert_eq!(reindex_active(&prev, 1, &next), 2);
        let gone = vec![row(None, Some("action"), Some("you")), row(Some("https://other.com/"), None, None)];
        assert_eq!(reindex_active(&prev, 1, &gone), 0);
        assert_eq!(reindex_active(&prev, -1, &next), 0);
        assert_eq!(reindex_active(&prev, 1, &[]), -1);
    }

    #[test]
    fn preconnect_per_row_type() {
        let e = Some("https://duckduckgo.com");
        assert_eq!(preconnect_origin(Some(&row(Some("https://youtube.com/watch?v=1"), None, None)), e).as_deref(), Some("https://youtube.com"));
        assert_eq!(preconnect_origin(Some(&row(None, Some("navigate"), Some("example.com/x"))), e).as_deref(), Some("https://example.com"));
        assert_eq!(preconnect_origin(Some(&row(None, Some("navigate"), Some("https://a.com/p"))), e).as_deref(), Some("https://a.com"));
        assert_eq!(preconnect_origin(Some(&row(None, Some("action"), Some("cats"))), e).as_deref(), e);
        assert_eq!(preconnect_origin(Some(&row(None, Some("switch-tab"), None)), e), None);
        let mut container = row(Some("https://x.com/"), None, None);
        container.profile = Some("work".into());
        assert_eq!(preconnect_origin(Some(&container), e), None);
        assert_eq!(preconnect_origin(Some(&row(Some("about:blank"), None, None)), e), None);
    }

    #[test]
    fn to_navigable_url_like_the_omnibox() {
        let es = [engine("google", "", "https://www.google.com/search?q=%s")];
        let nav = |t: &str| to_navigable_url(t, &es, "google");
        assert_eq!(nav("https://a.com/p"), "https://a.com/p");
        assert_eq!(nav("example.com/x"), "https://example.com/x");
        assert_eq!(nav("northstar://home"), "northstar://home");
        assert_eq!(nav("file:///tmp/x"), "file:///tmp/x");
        assert_eq!(nav("view-source:https://a.com/"), "view-source:https://a.com/");
        assert_eq!(nav("hello world"), "https://www.google.com/search?q=hello%20world");
        assert_eq!(nav("   "), "");
        assert_eq!(nav("localhost:3000"), "http://localhost:3000");
        assert_eq!(nav("localhost"), "http://localhost");
        assert_eq!(nav("192.168.1.1/admin"), "http://192.168.1.1/admin");
        assert_eq!(nav("localhostess"), "https://www.google.com/search?q=localhostess");
        assert_eq!(nav("?example.com"), "https://www.google.com/search?q=example.com");
        assert_eq!(nav("? two words"), "https://www.google.com/search?q=two%20words");
        assert_eq!(nav("?"), "");
        // The engine's own pages are searched for, never opened.
        assert_eq!(nav("about:blank"), "about:blank");
        assert_eq!(nav("about:version"), "https://www.google.com/search?q=about%3Aversion");
        assert!(nav("chrome://version").starts_with("https://www.google.com/search?q="));
    }

    #[test]
    fn ntp_suggestions_rank_and_dedup() {
        let tabs = [TabRef { index: 4, url: "https://github.com/x".into(), title: "GitHub repo".into() }];
        let bookmarks = [Link::new("https://github.com/x", "dup of the tab"), Link::new("https://git-scm.com", "Git")];
        let history = [Link::new("https://gitlab.com", "GitLab"), Link::new("https://git-scm.com", "Git again"), Link::new("https://news.com", "News")];
        let rows = ntp_suggestions("git", &tabs, &bookmarks, &history, 6);
        let got: Vec<_> = rows.iter().map(|r| (r.kind, r.url.as_str())).collect();
        assert_eq!(got, vec![(SuggestionKind::Tab, "https://github.com/x"), (SuggestionKind::Bookmark, "https://git-scm.com"), (SuggestionKind::History, "https://gitlab.com")]);
        assert_eq!(rows[0].index, Some(4));
        assert!(ntp_suggestions("  ", &tabs, &bookmarks, &history, 6).is_empty());
        assert_eq!(ntp_suggestions("g", &tabs, &bookmarks, &history, 2).len(), 2);
    }

    #[test]
    fn tab_search_rows_filter() {
        let t = |i, u: &str, ti: &str| TabRef { index: i, url: u.into(), title: ti.into() };
        let tabs = [t(1, "https://a.com/", "Alpha"), t(2, "https://b.com/", "Beta"), t(3, "https://a.com/", "Alpha")];
        let idx = |q: &str, l| tab_search_rows(q, &tabs, l).iter().map(|r| r.index).collect::<Vec<_>>();
        assert_eq!(idx("", 12), vec![1, 2, 3]);
        assert_eq!(idx("alp", 12), vec![1, 3]);
        assert_eq!(idx("b.com", 12), vec![2]);
        assert_eq!(idx("", 2).len(), 2);
    }

    #[test]
    fn ntp_tiles_order_and_hidden() {
        let custom = [Link::new("https://mine.com/", "Mine"), Link::new("https://hid.com/", "Kept")];
        let hidden = ["https://hid.com/".to_string(), "https://e2.com/".into(), "https://f2.com/".into()];
        let ess = [Link::new("https://e1.com/", "E1"), Link::new("https://e2.com/", "E2"), Link::new("https://mine.com/", "dup")];
        let freq = [Link::new("https://f1.com/", "F1"), Link::new("https://f2.com/", "F2"), Link::new("https://f3.com/", "F3")];
        let t = ntp_tiles(&custom, &hidden, &ess, &freq, 5);
        let got: Vec<_> = t.iter().map(|x| (x.source, x.url.as_str())).collect();
        assert_eq!(got, vec![
            (TileSource::Custom, "https://mine.com/"), (TileSource::Custom, "https://hid.com/"),
            (TileSource::Essential, "https://e1.com/"), (TileSource::Frequent, "https://f1.com/"), (TileSource::Frequent, "https://f3.com/"),
        ]);
        assert!(ntp_tiles(&[], &[], &[], &[], 8).is_empty());
    }

    #[test]
    fn tile_url_accepts_addresses_only() {
        assert_eq!(tile_url("example.com"), "https://example.com/");
        assert_eq!(tile_url(" https://a.com/x?y=1 "), "https://a.com/x?y=1");
        assert_eq!(tile_url("http://local.test:8080"), "http://local.test:8080/");
        assert_eq!(tile_url("just words"), "");
        assert_eq!(tile_url("javascript:alert(1)"), "");
        assert_eq!(tile_url(""), "");
    }

    #[test]
    fn merge_order_subset() {
        assert_eq!(merge_order(&[0, 1, 2, 3, 4], &[4, 1, 3]), vec![0, 4, 2, 1, 3]);
        assert_eq!(merge_order(&[0, 1, 2], &[2, 1, 0]), vec![2, 1, 0]);
        assert_eq!(merge_order(&[0, 1, 2], &[9, 2, 0]), vec![2, 1, 0]);
        assert_eq!(merge_order(&[0, 1, 2], &[2, 2, 0]), vec![2, 1, 0]);
        assert_eq!(merge_order(&[0, 1], &[]), vec![0, 1]);
    }

    #[test]
    fn error_copy_maps_codes() {
        for c in ["-105", "-3"] { assert_eq!(error_copy(c).title, "This site can’t be found"); }
        for c in ["-106", "-2", "-100"] { assert_eq!(error_copy(c).title, "You’re offline"); }
        for c in ["-7", "-118"] { assert_eq!(error_copy(c).title, "This site took too long to respond"); }
        for c in ["-102", "-101", "-6"] { assert_eq!(error_copy(c).title, "The connection was interrupted"); }
        assert_eq!(error_copy("-310").title, "This page keeps redirecting");
        assert_eq!(error_copy("-310").detail, "Clearing this site’s cookies sometimes fixes it.");
        assert_eq!(error_copy("-999").title, "This page couldn’t load");
        assert_eq!(error_copy("-105").key, "notFound");
        assert_eq!(error_copy("undefined").key, "default");
        for c in ["-105", "-106", "-7", "-102", "-310", "-1"] {
            let e = error_copy(c);
            assert!(!format!("{}{}", e.title, e.detail).contains("404"));
        }
    }

    #[test]
    fn most_visited_counts() {
        let h = [
            Link::new("https://a.com/", "A"), Link::new("https://b.com/", "B"),
            Link::new("https://a.com/", "A"), Link::new("https://c.com/", "C"),
            Link::new("https://www.google.com/search?q=x", "x - Search"),
            Link::new("https://b.com/", "B"), Link::new("https://a.com/", "A"),
        ];
        let urls = |v: Vec<Link>| v.into_iter().map(|l| l.url).collect::<Vec<_>>();
        assert_eq!(urls(most_visited(&h, 3, None)), vec!["https://a.com/", "https://b.com/", "https://c.com/"]);
        let ex: HashSet<String> = ["https://a.com/".to_string()].into();
        assert_eq!(urls(most_visited(&h, 2, Some(&ex))), vec!["https://b.com/", "https://c.com/"]);
    }

    #[test]
    fn most_visited_one_tile_per_site() {
        let h = [
            Link::new("https://www.science.org/content/x", "Science"), Link::new("https://b.com/", "B"),
            Link::new("https://science.org/", "Science"), Link::new("https://b.com/", "B"),
            Link::new("https://www.science.org/content/x", "Science"),
        ];
        let urls = |v: Vec<Link>| v.into_iter().map(|l| l.url).collect::<Vec<_>>();
        // science.org: 3 visits over two pages -> one tile, its most-visited page, ranked first.
        assert_eq!(urls(most_visited(&h, 8, None)), vec!["https://www.science.org/content/x", "https://b.com/"]);
    }

    #[test]
    fn keyword_search_agrees() {
        let es = [engine("google", "g", "https://www.google.com/search?q=%s"), engine("wiki", "w", "https://en.wikipedia.org/w/index.php?search=%s")];
        assert_eq!(search_url("w electron", &es, "google"), "https://en.wikipedia.org/w/index.php?search=electron");
        assert_eq!(search_url("electron", &es, "google"), "https://www.google.com/search?q=electron");
        assert!(keyword_engine("w", &es).is_none());
    }

    #[test]
    fn display_url_host_and_first_segment() {
        assert_eq!(display_url("https://www.youtube.com/watch?v=abc123&t=9"), "youtube.com/watch");
        assert_eq!(display_url("https://github.com/rust-lang/rust/pull/12"), "github.com/rust-lang");
        assert_eq!(display_url("http://example.com/"), "example.com");
        assert_eq!(display_url("https://example.com"), "example.com");
        assert_eq!(display_url("https://en.wikipedia.org/wiki/Web_browser#History"), "en.wikipedia.org/wiki");
        assert_eq!(display_url("https://www.example.com/%E2%9C%93/x"), "example.com/✓");
        assert_eq!(display_url("https://WWW.Example.COM/A"), "example.com/A");
        assert_eq!(display_url("http://localhost:3000/app"), "localhost:3000/app");
        assert_eq!(display_url("northstar://settings"), "northstar://settings");
        assert_eq!(display_url("not a url"), "not a url");
        assert_eq!(display_url(""), "");
    }

    #[test]
    fn row_text_never_uses_url_as_title() {
        let r = |p: &str, s: &str| RowText { primary: p.into(), secondary: s.into() };
        assert_eq!(row_text("Web browser", "https://en.wikipedia.org/wiki/Web_browser?x=1"), r("Web browser", "en.wikipedia.org/wiki"));
        assert_eq!(row_text("", "https://www.youtube.com/watch?v=1"), r("youtube.com", "/watch"));
        assert_eq!(row_text("", "https://example.com/"), r("example.com", ""));
        assert_eq!(row_text("https://example.com/a", "https://example.com/a"), r("example.com", "/a"));
        assert_eq!(row_text("Settings", "settings"), r("Settings", "settings"));
    }

    #[test]
    fn emphasis_rules() {
        let bold = |v: Vec<Segment>| v.into_iter().filter(|s| s.strong).map(|s| s.text).collect::<String>();
        assert_eq!(bold(emphasis("Web browser - Wikipedia", "wiki", EmphasisMode::Match)), "Wiki");
        assert_eq!(bold(emphasis("wikipedia", "wiki", EmphasisMode::Completion)), "pedia");
        assert_eq!(bold(emphasis("Example", "zzz", EmphasisMode::Match)), "");
        assert_eq!(bold(emphasis("weather", "zzz", EmphasisMode::Completion)), "weather");
        assert_eq!(emphasis("ABC", "b", EmphasisMode::Match).into_iter().map(|s| s.text).collect::<String>(), "ABC");
        assert!(emphasis("", "a", EmphasisMode::Match).is_empty());
    }

    #[test]
    fn sidebar_clamp_reexported() {
        assert_eq!(clamp_sidebar_width(40.0, 1440.0), 178);
        assert_eq!(sidebar_limits(600.0).max, 320);
    }
}
