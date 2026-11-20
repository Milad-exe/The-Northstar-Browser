//! Import / export of the user's own data (port of `features/user-data.js`):
//! Netscape bookmark HTML, password CSV and history CSV.

use crate::bookmarks::ImportNode;
use regex::Regex;
use serde_json::Value;
use std::sync::OnceLock;

pub fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

pub fn unescape_html(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

/// Serialise a bookmark tree (the stored JSON nodes) to Netscape HTML.
pub fn bookmarks_to_html(items: &[Value]) -> String {
    let mut lines: Vec<String> = vec![
        "<!DOCTYPE NETSCAPE-Bookmark-file-1>".into(),
        "<!-- This is an automatically generated file. It will be read and overwritten. -->".into(),
        "<META HTTP-EQUIV=\"Content-Type\" CONTENT=\"text/html; charset=UTF-8\">".into(),
        "<TITLE>Bookmarks</TITLE>".into(),
        "<H1>Bookmarks</H1>".into(),
        "<DL><p>".into(),
    ];
    fn s<'a>(v: &'a Value, k: &str) -> &'a str {
        v.get(k).and_then(Value::as_str).unwrap_or("")
    }
    fn walk(list: &[Value], depth: usize, lines: &mut Vec<String>) {
        let pad = "    ".repeat(depth);
        for item in list {
            if s(item, "type") == "folder" {
                let t = if s(item, "title").is_empty() { "Folder" } else { s(item, "title") };
                lines.push(format!("{pad}<DT><H3>{}</H3>", escape_html(t)));
                lines.push(format!("{pad}<DL><p>"));
                let kids = item.get("children").and_then(Value::as_array).cloned().unwrap_or_default();
                walk(&kids, depth + 1, lines);
                lines.push(format!("{pad}</DL><p>"));
            } else if !s(item, "url").is_empty() {
                let url = s(item, "url");
                let added = match item.get("addedAt").and_then(Value::as_f64) {
                    Some(ms) if ms != 0.0 => format!(" ADD_DATE=\"{}\"", (ms / 1000.0).floor() as i64),
                    _ => String::new(),
                };
                let title = if s(item, "title").is_empty() { url } else { s(item, "title") };
                lines.push(format!("{pad}<DT><A HREF=\"{}\"{added}>{}</A>", escape_html(url), escape_html(title)));
            }
        }
    }
    walk(items, 1, &mut lines);
    lines.push("</DL><p>".into());
    lines.join("\n") + "\n"
}

/// One bookmark read from Netscape HTML.
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedBookmark {
    pub title: String,
    pub url: String,
    /// Nearest enclosing folder title, if any.
    pub folder: Option<String>,
    /// ms since epoch from ADD_DATE.
    pub added_at: Option<i64>,
}

fn re(cell: &'static OnceLock<Regex>, pat: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pat).expect("static regex"))
}

/// Parse Netscape bookmark HTML into a flat list (folder = nearest named ancestor).
pub fn parse_bookmarks_html(html: &str) -> Vec<ParsedBookmark> {
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    static HREF_D: OnceLock<Regex> = OnceLock::new();
    static HREF_S: OnceLock<Regex> = OnceLock::new();
    static ADDED: OnceLock<Regex> = OnceLock::new();
    static SCHEME: OnceLock<Regex> = OnceLock::new();
    let token = re(&TOKEN, r"(?i)<\s*(/?)\s*(DL|H3|A)\b([^>]*)>([^<]*)");
    let href_d = re(&HREF_D, r#"(?i)href\s*=\s*"([^"]*)""#);
    let href_s = re(&HREF_S, r"(?i)href\s*=\s*'([^']*)'");
    let added_re = re(&ADDED, r#"(?i)add_date\s*=\s*"(\d+)""#);
    let scheme = re(&SCHEME, r"(?i)^https?:|^ftp:|^file:");

    let mut out = Vec::new();
    let mut stack: Vec<String> = Vec::new();
    for m in token.captures_iter(html) {
        let closing = &m[1] == "/";
        let tag = m[2].to_ascii_uppercase();
        let attrs = m.get(3).map_or("", |x| x.as_str());
        let text = unescape_html(m.get(4).map_or("", |x| x.as_str()).trim());
        if tag == "H3" && !closing {
            stack.push(if text.is_empty() { "Imported".into() } else { text });
            continue;
        }
        if tag == "DL" && closing {
            stack.pop();
            continue;
        }
        if tag == "A" && !closing {
            let href = href_d.captures(attrs).or_else(|| href_s.captures(attrs));
            let url = href.map(|h| unescape_html(&h[1])).unwrap_or_default();
            if !scheme.is_match(&url) {
                continue;
            }
            let added_at = added_re.captures(attrs).and_then(|a| a[1].parse::<i64>().ok()).map(|s| s * 1000);
            out.push(ParsedBookmark {
                title: if text.is_empty() { url.clone() } else { text },
                url,
                folder: stack.last().cloned(),
                added_at,
            });
        }
    }
    out
}

/// Group parsed bookmarks into an import tree: loose ones at the top, the rest
/// in one folder per distinct folder name (in first-seen order).
pub fn parsed_to_import_tree(items: &[ParsedBookmark]) -> Vec<ImportNode> {
    let mut out: Vec<ImportNode> = Vec::new();
    let mut folder_idx: Vec<(String, usize)> = Vec::new();
    for b in items {
        let node = ImportNode::Bookmark { title: b.title.clone(), url: b.url.clone() };
        match &b.folder {
            None => out.push(node),
            Some(f) => {
                if let Some((_, i)) = folder_idx.iter().find(|(n, _)| n == f) {
                    if let ImportNode::Folder { children, .. } = &mut out[*i] {
                        children.push(node);
                    }
                } else {
                    folder_idx.push((f.clone(), out.len()));
                    out.push(ImportNode::Folder { title: f.clone(), children: vec![node] });
                }
            }
        }
    }
    out
}

/// RFC4180-ish CSV: quoted fields, doubled quotes, CRLF or LF, BOM stripped.
/// Rows whose every cell is empty are dropped.
pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let src = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut rows = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut it = src.chars().peekable();
    while let Some(c) = it.next() {
        if quoted {
            if c == '"' {
                if it.peek() == Some(&'"') {
                    field.push('"');
                    it.next();
                } else {
                    quoted = false;
                }
            } else {
                field.push(c);
            }
            continue;
        }
        match c {
            '"' => quoted = true,
            ',' => row.push(std::mem::take(&mut field)),
            '\r' => {}
            '\n' => {
                row.push(std::mem::take(&mut field));
                rows.push(std::mem::take(&mut row));
            }
            _ => field.push(c),
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows.into_iter().filter(|r| r.iter().any(|c| !c.is_empty())).collect()
}

pub fn to_csv(header: &[&str], rows: &[Vec<String>]) -> String {
    fn cell(s: &str) -> String {
        if s.contains(['"', ',', '\n', '\r']) {
            format!("\"{}\"", s.replace('"', "\"\""))
        } else {
            s.to_string()
        }
    }
    let mut lines = vec![header.iter().map(|h| cell(h)).collect::<Vec<_>>().join(",")];
    for r in rows {
        lines.push(r.iter().map(|c| cell(c)).collect::<Vec<_>>().join(","));
    }
    lines.join("\n") + "\n"
}

/// A credential read from or written to CSV.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PasswordRow {
    pub origin: String,
    pub username: String,
    pub password: String,
}

/// Parse a password CSV, matching columns by known aliases.
pub fn parse_password_csv(text: &str) -> Vec<PasswordRow> {
    let rows = parse_csv(text);
    if rows.len() < 2 {
        return Vec::new();
    }
    let header: Vec<String> = rows[0]
        .iter()
        .map(|h| {
            let h = h.trim().to_lowercase();
            let h = h.strip_prefix('"').unwrap_or(&h).to_string();
            h.strip_suffix('"').unwrap_or(&h).to_string()
        })
        .collect();
    let find = |names: &[&str]| names.iter().find_map(|n| header.iter().position(|h| h == n));
    let url_col = find(&["url", "origin", "website", "login_uri", "web site", "hostname"]);
    let user_col = find(&["username", "user", "login", "login_username", "email", "account"]);
    let pass_col = find(&["password", "login_password", "pass"]);
    let (Some(url_col), Some(pass_col)) = (url_col, pass_col) else { return Vec::new() };
    static HAS_SCHEME: OnceLock<Regex> = OnceLock::new();
    let has_scheme = re(&HAS_SCHEME, r"(?i)^[a-z]+://");
    let mut out = Vec::new();
    for row in &rows[1..] {
        let url = row.get(url_col).map(|s| s.trim()).unwrap_or("");
        let password = row.get(pass_col).cloned().unwrap_or_default();
        if url.is_empty() || password.is_empty() {
            continue;
        }
        let full = if has_scheme.is_match(url) { url.to_string() } else { format!("https://{url}") };
        let Ok(parsed) = url::Url::parse(&full) else { continue };
        let username = user_col.and_then(|c| row.get(c)).map(|s| s.trim().to_string()).unwrap_or_default();
        out.push(PasswordRow { origin: parsed.origin().ascii_serialization(), username, password });
    }
    out
}

pub fn passwords_to_csv(records: &[PasswordRow]) -> String {
    let rows: Vec<Vec<String>> =
        records.iter().map(|r| vec![r.origin.clone(), r.username.clone(), r.password.clone()]).collect();
    to_csv(&["url", "username", "password"], &rows)
}

/// History entries → CSV (`url,title,visited_at`), timestamps normalised to ISO.
pub fn history_to_csv(entries: &[crate::history::HistoryEntry]) -> String {
    let rows: Vec<Vec<String>> = entries
        .iter()
        .map(|e| {
            let ts = if e.timestamp.is_empty() {
                String::new()
            } else {
                crate::util::parse_iso_ms(&e.timestamp).map(crate::util::iso_from_ms).unwrap_or_else(|| e.timestamp.clone())
            };
            vec![e.url.clone(), e.title.clone(), ts]
        })
        .collect();
    to_csv(&["url", "title", "visited_at"], &rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const CHROME_EXPORT: &str = r#"<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1600000000" LAST_MODIFIED="1600000000" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
    <DL><p>
        <DT><A HREF="https://example.com/" ADD_DATE="1600000000">Example &amp; Co</A>
        <DT><H3>Work</H3>
        <DL><p>
            <DT><A HREF="https://jira.internal/browse/ABC-1">Ticket &lt;1&gt;</A>
        </DL><p>
        <DT><A HREF="javascript:void(0)">A bookmarklet</A>
    </DL><p>
    <DT><A HREF="https://news.example.org/">News</A>
</DL><p>"#;

    // ── Bookmarks: Netscape HTML ──
    #[test]
    fn bookmark_import_reads_a_chrome_export() {
        let urls: Vec<_> = parse_bookmarks_html(CHROME_EXPORT).into_iter().map(|i| i.url).collect();
        assert_eq!(urls, vec!["https://example.com/", "https://jira.internal/browse/ABC-1", "https://news.example.org/"]);
    }

    #[test]
    fn bookmark_import_unescapes_entities_in_titles() {
        let items = parse_bookmarks_html(CHROME_EXPORT);
        assert_eq!(items[0].title, "Example & Co");
        assert_eq!(items[1].title, "Ticket <1>");
        assert_eq!(items[0].added_at, Some(1_600_000_000_000));
    }

    #[test]
    fn bookmark_import_tracks_the_enclosing_folder() {
        let items = parse_bookmarks_html(CHROME_EXPORT);
        assert_eq!(items[0].folder.as_deref(), Some("Bookmarks bar"));
        assert_eq!(items[1].folder.as_deref(), Some("Work"));
        assert_eq!(items[2].folder, None, "a top-level bookmark has no folder");
    }

    #[test]
    fn bookmark_export_round_trips_through_the_importer() {
        let html = bookmarks_to_html(&[
            json!({ "type": "folder", "title": "Reading", "children": [{ "type": "bookmark", "url": "https://a.example/x?y=1&z=2", "title": "A & B" }] }),
            json!({ "type": "bookmark", "url": "https://b.example/", "title": "B", "addedAt": 1_600_000_000_500i64 }),
        ]);
        assert!(html.contains("ADD_DATE=\"1600000000\""));
        let back = parse_bookmarks_html(&html);
        assert_eq!(back.len(), 2);
        assert_eq!(back[0].url, "https://a.example/x?y=1&z=2", "ampersands survive the round trip");
        assert_eq!(back[0].title, "A & B");
        assert_eq!(back[0].folder.as_deref(), Some("Reading"));
    }

    #[test]
    fn bookmark_import_survives_a_file_with_no_bookmarks() {
        assert!(parse_bookmarks_html("<html><body>nothing</body></html>").is_empty());
    }

    #[test]
    fn import_tree_groups_by_folder() {
        let tree = parsed_to_import_tree(&parse_bookmarks_html(CHROME_EXPORT));
        assert_eq!(tree.len(), 3);
        assert!(matches!(&tree[0], ImportNode::Folder { title, .. } if title == "Bookmarks bar"));
        assert!(matches!(&tree[2], ImportNode::Bookmark { url, .. } if url == "https://news.example.org/"));
    }

    // ── Passwords: CSV ──
    fn row(o: &str, u: &str, p: &str) -> PasswordRow {
        PasswordRow { origin: o.into(), username: u.into(), password: p.into() }
    }

    #[test]
    fn password_import_reads_the_chrome_column_names() {
        let rows = parse_password_csv("name,url,username,password\nExample,https://example.com/login,alice,hunter2\n");
        assert_eq!(rows, vec![row("https://example.com", "alice", "hunter2")]);
    }

    #[test]
    fn password_import_reads_firefox_bitwarden_column_names() {
        let rows = parse_password_csv("login_uri,login_username,login_password\nexample.org,bob,s3cret\n");
        assert_eq!(rows, vec![row("https://example.org", "bob", "s3cret")]);
    }

    #[test]
    fn password_import_handles_quoted_fields_commas_and_doubled_quotes() {
        let rows = parse_password_csv("url,username,password\n\"https://a.example\",\"al,ice\",\"pa\"\"ss\"\n");
        assert_eq!(rows[0].username, "al,ice");
        assert_eq!(rows[0].password, "pa\"ss");
    }

    #[test]
    fn password_import_skips_rows_with_no_password() {
        let rows = parse_password_csv("url,username,password\nhttps://a.example,alice,\nhttps://b.example,bob,x\n");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].origin, "https://b.example");
    }

    #[test]
    fn password_import_returns_nothing_when_the_columns_are_missing() {
        assert!(parse_password_csv("foo,bar\n1,2\n").is_empty());
    }

    #[test]
    fn password_export_quotes_what_needs_quoting() {
        let csv = passwords_to_csv(&[row("https://a.example", "a,b", "q\"q")]);
        assert_eq!(csv, "url,username,password\nhttps://a.example,\"a,b\",\"q\"\"q\"\n");
    }

    #[test]
    fn csv_parser_strips_a_bom() {
        let rows = parse_csv("\u{feff}url,username,password\nhttps://a.example,a,b\n");
        assert_eq!(rows[0][0], "url");
    }

    #[test]
    fn csv_crlf_and_blank_rows() {
        let rows = parse_csv("a,b\r\n\r\n,\r\nc,\"d\ne\"");
        assert_eq!(rows, vec![vec!["a", "b"], vec!["c", "d\ne"]]);
    }

    #[test]
    fn history_csv() {
        let e = crate::history::HistoryEntry::new("https://a/", "T, \"q\"", "2023-11-14T22:13:20.123Z", None, None);
        let csv = history_to_csv(&[e]);
        assert_eq!(csv, "url,title,visited_at\nhttps://a/,\"T, \"\"q\"\"\",2023-11-14T22:13:20.123Z\n");
    }
}
