//! Pure privacy helpers, ported from `features/privacy.js`: tracking-parameter
//! stripping, the HTTPS-upgrade host exemptions, and eTLD+1 ("site") lookup.

use std::net::IpAddr;

/// Known tracking / campaign query parameters, stripped from top-level URLs.
/// Exactly the `TRACKING_PARAMS` set in privacy.js.
pub const TRACKING_PARAMS: &[&str] = &[
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "utm_id", "utm_name", "utm_cid", "utm_reader", "utm_referrer",
    "utm_source_platform", "utm_creative_format", "utm_marketing_tactic",
    "gclid", "gclsrc", "dclid", "gbraid", "wbraid", "gad_source",
    "fbclid", "msclkid", "mc_eid", "mc_cid", "yclid", "twclid", "ttclid",
    "igshid", "igsh", "scid", "vero_id", "vero_conv",
    "_openstat", "oly_anon_id", "oly_enc_id", "mkt_tok", "hsa_cam", "hsa_grp",
    "ref_src", "ref_url", "spm", "wickedid",
];

/// True when `key` is one of [`TRACKING_PARAMS`] (case-sensitive, as in JS).
pub fn is_tracking_param(key: &str) -> bool {
    TRACKING_PARAMS.contains(&key)
}

/// Returns a cleaned URL if any tracking params were removed, else `None`.
///
/// Mirrors the WHATWG `URLSearchParams` behaviour the JS relies on: the
/// remaining params are re-serialised form-encoded, and a query left empty is
/// dropped entirely (no trailing `?`). The fragment is kept.
pub fn strip_tracking_params(url_str: &str) -> Option<String> {
    let mut u = url::Url::parse(url_str).ok()?;
    let pairs: Vec<(String, String)> = u
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if pairs.is_empty() {
        return None;
    }
    let kept: Vec<&(String, String)> = pairs.iter().filter(|(k, _)| !is_tracking_param(k)).collect();
    if kept.len() == pairs.len() {
        return None;
    }
    if kept.is_empty() {
        u.set_query(None);
    } else {
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in kept {
            ser.append_pair(k, v);
        }
        u.set_query(Some(&ser.finish()));
    }
    Some(u.to_string())
}

/// Hosts that must never be force-upgraded to HTTPS (local / dev / non-web).
///
/// Same list as `isLocalHost` in privacy.js. The JS compares against `::1`,
/// but a WHATWG URL reports IPv6 hosts bracketed (`[::1]`), so both spellings
/// are accepted here.
pub fn is_local_host(host: &str) -> bool {
    host == "localhost"
        || host == "127.0.0.1"
        || host == "::1"
        || host == "[::1]"
        || host.ends_with(".local")
        || host.ends_with(".localhost")
        || host.ends_with(".onion")
}

/// eTLD+1 of a hostname (public-suffix aware, private domains included), or
/// `None` for IPs, single labels and bare suffixes.
pub fn registrable_domain(host: &str) -> Option<String> {
    let h = host.trim_start_matches('[').trim_end_matches(']').trim_end_matches('.');
    if h.is_empty() || h.parse::<IpAddr>().is_ok() {
        return None;
    }
    let lower = h.to_ascii_lowercase();
    psl::domain_str(&lower).map(|d| d.to_string())
}

/// eTLD+1 with the privacy.js fallback: the host itself when there is none.
pub fn etld1(host: &str) -> String {
    registrable_domain(host).unwrap_or_else(|| host.to_ascii_lowercase())
}

/// The "site" (eTLD+1) of a URL or bare hostname — `siteOf` in
/// site-permissions.js. Per-site protection switches are keyed by this.
pub fn site_of(url_or_host: &str) -> Option<String> {
    let host = if url_or_host.contains("://") {
        url::Url::parse(url_or_host).ok()?.host_str()?.to_string()
    } else {
        url_or_host.to_string()
    };
    if host.is_empty() {
        return None;
    }
    Some(etld1(&host))
}

/// Hostname of a URL, lowercase; `None` when it does not parse or has no host.
pub fn host_of(url_str: &str) -> Option<String> {
    url::Url::parse(url_str).ok()?.host_str().map(|h| h.to_ascii_lowercase())
}

/// Whether two URLs belong to different sites (eTLD+1). Unparseable → false,
/// as in the JS `crossSite` computation.
pub fn is_cross_site(a: &str, b: &str) -> bool {
    match (host_of(a), host_of(b)) {
        (Some(ha), Some(hb)) => etld1(&ha) != etld1(&hb),
        _ => false,
    }
}

/// `new URL(referer).origin + '/'`. `None` for opaque origins.
pub fn origin_only(url_str: &str) -> Option<String> {
    let u = url::Url::parse(url_str).ok()?;
    let origin = u.origin();
    if !origin.is_tuple() {
        return None;
    }
    Some(format!("{}/", origin.ascii_serialization()))
}
