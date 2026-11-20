//! Essentials — the pinned PLACES that live in every space — as pure rules:
//! identities and binding keys, the registrable site of a URL, and whether a
//! link click inside an Essential should open as a floating preview (peek)
//! rather than take the Essential off its site.

use url::Host;

use crate::web;

/// The Essential's identity: its URL plus its container (`url|profile`).
pub fn identity(url: &str, profile: Option<&str>) -> String {
    format!("{url}|{}", profile.unwrap_or(""))
}

/// The URL half of an identity (a URL may itself contain `|`).
pub fn url_of_identity(key: &str) -> &str {
    match key.rfind('|') {
        Some(cut) => &key[..cut],
        None => key,
    }
}

const SEP: char = '\u{0}';

/// The key an Essential's TAB is bound under: per space (`None`/empty → `1`).
pub fn binding_key(space: Option<&str>, key: &str) -> String {
    let space = space.filter(|s| !s.is_empty()).unwrap_or("1");
    format!("{space}{SEP}{key}")
}

/// The identity half of a binding key.
pub fn key_of_binding(composite: &str) -> &str {
    match composite.find(SEP) {
        Some(cut) => &composite[cut + SEP.len_utf8()..],
        None => composite,
    }
}

/// eTLD+1 using ICANN suffixes only (private suffixes such as `github.io`
/// count as ordinary domains, as the JS `tldts` default does).
fn registrable_domain(host: &str) -> Option<String> {
    let host = host.trim_end_matches('.');
    let labels: Vec<&str> = host.split('.').collect();
    if labels.iter().any(|l| l.is_empty()) {
        return None;
    }
    for i in 1..labels.len() {
        let candidate = labels[i..].join(".");
        let Some(sfx) = psl::suffix(candidate.as_bytes()) else { continue };
        if sfx.as_bytes() == candidate.as_bytes() && sfx.typ() != Some(psl::Type::Private) {
            return Some(labels[i - 1..].join("."));
        }
    }
    None
}

/// The registrable domain (eTLD+1) of an http(s) URL; the bare hostname when
/// it has none (an IP, `localhost`); `""` for anything else.
pub fn site(url: &str) -> String {
    let Some(u) = web::parse(url) else { return String::new() };
    if !matches!(u.scheme(), "http" | "https") {
        return String::new();
    }
    let hostname = web::hostname(&u).to_lowercase();
    match u.host() {
        Some(Host::Domain(d)) => registrable_domain(&d.to_lowercase()).unwrap_or(hostname),
        _ => hostname,
    }
}

/// Same site in the cookie sense.
pub fn same_site(a: &str, b: &str) -> bool {
    let x = site(a);
    !x.is_empty() && x == site(b)
}

const AUTH_SEGMENTS: [&str; 12] =
    ["oauth", "oauth2", "openid", "login", "signin", "sign-in", "sso", "saml", "auth", "authorize", "checkout", "connect"];
const AUTH_PARAMS: [&str; 8] =
    ["client_id", "redirect_uri", "response_type", "oauth_token", "sso", "continue", "returnto", "return_to"];

/// Sign-in and payment hand-offs, which must be allowed to leave and return.
pub fn is_handoff(url: &str) -> bool {
    let Some(u) = web::parse(url) else { return false };
    let path = web::pathname(&u).to_ascii_lowercase();
    if path.split('/').any(|seg| AUTH_SEGMENTS.contains(&seg)) {
        return true;
    }
    let search = web::search(&u).to_ascii_lowercase();
    search
        .split(['?', '&'])
        .any(|part| part.split_once('=').is_some_and(|(k, _)| AUTH_PARAMS.contains(&k)))
}

/// Should a link to `target`, clicked in an Essential whose home is `home` and
/// which is currently at `current`, open as a peek? Only while the tab is on
/// its own site, only for an off-site http(s) target, never for a hand-off.
pub fn should_peek(home: &str, current: Option<&str>, target: &str) -> bool {
    if home.is_empty() || target.is_empty() {
        return false;
    }
    if site(home).is_empty() || site(target).is_empty() {
        return false;
    }
    let current = current.filter(|c| !c.is_empty()).unwrap_or(home);
    if !same_site(current, home) {
        return false;
    }
    if same_site(target, home) {
        return false;
    }
    !is_handoff(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOME: &str = "https://mail.example.com/inbox";

    #[test]
    fn stays_on_its_site() {
        assert!(!should_peek(HOME, Some(HOME), "https://mail.example.com/message/9"));
        assert!(!should_peek(HOME, Some(HOME), "https://m.example.com/x"));
        assert!(should_peek(HOME, Some(HOME), "https://news.example.org/story"));
        assert!(!should_peek(HOME, Some(HOME), "mailto:someone@example.org"));
        assert!(!should_peek(HOME, Some("https://news.example.org/story"), "https://other.example.net/"));
        assert!(!should_peek(HOME, Some(HOME), "https://accounts.google.com/o/oauth2/auth?client_id=1"));
    }

    #[test]
    fn binding_key_survives_pipe() {
        let key = identity("https://e.example/a|b", None);
        assert_eq!(url_of_identity(&key), "https://e.example/a|b");
        assert_eq!(key_of_binding(&binding_key(Some("3"), &key)), key);
        assert!(binding_key(None, "k").starts_with('1'));
    }

    #[test]
    fn site_is_registrable_domain() {
        assert_eq!(site("https://a.b.example.co.uk/x"), "example.co.uk");
        assert_eq!(site("https://WWW.Example.com"), "example.com");
        assert_eq!(site("http://127.0.0.1:8080/"), "127.0.0.1");
        assert_eq!(site("http://localhost:3000/"), "localhost");
        assert_eq!(site("https://foo.github.io/"), "github.io");
        assert_eq!(site("ftp://example.com/"), "");
        assert_eq!(site("not a url"), "");
    }

    #[test]
    fn handoffs() {
        assert!(is_handoff("https://x.com/login"));
        assert!(is_handoff("https://x.com/a/Sign-In/b"));
        assert!(is_handoff("https://x.com/?returnTo=/a"));
        assert!(!is_handoff("https://x.com/logins"));
        assert!(!is_handoff("https://x.com/?my_client_id=1"));
    }
}
