//! Feature area: safety — the prompts a page can raise about itself.
//!
//! - **Save password?** (ipc/passwords.js): the page's preload reports a
//!   submitted login form (`passwords-offer`); the prompt offers to save it in
//!   the encrypted password store, or to never ask for that site again. The
//!   origin comes from the sending tab, never from the page's arguments, and
//!   the password stays here — the prompt sees the origin and username only.
//!   Never offered in private windows or tabs.
//! - **Page isn't responding** (features/hang-prompt.js): when the active
//!   tab's renderer stops answering, a prompt over its card offers Wait (the
//!   engine keeps waiting and asks again if it stays hung) or Stop page (the
//!   renderer is killed and the crash page shows). It goes by itself when
//!   the page recovers.
//! - **Crashed tab** (features/tabs/listeners.js): a dead renderer shows the
//!   Crashed page; the row is marked crashed once that page has loaded.
//! - **Certificate errors** (features/cert-errors.js): a bad certificate on a
//!   main-frame load shows the CertWarning interstitial. "Continue anyway"
//!   accepts that host and that certificate (by fingerprint) for the session
//!   only — a different bad certificate on the same host asks again.
//!   Exceptions made in private tabs apply to private tabs only.
//! - **Load errors** (features/tabs/listeners.js did-fail-load): a main-frame
//!   load that fails (other than an abort or a certificate error, which has
//!   its own page) shows the Error page with Electron's `url`, `code` and
//!   `desc`, and a failed http(s) load runs the captive-portal check
//!   (`features::links`).
//!
//! The interstitials (Crashed, CertWarning, Error) keep showing the address
//! of the page they stand in for ([`shown_url`]).

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use crate::{
    app::{App, Target},
    assets,
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
    overlays::{panel_bounds, PANEL_RADIUS, W_MD},
    window::{Bounds, SHELL_PAD},
};

const PASSWORD: &str = "passwordprompt";
const HANG: &str = "hangprompt";
const PROMPT_H: f64 = 150.0;
const HANG_W: f64 = 360.0;
const HANG_H: f64 = 140.0;
const CRASHED_PAGE: &str = "renderer/Crashed/index.html";
const CERT_PAGE: &str = "renderer/CertWarning/index.html";
const ERROR_PAGE: &str = "renderer/Error/index.html";
/// net::ERR_ABORTED: the load was stopped or replaced, not failed.
const ERR_ABORTED: i64 = -3;

/// A login waiting on the save prompt (per window).
struct Offer {
    origin: String,
    username: String,
    password: String,
}

/// The hung tab the prompt is about, and the engine's report while it is
/// unanswered.
struct Hung {
    tab: u32,
    id: Option<u64>,
}

#[derive(Default)]
pub struct State {
    offers: HashMap<u32, Offer>,
    hung: HashMap<u32, Hung>,
    /// Tabs whose renderer was stopped from the hang prompt.
    killed: HashSet<(u32, u32)>,
    /// Tabs loading the crash page; marked crashed once it has loaded.
    crashed: HashSet<(u32, u32)>,
    certs: Exceptions,
}

// ── Certificate exceptions ───────────────────────────────────────────────────

/// Accepted certificates for this session: (private, host, fingerprint).
#[derive(Default)]
pub struct Exceptions(HashSet<(bool, String, String)>);

impl Exceptions {
    pub fn accept(&mut self, private: bool, host: &str, fingerprint: &str) {
        if host.is_empty() {
            return;
        }
        log::warn!("cert: user accepted an untrusted certificate for {host}");
        self.0.insert((private, host.to_string(), fingerprint.to_string()));
    }

    pub fn is_accepted(&self, private: bool, host: &str, fingerprint: &str) -> bool {
        self.0.contains(&(private, host.to_string(), fingerprint.to_string()))
    }

    pub fn clear(&mut self) {
        self.0.clear();
    }

    #[cfg(feature = "dev")]
    pub fn len(&self) -> usize {
        self.0.len()
    }
}

/// Chromium's error string → the catalogue keys that explain it.
pub fn explanation(error: &str) -> &'static str {
    match error {
        "net::ERR_CERT_DATE_INVALID" => "date",
        "net::ERR_CERT_AUTHORITY_INVALID" | "net::ERR_CERT_SYMANTEC_LEGACY" => "authority",
        "net::ERR_CERT_COMMON_NAME_INVALID" => "name",
        "net::ERR_CERT_REVOKED" => "revoked",
        "net::ERR_CERT_WEAK_SIGNATURE_ALGORITHM" => "weak",
        _ => "generic",
    }
}

/// `host[:port]` of a URL, as `new URL(u).host` gives it.
pub fn host_of(url: &str) -> String {
    let Ok(u) = url::Url::parse(url) else { return String::new() };
    match (u.host_str(), u.port()) {
        (Some(h), Some(p)) => format!("{h}:{p}"),
        (Some(h), None) => h.to_string(),
        _ => String::new(),
    }
}

pub(super) fn web_origin(url: &str) -> Option<String> {
    let u = url::Url::parse(url).ok()?;
    matches!(u.scheme(), "http" | "https").then(|| u.origin().ascii_serialization())
}

fn iso(secs: i64) -> String {
    if secs <= 0 {
        return String::new();
    }
    // Civil date from days since 1970 (Howard Hinnant's algorithm).
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z", rem / 3600, rem / 60 % 60, rem % 60)
}

/// An app page with a query string.
fn page_url(page: &str, params: &[(&str, String)]) -> String {
    let mut u = url::Url::parse(&assets::url(page)).expect("app URL");
    u.query_pairs_mut().extend_pairs(params.iter().map(|(k, v)| (*k, v.as_str())));
    u.to_string()
}

/// What an interstitial shows in the address bar: the page it stands in for.
pub fn shown_url(url: &str) -> Option<String> {
    if !assets::is_internal(url) {
        return None;
    }
    let u = url::Url::parse(url).ok()?;
    let path = u.path().trim_start_matches('/');
    if path != CRASHED_PAGE && path != CERT_PAGE && path != ERROR_PAGE {
        return None;
    }
    u.query_pairs().find(|(k, _)| k == "url").map(|(_, v)| v.into_owned()).filter(|v| !v.is_empty())
}

// ── Tab helpers ──────────────────────────────────────────────────────────────

pub(super) fn tab_private(app: &App, w: u32, i: u32) -> bool {
    app.windows.get(&w).map(|x| x.private || x.tabs.get(&i).map(|t| t.private).unwrap_or(false)).unwrap_or(true)
}

fn live_url(app: &App, w: u32, i: u32) -> Option<String> {
    app.windows.get(&w)?.tabs.get(&i)?.view.as_ref()?.url().ok()
}

/// Show `page` in tab `i`, keeping the address of the page it stands in for.
fn show_interstitial(app: &mut App, w: u32, i: u32, page: String, shown: &str) {
    app.load_in_tab(w, i, &page);
    if let Some(win) = app.windows.get_mut(&w) {
        if let Some(t) = win.tabs.get_mut(&i) {
            if !shown.is_empty() {
                t.url = shown.to_string();
            }
        }
        win.send_tab_update(i);
    }
}

// ── Save password ────────────────────────────────────────────────────────────

fn offer(app: &mut App, call: &Call) -> Value {
    let ViewKey::Tab(w, i) = call.from else { return json!(false) };
    if tab_private(app, w, i) {
        return json!(false);
    }
    let Some(origin) = live_url(app, w, i).and_then(|u| web_origin(&u)) else { return json!(false) };
    let p = call.arg(0);
    let username = p["username"].as_str().unwrap_or("").to_string();
    let password = p["password"].as_str().unwrap_or("").to_string();
    if password.is_empty() {
        return json!(false);
    }
    let mode = app.state.store.passwords.status(&origin, &username, &password);
    if matches!(mode, ns_store::passwords::SaveStatus::Exists | ns_store::passwords::SaveStatus::Never) {
        return json!(false);
    }
    let Some((cw, ch)) = app.windows.get(&w).map(|x| x.content_size()) else { return json!(false) };
    app.dismiss_popups(w, Some(PASSWORD));
    app.show_overlay(w, PASSWORD, panel_bounds(cw, ch, None, W_MD, PROMPT_H, false), PANEL_RADIUS);
    app.overlay_emit(w, PASSWORD, "password-prompt-data", vec![json!({"origin": origin, "username": username, "mode": mode.as_str()})]);
    app.ext.safety.offers.insert(w, Offer { origin, username, password });
    json!(true)
}

fn passwords_changed(app: &App) {
    for win in app.windows.values() {
        win.emit_all("passwords-changed", &[]);
    }
}

/// Save, never or close: the prompt's three answers.
fn answer_offer(app: &mut App, w: u32, answer: &str) {
    if let Some(o) = app.ext.safety.offers.remove(&w) {
        match answer {
            "save" => app.state.store.passwords.upsert(&o.origin, &o.username, &o.password),
            "never" => app.state.store.passwords.add_never(&o.origin),
            _ => {}
        }
        if answer != "close" {
            passwords_changed(app);
        }
    }
    app.hide_overlay(w, PASSWORD);
}

// ── Hung pages ───────────────────────────────────────────────────────────────

fn on_hang(app: &mut App, d: &Value) {
    let (w, i, id) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32, d["id"].as_u64().unwrap_or(0));
    let Some(win) = app.windows.get(&w) else {
        ns_engine::unresponsive_answer(id, false);
        return;
    };
    // Only the tab the user is looking at: a background tab churning is not
    // worth a prompt (the engine keeps waiting, and asks again).
    if win.active != Some(i) {
        ns_engine::unresponsive_answer(id, false);
        return;
    }
    if let Some(prev) = app.ext.safety.hung.insert(w, Hung { tab: i, id: Some(id) }).and_then(|h| h.id).filter(|p| *p != id) {
        ns_engine::unresponsive_answer(prev, false);
    }
    if app.overlay_visible(w, HANG) {
        return;
    }
    let host = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| host_of(&t.url)).filter(|h| !h.is_empty()).unwrap_or_else(|| "This page".into());
    let Some(area) = app.windows.get(&w).map(|x| x.page_bounds()) else { return };
    let width = HANG_W.min((area.w - 2.0 * SHELL_PAD).max(240.0));
    let b = Bounds { x: (area.x + (area.w - width) / 2.0).round(), y: (area.y + SHELL_PAD).round(), w: width, h: HANG_H };
    app.show_overlay(w, HANG, b, PANEL_RADIUS);
    app.overlay_emit(w, HANG, "hang:data", vec![json!({"host": host})]);
    app.overlay_emit(w, HANG, "overlay:enter", vec![]);
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get(HANG)) {
        if let Err(e) = o.view.focus() {
            log::warn!("hang prompt focus: {e}");
        }
    }
}

fn hide_hang(app: &mut App, w: u32) {
    if app.hide_overlay(w, HANG) {
        if let Some(win) = app.windows.get(&w) {
            if let Err(e) = win.chrome.focus() {
                log::warn!("hang prompt refocus: {e}");
            }
        }
    }
}

fn hang_answer(app: &mut App, w: u32, stop: bool) {
    hide_hang(app, w);
    let Some(h) = app.ext.safety.hung.get_mut(&w) else { return };
    let tab = h.tab;
    let Some(id) = h.id.take() else { return };
    if stop {
        app.ext.safety.killed.insert((w, tab));
    }
    if !ns_engine::unresponsive_answer(id, stop) {
        // The page recovered just now.
        app.ext.safety.killed.remove(&(w, tab));
    }
}

// ── Crashes ──────────────────────────────────────────────────────────────────

fn on_crash(app: &mut App, w: u32, i: u32) {
    let killed = app.ext.safety.killed.remove(&(w, i));
    let Some(url) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()) else { return };
    log::error!("tabs: renderer gone for tab {i}{}", if killed { " (stopped by the user)" } else { "" });
    if app.ext.safety.hung.get(&w).map(|h| h.tab == i).unwrap_or(false) {
        app.ext.safety.hung.remove(&w);
        hide_hang(app, w);
    }
    let shown = if url == "newtab" { String::new() } else { url };
    let page = page_url(
        CRASHED_PAGE,
        &[("url", shown.clone()), ("reason", if killed { "killed" } else { "crashed" }.into()), ("killed", if killed { "1" } else { "" }.into())],
    );
    app.ext.safety.crashed.insert((w, i));
    show_interstitial(app, w, i, page, &shown);
}

// ── Load errors ──────────────────────────────────────────────────────────────

fn on_load_error(app: &mut App, d: &Value) {
    let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
    let code = d["code"].as_i64().unwrap_or(0);
    let url = d["url"].as_str().unwrap_or("").to_string();
    // A certificate error (-200…-299) already shows its own page.
    if code == ERR_ABORTED || (-299..=-200).contains(&code) || assets::is_internal(&url) {
        return;
    }
    if !app.windows.get(&w).map(|x| x.tabs.contains_key(&i)).unwrap_or(false) {
        return;
    }
    let error = d["error"].as_str().unwrap_or("").to_string();
    log::info!("tabs: {error} ({code}) loading {}", host_of(&url));
    let page = page_url(ERROR_PAGE, &[("url", url.clone()), ("code", code.to_string()), ("desc", error)]);
    show_interstitial(app, w, i, page, &url);
    // A captive portal may have intercepted it.
    if url.starts_with("http") {
        crate::features::links::captive_check(app, 0);
    }
}

// ── Certificates ─────────────────────────────────────────────────────────────

fn on_cert_error(app: &mut App, d: &Value) {
    let (w, mut i, id) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32, d["id"].as_u64().unwrap_or(0));
    // The glance sits on the session of the tab it floats over.
    let glance = d["glance"].as_bool() == Some(true);
    if glance {
        i = app.windows.get(&w).and_then(|x| x.active).unwrap_or(0);
    }
    let url = d["url"].as_str().unwrap_or("").to_string();
    let error = d["error"].as_str().unwrap_or("");
    let fingerprint = d["fingerprint"].as_str().unwrap_or("");
    let host = host_of(&url);
    let private = tab_private(app, w, i);
    if app.ext.safety.certs.is_accepted(private, &host, fingerprint) {
        ns_engine::certificate_answer(id, true);
        return;
    }
    log::warn!("cert: {error} for {host}");
    ns_engine::certificate_answer(id, false);
    if !glance && !app.windows.get(&w).map(|x| x.tabs.contains_key(&i)).unwrap_or(false) {
        return;
    }
    let kind = explanation(error);
    let t = |k: &str| app.state.i18n.t(&format!("cert.err.{kind}.{k}"));
    let (title, detail) = (t("title"), t("detail"));
    let s = |k: &str| d[k].as_str().unwrap_or("").to_string();
    let page = page_url(
        CERT_PAGE,
        &[
            ("url", url.clone()),
            ("host", host),
            ("error", error.to_string()),
            ("title", title),
            ("detail", detail),
            ("issuer", s("issuer")),
            ("subject", s("subject")),
            ("fingerprint", fingerprint.to_string()),
            ("validFrom", iso(d["validFrom"].as_i64().unwrap_or(0))),
            ("validTo", iso(d["validTo"].as_i64().unwrap_or(0))),
        ],
    );
    if glance {
        if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get(crate::overlays::GLANCE)) {
            if let Err(e) = o.view.load_url(&page) {
                log::warn!("cert: glance warning: {e}");
            }
        }
        return;
    }
    show_interstitial(app, w, i, page, &url);
}

fn proceed(app: &mut App, call: &Call) {
    let (w, i, glance) = match &call.from {
        ViewKey::Tab(w, i) => (*w, *i, false),
        ViewKey::Overlay(w, n) if n == crate::overlays::GLANCE => (*w, app.windows.get(w).and_then(|x| x.active).unwrap_or(0), true),
        _ => return,
    };
    let (host, fingerprint) = (call.str(0), call.str(1));
    if host.is_empty() {
        return;
    }
    let private = tab_private(app, w, i);
    app.ext.safety.certs.accept(private, host, fingerprint);
    let target = call.str(2);
    if web_origin(target).is_none() {
        return;
    }
    if !glance {
        app.load_in_tab(w, i, target);
    } else if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get(crate::overlays::GLANCE)) {
        if let Err(e) = o.view.load_url(target) {
            log::warn!("cert: glance proceed: {e}");
        }
    }
}

// ── Hooks ────────────────────────────────────────────────────────────────────

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    let r = match call.channel.as_str() {
        "passwords-get-for-origin" => {
            let origin = match call.from {
                ViewKey::Tab(w, i) => live_url(app, w, i).and_then(|u| web_origin(&u)),
                _ => None,
            };
            let creds = origin.map(|o| app.state.store.passwords.get_for_origin(&o)).unwrap_or_default();
            json!(creds.into_iter().map(|c| json!({"id": c.id, "username": c.username, "password": c.password})).collect::<Vec<_>>())
        }
        "passwords-offer" => offer(app, call),
        "passwords-save-confirmed" => {
            answer_offer(app, w, "save");
            json!(true)
        }
        "passwords-never" => {
            answer_offer(app, w, "never");
            json!(true)
        }
        "passwords-prompt-close" => {
            answer_offer(app, w, "close");
            json!(true)
        }
        "passwords-prompt-data" => match app.ext.safety.offers.get(&w) {
            Some(o) => json!({"origin": o.origin, "username": o.username}),
            None => Value::Null,
        },
        "hang:wait" => {
            hang_answer(app, w, false);
            Value::Null
        }
        "hang:stop" => {
            hang_answer(app, w, true);
            Value::Null
        }
        "cert:proceed" => {
            proceed(app, call);
            Value::Null
        }
        "cert:clear-exceptions" => {
            app.ext.safety.certs.clear();
            json!(true)
        }
        _ => return None,
    };
    Some(Ok(r))
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    match ev {
        UserEvent::Feature("safety", kind, d) => match kind.as_str() {
            "hang" => on_hang(app, d),
            "responsive" => {
                let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
                if app.ext.safety.hung.get(&w).map(|h| h.tab == i).unwrap_or(false) {
                    app.ext.safety.hung.remove(&w);
                    hide_hang(app, w);
                }
            }
            "cert-error" => on_cert_error(app, d),
            "load-error" => on_load_error(app, d),
            _ => {}
        },
        UserEvent::ProcessFailed(ViewKey::Tab(w, i)) => on_crash(app, *w, *i),
        // Marked once the crash page has loaded: its own load clears the mark.
        UserEvent::LoadFinished(ViewKey::Tab(w, i), url) if url.contains("/renderer/Crashed/") => {
            if app.ext.safety.crashed.remove(&(*w, *i)) {
                if let Some(win) = app.windows.get(w) {
                    win.emit("tab-crashed", &[json!({"index": i})]);
                }
            }
        }
        _ => {}
    }
}

/// Answers the engine is waiting on for tabs that are gone.
pub fn after_event(app: &mut App) {
    let s = &mut app.ext.safety;
    s.offers.retain(|w, _| app.windows.contains_key(w));
    let gone: Vec<u32> = s.hung.iter().filter(|(w, h)| !app.windows.get(w).map(|x| x.tabs.contains_key(&h.tab)).unwrap_or(false)).map(|(w, _)| *w).collect();
    for w in gone {
        if let Some(id) = s.hung.remove(&w).and_then(|h| h.id) {
            ns_engine::unresponsive_answer(id, false);
        }
    }
}

/// For the smoke run: whether a hung-page report is held for window `w`,
/// and the certificate exceptions in force.
#[cfg(feature = "dev")]
pub fn hang_held(app: &App, w: u32) -> Option<bool> {
    app.ext.safety.hung.get(&w).map(|h| h.id.is_some())
}

#[cfg(feature = "dev")]
pub fn exceptions(app: &App) -> usize {
    app.ext.safety.certs.len()
}

/// This area's hooks (features/mod.rs `AREAS`).
pub struct Area;

impl super::Feature for Area {
    fn route(&self, app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
        route(app, target, call)
    }

    fn on_event(&self, app: &mut App, target: &Target, ev: &UserEvent) {
        on_event(app, target, ev)
    }

    fn after_event(&self, app: &mut App) {
        after_event(app)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exceptions_are_per_host_certificate_and_privacy() {
        let mut x = Exceptions::default();
        x.accept(false, "lab.test:8443", "sha256/AAA");
        assert!(x.is_accepted(false, "lab.test:8443", "sha256/AAA"));
        // A different bad certificate on the same host asks again.
        assert!(!x.is_accepted(false, "lab.test:8443", "sha256/BBB"));
        assert!(!x.is_accepted(false, "lab.test", "sha256/AAA"));
        // Private tabs never contribute to (or use) normal exceptions.
        assert!(!x.is_accepted(true, "lab.test:8443", "sha256/AAA"));
        x.accept(false, "", "sha256/AAA");
        assert_eq!(x.len(), 1);
        x.clear();
        assert!(!x.is_accepted(false, "lab.test:8443", "sha256/AAA"));
    }

    #[test]
    fn explanations_and_hosts() {
        assert_eq!(explanation("net::ERR_CERT_DATE_INVALID"), "date");
        assert_eq!(explanation("net::ERR_CERT_SYMANTEC_LEGACY"), "authority");
        assert_eq!(explanation("net::ERR_CERT_WEAK_KEY"), "generic");
        assert_eq!(host_of("https://127.0.0.1:8443/x"), "127.0.0.1:8443");
        assert_eq!(host_of("https://example.com/"), "example.com");
        assert_eq!(host_of("nope"), "");
    }

    #[test]
    fn interstitials_show_the_page_they_stand_in_for() {
        let crash = page_url(CRASHED_PAGE, &[("url", "https://a.test/p?q=1&r=2".into()), ("reason", "crashed".into())]);
        assert_eq!(shown_url(&crash).as_deref(), Some("https://a.test/p?q=1&r=2"));
        let failed = page_url(ERROR_PAGE, &[("url", "http://127.0.0.1:9/".into()), ("code", "-102".into()), ("desc", "ERR_CONNECTION_REFUSED".into())]);
        assert_eq!(shown_url(&failed).as_deref(), Some("http://127.0.0.1:9/"));

        let cert = page_url(CERT_PAGE, &[("url", "https://b.test/".into())]);
        assert_eq!(shown_url(&cert).as_deref(), Some("https://b.test/"));
        assert_eq!(shown_url(&page_url(CRASHED_PAGE, &[("url", String::new())])), None);
        assert_eq!(shown_url(&assets::url("renderer/History/index.html?url=https://x")), None);
        assert_eq!(shown_url("https://evil.test/renderer/Crashed/index.html?url=https://x"), None);
    }

    #[test]
    fn iso_dates() {
        assert_eq!(iso(0), "");
        assert_eq!(iso(1_700_000_000), "2023-11-14T22:13:20.000Z");
        assert_eq!(iso(951_782_400), "2000-02-29T00:00:00.000Z");
    }
}
