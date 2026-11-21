//! App files served at `http://northstar.localhost/`.
//!
//! The chrome UI, overlays and internal pages are the same files the Electron
//! build ships (`renderer/`, `locales/`, DOMPurify). They are read from the
//! resource root at request time, so a source checkout picks up edits on reload.

use std::{borrow::Cow, path::{Component, Path, PathBuf}};
use wry::http::{Request, Response};

/// Origin every internal page is served from. Trust checks compare against it.
pub const ORIGIN: &str = "http://northstar.localhost";

/// Where `renderer/` lives: `NORTHSTAR_ROOT`, else `resources/` next to the
/// executable (an installed build), else the source checkout this crate is in.
pub fn root() -> PathBuf {
    if let Ok(p) = std::env::var("NORTHSTAR_ROOT") {
        return PathBuf::from(p);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let res = dir.join("resources");
            if res.join("renderer").is_dir() {
                return res;
            }
        }
    }
    let src = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    src.canonicalize().unwrap_or(src)
}

/// The URL of an app file, e.g. `page_url("renderer/NewTab/index.html")`.
pub fn url(rel: &str) -> String {
    format!("{ORIGIN}/{}", rel.trim_start_matches('/'))
}

pub fn is_internal(url: &str) -> bool {
    url.starts_with(ORIGIN) && url[ORIGIN.len()..].starts_with('/')
}

fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        _ => "application/octet-stream",
    }
}

/// Only these top-level folders are served; nothing else in the checkout
/// (scripts, tests, the user's docs) is reachable from a page.
const SERVED: &[&str] = &["renderer", "locales", "node_modules/dompurify/dist", "icons"];

fn resolve(rel: &str) -> Option<PathBuf> {
    let rel = rel.trim_start_matches('/');
    if !SERVED.iter().any(|p| rel.starts_with(p)) {
        return None;
    }
    let path = Path::new(rel);
    if path.components().any(|c| !matches!(c, Component::Normal(_))) {
        return None;
    }
    Some(root().join(path))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// DOMPurify, vendored so a checkout without node_modules still has it.
const PURIFY: &[u8] = include_bytes!("../assets/vendor/purify.min.js");

/// Pages that belong to the native shell rather than renderer/: the glance
/// backdrop, and the article the smoke run reads.
const BUILT_IN: &[(&str, &[u8])] = &[
    ("__ns/glance-backdrop.html", include_bytes!("../assets/glance-backdrop.html")),
    ("__ns/fixtures/article.html", include_bytes!("../assets/fixtures/article.html")),
    ("__ns/fixtures/media.html", include_bytes!("../assets/fixtures/media.html")),
];

/// A page whose CSP sets `default-src` (and no `connect-src`) would block the
/// bridge's `fetch` to the IPC host; let that one origin through.
fn allow_ipc(html: &str) -> Option<String> {
    const KEY: &str = "Content-Security-Policy\" content=\"";
    let at = html.find(KEY)? + KEY.len();
    let end = at + html[at..].find('"')?;
    let policy = &html[at..end];
    if !policy.contains("default-src") || policy.contains("connect-src") {
        return None;
    }
    Some(format!("{}connect-src http://nsipc.localhost; {}", &html[..at], &html[at..]))
}

pub fn serve(req: Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let rel = percent_decode(req.uri().path());
    if rel.trim_start_matches('/') == "node_modules/dompurify/dist/purify.min.js" {
        return Response::builder()
            .header("Content-Type", mime(&rel))
            .body(Cow::Borrowed(PURIFY))
            .unwrap();
    }
    if let Some((_, bytes)) = BUILT_IN.iter().find(|(p, _)| rel.trim_start_matches('/') == *p) {
        return Response::builder()
            .header("Content-Type", mime(&rel))
            .header("Cache-Control", "no-cache")
            .header("Content-Security-Policy", "frame-ancestors 'none'")
            .header("X-Frame-Options", "DENY")
            .body(Cow::Borrowed(*bytes))
            .unwrap();
    }
    let read = |p: PathBuf| {
        std::fs::read(&p).map(|b| {
            if rel.ends_with(".html") {
                if let Some(h) = std::str::from_utf8(&b).ok().and_then(allow_ipc) {
                    return h.into_bytes();
                }
            }
            b
        })
    };
    match resolve(&rel).map(read) {
        Some(Ok(bytes)) => Response::builder()
            .header("Content-Type", mime(&rel))
            .header("Cache-Control", "no-cache")
            // Internal pages carry trusted IPC: no web page may frame one.
            .header("Content-Security-Policy", "frame-ancestors 'none'")
            .header("X-Frame-Options", "DENY")
            .body(Cow::Owned(bytes))
            .unwrap(),
        _ => {
            log::debug!("assets: 404 {rel}");
            Response::builder().status(404).body(Cow::Borrowed(&[][..])).unwrap()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuses_traversal_and_unlisted_folders() {
        assert!(resolve("renderer/../package.json").is_none());
        assert!(resolve("scripts/dev.js").is_none());
        assert!(resolve("renderer/Browser/index.html").is_some());
    }
    #[test]
    fn ipc_allowed_through_strict_csp() {
        let strict = r#"<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'">"#;
        assert_eq!(
            allow_ipc(strict).unwrap(),
            r#"<meta http-equiv="Content-Security-Policy" content="connect-src http://nsipc.localhost; default-src 'none'; script-src 'self'">"#
        );
        assert!(allow_ipc(r#"<meta http-equiv="Content-Security-Policy" content="object-src 'none'; script-src 'self';">"#).is_none());
        assert!(allow_ipc("<p>no policy</p>").is_none());
    }
    #[test]
    fn internal_origin() {
        assert!(is_internal("http://northstar.localhost/renderer/NewTab/index.html"));
        assert!(!is_internal("http://northstar.localhost.evil.com/"));
    }
}
