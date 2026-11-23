//! Smoke steps for the engine's security and plumbing: renderers run in
//! Chromium's sandbox; a bad certificate in a glance shows the warning there;
//! link and omnibox preconnects open a connection, never from a private tab;
//! sound from a cross-origin iframe marks its tab as playing; "Save page as"
//! writes a page with its resources (HTML and folder) or as one MHTML file;
//! the shield's header edits reach the request (a cross-site referrer
//! trimmed); clearing the last hour's cookies takes a cookie made now.

use std::cell::RefCell;

use serde_json::json;

use super::{call, page_ready, safety::query, schedule, serve_page, wait_for, Smoke, WEB_PAGE};
use crate::{
    app::{App, TabOpts, Target},
    handlers,
    ipc::{Call, Kind, ViewKey},
    overlays::GLANCE,
};

/// Frames a player from another site (`localhost` is a different site
/// from `127.0.0.1`), and tells it to play or stop.
const OUTER: &str = "<!doctype html><title>Smoke frame audio</title><iframe allow=\"autoplay\" src=\"\"></iframe><script>const f = document.querySelector('iframe'); f.src = 'http://localhost:' + location.port + '/inner.html'; window.go = (m) => f.contentWindow.postMessage(m, '*');</script>";
/// The framed player: a Web Audio tone.
const INNER: &str = "<!doctype html><title>Smoke inner player</title><script>let c = null; addEventListener('message', (e) => { if (e.data === 'play') { c = new AudioContext(); const o = c.createOscillator(); o.connect(c.destination); o.start(); c.resume(); } else if (e.data === 'stop' && c) { c.close(); } });</script>";

/// A page with a stylesheet (which has an image of its own) and an image.
const SAVED: &[(&str, &str, &str)] = &[
    ("/site.html", "text/html", "<!doctype html><title>Smoke saved page</title><link rel=\"stylesheet\" href=\"css/site.css\"><p>Saved with its resources.</p><img src=\"img/dot.svg\" width=\"8\" height=\"8\">"),
    ("/css/site.css", "text/css", "body { background: url(../img/bg.svg) repeat; }"),
    ("/img/dot.svg", "image/svg+xml", "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"8\" height=\"8\"><circle cx=\"4\" cy=\"4\" r=\"4\" fill=\"#c03\"/></svg>"),
    ("/img/bg.svg", "image/svg+xml", "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"4\" height=\"4\"><rect width=\"4\" height=\"4\" fill=\"#eee\"/></svg>"),
];

/// Serve `routes` (path, type, body) on a local port; returns its base URL.
fn serve_typed(routes: &'static [(&'static str, &'static str, &'static str)]) -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut req = [0u8; 2048];
                let n = stream.read(&mut req).unwrap_or(0);
                let line = String::from_utf8_lossy(&req[..n]);
                let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
                let (status, kind, body) = match routes.iter().find(|(p, ..)| *p == path) {
                    Some((_, k, b)) => ("200 OK", *k, *b),
                    None => ("404 Not Found", "text/plain", ""),
                };
                let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(body.as_bytes());
            });
        }
    });
    base
}

/// Asks for its full address to be sent as the referrer everywhere, then
/// loads an image from another site.
const REFERRING: &str = "<!doctype html><meta name=\"referrer\" content=\"unsafe-url\"><title>Smoke referrer</title><script>window.load = (src) => { const i = new Image(); i.src = src; document.body.appendChild(i); };</script><body></body>";

/// A local origin recording the Referer each request brought.
fn referer_recorder() -> (u16, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().unwrap().port();
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let log = log.clone();
            std::thread::spawn(move || {
                let mut req = [0u8; 4096];
                let n = stream.read(&mut req).unwrap_or(0);
                let text = String::from_utf8_lossy(&req[..n]).to_string();
                if text.is_empty() {
                    return;
                }
                let referer = text.lines().find_map(|l| l.strip_prefix("Referer: ").or_else(|| l.strip_prefix("referer: "))).unwrap_or("-").to_string();
                if text.starts_with("GET /pixel") {
                    log.lock().unwrap_or_else(|e| e.into_inner()).push(referer);
                }
                let body = if text.starts_with("GET /ref.html") { REFERRING } else { "" };
                let kind = if body.is_empty() { "image/gif" } else { "text/html" };
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(body.as_bytes());
            });
        }
    });
    (port, seen)
}

thread_local! {
    static REFERERS: RefCell<Option<std::sync::Arc<std::sync::Mutex<Vec<String>>>>> = const { RefCell::new(None) };
}

thread_local! {
    /// The page's `document.cookie` after a clear.
    static COOKIE: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// Reads the page's cookies into [`COOKIE`].
fn read_cookie(app: &App, w: u32, t: u32) {
    COOKIE.with(|c| *c.borrow_mut() = None);
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.view.as_ref()) {
        v.eval_value("document.cookie", |r| COOKIE.with(|c| *c.borrow_mut() = Some(r.and_then(|v| v.as_str().map(String::from)).unwrap_or_else(|| "?".into()))));
    }
}

fn referers() -> Vec<String> {
    REFERERS.with(|r| r.borrow().as_ref().map(|m| m.lock().unwrap_or_else(|e| e.into_inner()).clone()).unwrap_or_default())
}

const TLS_PAGE: &str = "<!doctype html><title>Smoke glance TLS</title><p>Behind a self-signed certificate.</p>";

#[derive(Default)]
struct Run {
    /// The HTTPS stand-in the glance opens.
    tls: String,
    /// A plain tab and a private one, on a web page.
    tab: u32,
    private: u32,
    /// Origins that count the connections made to them: hovered in the
    /// tab, hovered in the private tab, typed in the omnibox.
    hover: Option<Listener>,
    private_hover: Option<Listener>,
    typed: Option<Listener>,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

/// A local origin that only counts the connections opened to it.
struct Listener {
    origin: String,
    count: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}

impl Listener {
    fn start() -> Listener {
        let l = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let origin = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let c = count.clone();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                // Held open, as a preconnected socket waits for its request.
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(30));
                    drop(s);
                });
            }
        });
        Listener { origin, count }
    }

    fn connections(&self) -> usize {
        self.count.load(std::sync::atomic::Ordering::SeqCst)
    }
}

fn connections(pick: fn(&Run) -> &Option<Listener>) -> usize {
    RUN.with(|r| pick(&r.borrow()).as_ref().map(Listener::connections).unwrap_or(0))
}

fn tab_audible(app: &App, w: u32, i: u32) -> bool {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).is_some_and(|t| t.audible)
}

fn glance_url(app: &App, w: u32) -> String {
    app.windows.get(&w).and_then(|x| x.overlays.get(GLANCE)).and_then(|o| o.view.url().ok()).unwrap_or_default()
}

pub const FIRST: usize = 640;
pub const LAST: usize = 679;

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    match n {
        640 => {
            // Renderers run at untrusted integrity (Chromium's renderer
            // policy); an unsandboxed one would be at the browser's medium.
            #[cfg(windows)]
            {
                let levels = child_integrity_levels();
                let untrusted = levels.iter().filter(|&&l| l == 0).count();
                smoke.check("renderer processes run in the sandbox", untrusted >= 2, format!("child integrity levels {levels:x?}"));
            }
            // As `localhost`: the engine remembers the safety steps'
            // accepted certificate for 127.0.0.1 until restart.
            let (tls, _) = super::safety::serve_tls(TLS_PAGE);
            let tls = tls.replace("127.0.0.1", "localhost");
            RUN.with(|r| r.borrow_mut().tls = tls.clone());
            call(app, target, w, "glance:open", vec![json!(tls)]);
            wait_for(app, smoke, 641, 15_000, move |app, _| glance_url(app, w).contains("/renderer/CertWarning/"));
        }
        641 => {
            let url = glance_url(app, w);
            smoke.check("a bad certificate in a glance shows the warning there", url.contains("/renderer/CertWarning/") && crate::features::reading::is_glancing(app, w), &url);
            let tls = RUN.with(|r| r.borrow().tls.clone());
            let proceed = Call {
                from: ViewKey::Overlay(w, GLANCE.into()),
                kind: Kind::Send,
                channel: "cert:proceed".into(),
                args: vec![json!(query(&url, "host")), json!(query(&url, "fingerprint")), json!(tls)],
                trusted: true,
            };
            let _ = handlers::route(app, target, &proceed);
            wait_for(app, smoke, 642, 15_000, move |app, _| glance_url(app, w) == tls);
        }
        642 => {
            let tls = RUN.with(|r| r.borrow().tls.clone());
            smoke.check("continuing from the glance's warning loads the site in it", glance_url(app, w) == tls, glance_url(app, w));
            call(app, target, w, "cert:clear-exceptions", vec![]);
            crate::features::reading::close_glance(app, w);
            // ── Preconnect ───────────────────────────────────────────────────
            let tab = app.create_tab(w, &serve_page(WEB_PAGE), TabOpts { active: true, ..Default::default() })?;
            let private = app.create_tab(w, &serve_page(WEB_PAGE), TabOpts { active: false, private: true, ..Default::default() })?;
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.tab = tab;
                r.private = private;
                r.hover = Some(Listener::start());
                r.private_hover = Some(Listener::start());
                r.typed = Some(Listener::start());
            });
            wait_for(app, smoke, 643, 15_000, move |app, _| page_ready(app, w, tab, "Smoke site page") && page_ready(app, w, private, "Smoke site page"));
        }
        643 => {
            let (tab, private, hover, private_hover) = RUN.with(|r| {
                let r = r.borrow();
                (r.tab, r.private, r.hover.as_ref().map(|l| l.origin.clone()).unwrap_or_default(), r.private_hover.as_ref().map(|l| l.origin.clone()).unwrap_or_default())
            });
            for (i, origin) in [(tab, hover), (private, private_hover)] {
                let c = Call { from: ViewKey::Tab(w, i), kind: Kind::Send, channel: "link-preconnect".into(), args: vec![json!(origin)], trusted: false };
                let _ = handlers::route(app, target, &c);
            }
            // The private tab's chance to (wrongly) connect is the same wait.
            wait_for(app, smoke, 644, 10_000, |_, _| connections(|r| &r.hover) > 0);
        }
        644 => {
            let n = connections(|r| &r.hover);
            smoke.check("hovering a link preconnects to its origin", n > 0, format!("{n} connections"));
            let n = connections(|r| &r.private_hover);
            smoke.check("but never from a private tab", n == 0, format!("{n} connections"));
            let home = app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().tab = home);
            wait_for(app, smoke, 645, 15_000, move |app, _| {
                app.windows.get(&w).and_then(|x| x.tabs.get(&home)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).is_some_and(|u| u.contains("/renderer/NewTab/"))
            });
        }
        645 => {
            let typed = RUN.with(|r| r.borrow().typed.as_ref().map(|l| l.origin.clone()).unwrap_or_default());
            let c = Call { from: ViewKey::Chrome(w), kind: Kind::Send, channel: "omnibox-preconnect".into(), args: vec![json!(typed)], trusted: true };
            let _ = handlers::route(app, target, &c);
            wait_for(app, smoke, 646, 10_000, |_, _| connections(|r| &r.typed) > 0);
        }
        646 => {
            let n = connections(|r| &r.typed);
            smoke.check("a suggestion typed on the new-tab page preconnects", n > 0, format!("{n} connections"));
            // ── Sound from a cross-origin iframe ─────────────────────────────
            static ROUTES: &[(&str, &str)] = &[("/outer.html", OUTER), ("/inner.html", INNER)];
            let base = super::pages::serve(ROUTES);
            let t = app.create_tab(w, &format!("{base}/outer.html"), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().tab = t);
            wait_for(app, smoke, 647, 15_000, move |app, _| page_ready(app, w, t, "Smoke frame audio"));
        }
        647 => {
            let t = RUN.with(|r| r.borrow().tab);
            // Muted (nothing reaches the speakers); the frame may play once
            // the page has been clicked (the gesture) and lets it (`allow`).
            if let Some(tab) = app.windows.get_mut(&w).and_then(|x| x.tabs.get_mut(&t)) {
                tab.muted = true;
                if let Some(v) = &tab.view {
                    crate::surface::set_muted(v, true);
                    crate::surface::eval_with_gesture(v, "setTimeout(() => window.go('play'), 500)");
                }
            }
            wait_for(app, smoke, 648, 10_000, move |app, _| tab_audible(app, w, t));
        }
        648 => {
            let t = RUN.with(|r| r.borrow().tab);
            smoke.check("sound from a cross-origin iframe marks the tab as playing", tab_audible(app, w, t), "not playing");
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.view.as_ref()) {
                let _ = v.evaluate_script("window.go('stop')");
            }
            wait_for(app, smoke, 649, 10_000, move |app, _| !tab_audible(app, w, t));
        }
        649 => {
            let t = RUN.with(|r| r.borrow().tab);
            smoke.check("and the mark goes when the frame stops", !tab_audible(app, w, t), "still playing");
            // ── Save page as ─────────────────────────────────────────────────
            let base = serve_typed(SAVED);
            let t = app.create_tab(w, &format!("{base}/site.html"), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().tab = t);
            wait_for(app, smoke, 650, 15_000, move |app, _| page_ready(app, w, t, "Smoke saved page"));
        }
        650 => {
            let dir = app.state.data_dir.clone();
            let _ = crate::features::tools::save_page::save_to(app, w, dir.join("saved.html"));
            let _ = crate::features::tools::save_page::save_to(app, w, dir.join("saved.mhtml"));
            wait_for(app, smoke, 651, 15_000, move |_, _| dir.join("saved.html").is_file() && dir.join("saved.mhtml").is_file());
        }
        651 => {
            let dir = app.state.data_dir.clone();
            let html = std::fs::read_to_string(dir.join("saved.html")).unwrap_or_default();
            let css = std::fs::read_to_string(dir.join("saved_files").join("site.css")).unwrap_or_default();
            let files = ["site.css", "dot.svg", "bg.svg"].map(|f| dir.join("saved_files").join(f).is_file());
            smoke.check(
                "\"Web page, complete\" saves the resources beside the page",
                html.contains("href=\"saved_files/site.css\"") && html.contains("src=\"saved_files/dot.svg\"") && files == [true; 3],
                format!("{files:?} {}", html.chars().take(400).collect::<String>()),
            );
            smoke.check("and its stylesheet points at the saved copies", css.contains("url(\"bg.svg\")"), &css);
            let mhtml = std::fs::read_to_string(dir.join("saved.mhtml")).unwrap_or_default();
            smoke.check("\"Web page, single file\" saves one MHTML file", mhtml.contains("MIME-Version") && mhtml.contains("Smoke saved page"), mhtml.len());
            // ── Shield header edits ──────────────────────────────────────────
            // Two sites on one server (`*.localhost` is loopback).
            let (port, seen) = referer_recorder();
            REFERERS.with(|r| *r.borrow_mut() = Some(seen));
            let t = app.create_tab(w, &format!("http://page.localhost:{port}/ref.html"), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().tab = t);
            wait_for(app, smoke, 652, 15_000, move |app, _| page_ready(app, w, t, "Smoke referrer"));
        }
        652 => {
            let t = RUN.with(|r| r.borrow().tab);
            let port = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| url::Url::parse(&x.url).ok()).and_then(|u| u.port()).unwrap_or(0);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.view.as_ref()) {
                let _ = v.evaluate_script(&format!("window.load('http://img.localhost:{port}/pixel')"));
            }
            wait_for(app, smoke, 653, 10_000, |_, _| !referers().is_empty());
        }
        653 => {
            let t = RUN.with(|r| r.borrow().tab);
            let port = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| url::Url::parse(&x.url).ok()).and_then(|u| u.port()).unwrap_or(0);
            let got = referers();
            smoke.check("a cross-site request's referrer is trimmed to the origin", got == [format!("http://page.localhost:{port}/")], format!("{got:?}"));
            // ── Clearing the last hour ───────────────────────────────────────
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.view.as_ref()) {
                let _ = v.evaluate_script("document.cookie = 'ns_recent=1; max-age=3600; path=/'");
            }
            schedule(app, 654, 500);
        }
        654 | 656 => {
            let t = RUN.with(|r| r.borrow().tab);
            read_cookie(app, w, t);
            wait_for(app, smoke, n + 1, 5_000, |_, _| COOKIE.with(|c| c.borrow().is_some()));
        }
        655 => {
            let before = COOKIE.with(|c| c.borrow().clone()).unwrap_or_default();
            if !before.contains("ns_recent") {
                println!("  the page's cookie was not set: {before:?}");
            }
            let r = call(app, target, w, "clear-browsing-data", vec![json!({"range": "hour", "types": {"cookies": true}})]);
            smoke.check("clearing the last hour answers", r["ok"] == json!(true) && before.contains("ns_recent"), format!("{r} {before:?}"));
            schedule(app, 656, 1500);
        }
        657 => {
            let got = COOKIE.with(|c| c.borrow().clone()).unwrap_or_default();
            smoke.check("clearing the last hour's cookies takes one made now", !got.contains("ns_recent") && got != "?", &got);
            schedule(app, super::real_input::FIRST, 100);
        }
        _ => return Some(1),
    }
    None
}

/// The mandatory integrity level (the RID: 0 untrusted, 0x1000 low,
/// 0x2000 medium) of each process this one started.
#[cfg(windows)]
fn child_integrity_levels() -> Vec<u32> {
    use windows::Win32::{
        Foundation::{CloseHandle, HANDLE},
        Security::{GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel, TOKEN_MANDATORY_LABEL, TOKEN_QUERY},
        System::{
            Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS},
            Threading::{OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION},
        },
    };
    let me = std::process::id();
    let mut out = Vec::new();
    unsafe {
        let snap = match CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            Ok(s) => s,
            Err(e) => {
                log::warn!("smoke: process snapshot: {e}");
                return out;
            }
        };
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut more = Process32FirstW(snap, &mut entry).is_ok();
        while more {
            if entry.th32ParentProcessID == me {
                let level = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, entry.th32ProcessID).ok().and_then(|p| {
                    let mut token = HANDLE::default();
                    let ok = OpenProcessToken(p, TOKEN_QUERY, &mut token).is_ok();
                    let _ = CloseHandle(p);
                    if !ok {
                        return None;
                    }
                    let mut buf = [0u8; 256];
                    let mut len = 0;
                    let got = GetTokenInformation(token, TokenIntegrityLevel, Some(buf.as_mut_ptr().cast()), buf.len() as u32, &mut len).is_ok();
                    let _ = CloseHandle(token);
                    if !got {
                        return None;
                    }
                    let label = &*(buf.as_ptr() as *const TOKEN_MANDATORY_LABEL);
                    let sid = label.Label.Sid;
                    let count = *GetSidSubAuthorityCount(sid);
                    Some(*GetSidSubAuthority(sid, count as u32 - 1))
                });
                match level {
                    Some(l) => out.push(l),
                    None => log::warn!("smoke: cannot read the integrity level of process {}", entry.th32ProcessID),
                }
            }
            more = Process32NextW(snap, &mut entry).is_ok();
        }
        let _ = CloseHandle(snap);
    }
    out
}
