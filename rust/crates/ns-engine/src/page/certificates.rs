//! Certificate errors: what the site presented, and the shell's answer.

use super::*;

thread_local! {
    pub(super) static CERTS: RefCell<HashMap<u64, Callback>> = RefCell::new(HashMap::new());
}

/// The certificate a site presented.
#[derive(Clone, Debug, Default)]
pub struct Certificate {
    pub subject: String,
    pub issuer: String,
    /// Unix seconds.
    pub valid_from: i64,
    pub valid_to: i64,
    /// The certificate itself (DER), e.g. for a fingerprint.
    pub der: Vec<u8>,
}

/// Microseconds since 1601 (Chromium's base::Time) → Unix seconds.
fn unix_secs(t: Basetime) -> i64 {
    if t.val == 0 {
        0
    } else {
        t.val / 1_000_000 - 11_644_473_600
    }
}

pub(super) fn certificate_of(c: &X509Certificate) -> Certificate {
    let name = |p: Option<X509CertPrincipal>| p.map(|p| us(&p.display_name())).unwrap_or_default();
    let der = c
        .derencoded()
        .map(|b| {
            let mut v = vec![0u8; b.size()];
            let n = b.data(Some(&mut v), 0);
            v.truncate(n);
            v
        })
        .unwrap_or_default();
    Certificate { subject: name(c.subject()), issuer: name(c.issuer()), valid_from: unix_secs(c.valid_start()), valid_to: unix_secs(c.valid_expiry()), der }
}

/// Chromium's name for a certificate error code (net/base/net_error_list.h).
pub fn cert_error_name(code: i32) -> &'static str {
    match code {
        -200 => "net::ERR_CERT_COMMON_NAME_INVALID",
        -201 => "net::ERR_CERT_DATE_INVALID",
        -202 => "net::ERR_CERT_AUTHORITY_INVALID",
        -203 => "net::ERR_CERT_CONTAINS_ERRORS",
        -204 => "net::ERR_CERT_NO_REVOCATION_MECHANISM",
        -205 => "net::ERR_CERT_UNABLE_TO_CHECK_REVOCATION",
        -206 => "net::ERR_CERT_REVOKED",
        -207 => "net::ERR_CERT_INVALID",
        -208 => "net::ERR_CERT_WEAK_SIGNATURE_ALGORITHM",
        -210 => "net::ERR_CERT_NON_UNIQUE_NAME",
        -211 => "net::ERR_CERT_WEAK_KEY",
        -212 => "net::ERR_CERT_NAME_CONSTRAINT_VIOLATION",
        -213 => "net::ERR_CERT_VALIDITY_TOO_LONG",
        -214 => "net::ERR_CERTIFICATE_TRANSPARENCY_REQUIRED",
        -217 => "net::ERR_CERT_KNOWN_INTERCEPTION_BLOCKED",
        -219 => "net::ERR_CERT_SELF_SIGNED_LOCAL_NETWORK",
        _ => "net::ERR_CERT_INVALID",
    }
}

/// Answer certificate error `id`: load anyway, or cancel the load.
pub fn certificate_answer(id: u64, allow: bool) -> bool {
    let Some(cb) = CERTS.with(|m| m.borrow_mut().remove(&id)) else { return false };
    if allow {
        cb.cont()
    } else {
        cb.cancel()
    }
    true
}
