//! Smoke steps for extensions while they run: the toolbar shows the badge
//! and title the seed extension sets (for the page's tab, and its global
//! ones elsewhere), the side panel follows what it sets, and its DevTools
//! page runs in DevTools; an extension's sign-in flow returns its redirect;
//! the store's own buttons reach the browser, and only from the store; a
//! removal takes the extension out of the running engine.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{call, schedule, wait_for, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    features::layout,
    ipc::{Call, Kind, ViewKey},
};

pub const FIRST: usize = 600;
pub const LAST: usize = 639;

/// Tells the seed extension (through its content script) to change things.
const PAGE: &str = "<!doctype html><title>Smoke extension page</title><script>window.seed = (m) => document.dispatchEvent(new CustomEvent('ns-seed', { detail: m }));</script>";

#[derive(Default)]
struct Run {
    tab: u32,
    ext_tab: u32,
    store: u32,
    tries: u32,
    bounds: Option<crate::window::Bounds>,
    id: String,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

/// The seed's toolbar row as window `w`'s chrome would get it.
fn seed_action(app: &mut App, target: &Target, w: u32) -> Value {
    let state = call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.getState")]);
    let id = RUN.with(|r| r.borrow().id.clone());
    state["actions"].as_array().and_then(|a| a.iter().find(|x| x["id"] == json!(id)).cloned()).unwrap_or_default()
}

/// Ask the seed extension for `msg` from the test page.
fn seed(app: &App, w: u32, msg: &str) {
    let t = RUN.with(|r| r.borrow().tab);
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
        let _ = v.evaluate_script(&format!("window.seed({})", json!(msg)));
    }
}

/// What the toolbar would show, without asking it (the waits run often).
fn live(app: &App, w: u32) -> Value {
    let id = RUN.with(|r| r.borrow().id.clone());
    crate::features::extensions::live::state_for(app, w, &id).unwrap_or_default()
}

/// An IPC call from tab `i`'s page (untrusted, as a web page's is).
fn from_tab(app: &mut App, target: &Target, w: u32, i: u32, channel: &str, args: Vec<Value>) -> Result<Value, String> {
    let c = Call { from: ViewKey::Tab(w, i), kind: Kind::Invoke, channel: channel.into(), args, trusted: false };
    crate::handlers::route(app, target, &c)
}

fn store_url(app: &App, w: u32, i: u32) -> String {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default()
}

/// The open action popup: its bounds and page.
fn popup(app: &App, w: u32) -> Option<(crate::window::Bounds, String)> {
    let o = app.windows.get(&w)?.overlays.get(crate::features::extensions::POPUP)?;
    Some((o.bounds, o.view.url().unwrap_or_default()))
}

fn side_url(app: &App, w: u32) -> String {
    app.windows.get(&w).and_then(|x| x.overlays.get(layout::side_panel::PAGE)).and_then(|o| o.view.url().ok()).unwrap_or_default()
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    match n {
        600 => {
            static ROUTES: &[(&str, &str)] = &[("/ext.html", PAGE)];
            let base = super::pages::serve(ROUTES);
            let t = app.create_tab(w, &format!("{base}/ext.html"), TabOpts { active: true, ..Default::default() })?;
            let dir = app.state.data_dir.join("smoke-seed-ext");
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.tab = t;
                r.id = crate::features::extensions::unpacked_id_pub(&dir.to_string_lossy());
            });
            // The toolbar has been asked for: the live views run.
            seed_action(app, target, w);
            schedule(app, 601, 2500);
        }
        601 => {
            seed(app, w, "live");
            wait_for(app, smoke, 602, 15_000, move |app, _| live(app, w)["text"] == json!("T"));
        }
        602 => {
            let a = seed_action(app, target, w);
            smoke.check(
                "a badge and title an extension sets at run time show in the toolbar",
                a["title"] == json!("Seed live") && a["text"] == json!("T") && a["color"] == json!("rgba(0,170,119,1)"),
                format!("{a} (report: {})", crate::features::extensions::live::raw_state(app, w, &RUN.with(|r| r.borrow().id.clone()))),
            );
            super::shot(app, w, "60-extension-badge");
            app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            wait_for(app, smoke, 603, 10_000, move |app, _| live(app, w)["text"] == json!("7"));
        }
        603 => {
            let a = seed_action(app, target, w);
            smoke.check("a tab without its own badge shows the extension's global one", a["text"] == json!("7") && a["title"] == json!("Seed live"), &a);
            // Back on the page, which has the extension set a side panel path
            // and the click behaviour.
            let t = RUN.with(|r| r.borrow().tab);
            app.activate(w, t);
            seed(app, w, "panel");
            wait_for(app, smoke, 604, 10_000, move |app, _| live(app, w)["panel"]["path"] == json!("panel2.html"));
        }
        604 => {
            let id = RUN.with(|r| r.borrow().id.clone());
            let behaviour = call(app, target, w, "side-panel-behavior-get", vec![]);
            smoke.check("setPanelBehavior gives the toolbar click to the side panel", behaviour.as_array().is_some_and(|a| a.contains(&json!(id))), &behaviour);
            let r = call(app, target, w, "side-panel-open-for", vec![json!(id)]);
            smoke.check("the side panel opens", r["ok"] == true, &r);
            wait_for(app, smoke, 605, 8_000, move |app, _| side_url(app, w).ends_with("/panel2.html"));
        }
        605 => {
            let url = side_url(app, w);
            smoke.check("and shows the page the extension set with setOptions", url.ends_with("/panel2.html"), &url);
            layout::side_panel::close(app, w);
            // A popup the extension sets at run time, taller than a short window.
            if let Some(win) = app.windows.get(&w) {
                let b = win.window.screen_bounds();
                RUN.with(|r| r.borrow_mut().bounds = b);
                if let Some(b) = b {
                    win.window.set_screen_bounds(b.x, b.y, b.w, 420.0);
                }
            }
            seed(app, w, "tall");
            wait_for(app, smoke, 615, 10_000, move |app, _| live(app, w)["popup"].as_str().is_some_and(|p| p.ends_with("/tall.html")));
        }
        615 => {
            let id = RUN.with(|r| r.borrow().id.clone());
            let cw = app.windows.get(&w).map(|x| x.content_size().0).unwrap_or(0.0);
            let anchor = json!({"x": cw - 140.0, "y": 8, "width": 28, "height": 28});
            let opened = call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.activate"), json!({"extensionId": id, "anchorRect": anchor})]);
            smoke.check("the popup an extension sets at run time opens", opened == json!(true), &opened);
            wait_for(app, smoke, 616, 10_000, move |app, _| popup(app, w).is_some_and(|(b, _)| b.h >= 500.0));
        }
        616 => {
            let (cw, ch) = app.windows.get(&w).map(|x| x.content_size()).unwrap_or_default();
            let p = popup(app, w);
            super::shot(app, w, "61-extension-popup-tall");
            smoke.check(
                "a popup taller than the window keeps its size, inside the window's width",
                p.as_ref().is_some_and(|(b, url)| url.ends_with("/tall.html") && b.h >= 560.0 && b.y + b.h > ch && b.x >= 0.0 && b.x + b.w <= cw),
                format!("{p:?} in {cw}x{ch}"),
            );
            call(app, target, w, "extensions-close-action-popup", vec![]);
            if let (Some(win), Some(b)) = (app.windows.get(&w), RUN.with(|r| r.borrow().bounds)) {
                win.window.set_screen_bounds(b.x, b.y, b.w, b.h);
            }
            let id = RUN.with(|r| r.borrow().id.clone());
            let n = app.create_tab(w, "about:blank", TabOpts { active: false, ..Default::default() })?;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).and_then(|t| t.view.as_ref()) {
                let _ = v.load_url(&format!("chrome-extension://{id}/popup.html"));
            }
            RUN.with(|r| r.borrow_mut().ext_tab = n);
            schedule(app, 607, 2500);
        }
        607 => {
            let id = RUN.with(|r| r.borrow().id.clone());
            let port = auth_server(&id);
            let n = RUN.with(|r| r.borrow().ext_tab);
            let js = format!("(async () => {{ let r; try {{ r = await Promise.race([chrome.identity.launchWebAuthFlow({{ url: 'http://127.0.0.1:{port}/login', interactive: true }}), new Promise((ok) => setTimeout(() => ok('pending'), 25000))]); }} catch (e) {{ r = 'err ' + e.message; }} window.__nsBridge.ipcRenderer.send('__ns:smoke', 'auth', r); }})();");
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script(&js);
            }
            wait_for(app, smoke, 608, 27_000, |_, s| super::probe_value(s, "auth").is_some());
        }
        608 => {
            let id = RUN.with(|r| r.borrow().id.clone());
            let r = super::probe_value(smoke, "auth").cloned().unwrap_or_default();
            smoke.check("launchWebAuthFlow hands back the redirect address", r == json!(format!("https://{id}.chromiumapp.org/done?code=42")), &r);
            // The store's own buttons: only the store may ask.
            let t = RUN.with(|r| r.borrow().tab);
            let refused = from_tab(app, target, w, t, "webstore:status", vec![json!(id)]);
            smoke.check("a page that is not the store cannot use the store's channels", refused.is_err(), format!("{refused:?}"));
            let store = app.create_tab(w, "https://chromewebstore.google.com/category/extensions", TabOpts { active: false, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().store = store);
            wait_for(app, smoke, 609, 30_000, move |app, _| store_url(app, w, store).starts_with("https://chromewebstore.google.com/"));
        }
        609 => {
            let (id, store) = RUN.with(|r| (r.borrow().id.clone(), r.borrow().store));
            if !store_url(app, w, store).starts_with("https://chromewebstore.google.com/") {
                println!("  (the store did not load; its checks were skipped)");
                schedule(app, 610, 100);
                return None;
            }
            let mine = from_tab(app, target, w, store, "webstore:status", vec![json!(id)]);
            let other = from_tab(app, target, w, store, "webstore:status", vec![json!("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")]);
            smoke.check("the store sees which extensions are added", mine == Ok(json!("enabled")) && other == Ok(json!("installable")), format!("{mine:?} {other:?}"));
            let again = from_tab(app, target, w, store, "webstore:begin-install", vec![json!({"id": id, "manifest": "{}"})]);
            smoke.check("its Add button does not add one twice", again.as_ref().is_ok_and(|v| v["ok"] == false), format!("{again:?}"));
            super::probe_tab(app, w, store, "store-api", "[location.origin, String(chrome.webstorePrivate && chrome.webstorePrivate.beginInstallWithManifest3).includes('begin-install')]");
            schedule(app, 610, 1500);
        }
        610 => {
            let p = super::probe_value(smoke, "store-api").cloned().unwrap_or_default();
            if p[0] == json!("https://chromewebstore.google.com") {
                smoke.check("the store page gets the browser's install calls", p[1] == json!(true), &p);
            } else {
                println!("  (store page not reachable; its page script was not checked: {p})");
            }
            let t = RUN.with(|r| r.borrow().tab);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
                v.open_devtools();
            }
            wait_for(app, smoke, 614, 15_000, move |app, _| live(app, w)["title"].as_str().is_some_and(|t| t.starts_with("devtools:")));
        }
        614 => {
            let a = live(app, w);
            smoke.check("a DevTools extension's page runs in DevTools", a["title"].as_str().is_some_and(|t| t.starts_with("devtools:")), &a);
            let id = call(app, target, w, "ext:devtools.tabIdSync", vec![]);
            smoke.check("the old DevTools tab-id question gets a harmless answer", id == json!(-1), &id);
            let t = RUN.with(|r| r.borrow().tab);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
                v.close_devtools();
            }
            // Removing an extension the engine is running takes it out now.
            let id = RUN.with(|r| r.borrow().id.clone());
            let t = RUN.with(|r| r.borrow().tab);
            super::probe_tab(app, w, t, "ext-before", "document.documentElement.dataset.nsext || ''");
            let removed = call(app, target, w, "extensions-remove", vec![json!(id)]);
            smoke.check("an extension the engine runs can be removed", removed == json!(true), &removed);
            schedule(app, 611, 2000);
        }
        611 => {
            let t = RUN.with(|r| r.borrow().tab);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
                let _ = v.reload();
            }
            schedule(app, 612, 2500);
        }
        612 => {
            let t = RUN.with(|r| r.borrow().tab);
            super::probe_tab(app, w, t, "ext-after", "document.documentElement.dataset.nsext || ''");
            schedule(app, 613, 500);
        }
        613 => {
            // The engine takes a moment under load: look again (a reload each time).
            let tries = RUN.with(|r| {
                r.borrow_mut().tries += 1;
                r.borrow().tries
            });
            if super::probe_value(smoke, "ext-after") == Some(&json!("1")) && tries < 6 {
                schedule(app, 611, 1500);
                return None;
            }
            let before = super::probe_value(smoke, "ext-before").cloned().unwrap_or_default();
            let after = super::probe_value(smoke, "ext-after").cloned().unwrap_or_default();
            smoke.check("a removed extension stops at once (no restart)", before == json!("1") && after == json!(""), format!("{before} -> {after}"));
            schedule(app, super::engine::FIRST, 300);
            return None;
        }
        _ => return Some(1),
    }
    None
}

/// A sign-in page that finishes by itself (redirects to the extension's
/// chromiumapp.org address) 3 s after it loads.
fn auth_server(id: &str) -> u16 {
    use std::io::{Read, Write};
    let l = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = l.local_addr().map(|a| a.port()).unwrap_or(0);
    let page = format!("<!doctype html><title>Sign in</title><p>Sign in</p><script>setTimeout(() => location.href = 'https://{id}.chromiumapp.org/done?code=42', 3000);</script>");
    std::thread::spawn(move || {
        // A connection each: one the engine opens ahead of need and sends
        // nothing on must not hold up the requests behind it.
        for mut s in l.incoming().flatten() {
            let page = page.clone();
            std::thread::spawn(move || {
                let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(10)));
                let mut b = [0u8; 2048];
                if s.read(&mut b).unwrap_or(0) == 0 {
                    return;
                }
                let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}", page.len());
            });
        }
    });
    port
}
