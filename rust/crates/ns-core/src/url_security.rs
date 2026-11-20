//! URL security helpers used by navigation and "open externally".
//!
//! * [`sanitize_url`] — for tab navigation / lazy-tab creation. Anything whose
//!   scheme could execute code (`javascript:`, `data:`, `vbscript:`) becomes
//!   `about:blank`; text that is not a URL at all (a search) passes through for
//!   the navigation handler to resolve.
//! * [`is_safe_external`] — only http(s) may be handed to the OS.

use crate::web;

const BLOCKED_PROTOCOLS: [&str; 3] = ["javascript:", "data:", "vbscript:"];

/// Sanitise a URL bound for a tab. `None`/empty → `about:blank`; the
/// blank-tab sentinel `newtab` and whitespace-only input come back trimmed.
pub fn sanitize_url(url: Option<&str>) -> String {
    let Some(url) = url.filter(|u| !u.is_empty()) else {
        return "about:blank".into();
    };
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed == "newtab" {
        return trimmed.to_string();
    }
    if let Some(u) = web::parse(trimmed) {
        if BLOCKED_PROTOCOLS.contains(&web::protocol(&u).as_str()) {
            return "about:blank".into();
        }
    }
    trimmed.to_string()
}

/// Whether `url` may be handed to the operating system (http/https only).
pub fn is_safe_external(url: &str) -> bool {
    if url.is_empty() {
        return false;
    }
    match web::parse(url.trim()) {
        Some(u) => matches!(u.scheme(), "http" | "https"),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_refuses_javascript_and_data() {
        assert_ne!(sanitize_url(Some("javascript:alert(1)")), "javascript:alert(1)");
        assert_ne!(
            sanitize_url(Some("data:text/html,<script>x</script>")),
            "data:text/html,<script>x</script>"
        );
        assert_eq!(sanitize_url(Some("VBScript:x")), "about:blank");
    }

    #[test]
    fn sanitize_keeps_ordinary_urls() {
        assert_eq!(sanitize_url(Some("https://example.com/a?b=1#c")), "https://example.com/a?b=1#c");
        assert_eq!(sanitize_url(Some("  newtab ")), "newtab");
        assert_eq!(sanitize_url(Some("how to tie a tie")), "how to tie a tie");
        assert_eq!(sanitize_url(None), "about:blank");
        assert_eq!(sanitize_url(Some("")), "about:blank");
    }

    #[test]
    fn only_http_is_safe_external() {
        assert!(is_safe_external("https://example.com"));
        assert!(is_safe_external(" http://example.com "));
        assert!(!is_safe_external("file:///etc/passwd"));
        assert!(!is_safe_external("javascript:alert(1)"));
        assert!(!is_safe_external(""));
    }
}
