//! Smoke steps for page behaviour: an expanded glance keeps its page; a page
//! popup takes its browser keys and its visits reach history.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{call, finish, probe_tab, probe_value, schedule, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    handlers,
    ipc::{Call, Kind, ViewKey},
};

pub const FIRST: usize = 560;
pub const LAST: usize = 599;

/// A page tall enough to scroll.
const TALL: &str = "<!doctype html><title>Smoke tall page</title><body style=\"height:6000px;margin:0\"><p>Top of a tall page.</p></body>";
/// Opens a popup and shows what it last said.
const OPENER: &str = "<!doctype html><title>Popup opener</title><script>window.addEventListener('message', (e) => { document.title = 'Got ' + e.data; }); window.openPopup = () => !!window.open('/stay.html', 'signin', 'width=420,height=360');</script>";
/// Counts its own loads (a reload is the second) and tells its opener.
const STAY: &str = "<!doctype html><title>Popup visit title</title><p>Stays open.</p><script>const n = +(sessionStorage.n || 0) + 1; sessionStorage.n = n; window.opener && window.opener.postMessage('load ' + n, '*');</script>";

/// Serve `routes` (path → HTML) on a local port; returns `http://127.0.0.1:port`.
/// The same server answers as `http://localhost:port`, another site.
fn serve(routes: &'static [(&'static str, &'static str)]) -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut req = [0u8; 2048];
                let n = stream.read(&mut req).unwrap_or(0);
                let line = String::from_utf8_lossy(&req[..n]);
                let path = line.split_whitespace().nth(1).unwrap_or("/").split('?').next().unwrap_or("/").to_string();
                let body = routes.iter().find(|(p, _)| *p == path).map(|(_, b)| *b);
                let status = if body.is_some() { "200 OK" } else { "404 Not Found" };
                let body = body.unwrap_or("");
                let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(body.as_bytes());
            });
        }
    });
    base
}

#[derive(Default)]
struct Run {
    base: String,
    tab: u32,
    opener: u32,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

fn tab_url(app: &App, w: u32, i: u32) -> String {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()).unwrap_or_default()
}

fn tab_title(app: &App, w: u32, i: u32) -> String {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.title.clone()).unwrap_or_default()
}

/// A key typed into the popup tab `i` opened.
fn popup_key(app: &App, w: u32, i: u32, ctrl: bool, shift: bool, key: u8) -> bool {
    let Some(id) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()).map(|v| v.id()) else { return false };
    ns_engine::page_popup_key(id, ns_engine::Key { ctrl, shift, alt: false, vk: key as u32 })
}

fn glance_view(app: &App, w: u32) -> Option<&crate::view::WebView> {
    app.windows.get(&w)?.overlays.get(crate::overlays::GLANCE).map(|o| &o.view)
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    match n {
        // ── Glance expand adopts the preview ─────────────────────────────────
        560 => {
            static ROUTES: &[(&str, &str)] = &[("/tall.html", TALL), ("/opener.html", OPENER), ("/stay.html", STAY)];
            let base = serve(ROUTES);
            let t = app.create_tab(w, &format!("{base}/tall.html?from"), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.base = base;
                r.tab = t;
            });
            schedule(app, 561, 1500);
        }
        561 => {
            let base = RUN.with(|r| r.borrow().base.clone());
            call(app, target, w, "glance:open", vec![json!(format!("{base}/tall.html?glance"))]);
            schedule(app, 562, 2000);
        }
        562 => {
            smoke.check("a glance opens over the page", crate::features::reading::is_glancing(app, w), "not open");
            // State only the glance's own document has: a global and a scroll.
            if let Some(v) = glance_view(app, w) {
                let _ = v.evaluate_script("window.__adopted = 'kept'; window.scrollTo(0, 1200);");
            }
            schedule(app, 563, 500);
        }
        563 => {
            let from_bar = Call { from: ViewKey::Overlay(w, "glance-bar".into()), kind: Kind::Send, channel: "glance:bar-promote".into(), args: vec![], trusted: true };
            let _ = handlers::route(app, target, &from_bar);
            let t = RUN.with(|r| r.borrow().tab);
            probe_tab(app, w, t, "adopted", "[window.__adopted, Math.round(window.scrollY), location.search]");
            schedule(app, 564, 800);
        }
        564 => {
            let (base, t) = RUN.with(|r| (r.borrow().base.clone(), r.borrow().tab));
            let got = probe_value(smoke, "adopted").cloned().unwrap_or(Value::Null);
            smoke.check(
                "an expanded glance keeps its document and scroll (adopted, not reloaded)",
                got == json!(["kept", 1200, "?glance"]) && !crate::features::reading::is_glancing(app, w),
                &got,
            );
            let url = tab_url(app, w, t);
            let back = crate::features::nav::state(app, w, t).map(|(b, _)| b).unwrap_or(false);
            smoke.check("the tab shows the adopted page and can go back", url == format!("{base}/tall.html?glance") && back, format!("{url} back={back}"));
            crate::features::nav::go(app, w, t, -1);
            schedule(app, 565, 1500);
        }
        565 => {
            let (base, t) = RUN.with(|r| (r.borrow().base.clone(), r.borrow().tab));
            let live = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default();
            smoke.check("Back from an adopted glance returns to where it started", live == format!("{base}/tall.html?from"), &live);
            let o = app.create_tab(w, &format!("{base}/opener.html"), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().opener = o);
            schedule(app, 566, 2000);
        }
        // ── Page popups: keys and history ────────────────────────────────────
        566 => {
            let o = RUN.with(|r| r.borrow().opener);
            let v = app.windows.get(&w).and_then(|x| x.tabs.get(&o)).and_then(|t| t.view.as_ref())?;
            v.eval_with_gesture("openPopup()");
            schedule(app, 567, 2000);
        }
        567 => {
            let (base, o) = RUN.with(|r| (r.borrow().base.clone(), r.borrow().opener));
            let title = tab_title(app, w, o);
            smoke.check("a page popup opens and loads", title == "Got load 1", &title);
            let space = app.windows.get(&w).and_then(|x| x.tabs.get(&o)).map(|t| t.workspace.clone()).unwrap_or_default();
            let url = format!("{base}/stay.html");
            let seen = app.state.store.history_for(&space).search("stay", 20).into_iter().find(|e| e.url == url);
            smoke.check(
                "a page popup's visit is in history, with its title",
                seen.as_ref().is_some_and(|e| e.title == "Popup visit title"),
                seen.map(|e| format!("{} {:?}", e.url, e.title)).unwrap_or_else(|| "not recorded".into()),
            );
            let reloaded = popup_key(app, w, o, true, false, b'R');
            smoke.check("Ctrl+R in a page popup is the popup's", reloaded, "not taken");
            schedule(app, 568, 1500);
        }
        568 => {
            let o = RUN.with(|r| r.borrow().opener);
            let title = tab_title(app, w, o);
            smoke.check("Ctrl+R reloads the popup", title == "Got load 2", &title);
            let plain = popup_key(app, w, o, true, false, b'T');
            smoke.check("tab keys stay the popup page's", !plain, "taken");
            popup_key(app, w, o, true, false, b'W');
            schedule(app, 569, 1500);
        }
        569 => {
            let o = RUN.with(|r| r.borrow().opener);
            let id = app.windows.get(&w).and_then(|x| x.tabs.get(&o)).and_then(|t| t.view.as_ref()).map(|v| v.id());
            let open = ns_engine::page_popups().into_iter().filter(|(p, _)| Some(*p) == id).count();
            smoke.check("Ctrl+W closes the popup", open == 0, format!("{open} open"));
            return finish(smoke);
        }
        _ => return Some(1),
    }
    None
}
