//! Captive-portal detection, ported from `features/captive-portal.js`.
//!
//! Probe a well-known endpoint over PLAIN HTTP (portals can't MITM HTTPS, so
//! they redirect HTTP) and check the answer:
//! exact body → online; 3xx / wrong body → portal; request error → offline.

use std::time::Duration;

/// Mozilla's neutral detectportal endpoint.
pub const PROBE_URL: &str = "http://detectportal.firefox.com/success.txt";
/// The exact body an un-intercepted probe returns.
pub const EXPECT: &str = "success";
/// Plain-HTTP page portals reliably intercept; opened when no Location is known.
pub const FALLBACK_LOGIN: &str = "http://neverssl.com/";
/// Probe timeout (same as the JS).
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(6);
/// Interval the JS polls at while a sign-in tab is open.
pub const MONITOR_INTERVAL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub online: bool,
    pub portal: bool,
    pub portal_url: Option<String>,
}

impl ProbeResult {
    /// No network at all — not a portal.
    pub fn offline() -> Self {
        ProbeResult { online: false, portal: false, portal_url: None }
    }
}

/// What a probe response MEANS. `locations` are the Location header values
/// (the first wins when duplicated).
pub fn classify(status: u16, body: &str, locations: &[&str]) -> ProbeResult {
    if (300..400).contains(&status) {
        let loc = locations.first().filter(|l| !l.is_empty()).map(|l| l.to_string());
        return ProbeResult { online: false, portal: true, portal_url: loc };
    }
    if status == 200 && body.trim() == EXPECT {
        return ProbeResult { online: true, portal: false, portal_url: None };
    }
    ProbeResult { online: false, portal: true, portal_url: None }
}

/// One blocking probe. Never panics; any transport error means "offline".
pub fn probe() -> ProbeResult {
    probe_url(PROBE_URL)
}

/// [`probe`] against an arbitrary URL (for tests / alternative endpoints).
pub fn probe_url(url: &str) -> ProbeResult {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(PROBE_TIMEOUT))
        .max_redirects(0)
        .http_status_as_error(false)
        .build()
        .into();
    let mut res = match agent.get(url).header("Cache-Control", "no-cache").call() {
        Ok(r) => r,
        Err(e) => {
            log::debug!("captive probe failed: {e}");
            return ProbeResult::offline();
        }
    };
    let status = res.status().as_u16();
    let locations: Vec<String> = res
        .headers()
        .get_all("location")
        .iter()
        .filter_map(|v| v.to_str().ok().map(str::to_string))
        .collect();
    let body = res
        .body_mut()
        .with_config()
        .limit(4096)
        .read_to_string()
        .unwrap_or_default();
    let locs: Vec<&str> = locations.iter().map(String::as_str).collect();
    classify(status, &body, &locs)
}

/// The dedupe state of `check()` in the JS: once a sign-in tab is open for a
/// portal, don't open another until connectivity has come back.
#[derive(Debug, Default, Clone)]
pub struct CaptiveState {
    sign_in_open: bool,
}

impl CaptiveState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Whether a sign-in tab is considered open (the host should then poll
    /// [`probe`] every [`MONITOR_INTERVAL`] and feed results back here).
    pub fn sign_in_open(&self) -> bool {
        self.sign_in_open
    }

    /// Feed a probe result. Returns the login URL to open in a new tab when a
    /// portal was just detected (at most once per portal episode).
    pub fn observe(&mut self, r: &ProbeResult) -> Option<String> {
        if r.portal {
            if !self.sign_in_open {
                self.sign_in_open = true;
                return Some(r.portal_url.clone().unwrap_or_else(|| FALLBACK_LOGIN.to_string()));
            }
        } else if r.online {
            self.sign_in_open = false;
        }
        None
    }

    /// Probe once (blocking) and observe the result.
    pub fn check_blocking(&mut self) -> (ProbeResult, Option<String>) {
        let r = probe();
        let open = self.observe(&r);
        (r, open)
    }
}
