//! Smoke steps for web notifications (features/notify.rs): a page's
//! notification reaches the shell with its content and becomes a toast
//! (the smoke run's sink, never a real one), a click on it brings up its tab
//! and fires `click`, `close()` and the toast's dismissal fire `close`, a
//! newer one with the same tag replaces it, a blocked site gets `error`
//! (also when it sends the shell a notification itself), frames use the top
//! page's (or none), a private tab follows its own decisions, a service
//! worker's goes the same way, and the engine shows no window of its own.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{probe_tab, probe_until, probe_value, schedule, wait_for, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    features::{self, notify::Toast},
    handlers,
    ipc::{Call, Kind, ViewKey},
};

pub const FIRST: usize = 800;
pub const LAST: usize = 829;

/// `mk(title, options)` shows one and logs what happens to it as "title:event".
const PAGE: &str = "<!doctype html><title>Smoke notify page</title><p>notify</p><script>window.__log = []; window.mk = (t, o) => { const n = new Notification(t, o); for (const e of ['show', 'click', 'close', 'error']) n.addEventListener(e, () => __log.push(t + ':' + e)); return n; };</script>";
/// A cross-origin frame reports what it sees of notifications (and whether
/// its `Notification` is the shell's).
const FRAME: &str = "<!doctype html><title>frame</title><script>parent.postMessage([Notification.permission, typeof window.__nsNotify, !/native code/.test(String(Notification))], '*');</script>";
const SW: &str = "self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));";
const ICON: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/// Serves the page at /, a frame at /frame.html, a service worker at /sw.js
/// and an icon at /icon.png.
fn serve() -> String {
    use base64::Engine;
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().unwrap());
    let icon = base64::engine::general_purpose::STANDARD.decode(ICON).unwrap_or_default();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let icon = icon.clone();
            std::thread::spawn(move || {
                let mut req = [0u8; 2048];
                let n = stream.read(&mut req).unwrap_or(0);
                let line = String::from_utf8_lossy(&req[..n]);
                let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
                let (ctype, body): (&str, Vec<u8>) = match path.as_str() {
                    "/icon.png" => ("image/png", icon),
                    "/sw.js" => ("text/javascript", SW.as_bytes().to_vec()),
                    "/frame.html" => ("text/html; charset=utf-8", FRAME.as_bytes().to_vec()),
                    _ => ("text/html; charset=utf-8", PAGE.as_bytes().to_vec()),
                };
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(&body);
            });
        }
    });
    base
}

#[derive(Default)]
struct Run {
    base: String,
    tab: u32,
    other: u32,
    private: u32,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

fn tab() -> u32 {
    RUN.with(|r| r.borrow().tab)
}

fn eval(app: &App, w: u32, t: u32, js: &str) {
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
        v.eval_with_gesture(js);
    }
}

/// The toast titled `title` in the sink: (key, toast, on screen).
fn toast(app: &App, title: &str) -> Option<(u64, Toast, bool)> {
    features::notify::sink(app).iter().rev().find(|t| t.1.title == title).cloned()
}

fn on_screen(app: &App, title: &str) -> bool {
    toast(app, title).is_some_and(|t| t.2)
}

fn log_has(entry: &'static str) -> impl Fn(&Value) -> bool {
    move |v: &Value| v.as_array().is_some_and(|a| a.iter().any(|x| x == entry))
}

fn probe_log(app: &App, smoke: &mut Smoke, next: usize, t: u32, entry: &'static str) {
    probe_until(app, smoke, next, 4000, "notify-log", move |app| probe_tab(app, w_of(app), t, "notify-log", "window.__log"), log_has(entry));
}

fn w_of(app: &App) -> u32 {
    app.windows.keys().next().copied().unwrap_or(0)
}

fn log(smoke: &Smoke) -> Value {
    probe_value(smoke, "notify-log").cloned().unwrap_or(Value::Null)
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::see_through::FIRST;
    match n {
        800 => {
            let base = serve();
            app.state.store.site_permissions.set(&base, "notifications", "allow");
            let t = app.create_tab(w, &format!("{base}/"), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.base = base;
                r.tab = t;
            });
            wait_for(app, smoke, 801, 8000, move |app, _| super::page_ready(app, w, t, "Smoke notify page"));
        }
        801 => {
            super::brand::remember_windows();
            eval(app, w, tab(), "window.__one = mk('One', { body: 'first', icon: '/icon.png', tag: 'a', data: { x: 1 } })");
            wait_for(app, smoke, 802, 6000, |app, _| on_screen(app, "One"));
        }
        802 => {
            let got = toast(app, "One");
            let ok = got.as_ref().is_some_and(|(_, t, _)| {
                t.body == "first" && t.site == "127.0.0.1" && t.tag.starts_with('t') && t.image.as_ref().is_some_and(|p| p.is_file() && p.extension().is_some_and(|e| e == "png"))
            });
            smoke.check("a page's notification reaches the shell with its title, body, site and icon", ok, format!("{got:?}"));
            let t = tab();
            probe_until(app, smoke, 803, 4000, "notify-one", move |app| probe_tab(app, w, t, "notify-one", "[__log, __one.title, __one.body, __one.tag, __one.data.x, __one instanceof EventTarget, Notification.permission, typeof Notification.requestPermission]"), |v| v[0].as_array().is_some_and(|a| !a.is_empty()));
        }
        803 => {
            let got = probe_value(smoke, "notify-one").cloned().unwrap_or(Value::Null);
            smoke.check("the page sees its notification shown, as the real one", got == json!([["One:show"], "One", "first", "a", 1, true, "granted", "function"]), &got);
            // Another tab in front, so the click has a tab to bring up.
            let base = RUN.with(|r| r.borrow().base.clone());
            let o = app.create_tab(w, &format!("{base}/?other"), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().other = o);
            schedule(app, 804, 800);
        }
        804 => {
            if let Some((key, _, _)) = toast(app, "One") {
                features::notify::simulate(app, key, "activated");
            }
            probe_log(app, smoke, 805, tab(), "One:click");
        }
        805 => {
            let l = log(smoke);
            smoke.check("clicking the toast fires click in the page", log_has("One:click")(&l), &l);
            let active = app.windows.get(&w).and_then(|x| x.active);
            smoke.check("clicking the toast brings up the tab that made it", active == Some(tab()), format!("active {active:?}, tab {}", tab()));
            smoke.check("a clicked toast is gone", !on_screen(app, "One"), "");
            eval(app, w, tab(), "mk('Two', { tag: 'b' })");
            wait_for(app, smoke, 806, 6000, |app, _| on_screen(app, "Two"));
        }
        806 => {
            eval(app, w, tab(), "mk('Three', { tag: 'b' })");
            wait_for(app, smoke, 807, 6000, |app, _| on_screen(app, "Three"));
        }
        807 => {
            let (two, three) = (toast(app, "Two"), toast(app, "Three"));
            let same = matches!((&two, &three), (Some(a), Some(b)) if a.1.tag == b.1.tag);
            smoke.check("a newer notification with the same tag replaces the older", same && !on_screen(app, "Two") && on_screen(app, "Three"), format!("{two:?} {three:?}"));
            eval(app, w, tab(), "window.__four = mk('Four'); setTimeout(() => __four.close(), 300)");
            probe_log(app, smoke, 808, tab(), "Four:close");
        }
        808 => {
            let l = log(smoke);
            let two_quiet = !log_has("Two:close")(&l);
            smoke.check("close() takes the toast away and fires close", log_has("Four:close")(&l) && toast(app, "Four").is_some_and(|t| !t.2), &l);
            smoke.check("a replaced notification gets no event", two_quiet, &l);
            if let Some((key, _, _)) = toast(app, "Three") {
                features::notify::simulate(app, key, "dismissed");
            }
            probe_log(app, smoke, 809, tab(), "Three:close");
        }
        809 => {
            let l = log(smoke);
            smoke.check("dismissing the toast fires close", log_has("Three:close")(&l) && !on_screen(app, "Three"), &l);
            let fresh = super::brand::new_windows(app);
            smoke.check("notifications show no window of the engine's own", fresh.is_empty(), format!("{fresh:?}"));
            let base = RUN.with(|r| r.borrow().base.clone());
            app.state.store.site_permissions.set(&base, "notifications", "block");
            schedule(app, 810, 500);
        }
        810 => {
            let t = tab();
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
                let _ = v.reload();
            }
            wait_for(app, smoke, 811, 8000, move |app, _| super::page_ready(app, w, t, "Smoke notify page"));
        }
        811 => {
            // The page tries, and also hands the shell one directly.
            eval(app, w, tab(), "mk('Blocked'); window.__nsBridge.ipcRenderer.send('__ns:notify', { id: 'forged', title: 'Forged', body: '' })");
            probe_log(app, smoke, 812, tab(), "Blocked:error");
        }
        812 => {
            let l = log(smoke);
            smoke.check("a blocked site's notification fires error", log_has("Blocked:error")(&l), &l);
            smoke.check("a blocked site shows nothing, even sending the shell one itself", toast(app, "Blocked").is_none() && toast(app, "Forged").is_none(), "");
            let base = RUN.with(|r| r.borrow().base.clone());
            app.state.store.site_permissions.set(&base, "notifications", "allow");
            // A same-site frame (about:blank) and a cross-origin one.
            let other = base.replace("127.0.0.1", "localhost");
            let js = format!(
                "window.__frames = null; addEventListener('message', (e) => {{ window.__frames = [document.body.appendChild(document.createElement('iframe')).contentWindow.Notification === Notification, e.data]; }}, {{ once: true }}); const f = document.createElement('iframe'); f.src = {}; document.body.appendChild(f);",
                serde_json::to_string(&format!("{other}/frame.html")).unwrap()
            );
            eval(app, w, tab(), &js);
            let t = tab();
            probe_until(app, smoke, 813, 6000, "notify-frames", move |app| probe_tab(app, w, t, "notify-frames", "window.__frames"), |v| v.is_array());
        }
        813 => {
            let got = probe_value(smoke, "notify-frames").cloned().unwrap_or(Value::Null);
            smoke.check("a same-site frame uses its page's notifications", got[0] == json!(true), &got);
            smoke.check("a cross-origin frame is denied notifications (not the engine's)", got[1] == json!(["denied", "undefined", true]), &got);
            // A service worker's notification goes the same way.
            eval(app, w, tab(), "window.__sw = null; navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then((r) => r.showNotification('Worker', { body: 'from sw', tag: 'w' }).then(() => r.getNotifications({ tag: 'w' }))).then((l) => { window.__sw = l.map((n) => n.title); }, (e) => { window.__sw = 'failed ' + e; });");
            let t = tab();
            probe_until(app, smoke, 814, 8000, "notify-sw", move |app| probe_tab(app, w, t, "notify-sw", "window.__sw"), |v| !v.is_null());
        }
        814 => {
            let got = probe_value(smoke, "notify-sw").cloned().unwrap_or(Value::Null);
            smoke.check("a service worker registration's notification is shown and listed", got == json!(["Worker"]) && on_screen(app, "Worker"), format!("{got} {:?}", toast(app, "Worker")));
            // A private tab: the stored Allow is not its decision.
            let base = RUN.with(|r| r.borrow().base.clone());
            let p = app.create_tab(w, &format!("{base}/?private"), TabOpts { active: true, private: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().private = p);
            wait_for(app, smoke, 815, 8000, move |app, _| super::page_ready(app, w, p, "Smoke notify page"));
        }
        815 => {
            let p = RUN.with(|r| r.borrow().private);
            eval(app, w, p, "mk('Private')");
            probe_log(app, smoke, 816, p, "Private:error");
        }
        816 => {
            let l = log(smoke);
            smoke.check("a private tab does not inherit the stored Allow", log_has("Private:error")(&l) && toast(app, "Private").is_none(), &l);
            let p = RUN.with(|r| r.borrow().private);
            eval(app, w, p, "Notification.requestPermission().then((s) => { __log.push('asked ' + s); if (s === 'granted') mk('Private two'); })");
            wait_for(app, smoke, 817, 3000, move |app, _| features::panels::pending_permission(app, w) != 0);
        }
        817 => {
            // The engine answers a private context's request itself (as it
            // does today); a doorhanger, should one come, is allowed once.
            let id = features::panels::pending_permission(app, w);
            if id != 0 {
                let c = Call { from: ViewKey::Overlay(w, "permission".into()), kind: Kind::Invoke, channel: "permission-decide".into(), args: vec![json!({"id": id, "allowed": true, "remember": false})], trusted: true };
                let _ = handlers::route(app, target, &c);
            }
            let p = RUN.with(|r| r.borrow().private);
            probe_until(app, smoke, 818, 6000, "notify-private", move |app| probe_tab(app, w, p, "notify-private", "window.__log"), |v| {
                v.as_array().is_some_and(|a| a.iter().any(|x| x == "asked denied" || x == "Private two:show"))
            });
        }
        818 => {
            let l = probe_value(smoke, "notify-private").cloned().unwrap_or(Value::Null);
            let denied = log_has("asked denied")(&l) && toast(app, "Private two").is_none();
            let shown = log_has("Private two:show")(&l) && on_screen(app, "Private two");
            smoke.check("a private tab shows a notification only when its own request is granted", denied || shown, format!("{l} {:?}", toast(app, "Private two")));
            let (t, o, p) = RUN.with(|r| (r.borrow().tab, r.borrow().other, r.borrow().private));
            if let Some(win) = app.windows.get_mut(&w) {
                win.remove_tab(p);
                win.remove_tab(o);
                win.remove_tab(t);
            }
            wait_for(app, smoke, 819, 4000, |app, _| !on_screen(app, "Worker"));
        }
        819 => {
            smoke.check("closing the tab takes its notifications away", !on_screen(app, "Worker") && !on_screen(app, "Private two"), "");
            schedule(app, next, 300);
        }
        _ => return Some(1),
    }
    None
}
