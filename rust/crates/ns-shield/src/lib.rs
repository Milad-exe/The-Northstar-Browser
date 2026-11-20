//! Northstar tracking protection for a WebView2 host.
//!
//! Ported from `features/ad-blocker.js`, `features/privacy.js`,
//! `features/user-agent.js`, `preload/ad-block-cosmetic.js`, the per-site
//! protections switch of `features/site-permissions.js`, and
//! `features/captive-portal.js`.
//!
//! Electron gave the JS three hooks (`onBeforeRequest`, `onBeforeSendHeaders`,
//! `onHeadersReceived`). WebView2 has one — `WebResourceRequested` — where the
//! host can cancel, answer with a redirect, or edit request headers, but never
//! rewrite response headers. [`Shield::on_request`] folds the first two hooks
//! into a single [`Decision`]; the response-header protections become the
//! document-start script [`cosmetic::DOCUMENT_POLICY_SCRIPT`].

pub mod captive;
pub mod cosmetic;
pub mod lists;
pub mod privacy;
pub mod user_agent;

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use adblock::lists::{FilterFormat, FilterSet, ParseOptions};
use adblock::request::Request as AbRequest;
use adblock::Engine;

pub use captive::{CaptiveState, ProbeResult};

// ── Configuration ────────────────────────────────────────────────────────────

/// Live configuration — mirrors the persisted privacy settings. The default is
/// the most protective state, as in privacy.js.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct ShieldConfig {
    /// Profile data directory; lists are cached under `<data_dir>/adblock/`.
    pub data_dir: PathBuf,
    /// Block ads + trackers at the network level (and cosmetic hiding).
    pub adblock_enabled: bool,
    /// Upgrade http:// page/frame navigations to https://.
    pub https_upgrade: bool,
    /// Remove utm_*, fbclid, gclid, … from top-level navigations.
    pub strip_tracking_params: bool,
    /// Send `Sec-GPC: 1` and `DNT: 1`.
    pub privacy_signals: bool,
    /// Trim cross-site Referer to origin-only.
    pub trim_referrer: bool,
    /// Drop cookies on cross-site tracking beacons.
    pub block_third_party_cookies: bool,
    /// Chromium version of the runtime (WebView2 reports it); drives the UA
    /// and the client-hint brands. Empty → the JS default (140).
    pub chromium_version: String,
    /// Accept-Language forced on top-level navigations (privacy.js sends
    /// `en-US,en;q=0.9`). `None` leaves the runtime's own value alone.
    pub accept_language: Option<String>,
}

impl Default for ShieldConfig {
    fn default() -> Self {
        ShieldConfig {
            data_dir: PathBuf::new(),
            adblock_enabled: true,
            https_upgrade: true,
            strip_tracking_params: true,
            privacy_signals: true,
            trim_referrer: true,
            block_third_party_cookies: true,
            chromium_version: String::new(),
            accept_language: Some("en-US,en;q=0.9".to_string()),
        }
    }
}

// ── Request model ────────────────────────────────────────────────────────────

/// Resource type of a request. WebView2's `COREWEBVIEW2_WEB_RESOURCE_CONTEXT`
/// does not separate top-level documents from iframes, so the host tells
/// [`ResourceType::from_webview2`] whether a Document request is the main frame
/// (e.g. it matches the URL of the navigation in flight).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResourceType {
    MainFrame,
    SubFrame,
    Stylesheet,
    Script,
    Image,
    Font,
    Media,
    Xhr,
    Fetch,
    Ping,
    CspReport,
    WebSocket,
    EventSource,
    Manifest,
    TextTrack,
    Other,
}

impl ResourceType {
    /// Map a `COREWEBVIEW2_WEB_RESOURCE_CONTEXT` value (0 = ALL … 16 = OTHER).
    pub fn from_webview2(context: i32, is_main_frame: bool) -> ResourceType {
        match context {
            1 if is_main_frame => ResourceType::MainFrame,
            1 => ResourceType::SubFrame,
            2 => ResourceType::Stylesheet,
            3 => ResourceType::Image,
            4 => ResourceType::Media,
            5 => ResourceType::Font,
            6 => ResourceType::Script,
            7 => ResourceType::Xhr,
            8 => ResourceType::Fetch,
            9 => ResourceType::TextTrack,
            10 => ResourceType::EventSource,
            11 => ResourceType::WebSocket,
            12 => ResourceType::Manifest,
            14 => ResourceType::Ping,
            15 => ResourceType::CspReport,
            _ => ResourceType::Other,
        }
    }

    /// The request-type name the filter engine understands.
    pub fn filter_type(self) -> &'static str {
        match self {
            ResourceType::MainFrame => "main_frame",
            ResourceType::SubFrame => "sub_frame",
            ResourceType::Stylesheet => "stylesheet",
            ResourceType::Script => "script",
            ResourceType::Image => "image",
            ResourceType::Font => "font",
            ResourceType::Media => "media",
            ResourceType::Xhr | ResourceType::Fetch | ResourceType::EventSource => "xhr",
            ResourceType::Ping => "ping",
            ResourceType::CspReport => "csp_report",
            ResourceType::WebSocket => "websocket",
            ResourceType::Manifest | ResourceType::TextTrack | ResourceType::Other => "other",
        }
    }

    pub fn is_document(self) -> bool {
        matches!(self, ResourceType::MainFrame | ResourceType::SubFrame)
    }
}

/// What the host knows about one request in `WebResourceRequested`.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct RequestInfo {
    pub url: String,
    /// HTTP method; empty is treated as GET (as in the JS).
    pub method: String,
    pub resource_type: ResourceType,
    /// URL of the tab's top-level document, when known.
    pub top_level_url: Option<String>,
    /// Request headers as WebView2 reports them (name, value).
    pub headers: Vec<(String, String)>,
}

impl RequestInfo {
    pub fn new(url: impl Into<String>, resource_type: ResourceType) -> Self {
        RequestInfo {
            url: url.into(),
            method: "GET".to_string(),
            resource_type,
            top_level_url: None,
            headers: Vec::new(),
        }
    }

    /// Builder: set the top-level page URL.
    pub fn with_top_level(mut self, url: impl Into<String>) -> Self {
        self.top_level_url = Some(url.into());
        self
    }

    /// Builder: add a request header.
    pub fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    /// Builder: set the method.
    pub fn with_method(mut self, method: impl Into<String>) -> Self {
        self.method = method.into();
        self
    }

    /// Case-insensitive header lookup.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// A header edit: `(name, Some(value))` sets, `(name, None)` removes.
pub type HeaderEdit = (String, Option<String>);

/// What to do with a request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    /// Let it through untouched.
    Allow,
    /// Cancel it (answer with an empty 403).
    Block,
    /// Answer with a redirect to this URL (a 307 response with `Location`;
    /// for main-frame navigations the host may instead cancel and re-navigate).
    Redirect(String),
    /// Let it through with these request-header edits applied.
    ModifyHeaders(Vec<HeaderEdit>),
}

/// Counters for the Settings / site panel.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ShieldStats {
    /// Rules from cached lists in the live engine, plus the built-in fallback.
    pub rules: usize,
    pub lists_loaded: usize,
    pub enabled: bool,
    pub blocked: u64,
}

/// Outcome of [`Shield::refresh_lists_blocking`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RefreshReport {
    /// Lists (file names) that were downloaded and written.
    pub updated: Vec<&'static str>,
    /// Lists that were due but failed: (file name, reason).
    pub failed: Vec<(&'static str, String)>,
    /// Lists that were fresh and skipped.
    pub skipped: Vec<&'static str>,
}

// ── Shield ───────────────────────────────────────────────────────────────────

struct EngineState {
    engine: Engine,
    rules: usize,
    lists_loaded: usize,
}

/// The request filter. `Send + Sync`: share it via `Arc` between the UI
/// thread (request callbacks) and a background thread (list refresh).
pub struct Shield {
    config: RwLock<ShieldConfig>,
    engine: RwLock<Arc<EngineState>>,
    sites_off: RwLock<HashSet<String>>,
    hardcoded: HashSet<&'static str>,
    never_block: HashSet<&'static str>,
    blocked: AtomicU64,
}

impl Shield {
    /// A shield with only the built-in fallback active. Call
    /// [`Shield::load_lists`] to add the cached lists.
    pub fn new(cfg: ShieldConfig) -> Shield {
        Shield {
            config: RwLock::new(cfg),
            engine: RwLock::new(Arc::new(EngineState { engine: Engine::default(), rules: 0, lists_loaded: 0 })),
            sites_off: RwLock::new(HashSet::new()),
            hardcoded: lists::HARDCODED.iter().copied().collect(),
            never_block: lists::NEVER_BLOCK.iter().copied().collect(),
            blocked: AtomicU64::new(0),
        }
    }

    pub fn config(&self) -> ShieldConfig {
        self.config.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn set_config(&self, cfg: ShieldConfig) {
        *self.config.write().unwrap_or_else(|e| e.into_inner()) = cfg;
    }

    // ── Per-site protections shield ──────────────────────────────────────────

    /// Replace the set of sites (eTLD+1) with protections turned off — the
    /// `sitesOff` map of site-permissions.js, which the host persists.
    pub fn set_sites_off<I, S>(&self, sites: I)
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        *self.sites_off.write().unwrap_or_else(|e| e.into_inner()) =
            sites.into_iter().map(|s| s.into().to_ascii_lowercase()).collect();
    }

    /// Turn protections off (`true`) or back on for one site (eTLD+1, see
    /// [`privacy::site_of`]).
    pub fn set_protection_off(&self, site: &str, off: bool) {
        if site.is_empty() {
            return;
        }
        let mut set = self.sites_off.write().unwrap_or_else(|e| e.into_inner());
        if off {
            set.insert(site.to_ascii_lowercase());
        } else {
            set.remove(&site.to_ascii_lowercase());
        }
    }

    pub fn is_protection_off(&self, site: &str) -> bool {
        self.sites_off.read().unwrap_or_else(|e| e.into_inner()).contains(&site.to_ascii_lowercase())
    }

    /// Whether a page URL's site has protections off.
    pub fn is_protection_off_for_url(&self, page_url: &str) -> bool {
        let set = self.sites_off.read().unwrap_or_else(|e| e.into_inner());
        if set.is_empty() {
            return false; // fast path, as hasAnyProtectionOff()
        }
        privacy::site_of(page_url).map(|s| set.contains(&s)).unwrap_or(false)
    }

    // ── Lists ────────────────────────────────────────────────────────────────

    /// Load the cached lists from `<data_dir>/adblock/` and swap in a fresh
    /// engine. Missing files are fine — the built-in fallback still blocks.
    /// Returns the number of lists loaded.
    pub fn load_lists(&self) -> usize {
        let dir = lists::cache_dir(&self.config().data_dir);
        if let Err(e) = fs::create_dir_all(&dir) {
            log::debug!("adblock: creating {} failed: {e}", dir.display());
        }
        let mut set = FilterSet::new(false);
        let mut rules = 0usize;
        let mut loaded = 0usize;
        for src in lists::SOURCES.iter() {
            let Some(text) = lists::read_cached(&dir.join(src.file)) else { continue };
            loaded += 1;
            rules += add_list(&mut set, src.format, text);
        }
        let state = EngineState { engine: Engine::new_with_filter_set(set), rules, lists_loaded: loaded };
        *self.engine.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(state);
        loaded
    }

    /// Download every list that is missing/empty or older than 3 days, write
    /// the accepted ones (larger than the source's minimum size) to the cache,
    /// and rebuild the engine if anything changed. Blocking — run it on a
    /// background thread. Never panics offline.
    pub fn refresh_lists_blocking(&self) -> RefreshReport {
        let dir = lists::cache_dir(&self.config().data_dir);
        if let Err(e) = fs::create_dir_all(&dir) {
            log::debug!("adblock: creating {} failed: {e}", dir.display());
        }
        let mut report = RefreshReport::default();
        for src in lists::SOURCES.iter() {
            let path = dir.join(src.file);
            if !lists::needs_refresh(&path) {
                report.skipped.push(src.file);
                continue;
            }
            match lists::download(src.url) {
                Ok(text) if text.len() > src.min_size => {
                    let tmp = path.with_extension("txt.part");
                    let written = fs::write(&tmp, text.as_bytes()).and_then(|_| fs::rename(&tmp, &path));
                    match written {
                        Ok(()) => report.updated.push(src.file),
                        Err(e) => {
                            let _ = fs::remove_file(&tmp);
                            log::warn!("adblock: writing {} failed: {e}", path.display());
                            report.failed.push((src.file, e.to_string()));
                        }
                    }
                }
                Ok(text) => {
                    report.failed.push((src.file, format!("too small ({} bytes)", text.len())));
                }
                Err(e) => {
                    log::debug!("adblock: download {} failed: {e}", src.url);
                    report.failed.push((src.file, e));
                }
            }
        }
        if !report.updated.is_empty() {
            self.load_lists();
        }
        report
    }

    pub fn stats(&self) -> ShieldStats {
        let st = self.engine_state();
        ShieldStats {
            rules: st.rules + self.hardcoded.len(),
            lists_loaded: st.lists_loaded,
            enabled: self.config().adblock_enabled,
            blocked: self.blocked.load(Ordering::Relaxed),
        }
    }

    fn engine_state(&self) -> Arc<EngineState> {
        self.engine.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    // ── The request pipeline ─────────────────────────────────────────────────

    /// Decide what to do with one request, in the privacy.js order:
    /// shield-off check → ad/tracker block → HTTPS upgrade → tracking-param
    /// strip → (headers) client hints, Accept-Language, GPC/DNT, cross-site
    /// Referer trim, beacon Cookie strip.
    pub fn on_request(&self, req: &RequestInfo) -> Decision {
        let cfg = self.config();
        let url = req.url.as_str();
        let rt = req.resource_type;

        let shield_off = self.is_protection_off_for_url(page_url_of(req));

        // 1. Ad / tracker network blocking.
        if !shield_off && cfg.adblock_enabled && self.should_block_req(req) {
            self.blocked.fetch_add(1, Ordering::Relaxed);
            return Decision::Block;
        }

        if !shield_off {
            // Redirect-based rewrites only on GET (a redirected POST loses its body).
            let is_get = req.method.is_empty() || req.method.eq_ignore_ascii_case("GET");

            // 2. HTTPS upgrade — page/frame navigations only.
            if is_get && cfg.https_upgrade && rt.is_document() {
                if let Some(up) = https_upgrade(url) {
                    return Decision::Redirect(up);
                }
            }

            // 3. Strip tracking params from top-level navigations.
            if is_get && cfg.strip_tracking_params && rt == ResourceType::MainFrame {
                if let Some(cleaned) = privacy::strip_tracking_params(url) {
                    if cleaned != url {
                        return Decision::Redirect(cleaned);
                    }
                }
            }
        }

        // ── Header edits (onBeforeSendHeaders) ──
        let mut edits: Vec<HeaderEdit> = user_agent::client_hint_edits(
            &req.headers,
            &cfg.chromium_version,
            user_agent::Platform::current(),
        )
        .into_iter()
        .map(|(k, v)| (k, Some(v)))
        .collect();
        if rt == ResourceType::MainFrame {
            if let Some(lang) = &cfg.accept_language {
                if req.header("Accept-Language") != Some(lang.as_str()) {
                    edits.push(("Accept-Language".to_string(), Some(lang.clone())));
                }
            }
        }

        // Per-site shield: skip signals and cross-site hygiene entirely.
        if !shield_off {
            if cfg.privacy_signals {
                edits.push(("Sec-GPC".to_string(), Some("1".to_string())));
                edits.push(("DNT".to_string(), Some("1".to_string())));
            }
            if rt != ResourceType::MainFrame {
                edits.extend(cross_site_edits(&cfg, req));
            }
        }

        if edits.is_empty() {
            Decision::Allow
        } else {
            Decision::ModifyHeaders(edits)
        }
    }

    fn should_block_req(&self, req: &RequestInfo) -> bool {
        let source = req
            .header("Referer")
            .filter(|r| !r.is_empty())
            .or(req.top_level_url.as_deref())
            .unwrap_or("");
        let method = if req.method.is_empty() { "GET" } else { req.method.as_str() };
        self.should_block_inner(&req.url, req.resource_type, source, method)
    }

    /// Pure block check (ignores `adblock_enabled` and the per-site shield).
    /// `source_url` is the initiating document, used for first/third-party
    /// rule options; empty means unknown.
    pub fn should_block(&self, url: &str, resource_type: ResourceType, source_url: &str) -> bool {
        self.should_block_inner(url, resource_type, source_url, "GET")
    }

    fn should_block_inner(&self, url: &str, rt: ResourceType, source_url: &str, method: &str) -> bool {
        // Never block top-level navigation — only sub-resources.
        if rt == ResourceType::MainFrame {
            return false;
        }
        let Ok(parsed) = url::Url::parse(url) else { return false };
        // Skip local / extension / internal URLs.
        if !matches!(parsed.scheme(), "http" | "https" | "ws" | "wss") {
            return false;
        }
        let Some(raw_host) = parsed.host_str() else { return false };
        let lower = raw_host.to_ascii_lowercase();
        let host = lower.strip_prefix("www.").unwrap_or(&lower);

        // Core infrastructure is always allowed.
        if self.never_block.contains(host) {
            return false;
        }
        // Built-in fallback: exact host, then eTLD+1.
        if self.hardcoded.contains(host) {
            return true;
        }
        if let Some(d) = privacy::registrable_domain(host) {
            if d != host && self.hardcoded.contains(d.as_str()) {
                return true;
            }
        }
        // Downloaded lists.
        let st = self.engine_state();
        if st.rules > 0 {
            let src = if source_url.is_empty() { url } else { source_url };
            if let Ok(r) = AbRequest::new(url, src, rt.filter_type(), &method.to_ascii_lowercase()) {
                if st.engine.check_network_request(&r).should_block() {
                    return true;
                }
            }
        }
        // URL substring patterns.
        lists::URL_SUBSTRINGS.iter().any(|s| url.contains(s))
    }

    // ── Cosmetic ─────────────────────────────────────────────────────────────

    /// Hide-rule CSS for a page: the built-in generic selectors plus the
    /// lists' site-specific selectors. Empty when blocking is off, the site
    /// is shielded, or the page is not http(s).
    pub fn cosmetic_css(&self, page_url: &str) -> String {
        if !self.cosmetic_enabled(page_url) {
            return String::new();
        }
        let mut css = cosmetic::builtin_css();
        css.push('\n');
        let st = self.engine_state();
        if st.rules > 0 {
            let res = st.engine.url_cosmetic_resources(page_url);
            let mut sel: Vec<&str> = res
                .hide_selectors
                .iter()
                .filter(|s| !res.exceptions.contains(*s))
                .map(String::as_str)
                .collect();
            sel.sort_unstable();
            css.push_str(&cosmetic::hide_rules(sel));
        }
        css
    }

    /// Whether cosmetic hiding applies to a page (`cosmetic-filter-state`).
    pub fn cosmetic_enabled(&self, page_url: &str) -> bool {
        let scheme_ok = url::Url::parse(page_url)
            .map(|u| matches!(u.scheme(), "http" | "https"))
            .unwrap_or(false);
        scheme_ok && self.config().adblock_enabled && !self.is_protection_off_for_url(page_url)
    }

    /// JSON for `PostWebMessageAsJson` answering the cosmetic script's state
    /// request, or broadcast on a live toggle (see [`cosmetic`]).
    pub fn cosmetic_reply(&self, page_url: &str) -> String {
        let enabled = self.cosmetic_enabled(page_url);
        let css = if enabled { self.cosmetic_css(page_url) } else { String::new() };
        format!(
            "{{\"type\":\"{}\",\"enabled\":{},\"css\":{}}}",
            cosmetic::MSG_STATE,
            enabled,
            cosmetic::js_string_literal(&css)
        )
    }

    /// The UA string for this runtime.
    pub fn user_agent(&self) -> String {
        user_agent::generate(&self.config().chromium_version)
    }
}

/// The page a request belongs to, for the per-site shield: the URL itself for
/// top-level navigations, else the tab's top-level URL, else the Referer (all
/// the JS had), else the URL.
fn page_url_of(req: &RequestInfo) -> &str {
    if req.resource_type == ResourceType::MainFrame {
        return &req.url;
    }
    if let Some(t) = req.top_level_url.as_deref().filter(|t| !t.is_empty()) {
        return t;
    }
    match req.header("Referer") {
        Some(r) if !r.is_empty() => r,
        _ => &req.url,
    }
}

/// Cross-site Referer trim + beacon cookie strip (sub-resources only).
fn cross_site_edits(cfg: &ShieldConfig, req: &RequestInfo) -> Vec<HeaderEdit> {
    let mut out = Vec::new();
    let referer = req.header("Referer").unwrap_or("");
    let origin = req.header("Origin").unwrap_or("");
    let context = if !referer.is_empty() { referer } else { origin };
    if context.is_empty() || !privacy::is_cross_site(context, &req.url) {
        return out;
    }
    // Downgrade to origin-only rather than deleting: hotlink-protected CDNs
    // reject requests with no Referer at all.
    if cfg.trim_referrer && !referer.is_empty() {
        if let Some(o) = privacy::origin_only(referer) {
            if o != referer {
                out.push(("Referer".to_string(), Some(o)));
            }
        }
    }
    // Third-party cookies: only on pure tracking beacons.
    if cfg.block_third_party_cookies
        && matches!(req.resource_type, ResourceType::Ping | ResourceType::CspReport)
    {
        out.push(("Cookie".to_string(), None));
    }
    out
}

/// `http://` → `https://` for a page/frame URL unless the host is local.
/// Returns `None` when no upgrade applies.
pub fn https_upgrade(url: &str) -> Option<String> {
    if !url.starts_with("http://") {
        return None;
    }
    let host = url::Url::parse(url).ok()?.host_str()?.to_ascii_lowercase();
    if privacy::is_local_host(&host) {
        return None;
    }
    Some(format!("https://{}", &url[7..]))
}

/// Add one list to the filter set; returns the (approximate) rule count.
fn add_list(set: &mut FilterSet, format: lists::ListFormat, text: String) -> usize {
    match format {
        lists::ListFormat::Hosts => {
            let rules = hosts_to_rules(&text);
            let n = rules.len();
            set.add_filter_list(rules.join("\n"), ParseOptions::default());
            n
        }
        lists::ListFormat::Abp => {
            let n = text
                .lines()
                .filter(|l| {
                    let t = l.trim();
                    !t.is_empty() && !t.starts_with('!') && !t.starts_with('[')
                })
                .count();
            set.add_filter_list(text, ParseOptions { format: FilterFormat::Standard, ..Default::default() });
            n
        }
    }
}

/// `_parseHosts`: `0.0.0.0 host` / `127.0.0.1 host` lines and bare `||host^`
/// rules, valid domains only → `||host^` network rules.
pub fn hosts_to_rules(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        if t.starts_with("||") && t.ends_with('^') && t.len() > 3 {
            let d = t[2..t.len() - 1].to_ascii_lowercase();
            if is_valid_domain(&d) {
                out.push(format!("||{d}^"));
            }
            continue;
        }
        let mut parts = t.split_whitespace();
        if let (Some(ip), Some(host)) = (parts.next(), parts.next()) {
            if ip == "0.0.0.0" || ip == "127.0.0.1" {
                let d = host.to_ascii_lowercase();
                if is_valid_domain(&d) {
                    out.push(format!("||{d}^"));
                }
            }
        }
    }
    out
}

/// `_isValidDomain` from ad-blocker.js.
pub fn is_valid_domain(d: &str) -> bool {
    !d.is_empty()
        && d != "localhost"
        && d != "0.0.0.0"
        && !d.starts_with('#')
        && d.contains('.')
        && !d.contains('/')
        && !d.contains('*')
}

#[allow(dead_code)]
fn assert_send_sync() {
    fn f<T: Send + Sync>() {}
    f::<Shield>();
}
