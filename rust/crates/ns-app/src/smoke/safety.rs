//! Smoke steps for the safety prompts (features/safety.rs): saving a
//! password from a real form submit, the hung-page prompt on a page that
//! busy-loops, the crash page, and the certificate interstitial on a local
//! HTTPS server with a certificate made for the run.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{call, probe, probe_tab, probe_value, schedule, serve_page, shot, wait_for, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    handlers,
    ipc::{Call, Kind, ViewKey},
};

pub const FIRST: usize = 200;

const LOGIN: &str = "<!doctype html><title>Smoke login</title><form id=\"f\" action=\"/signed-in\"><input name=\"username\" id=\"u\"><input type=\"password\" name=\"password\" id=\"p\"><button type=\"submit\">Sign in</button></form>";
const HANG: &str = "<!doctype html><title>Smoke busy page</title><p>Busy page.</p><script>window.spin = (ms) => { const end = Date.now() + ms; while (Date.now() < end) {} };</script>";
const TLS_PAGE: &str = "<!doctype html><title>Smoke TLS page</title><p>Behind a self-signed certificate.</p>";

/// A page is reported hung once it has left the engine's ping unanswered
/// for `HANG_AFTER` (pings go out every second).
const HANG_REPORT_MS: u64 = ns_engine::HANG_AFTER.as_millis() as u64 + 2500;

#[derive(Default)]
struct Run {
    login: String,
    tab: u32,
    private_tab: u32,
    tls: String,
    der: Vec<u8>,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

fn tab_call(app: &mut App, target: &Target, w: u32, i: u32, kind: Kind, channel: &str, args: Vec<Value>, trusted: bool) -> Value {
    let c = Call { from: ViewKey::Tab(w, i), kind, channel: channel.into(), args, trusted };
    handlers::route(app, target, &c).unwrap_or(Value::Null)
}

fn overlay_call(app: &mut App, target: &Target, w: u32, name: &str, channel: &str) -> Value {
    let c = Call { from: ViewKey::Overlay(w, name.into()), kind: Kind::Invoke, channel: channel.into(), args: vec![], trusted: true };
    handlers::route(app, target, &c).unwrap_or(Value::Null)
}

/// Click the middle of tab `i`'s page (input a hung page leaves unanswered).
fn click_tab(app: &App, w: u32, i: u32) -> bool {
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) else { return false };
    ns_engine::click(v.id(), 200, 200)
}

fn eval_tab(app: &App, w: u32, i: u32, js: &str) {
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) {
        if let Err(e) = v.evaluate_script(js) {
            println!("  eval in tab {i} failed: {e}");
        }
    }
}

fn live(app: &App, w: u32, i: u32) -> String {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default()
}

fn shown(app: &App, w: u32, i: u32) -> String {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()).unwrap_or_default()
}

pub(super) fn query(url: &str, key: &str) -> String {
    url::Url::parse(url).ok().and_then(|u| u.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned())).unwrap_or_default()
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    match n {
        // ── Save password ────────────────────────────────────────────────────
        200 => {
            let login = serve_page(LOGIN);
            let t = app.create_tab(w, &login, TabOpts { active: true, ..Default::default() })?;
            // The same form in a private tab, on its own origin.
            let other = serve_page(LOGIN);
            let p = app.create_tab(w, &other, TabOpts { active: false, private: true, ..Default::default() })?;
            RUN.with(|r| *r.borrow_mut() = Run { login, tab: t, private_tab: p, ..Default::default() });
            schedule(app, 201, 2500);
        }
        201 => {
            let t = RUN.with(|r| r.borrow().tab);
            eval_tab(app, w, t, "document.getElementById('u').value = 'smoke-user'; document.getElementById('p').value = 'smoke-pass'; document.getElementById('f').requestSubmit();");
            schedule(app, 202, 1500);
        }
        202 => {
            let (t, p, login) = RUN.with(|r| (r.borrow().tab, r.borrow().private_tab, r.borrow().login.clone()));
            let origin = login.trim_end_matches("/page.html").to_string();
            shot(app, w, "13-save-password");
            smoke.check("submitting a login form offers to save it", app.overlay_visible(w, "passwordprompt"), "no prompt");
            let data = overlay_call(app, target, w, "passwordprompt", "passwords-prompt-data");
            smoke.check(
                "the prompt is told the site and username, never the password",
                data == json!({"origin": origin, "username": "smoke-user"}),
                &data,
            );
            overlay_call(app, target, w, "passwordprompt", "passwords-save-confirmed");
            smoke.check("Save closes the prompt", !app.overlay_visible(w, "passwordprompt"), "still visible");
            let saved = app.state.store.passwords.get_for_origin(&origin);
            smoke.check("Save stores it in the password store", saved.len() == 1 && saved[0].password == "smoke-pass" && saved[0].username == "smoke-user", saved.len());
            let fill = tab_call(app, target, w, t, Kind::Invoke, "passwords-get-for-origin", vec![], false);
            smoke.check("the site's page gets its own login back for autofill", fill[0]["username"] == "smoke-user", &fill);
            let again = tab_call(app, target, w, t, Kind::Invoke, "passwords-offer", vec![json!({"username": "smoke-user", "password": "smoke-pass"})], false);
            smoke.check("a login already saved is not offered again", again == json!(false), &again);
            let other = tab_call(app, target, w, t, Kind::Invoke, "passwords-offer", vec![json!({"username": "second", "password": "pw"})], false);
            smoke.check("another login on the site is offered", other == json!(true) && app.overlay_visible(w, "passwordprompt"), &other);
            overlay_call(app, target, w, "passwordprompt", "passwords-never");
            let never = app.state.store.passwords.never_list();
            smoke.check("Never remembers the site", never.contains(&origin) && !app.overlay_visible(w, "passwordprompt"), format!("{never:?}"));
            let after = tab_call(app, target, w, t, Kind::Invoke, "passwords-offer", vec![json!({"username": "third", "password": "pw"})], false);
            smoke.check("and the site is never offered again", after == json!(false), &after);
            let private = tab_call(app, target, w, p, Kind::Invoke, "passwords-offer", vec![json!({"username": "x", "password": "pw"})], false);
            smoke.check("a private tab is never offered a save", private == json!(false) && !app.overlay_visible(w, "passwordprompt"), &private);
            call(app, target, w, "removeTab", vec![json!(p)]);
            // ── Hung page ────────────────────────────────────────────────────
            let busy = serve_page(HANG);
            let h = app.create_tab(w, &busy, TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().tab = h);
            schedule(app, 203, 2500);
        }
        203 => {
            let t = RUN.with(|r| r.borrow().tab);
            // Busy for 38 s, then it recovers by itself.
            eval_tab(app, w, t, "setTimeout(() => spin(38000), 0)");
            schedule(app, 204, HANG_REPORT_MS);
        }
        204 => {
            // Busy past the hang delay, but nobody has sent it input.
            smoke.check("a busy page nobody types into or clicks is not reported", !app.overlay_visible(w, "hangprompt"), "prompt shown");
            let t = RUN.with(|r| r.borrow().tab);
            let clicked = click_tab(app, w, t);
            smoke.check("a click reaches the busy page", clicked, "no page");
            wait_for(app, smoke, 205, HANG_REPORT_MS + 10_000, move |app, _| app.overlay_visible(w, "hangprompt"));
        }
        205 => {
            shot(app, w, "14-hang-prompt");
            smoke.check("a hung page raises the prompt", app.overlay_visible(w, "hangprompt"), "no prompt");
            smoke.check("the engine's report is held for an answer", crate::features::safety::hang_held(app, w) == Some(true), "not held");
            call_overlay_send(app, target, w, "hang:wait");
            smoke.check("Wait closes the prompt", !app.overlay_visible(w, "hangprompt"), "still visible");
            smoke.check("and answers the engine (keep waiting)", crate::features::safety::hang_held(app, w) == Some(false), "still held");
            // The page spins until 21 s after it started.
            wait_for(app, smoke, 206, 20_000, move |app, _| crate::features::safety::hang_held(app, w).is_none() && !app.overlay_visible(w, "hangprompt"));
        }
        206 => {
            let t = RUN.with(|r| r.borrow().tab);
            smoke.check("the page recovering clears the hang", crate::features::safety::hang_held(app, w).is_none() && !app.overlay_visible(w, "hangprompt"), "still hung");
            probe_tab(app, w, t, "hang-alive", "document.title");
            // Busy for a minute: this time the user stops it.
            eval_tab(app, w, t, "setTimeout(() => spin(60000), 300)");
            schedule(app, 207, 1000);
        }
        207 => {
            // Input the busy page leaves unanswered.
            let t = RUN.with(|r| r.borrow().tab);
            click_tab(app, w, t);
            let alive = probe_value(smoke, "hang-alive").cloned().unwrap_or_default();
            smoke.check("and the page answers again", alive == json!("Smoke busy page"), &alive);
            wait_for(app, smoke, 208, HANG_REPORT_MS + 10_000, move |app, _| app.overlay_visible(w, "hangprompt"));
        }
        208 => {
            smoke.check("a page hung again raises the prompt again", app.overlay_visible(w, "hangprompt"), "no prompt");
            call_overlay_send(app, target, w, "hang:stop");
            smoke.check("Stop page closes the prompt", !app.overlay_visible(w, "hangprompt"), "still visible");
            // The renderer is killed, the engine reports it, the crash page loads.
            let t = RUN.with(|r| r.borrow().tab);
            wait_for(app, smoke, 209, 15_000, move |app, _| live(app, w, t).contains("/renderer/Crashed/"));
        }
        209 => {
            let t = RUN.with(|r| r.borrow().tab);
            let url = live(app, w, t);
            smoke.check("a stopped page shows the crash page", url.contains("/renderer/Crashed/"), &url);
            smoke.check("which says the page was stopped", query(&url, "killed") == "1", &url);
            let page = shown(app, w, t);
            smoke.check("the tab keeps the stopped page's address", page.starts_with("http://127.0.0.1:") && page.ends_with("/page.html"), &page);
            shot(app, w, "15-crashed-page");
            // ── Certificate errors ───────────────────────────────────────────
            let (tls, der) = serve_tls(TLS_PAGE);
            let c = app.create_tab(w, &tls, TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.tab = c;
                r.tls = tls;
                r.der = der;
            });
            // The crashed row is asked about until it is marked (the chrome
            // hears of the crash over IPC), and the new tab's warning loads.
            let row = format!("!!document.querySelector('[data-index=\"{t}\"].crashed, [data-tab-index=\"{t}\"].crashed')");
            smoke.probes.retain(|(p, _)| p != "crashed-row");
            wait_for(app, smoke, 210, 15_000, move |app, s| {
                let marked = probe_value(s, "crashed-row") == Some(&json!(true));
                if !marked {
                    probe(app, w, "crashed-row", &row);
                }
                marked && live(app, w, c).contains("/renderer/CertWarning/")
            });
        }
        210 => {
            let crashed = probe_value(smoke, "crashed-row").cloned().unwrap_or_default();
            smoke.check("the crashed tab's row is marked", crashed == json!(true), &crashed);
            let (t, tls, der) = RUN.with(|r| (r.borrow().tab, r.borrow().tls.clone(), r.borrow().der.clone()));
            let url = live(app, w, t);
            shot(app, w, "16-cert-warning");
            smoke.check("a bad certificate shows the warning page", url.contains("/renderer/CertWarning/"), &url);
            smoke.check("naming the error", query(&url, "error") == "net::ERR_CERT_AUTHORITY_INVALID", query(&url, "error"));
            let fp = query(&url, "fingerprint");
            smoke.check("and the certificate's fingerprint", fp == crate::view::cert_fingerprint(&der), &fp);
            smoke.check("the tab keeps the site's address", shown(app, w, t) == tls, shown(app, w, t));
            let host = query(&url, "host");
            tab_call(app, target, w, t, Kind::Send, "cert:proceed", vec![json!(host), json!(fp), json!(tls)], true);
            wait_for(app, smoke, 211, 15_000, move |app, _| {
                live(app, w, t) == tls && app.windows.get(&w).and_then(|x| x.tabs.get(&t)).is_some_and(|x| x.title == "Smoke TLS page")
            });
        }
        211 => {
            let (t, tls) = RUN.with(|r| (r.borrow().tab, r.borrow().tls.clone()));
            let url = live(app, w, t);
            let title = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).map(|x| x.title.clone()).unwrap_or_default();
            smoke.check("continuing anyway loads the site", url == tls && title == "Smoke TLS page", format!("{url} {title:?}"));
            smoke.check("the exception is held for the session", crate::features::safety::exceptions(app) == 1, crate::features::safety::exceptions(app));
            let cleared = call(app, target, w, "cert:clear-exceptions", vec![]);
            smoke.check("clearing forgets it", cleared == json!(true) && crate::features::safety::exceptions(app) == 0, &cleared);
            probe(app, w, "cert-row", "(document.querySelector('.tab.active, .tab-item.active, [data-index].active') || {}).textContent || ''");
            schedule(app, 212, 700);
        }
        212 => {
            let row = probe_value(smoke, "cert-row").cloned().unwrap_or_default();
            smoke.check("the chrome shows the site's tab", row.as_str().is_some_and(|r| r.contains("Smoke TLS page")), &row);
            schedule(app, super::links::FIRST, 300);
        }

        _ => return Some(1),
    }
    None
}

fn call_overlay_send(app: &mut App, target: &Target, w: u32, channel: &str) {
    let c = Call { from: ViewKey::Overlay(w, "hangprompt".into()), kind: Kind::Send, channel: channel.into(), args: vec![], trusted: true };
    if let Err(e) = handlers::route(app, target, &c) {
        println!("  {channel} failed: {e}");
    }
}

// ── HTTPS fixture ────────────────────────────────────────────────────────────

/// DER: one tag-length-value.
fn tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut v = vec![tag];
    let n = body.len();
    if n < 0x80 {
        v.push(n as u8);
    } else {
        let len: Vec<u8> = n.to_be_bytes().into_iter().skip_while(|b| *b == 0).collect();
        v.push(0x80 | len.len() as u8);
        v.extend(len);
    }
    v.extend_from_slice(body);
    v
}

fn seq(parts: &[Vec<u8>]) -> Vec<u8> {
    tlv(0x30, &parts.concat())
}

/// A self-signed P-256 certificate for 127.0.0.1 (valid 2025–2049), and its
/// PKCS#8 key. The key is fixed: the certificate only has to be untrusted.
fn self_signed() -> (Vec<u8>, Vec<u8>) {
    use p256::ecdsa::{signature::Signer, Signature, SigningKey};
    use p256::pkcs8::EncodePrivateKey;
    use sha2::Digest;
    let seed = sha2::Sha256::digest(b"northstar smoke tls fixture");
    let secret = p256::SecretKey::from_slice(&seed).expect("scalar");
    let key = SigningKey::from(&secret);
    let point = key.verifying_key().to_encoded_point(false);
    let ecdsa_sha256 = tlv(0x06, &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]);
    let name = seq(&[tlv(0x31, &seq(&[tlv(0x06, &[0x55, 0x04, 0x03]), tlv(0x0c, b"127.0.0.1")]))]);
    let spki = seq(&[
        seq(&[tlv(0x06, &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]), tlv(0x06, &[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07])]),
        tlv(0x03, &[&[0u8][..], point.as_bytes()].concat()),
    ]);
    // subjectAltName: IP 127.0.0.1.
    let san = seq(&[tlv(0x06, &[0x55, 0x1d, 0x11]), tlv(0x04, &seq(&[tlv(0x87, &[127, 0, 0, 1])]))]);
    let tbs = seq(&[
        tlv(0xa0, &tlv(0x02, &[2])),
        tlv(0x02, &[1]),
        seq(&[ecdsa_sha256.clone()]),
        name.clone(),
        seq(&[tlv(0x17, b"250101000000Z"), tlv(0x17, b"491231235959Z")]),
        name,
        spki,
        tlv(0xa3, &seq(&[san])),
    ]);
    let sig: Signature = key.sign(&tbs);
    let cert = seq(&[tbs, seq(&[ecdsa_sha256]), tlv(0x03, &[&[0u8][..], sig.to_der().as_bytes()].concat())]);
    let pkcs8 = secret.to_pkcs8_der().expect("pkcs8").as_bytes().to_vec();
    (cert, pkcs8)
}

/// Serve one page over HTTPS with a self-signed certificate; returns its
/// URL and the certificate (DER).
pub(super) fn serve_tls(html: &'static str) -> (String, Vec<u8>) {
    use std::io::{Read, Write};
    use std::sync::Arc;
    let (cert, key) = self_signed();
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .and_then(|b| {
            b.with_no_client_auth().with_single_cert(
                vec![rustls::pki_types::CertificateDer::from(cert.clone())],
                rustls::pki_types::PrivateKeyDer::Pkcs8(key.into()),
            )
        });
    let config = match config {
        Ok(c) => Arc::new(c),
        Err(e) => {
            println!("  tls fixture: {e}");
            return (String::new(), cert);
        }
    };
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let url = format!("https://{}/", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for tcp in listener.incoming().flatten() {
            let config = config.clone();
            std::thread::spawn(move || {
                let Ok(conn) = rustls::ServerConnection::new(config) else { return };
                let mut s = rustls::StreamOwned::new(conn, tcp);
                let mut req = [0u8; 2048];
                // A refused handshake (the browser rejecting the certificate) ends here.
                if s.read(&mut req).unwrap_or(0) == 0 {
                    return;
                }
                let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", html.len());
                let _ = s.write_all(html.as_bytes());
                s.conn.send_close_notify();
                let _ = s.flush();
            });
        }
    });
    (url, cert)
}
