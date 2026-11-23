//! Smoke steps for the engine's security and plumbing: renderers run in
//! Chromium's sandbox; a bad certificate in a glance shows the warning there;
//! link and omnibox preconnects open a connection, never from a private tab;
//! sound from a cross-origin iframe marks its tab as playing.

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
