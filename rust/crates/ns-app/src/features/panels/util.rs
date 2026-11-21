//! Pure helpers for the panels area (no COM, no app state) — unit-tested.

use std::path::{Path, PathBuf};

/// File types that execute or install, so opening one is a security decision
/// (features/download-manager.js DANGEROUS_EXT).
const DANGEROUS_EXT: &[&str] =
    &["exe", "msi", "bat", "cmd", "com", "ps1", "scr", "vbs", "js", "jar", "dmg", "pkg", "sh", "appimage", "deb", "rpm"];

pub fn is_dangerous(name: &str) -> bool {
    match Path::new(name).extension().and_then(|e| e.to_str()) {
        Some(ext) => DANGEROUS_EXT.contains(&ext.to_ascii_lowercase().as_str()),
        None => false,
    }
}

/// Strip what Windows refuses in a file name; never empty.
pub fn safe_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() { '_' } else { c })
        .collect();
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    if trimmed.is_empty() {
        "download".into()
    } else {
        trimmed
    }
}

/// "report.pdf" → "report (1).pdf" until the name is free (uniquePath).
pub fn unique_path(dir: &Path, filename: &str, exists: impl Fn(&Path) -> bool) -> PathBuf {
    let filename = safe_file_name(filename);
    let p = Path::new(&filename);
    let (base, ext) = match (p.file_stem().and_then(|s| s.to_str()), p.extension().and_then(|s| s.to_str())) {
        (Some(b), Some(e)) if !b.is_empty() => (b.to_string(), format!(".{e}")),
        _ => (filename.clone(), String::new()),
    };
    let mut candidate = dir.join(&filename);
    for n in 1..1000 {
        if !exists(&candidate) {
            break;
        }
        candidate = dir.join(format!("{base} ({n}){ext}"));
    }
    candidate
}

/// encodeURIComponent.
pub fn encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// A text-fragment link (#:~:text=) to `text` on `url` (tab-context-menu.js).
pub fn highlight_link(url: &str, text: &str) -> String {
    let enc = |s: &str| encode_component(s).replace('-', "%2D");
    let words: Vec<&str> = text.split_whitespace().collect();
    let base = url.split('#').next().unwrap_or(url);
    if words.is_empty() {
        return base.to_string();
    }
    let frag = if words.len() > 8 {
        format!("{},{}", enc(&words[..4].join(" ")), enc(&words[words.len() - 4..].join(" ")))
    } else {
        enc(&words.join(" "))
    };
    format!("{base}#:~:text={frag}")
}

/// At most `n` characters, with an ellipsis when cut.
pub fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() > n {
        format!("{}…", s.chars().take(n).collect::<String>())
    } else {
        s.to_string()
    }
}

pub fn is_web(url: &str) -> bool {
    let l = url.to_ascii_lowercase();
    l.starts_with("http://") || l.starts_with("https://")
}

/// Host part of an http(s) URL.
pub fn host_of(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let auth = rest.split(['/', '?', '#']).next()?;
    let host = auth.rsplit('@').next()?;
    let host = if host.starts_with('[') { host.split(']').next().map(|h| format!("{h}]"))? } else { host.split(':').next()?.to_string() };
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

pub fn b64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn unique_names_count_up() {
        let taken: HashSet<PathBuf> =
            ["report.pdf", "report (1).pdf", "notes"].iter().map(|n| Path::new("D").join(n)).collect();
        let ex = |p: &Path| taken.contains(p);
        assert_eq!(unique_path(Path::new("D"), "report.pdf", ex), Path::new("D").join("report (2).pdf"));
        assert_eq!(unique_path(Path::new("D"), "fresh.zip", ex), Path::new("D").join("fresh.zip"));
        assert_eq!(unique_path(Path::new("D"), "notes", ex), Path::new("D").join("notes (1)"));
        assert_eq!(unique_path(Path::new("D"), "a:b?.txt", ex), Path::new("D").join("a_b_.txt"));
        assert_eq!(unique_path(Path::new("D"), "  ", ex), Path::new("D").join("download"));
    }

    #[test]
    fn dangerous_types() {
        assert!(is_dangerous("setup.EXE"));
        assert!(is_dangerous("x.ps1"));
        assert!(!is_dangerous("photo.png"));
        assert!(!is_dangerous("README"));
    }

    #[test]
    fn highlight_links() {
        assert_eq!(highlight_link("https://a.com/p#x", "hello  world"), "https://a.com/p#:~:text=hello%20world");
        let long = "one two three four five six seven eight nine ten";
        assert_eq!(highlight_link("https://a.com/", long), "https://a.com/#:~:text=one%20two%20three%20four,seven%20eight%20nine%20ten");
        assert_eq!(highlight_link("https://a.com/", "co-op"), "https://a.com/#:~:text=co%2Dop");
    }

    #[test]
    fn hosts_and_misc() {
        assert_eq!(host_of("https://User@Example.com:8080/x?y").as_deref(), Some("example.com"));
        assert_eq!(host_of("about:blank"), None);
        assert_eq!(truncate("abcdef", 3), "abc…");
        assert_eq!(truncate("abc", 3), "abc");
        assert_eq!(b64(b"Ma"), "TWE=");
    }
}
