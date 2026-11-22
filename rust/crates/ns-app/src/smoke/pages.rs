//! Smoke steps for page behaviour: an expanded glance keeps its page.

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
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

fn tab_url(app: &App, w: u32, i: u32) -> String {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()).unwrap_or_default()
}

fn glance_view(app: &App, w: u32) -> Option<&crate::view::WebView> {
    app.windows.get(&w)?.overlays.get(crate::overlays::GLANCE).map(|o| &o.view)
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    match n {
        // ── Glance expand adopts the preview ─────────────────────────────────
        560 => {
            static ROUTES: &[(&str, &str)] = &[("/tall.html", TALL)];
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
            return finish(smoke);
        }
        _ => return Some(1),
    }
    None
}
