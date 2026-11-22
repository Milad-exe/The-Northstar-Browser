//! Smoke steps for how links and launches open (features/links.rs and the
//! engine's page popups): a sign-in style popup that posts to its opener and
//! closes itself, middle-/Shift-/plain clicks keeping the opener's container
//! or private flag, a private session per private tab, the window title, the
//! load-error page, and a second launch handing its URL to this one.

use std::cell::RefCell;

use serde_json::json;

use super::{call, page_ready, probe_tab, probe_value, schedule, shot, wait_for, Smoke};
use crate::app::{App, TabOpts, Target};

pub const FIRST: usize = 400;
pub const LAST: usize = 449;

const OPENER: &str = "<!doctype html><title>Popup opener</title><p>Opener.</p><script>window.addEventListener('message', (e) => { document.title = 'Got ' + e.data; }); window.openPopup = () => !!window.open('/b.html', 'signin', 'width=420,height=360');</script>";
const POPUP: &str = "<!doctype html><title>Popup page claims a name</title><p>Popup.</p><script>setTimeout(() => { window.opener.postMessage('signed-in', '*'); window.close(); }, 1500);</script>";
const LINKS: &str = "<!doctype html><title>Smoke links</title><style>a{position:fixed;left:0;width:240px;height:60px;display:block;background:#ddd}</style><a id=\"l\" href=\"/page2.html\" style=\"top:0\">plain</a><a id=\"t\" href=\"/page2.html?blank\" target=\"_blank\" style=\"top:100px\">blank</a>";
const PAGE2: &str = "<!doctype html><title>Smoke page two</title><p>Two.</p>";

#[derive(Default)]
struct Run {
    base: String,
    opener: u32,
    tabs_before: usize,
    links: u32,
    private: u32,
    plain: u32,
    other_private: u32,
    sessions: usize,
    failed: String,
    error_tab: u32,
    relaunch_url: String,
    child: Option<std::process::Child>,
    waits: u32,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

/// Serve a few pages on one local origin; returns its base URL.
fn serve_site() -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut req = [0u8; 2048];
                let n = stream.read(&mut req).unwrap_or(0);
                let line = String::from_utf8_lossy(&req[..n]);
                let path = line.split_whitespace().nth(1).unwrap_or("/");
                let path = path.split('?').next().unwrap_or("/");
                let body = match path {
                    "/a.html" => OPENER,
                    "/b.html" => POPUP,
                    "/links.html" => LINKS,
                    _ => PAGE2,
                };
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(body.as_bytes());
            });
        }
    });
    base
}

fn view_id(app: &App, w: u32, i: u32) -> Option<ns_engine::ViewId> {
    app.windows.get(&w)?.tabs.get(&i)?.view.as_ref().map(|v| v.id())
}

/// A real (trusted) click at (x, y) in a tab: `button` left/middle,
/// `modifiers` as DevTools counts them (8 = Shift).
fn click(app: &App, w: u32, i: u32, x: f64, y: f64, button: &str, modifiers: u32) {
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) else { return };
    let buttons = if button == "middle" { 4 } else { 1 };
    for kind in ["mousePressed", "mouseReleased"] {
        let p = json!({"type": kind, "x": x, "y": y, "button": button, "buttons": buttons, "clickCount": 1, "modifiers": modifiers});
        v.cdp("Input.dispatchMouseEvent", p, |r| {
            if r.is_none() {
                println!("  click failed");
            }
        });
    }
}

fn tab_ids(app: &App, w: u32) -> Vec<u32> {
    app.windows.get(&w).map(|x| x.tabs.keys().copied().collect()).unwrap_or_default()
}

fn new_tab(app: &App, w: u32, before: &[u32]) -> Option<u32> {
    tab_ids(app, w).into_iter().find(|i| !before.contains(i))
}

fn tab<'a>(app: &'a App, w: u32, i: u32) -> Option<&'a crate::window::Tab> {
    app.windows.get(&w)?.tabs.get(&i)
}

fn session(app: &App, w: u32, i: u32) -> Option<String> {
    tab(app, w, i)?.session.as_ref().map(|s| s.name().to_string())
}

fn query(url: &str, key: &str) -> String {
    url::Url::parse(url).ok().and_then(|u| u.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned())).unwrap_or_default()
}

thread_local! {
    static BEFORE: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    match n {
        // ── A page popup ─────────────────────────────────────────────────────
        400 => {
            let base = serve_site();
            let a = app.create_tab(w, &format!("{base}/a.html"), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| *r.borrow_mut() = Run { base, opener: a, ..Default::default() });
            schedule(app, 401, 2500);
        }
        401 => {
            let a = RUN.with(|r| r.borrow().opener);
            RUN.with(|r| r.borrow_mut().tabs_before = tab_ids(app, w).len());
            let v = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref())?;
            v.eval_with_gesture("openPopup()");
            schedule(app, 402, 900);
        }
        402 => {
            let (a, base, before) = RUN.with(|r| (r.borrow().opener, r.borrow().base.clone(), r.borrow().tabs_before));
            let popups = ns_engine::page_popups();
            let mine = view_id(app, w, a).map(|id| popups.iter().any(|(o, _)| *o == id)).unwrap_or(false);
            smoke.check("window.open with a popup's features opens a popup window", mine, format!("{popups:?}"));
            let title = popups.first().map(|(_, t)| t.clone()).unwrap_or_default();
            smoke.check("its title bar shows the origin, not the page's title", title == base, &title);
            let now = tab_ids(app, w).len();
            smoke.check("and no tab", now == before, format!("{before} → {now}"));
            schedule(app, 403, 2500);
        }
        403 => {
            let a = RUN.with(|r| r.borrow().opener);
            let popups = ns_engine::page_popups();
            smoke.check("the popup's window.close() closes it", popups.is_empty(), format!("{popups:?}"));
            let title = tab(app, w, a).map(|t| t.title.clone()).unwrap_or_default();
            smoke.check("its postMessage reached window.opener", title == "Got signed-in", &title);
            let wt = app.windows.get(&w).map(|x| x.window.title()).unwrap_or_default();
            smoke.check("the window is titled after the active tab", wt == "Got signed-in", &wt);
            // ── Where clicks open ────────────────────────────────────────────
            let base = RUN.with(|r| r.borrow().base.clone());
            let c = call(app, target, w, "tab:openInContainer", vec![serde_json::Value::Null, json!(format!("{base}/links.html"))]).as_u64()? as u32;
            RUN.with(|r| r.borrow_mut().links = c);
            // The clicks below land on the page's links: it must be there.
            wait_for(app, smoke, 404, 15_000, move |app, _| page_ready(app, w, c, "Smoke links"));
        }
        404 => {
            let c = RUN.with(|r| r.borrow().links);
            BEFORE.with(|b| *b.borrow_mut() = tab_ids(app, w));
            click(app, w, c, 40.0, 20.0, "middle", 0);
            wait_for(app, smoke, 405, 10_000, move |app, _| {
                let before = BEFORE.with(|b| b.borrow().clone());
                new_tab(app, w, &before).and_then(|n| tab(app, w, n)).is_some_and(|t| t.url.ends_with("/page2.html"))
            });
        }
        405 => {
            let (c, base) = RUN.with(|r| (r.borrow().links, r.borrow().base.clone()));
            let before = BEFORE.with(|b| b.borrow().clone());
            let n = new_tab(app, w, &before);
            let t = n.and_then(|n| tab(app, w, n));
            let active = app.windows.get(&w).and_then(|x| x.active);
            smoke.check("a middle-click opens the link in a tab", t.map(|t| t.url.ends_with("/page2.html")).unwrap_or(false), t.map(|t| t.url.clone()).unwrap_or_default());
            smoke.check("behind the page", active == Some(c), format!("{active:?}"));
            let src = tab(app, w, c).and_then(|t| t.container.clone());
            smoke.check("in the opener's container", src.is_some() && t.and_then(|t| t.container.clone()) == src, format!("{src:?}"));
            let p = app.create_tab(w, &format!("{base}/links.html"), TabOpts { active: true, private: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().private = p);
            wait_for(app, smoke, 406, 15_000, move |app, _| page_ready(app, w, p, "Smoke links"));
        }
        406 => {
            let p = RUN.with(|r| r.borrow().private);
            BEFORE.with(|b| *b.borrow_mut() = tab_ids(app, w));
            click(app, w, p, 40.0, 120.0, "left", 0);
            wait_for(app, smoke, 407, 10_000, move |app, _| {
                let before = BEFORE.with(|b| b.borrow().clone());
                new_tab(app, w, &before).is_some_and(|n| app.windows.get(&w).and_then(|x| x.active) == Some(n))
            });
        }
        407 => {
            let p = RUN.with(|r| r.borrow().private);
            let before = BEFORE.with(|b| b.borrow().clone());
            let n = new_tab(app, w, &before);
            let t = n.and_then(|n| tab(app, w, n));
            let active = app.windows.get(&w).and_then(|x| x.active);
            smoke.check("a target=_blank link opens a tab in front", n.is_some() && active == n, format!("{n:?} {active:?}"));
            smoke.check("which stays private", t.map(|t| t.private).unwrap_or(false), "not private");
            let (mine, theirs) = (session(app, w, p), n.and_then(|n| session(app, w, n)));
            smoke.check("on its own private session", mine.is_some() && theirs.is_some() && mine != theirs, format!("{mine:?} {theirs:?}"));
            RUN.with(|r| r.borrow_mut().other_private = n.unwrap_or(0));
            // Shift+click: a new window, private like the tab.
            if let Some(x) = app.windows.get_mut(&w) {
                x.show_tab(p);
            }
            schedule(app, 408, 600);
        }
        408 => {
            let p = RUN.with(|r| r.borrow().private);
            click(app, w, p, 40.0, 20.0, "left", 8);
            wait_for(app, smoke, 409, 10_000, move |app, _| app.windows.len() == 2);
        }
        409 => {
            let others: Vec<u32> = app.windows.keys().copied().filter(|k| *k != w).collect();
            let private = others.first().and_then(|o| app.windows.get(o)).map(|x| x.private).unwrap_or(false);
            smoke.check("a Shift+click opens a new window", others.len() == 1, others.len());
            smoke.check("private, like the tab it came from", private, "not private");
            for o in others {
                app.close_window(o);
            }
            // ── A private session per tab ────────────────────────────────────
            let (p, base) = RUN.with(|r| (r.borrow().private, r.borrow().base.clone()));
            let m = app.create_tab(w, &format!("{base}/page2.html"), TabOpts { active: false, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().plain = m);
            if let Some(v) = tab(app, w, p).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script("document.cookie = 'nsprivate=1; path=/';");
            }
            let o = RUN.with(|r| r.borrow().other_private);
            wait_for(app, smoke, 410, 15_000, move |app, _| page_ready(app, w, m, "Smoke page two") && page_ready(app, w, o, "Smoke page two"));
        }
        410 => {
            let (p, m, o) = RUN.with(|r| (r.borrow().private, r.borrow().plain, r.borrow().other_private));
            const NAMES: [&str; 3] = ["cookie-own", "cookie-other", "cookie-plain"];
            smoke.probes.retain(|(k, _)| !NAMES.contains(&k.as_str()));
            for (i, name) in [p, o, m].into_iter().zip(NAMES) {
                probe_tab(app, w, i, name, "document.cookie");
            }
            wait_for(app, smoke, 411, 10_000, |_, s| NAMES.iter().all(|k| probe_value(s, k).is_some()));
        }
        411 => {
            let p = RUN.with(|r| r.borrow().private);
            let own = probe_value(smoke, "cookie-own").cloned().unwrap_or_default();
            let other = probe_value(smoke, "cookie-other").cloned().unwrap_or_default();
            let plain = probe_value(smoke, "cookie-plain").cloned().unwrap_or_default();
            smoke.check("a private tab keeps its own cookie", own == json!("nsprivate=1"), &own);
            smoke.check("another private tab on the site does not see it", other == json!(""), &other);
            smoke.check("nor does a normal tab", plain == json!(""), &plain);
            let k = ns_engine::private_sessions();
            RUN.with(|r| r.borrow_mut().sessions = k);
            call(app, target, w, "removeTab", vec![json!(p)]);
            schedule(app, 412, 600);
        }
        412 => {
            let k = RUN.with(|r| r.borrow().sessions);
            let now = ns_engine::private_sessions();
            smoke.check("closing a private tab wipes its session", k >= 1 && now == k - 1, format!("{k} → {now}"));
            // ── Load errors ──────────────────────────────────────────────────
            let port = std::net::TcpListener::bind("127.0.0.1:0").ok().and_then(|l| l.local_addr().ok()).map(|a| a.port()).unwrap_or(9);
            let failed = format!("http://127.0.0.1:{port}/");
            let e = app.create_tab(w, &failed, TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.failed = failed;
                r.error_tab = e;
            });
            wait_for(app, smoke, 413, 15_000, move |app, _| {
                tab(app, w, e).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).is_some_and(|u| u.contains("/renderer/Error/"))
            });
        }
        413 => {
            let (e, failed) = RUN.with(|r| (r.borrow().error_tab, r.borrow().failed.clone()));
            let live = tab(app, w, e).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default();
            shot(app, w, "40-load-error");
            smoke.check("a failed load shows the error page", live.contains("/renderer/Error/"), &live);
            smoke.check("with Electron's code and name", query(&live, "code") == "-102" && query(&live, "desc") == "ERR_CONNECTION_REFUSED", &live);
            let shown = tab(app, w, e).map(|t| t.url.clone()).unwrap_or_default();
            smoke.check("the tab keeps the failed address", shown == failed, &shown);
            // ── A second launch ──────────────────────────────────────────────
            let base = RUN.with(|r| r.borrow().base.clone());
            let url = format!("{base}/relaunch.html");
            let child = std::env::current_exe().ok().and_then(|exe| {
                std::process::Command::new(exe)
                    .arg(format!("--data-dir={}", app.state.data_dir.display()))
                    .arg(&url)
                    .stdout(std::process::Stdio::null())
                    .spawn()
                    .map_err(|e| println!("  second launch failed to start: {e}"))
                    .ok()
            });
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.relaunch_url = url;
                r.child = child;
            });
            schedule(app, 414, 2000);
        }
        414 => {
            let status = RUN.with(|r| r.borrow_mut().child.as_mut().map(|c| c.try_wait()));
            let waits = RUN.with(|r| {
                r.borrow_mut().waits += 1;
                r.borrow().waits
            });
            if matches!(status, Some(Ok(None))) && waits < 15 {
                schedule(app, 414, 1000);
                return None;
            }
            let code = match status {
                Some(Ok(Some(s))) => s.code(),
                _ => {
                    // Still running: stop it (by its own handle, never by name).
                    RUN.with(|r| r.borrow_mut().child.as_mut().map(|c| c.kill()));
                    None
                }
            };
            smoke.check("a second launch exits cleanly", code == Some(0), format!("{code:?}"));
            let url = RUN.with(|r| r.borrow().relaunch_url.clone());
            let win = app.windows.get(&w)?;
            let opened = win.tabs.iter().find(|(_, t)| t.url == url).map(|(i, _)| *i);
            smoke.check("and hands its URL to this one, in a new tab", opened.is_some(), format!("{:?}", win.tabs.values().map(|t| t.url.clone()).collect::<Vec<_>>()));
            smoke.check("in front", opened.is_some() && win.active == opened, format!("{:?}", win.active));
            schedule(app, super::visual::FIRST, 100);
        }
        _ => return Some(1),
    }
    None
}
