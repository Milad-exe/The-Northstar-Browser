//! Smoke steps for what the helper extension and the click's routed calls
//! make live (features/extensions/helper.rs, flows.rs): a toolbar click
//! whose listener calls `chrome.sidePanel.open` or `chrome.action.openPopup`
//! (which need a user gesture the shell's click has not) opens Northstar's
//! side panel or the popup and resolves the call; an extension switched off
//! at startup does not run, and switching it on or off applies at once —
//! its content script on the next page load, its toolbar button; clearing
//! the cache for the last hour goes through the helper's
//! `browsingData.removeCache({since})`, not the whole-cache fallback, and
//! takes a fresh entry with it. (An entry older than the range cannot be
//! made here — the HTTP cache has no way to back-date one — so that half
//! is the `since` the helper was given.)

use std::{
    cell::RefCell,
    sync::atomic::{AtomicUsize, Ordering},
};

use serde_json::{json, Value};

use super::{call, probe_tab, probe_value, schedule, wait_for, Smoke};
use crate::app::{App, TabOpts, Target};
use crate::features::{extensions, layout};

pub const FIRST: usize = 970;
pub const LAST: usize = 989;

#[derive(Default)]
struct Run {
    gestures: String,
    off: String,
    /// The page the clicks and switches are made on.
    page: u32,
    cache_base: String,
    whole_before: u32,
    cleared_before: usize,
    cleared_at: i64,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

static SERVED: AtomicUsize = AtomicUsize::new(0);

/// The two extensions: one whose click listener opens its side panel (the
/// first time) or its popup (the second; the tab has no `url` for it
/// without the `tabs` permission), saying in its title
/// how that went; one with a content script, off in the registry.
pub fn seed(data_dir: &std::path::Path) -> (std::path::PathBuf, std::path::PathBuf) {
    let g = data_dir.join("smoke-gestures-ext");
    let _ = std::fs::create_dir_all(&g);
    let _ = std::fs::write(
        g.join("manifest.json"),
        r#"{"manifest_version": 3, "name": "Smoke Gestures", "version": "1.0", "permissions": ["sidePanel"], "background": {"service_worker": "bg.js"}, "action": {"default_title": "Gestures"}, "side_panel": {"default_path": "panel.html"}}"#,
    );
    let _ = std::fs::write(
        g.join("bg.js"),
        concat!(
            "chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });",
            "chrome.action.onClicked.addListener((tab) => {",
            " const say = (t) => chrome.action.setTitle({ title: t });",
            " globalThis.clicks = (globalThis.clicks || 0) + 1;",
            " if (globalThis.clicks === 1) chrome.sidePanel.open({ tabId: tab.id }).then(() => say('panel ok'), (e) => say('panel err ' + e.message));",
            " else chrome.action.setPopup({ popup: 'pop.html' }).then(() => chrome.action.openPopup()).then(() => say('popup ok'), (e) => say('popup err ' + e.message));",
            "});"
        ),
    );
    let _ = std::fs::write(g.join("panel.html"), "<!doctype html><title>Gestures panel</title><body>Opened by the click's listener</body>");
    let _ = std::fs::write(g.join("pop.html"), "<!doctype html><title>Gestures popup</title><body style='width:200px;height:80px'>Popup</body>");
    let off = data_dir.join("smoke-off-ext");
    let _ = std::fs::create_dir_all(&off);
    let _ = std::fs::write(
        off.join("manifest.json"),
        r#"{"manifest_version": 3, "name": "Smoke Off", "version": "1.0", "action": {"default_title": "Off"}, "content_scripts": [{"matches": ["<all_urls>"], "js": ["cs.js"], "run_at": "document_end"}]}"#,
    );
    let _ = std::fs::write(off.join("cs.js"), "document.documentElement.dataset.nsoff = '1';");
    (g, off)
}

/// A page and a resource the HTTP cache keeps for an hour, whose body is
/// how many times it has been served.
fn cache_server() -> String {
    use std::io::{Read, Write};
    let l = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", l.local_addr().unwrap());
    std::thread::spawn(move || {
        // A connection each: the engine may open one ahead of need and send
        // nothing on it, which must not hold up the requests behind it.
        for mut s in l.incoming().flatten() {
            std::thread::spawn(move || {
                let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(10)));
                let mut b = [0u8; 2048];
                let n = s.read(&mut b).unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&b[..n]);
                let (body, extra) = if req.starts_with("GET /res") {
                    (SERVED.fetch_add(1, Ordering::SeqCst).saturating_add(1).to_string(), "Cache-Control: max-age=3600\r\n")
                } else {
                    ("<!doctype html><title>Cache page</title><p>cache</p>".to_string(), "Cache-Control: no-store\r\n")
                };
                let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            });
        }
    });
    base
}

fn page_view(app: &App, w: u32) -> Option<&crate::view::WebView> {
    let p = RUN.with(|r| r.borrow().page);
    app.windows.get(&w)?.tabs.get(&p)?.view.as_ref()
}

fn title(app: &App, w: u32) -> String {
    let id = RUN.with(|r| r.borrow().gestures.clone());
    extensions::live::state_for(app, w, &id).and_then(|s| s["title"].as_str().map(str::to_string)).unwrap_or_default()
}

fn click(app: &mut App, target: &Target, w: u32) -> Value {
    let id = RUN.with(|r| r.borrow().gestures.clone());
    call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.activate"), json!({"extensionId": id, "anchorRect": {"x": 900, "y": 8, "width": 28, "height": 28}})])
}

fn in_toolbar(app: &mut App, target: &Target, w: u32, id: &str) -> bool {
    let s = call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.getState")]);
    s["actions"].as_array().is_some_and(|a| a.iter().any(|x| x["id"] == json!(id)))
}

/// Load `url` in the test tab; ready once it has the title `title`.
fn load(app: &mut App, w: u32, url: &str) {
    if let Some(v) = page_view(app, w) {
        let _ = v.load_url(url);
    }
    if let Some(t) = app.windows.get_mut(&w).and_then(|x| x.tabs.get_mut(&RUN.with(|r| r.borrow().page))) {
        t.title.clear();
    }
}

fn ready(app: &App, w: u32, title: &str) -> bool {
    super::page_ready(app, w, RUN.with(|r| r.borrow().page), title)
}

fn fetch(app: &App, w: u32, name: &str) {
    if let Some(v) = page_view(app, w) {
        let _ = v.evaluate_script(&format!("fetch('/res').then((r) => r.text()).then((t) => window.__nsBridge.ipcRenderer.send('__ns:smoke', {}, t), (e) => window.__nsBridge.ipcRenderer.send('__ns:smoke', {0}, 'error ' + e))", json!(name)));
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::settings::FIRST;
    match n {
        970 => {
            let dir = |n: &str| extensions::unpacked_id_pub(&app.state.data_dir.join(n).to_string_lossy());
            let (g, off) = (dir("smoke-gestures-ext"), dir("smoke-off-ext"));
            // The toolbar has been asked for: the live views run.
            call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.getState")]);
            let url = super::serve_page("<!doctype html><title>Gesture target</title><p>page</p>");
            let p = app.create_tab(w, &url, TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.gestures = g;
                r.off = off;
                r.page = p;
            });
            wait_for(app, smoke, 971, 15_000, move |app, _| ready(app, w, "Gesture target") && title(app, w) == "Gestures");
        }
        971 => {
            layout::side_panel::close(app, w);
            let opened = click(app, target, w);
            smoke.check("a click on the action (no popup) opens none itself", opened == json!(false), &opened);
            wait_for(app, smoke, 972, 10_000, move |app, _| title(app, w).starts_with("panel "));
        }
        972 => {
            let id = RUN.with(|r| r.borrow().gestures.clone());
            let side = app.windows.get(&w).and_then(|x| x.overlays.get(layout::side_panel::PAGE)).and_then(|o| o.view.url().ok()).unwrap_or_default();
            smoke.check(
                "a click listener's chrome.sidePanel.open opens the side panel",
                layout::side_panel::is_open(app, w) && side == format!("chrome-extension://{id}/panel.html"),
                &side,
            );
            let t = title(app, w);
            smoke.check("and its call succeeds (no gesture needed)", t == "panel ok", &t);
            super::shot(app, w, "97-click-side-panel");
            layout::side_panel::close(app, w);
            schedule(app, 973, 300);
        }
        973 => {
            click(app, target, w);
            wait_for(app, smoke, 974, 10_000, move |app, _| title(app, w).starts_with("popup "));
        }
        974 => {
            let id = RUN.with(|r| r.borrow().gestures.clone());
            let popup = app.windows.get(&w).and_then(|x| x.overlays.get(extensions::POPUP)).and_then(|o| o.view.url().ok()).unwrap_or_default();
            smoke.check("a click listener's chrome.action.openPopup opens the popup", popup == format!("chrome-extension://{id}/pop.html"), &popup);
            let t = title(app, w);
            smoke.check("and its call succeeds", t == "popup ok", &t);
            call(app, target, w, "extensions-close-action-popup", vec![]);
            let url = super::serve_page("<!doctype html><title>Switch target</title><p>page</p>");
            load(app, w, &url);
            wait_for(app, smoke, 975, 10_000, move |app, _| ready(app, w, "Switch target"));
        }
        975 => {
            let p = RUN.with(|r| r.borrow().page);
            probe_tab(app, w, p, "off-start", "document.documentElement.dataset.nsoff || ''");
            wait_for(app, smoke, 976, 5_000, |_, s| probe_value(s, "off-start").is_some());
        }
        976 => {
            let off = RUN.with(|r| r.borrow().off.clone());
            let v = probe_value(smoke, "off-start").cloned().unwrap_or_default();
            smoke.check("an extension switched off at startup does not run", v == json!(""), &v);
            smoke.check("and has no toolbar button", !in_toolbar(app, target, w, &off), "listed");
            let r = call(app, target, w, "extensions-set-enabled", vec![json!(off), json!(true)]);
            smoke.check("switching it on is accepted", r == json!(true), &r);
            wait_for(app, smoke, 977, 10_000, move |app, _| !app.ext.extensions.helper.switching.contains(&off));
        }
        977 => {
            if let Some(v) = page_view(app, w) {
                let _ = v.reload();
            }
            if let Some(t) = app.windows.get_mut(&w).and_then(|x| x.tabs.get_mut(&RUN.with(|r| r.borrow().page))) {
                t.title.clear();
            }
            wait_for(app, smoke, 978, 10_000, move |app, _| ready(app, w, "Switch target"));
        }
        978 => {
            let p = RUN.with(|r| r.borrow().page);
            probe_tab(app, w, p, "off-on", "document.documentElement.dataset.nsoff || ''");
            wait_for(app, smoke, 979, 5_000, |_, s| probe_value(s, "off-on").is_some());
        }
        979 => {
            let off = RUN.with(|r| r.borrow().off.clone());
            let v = probe_value(smoke, "off-on").cloned().unwrap_or_default();
            smoke.check("switched on, its content script runs on the next page load (no restart)", v == json!("1"), &v);
            smoke.check("and its toolbar button is back", in_toolbar(app, target, w, &off), "missing");
            call(app, target, w, "extensions-set-enabled", vec![json!(off), json!(false)]);
            smoke.check("switched off, its toolbar button goes at once", !in_toolbar(app, target, w, &off), "still listed");
            wait_for(app, smoke, 980, 10_000, move |app, _| !app.ext.extensions.helper.switching.contains(&off));
        }
        980 => {
            if let Some(v) = page_view(app, w) {
                let _ = v.reload();
            }
            if let Some(t) = app.windows.get_mut(&w).and_then(|x| x.tabs.get_mut(&RUN.with(|r| r.borrow().page))) {
                t.title.clear();
            }
            wait_for(app, smoke, 981, 10_000, move |app, _| ready(app, w, "Switch target"));
        }
        981 => {
            let p = RUN.with(|r| r.borrow().page);
            probe_tab(app, w, p, "off-off", "document.documentElement.dataset.nsoff || ''");
            wait_for(app, smoke, 982, 5_000, |_, s| probe_value(s, "off-off").is_some());
        }
        982 => {
            let v = probe_value(smoke, "off-off").cloned().unwrap_or_default();
            smoke.check("switched off again, its content script stops on the next page load", v == json!(""), &v);
            let base = cache_server();
            RUN.with(|r| r.borrow_mut().cache_base = base.clone());
            load(app, w, &format!("{base}/page"));
            wait_for(app, smoke, 983, 10_000, move |app, _| ready(app, w, "Cache page"));
        }
        983 => {
            fetch(app, w, "cache-1");
            wait_for(app, smoke, 984, 5_000, |_, s| probe_value(s, "cache-1").is_some());
        }
        984 => {
            fetch(app, w, "cache-2");
            wait_for(app, smoke, 985, 5_000, |_, s| probe_value(s, "cache-2").is_some());
        }
        985 => {
            let (a, b) = (probe_value(smoke, "cache-1").cloned().unwrap_or_default(), probe_value(smoke, "cache-2").cloned().unwrap_or_default());
            smoke.check("a cacheable resource comes from the cache the second time", a == b && a.as_str().is_some_and(|s| s.parse::<u32>().is_ok()), format!("{a} {b}"));
            let h = &app.ext.extensions.helper;
            let (whole, cleared) = (h.whole_cache, h.cleared.len());
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.whole_before = whole;
                r.cleared_before = cleared;
                r.cleared_at = now_ms();
            });
            let r = call(app, target, w, "clear-browsing-data", vec![json!({"range": "hour", "types": {"cache": true}})]);
            smoke.check("clearing the cache for the last hour is accepted", r["ok"] == true, &r);
            wait_for(app, smoke, 986, 10_000, move |app, _| app.ext.extensions.helper.cleared.len() > cleared);
        }
        986 => {
            let (whole, cleared, at) = RUN.with(|r| (r.borrow().whole_before, r.borrow().cleared_before, r.borrow().cleared_at));
            let h = &app.ext.extensions.helper;
            let done: Vec<i64> = h.cleared[cleared.min(h.cleared.len())..].iter().map(|c| c.1).collect();
            smoke.check(
                "the helper clears the cache from an hour ago (browsingData.removeCache)",
                !done.is_empty() && done.iter().all(|s| (at - 3_600_000 - s).abs() < 60_000),
                format!("{done:?} (asked at {at})"),
            );
            smoke.check("and the whole-cache fallback is not used", h.whole_cache == whole, format!("{} whole-cache clears", h.whole_cache - whole));
            fetch(app, w, "cache-3");
            wait_for(app, smoke, 987, 5_000, |_, s| probe_value(s, "cache-3").is_some());
        }
        987 => {
            let (a, c) = (probe_value(smoke, "cache-1").cloned().unwrap_or_default(), probe_value(smoke, "cache-3").cloned().unwrap_or_default());
            smoke.check("an entry made in the last hour is gone from the cache", c != a && c.as_str().is_some_and(|s| s.parse::<u32>().is_ok()), format!("{a} then {c}"));
            schedule(app, next, 200);
        }
        _ => return Some(1),
    }
    None
}
