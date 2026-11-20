//! Small WHATWG / ECMAScript equivalents the other modules share:
//! `encodeURIComponent`, `decodeURIComponent`, `Math.round`, and the
//! `URL` getters (`protocol`, `hostname`, `host`, `pathname`, `search`, `hash`).

use url::Url;

/// `encodeURIComponent`: every byte except `A–Z a–z 0–9 - _ . ! ~ * ' ( )`
/// is percent-encoded (UTF-8, upper-case hex).
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        let keep = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')');
        if keep {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `decodeURIComponent`: `Err(())` where JS would throw `URIError`
/// (a `%` not followed by two hex digits, or bytes that are not UTF-8).
#[allow(clippy::result_unit_err)]
pub fn decode_uri_component(s: &str) -> Result<String, ()> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3).ok_or(())?;
            let h = std::str::from_utf8(hex).map_err(|_| ())?;
            let v = u8::from_str_radix(h, 16).map_err(|_| ())?;
            if !hex.iter().all(|c| c.is_ascii_hexdigit()) {
                return Err(());
            }
            out.push(v);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

/// `Math.round`: halves round towards +infinity.
pub fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

/// `new URL(s)`, or `None` where the constructor would throw.
pub fn parse(s: &str) -> Option<Url> {
    Url::parse(s).ok()
}

/// `url.protocol` — the scheme plus `:`.
pub fn protocol(u: &Url) -> String {
    format!("{}:", u.scheme())
}

/// `url.hostname` (`""` when there is no host).
pub fn hostname(u: &Url) -> String {
    u.host_str().unwrap_or("").to_string()
}

/// `url.host` — hostname plus a non-default port.
pub fn host(u: &Url) -> String {
    match u.port() {
        Some(p) => format!("{}:{p}", hostname(u)),
        None => hostname(u),
    }
}

/// `url.pathname`.
pub fn pathname(u: &Url) -> String {
    u.path().to_string()
}

/// `url.search` — `""` for no query or an empty one, else `?query`.
pub fn search(u: &Url) -> String {
    match u.query() {
        Some(q) if !q.is_empty() => format!("?{q}"),
        _ => String::new(),
    }
}

/// `url.hash` — `""` for no fragment or an empty one, else `#fragment`.
pub fn hash(u: &Url) -> String {
    match u.fragment() {
        Some(f) if !f.is_empty() => format!("#{f}"),
        _ => String::new(),
    }
}

/// `url.origin` for http(s) (`scheme://host[:port]`).
pub fn origin(u: &Url) -> String {
    format!("{}//{}", protocol(u), host(u))
}

/// Length as JS counts it (UTF-16 code units).
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Case-insensitive `startsWith` for ASCII patterns.
pub fn starts_with_ci(s: &str, prefix: &str) -> bool {
    s.len() >= prefix.len()
        && s.is_char_boundary(prefix.len())
        && s[..prefix.len()].eq_ignore_ascii_case(prefix)
}

/// Strip a leading `www.` (as `.replace(/^www\./, '')`).
pub fn strip_www(h: &str) -> &str {
    h.strip_prefix("www.").unwrap_or(h)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_matches_encode_uri_component() {
        assert_eq!(encode_uri_component("a&b=c #d"), "a%26b%3Dc%20%23d");
        assert_eq!(encode_uri_component("-_.!~*'()"), "-_.!~*'()");
        assert_eq!(encode_uri_component("✓/?"), "%E2%9C%93%2F%3F");
    }

    #[test]
    fn decode_matches_decode_uri_component() {
        assert_eq!(decode_uri_component("%E2%9C%93").unwrap(), "✓");
        assert_eq!(decode_uri_component("a%2Fb").unwrap(), "a/b");
        assert!(decode_uri_component("%E2%9C").is_err());
        assert!(decode_uri_component("%zz").is_err());
        assert!(decode_uri_component("%4").is_err());
    }

    #[test]
    fn round_half_up() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(426.24), 426.0);
    }

    #[test]
    fn url_getters() {
        let u = parse("https://Example.com:8080/a?b=1#c").unwrap();
        assert_eq!(host(&u), "example.com:8080");
        assert_eq!(search(&u), "?b=1");
        assert_eq!(hash(&u), "#c");
        assert_eq!(origin(&u), "https://example.com:8080");
        let n = parse("northstar://settings").unwrap();
        assert_eq!(pathname(&n), "");
    }
}
