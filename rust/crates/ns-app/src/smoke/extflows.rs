//! Smoke steps for what extensions ask of Chromium's own browser windows
//! (features/extensions/flows.rs): an interactive `launchWebAuthFlow` from
//! a service worker shows the provider's page in a tab and hands back the
//! redirect once the user allows it there, or a refusal when the tab is
//! closed; a toolbar click on an action without a popup reaches the
//! worker's `chrome.action.onClicked` listener with the active tab, also
//! when the worker was asleep.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{call, probe_value, schedule, wait_for, Smoke};
use crate::app::{App, TabOpts, Target};

pub const FIRST: usize = 920;
pub const LAST: usize = 949;

#[derive(Default)]
struct Run {
    id: String,
    /// The extension's own page (asks its worker to sign in).
    ext_tab: u32,
    /// A web page, active for the clicks.
    page: u32,
    provider: String,
    /// The extension's worker was found asleep before the second click.
    asleep: Option<bool>,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

/// The extension: an action with no popup whose click sets its title, and
/// a worker that signs in when its page asks.
pub fn seed(data_dir: &std::path::Path) -> std::path::PathBuf {
    let ext = data_dir.join("smoke-clicks-ext");
    let _ = std::fs::create_dir_all(&ext);
    let _ = std::fs::write(
        ext.join("manifest.json"),
        r#"{"manifest_version": 3, "name": "Smoke Clicks", "version": "1.0", "permissions": ["identity"], "background": {"service_worker": "bg.js"}, "action": {"default_title": "Clicks"}}"#,
    );
    let _ = std::fs::write(
        ext.join("bg.js"),
        concat!(
            "chrome.action.onClicked.addListener((tab) => chrome.action.setTitle({ title: 'clicked:' + tab.id + ':' + tab.url }));",
            "chrome.runtime.onMessage.addListener((m, _s, reply) => {",
            " if (!m || !m.auth) return;",
            " chrome.identity.launchWebAuthFlow({ url: m.auth, interactive: true }).then((r) => reply('ok ' + r), (e) => reply('err ' + e.message));",
            " return true; });"
        ),
    );
    let _ = std::fs::write(ext.join("page.html"), "<!doctype html><title>Clicks page</title><script src='page.js'></script>");
    let _ = std::fs::write(ext.join("page.js"), "window.auth = (u, name) => chrome.runtime.sendMessage({ auth: u }).then((r) => window.__nsBridge.ipcRenderer.send('__ns:smoke', name, r));");
    ext
}

/// A sign-in page that waits for the user: its button goes to the
/// extension's redirect address.
fn provider(id: &str) -> String {
    use std::io::{Read, Write};
    let l = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", l.local_addr().unwrap());
    let page = format!("<!doctype html><title>Provider sign in</title><button id=go onclick=\"location.href='https://{id}.chromiumapp.org/cb?code=7'\">Allow</button>");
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
    base
}

/// The tab showing the provider's page, if one does.
fn auth_tab(app: &App, w: u32) -> Option<u32> {
    let base = RUN.with(|r| r.borrow().provider.clone());
    let win = app.windows.get(&w)?;
    win.tabs.iter().find(|(_, t)| t.view.as_ref().and_then(|v| v.url().ok()).is_some_and(|u| u.starts_with(&base))).map(|(i, _)| *i)
}

/// Ask the extension's worker to sign in at `path`; the answer arrives as probe `name`.
fn sign_in(app: &App, w: u32, path: &str, name: &str) {
    let (t, base) = RUN.with(|r| (r.borrow().ext_tab, r.borrow().provider.clone()));
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
        let _ = v.evaluate_script(&format!("window.auth({}, {})", json!(format!("{base}{path}")), json!(name)));
    }
}

fn title(app: &App, w: u32) -> String {
    let id = RUN.with(|r| r.borrow().id.clone());
    crate::features::extensions::live::state_for(app, w, &id).and_then(|s| s["title"].as_str().map(str::to_string)).unwrap_or_default()
}

fn click(app: &mut App, target: &Target, w: u32) -> Value {
    let id = RUN.with(|r| r.borrow().id.clone());
    call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.activate"), json!({"extensionId": id, "anchorRect": {"x": 900, "y": 8, "width": 28, "height": 28}})])
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::uia::FIRST;
    match n {
        920 => {
            let dir = app.state.data_dir.join("smoke-clicks-ext");
            let id = crate::features::extensions::unpacked_id_pub(&dir.to_string_lossy());
            // The toolbar has been asked for: the live views run.
            call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.getState")]);
            let t = app.create_tab(w, "about:blank", TabOpts { active: true, ..Default::default() })?;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
                let _ = v.load_url(&format!("chrome-extension://{id}/page.html"));
            }
            let provider = provider(&id);
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.id = id;
                r.ext_tab = t;
                r.provider = provider;
            });
            wait_for(app, smoke, 921, 10_000, move |app, _| super::page_ready(app, w, t, "Clicks page"));
        }
        921 => {
            sign_in(app, w, "/login", "auth-ok");
            wait_for(app, smoke, 922, 15_000, move |app, _| auth_tab(app, w).is_some_and(|t| super::page_ready(app, w, t, "Provider sign in")));
        }
        922 => {
            let t = auth_tab(app, w);
            let active = app.windows.get(&w).and_then(|x| x.active);
            smoke.check("an interactive sign-in flow shows the provider's page in a tab", t.is_some() && t == active, format!("{t:?} (active {active:?})"));
            super::shot(app, w, "92-sign-in-tab");
            if let Some(v) = t.and_then(|t| app.windows.get(&w)?.tabs.get(&t)?.view.as_ref()) {
                let _ = v.evaluate_script("document.getElementById('go').click()");
            }
            wait_for(app, smoke, 923, 10_000, |_, s| probe_value(s, "auth-ok").is_some());
        }
        923 => {
            let id = RUN.with(|r| r.borrow().id.clone());
            let r = probe_value(smoke, "auth-ok").cloned().unwrap_or_default();
            smoke.check("allowing it there hands the redirect address to the worker", r == json!(format!("ok https://{id}.chromiumapp.org/cb?code=7")), &r);
            smoke.check("and the sign-in tab closes", auth_tab(app, w).is_none(), "still open");
            sign_in(app, w, "/login?again", "auth-no");
            wait_for(app, smoke, 924, 15_000, move |app, _| auth_tab(app, w).is_some_and(|t| super::page_ready(app, w, t, "Provider sign in")));
        }
        924 => {
            if let (Some(t), Some(win)) = (auth_tab(app, w), app.windows.get_mut(&w)) {
                win.remove_tab(t);
            }
            wait_for(app, smoke, 925, 10_000, |_, s| probe_value(s, "auth-no").is_some());
        }
        925 => {
            let r = probe_value(smoke, "auth-no").cloned().unwrap_or_default();
            smoke.check("closing the sign-in tab refuses the flow", r.as_str().is_some_and(|s| s.starts_with("err ")), &r);
            let url = super::serve_page("<!doctype html><title>Click target</title><p>page</p>");
            let p = app.create_tab(w, &url, TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().page = p);
            wait_for(app, smoke, 926, 10_000, move |app, _| super::page_ready(app, w, p, "Click target") && title(app, w) == "Clicks");
        }
        926 => {
            let opened = click(app, target, w);
            smoke.check("a click on an action without a popup opens none", opened == json!(false), &opened);
            wait_for(app, smoke, 927, 10_000, move |app, _| title(app, w).starts_with("clicked:"));
        }
        927 => {
            let p = RUN.with(|r| r.borrow().page);
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&p)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default();
            let t = title(app, w);
            let tab_id = crate::features::extensions::live::tab_id(app, w, &RUN.with(|r| r.borrow().id.clone())).map(|x| x.0);
            smoke.check(
                "it reaches the worker's chrome.action.onClicked with the active tab",
                tab_id.is_some_and(|i| t == format!("clicked:{i}:{url}")),
                format!("{t} (tab {tab_id:?}, {url})"),
            );
            // Put the worker to sleep (as after 30 s idle), and the title back.
            let (ext_tab, id) = RUN.with(|r| (r.borrow().ext_tab, r.borrow().id.clone()));
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&ext_tab)).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script("chrome.action.setTitle({ title: 'Clicks' })");
            }
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&p)).and_then(|t| t.view.as_ref()) {
                let v = v.id();
                // Once the click has let the worker go (it holds the worker
                // until the listener's calls are answered).
                ns_engine::post_delayed(1500, move || crate::view::cdp_on(v, "ServiceWorker.enable", json!({}), move |_| {
                    crate::view::cdp_on(v, "ServiceWorker.stopAllWorkers", json!({}), move |_| {
                        ns_engine::post_delayed(1000, move || {
                            // In this tab's profile (another profile in use runs its own copy).
                            crate::view::cdp_on(v, "Target.getTargetInfo", json!({}), move |me| {
                                let ctx = me.and_then(|m| m["targetInfo"]["browserContextId"].as_str().map(str::to_string));
                                crate::view::cdp_on(v, "Target.getTargets", json!({}), move |r| {
                                    let prefix = format!("chrome-extension://{id}/");
                                    let list = r.and_then(|r| r["targetInfos"].as_array().cloned()).unwrap_or_default();
                                    let up = list.iter().any(|t| {
                                        t["type"] == "service_worker"
                                            && t["url"].as_str().is_some_and(|u| u.starts_with(&prefix))
                                            && ctx.as_deref().is_none_or(|c| t["browserContextId"].as_str() == Some(c))
                                    });
                                    RUN.with(|r| r.borrow_mut().asleep = Some(!up));
                                });
                            });
                        });
                    });
                }));
            }
            wait_for(app, smoke, 928, 10_000, move |app, _| RUN.with(|r| r.borrow().asleep.is_some()) && title(app, w) == "Clicks");
        }
        928 => {
            let asleep = RUN.with(|r| r.borrow().asleep);
            smoke.check("the extension's worker stopped", asleep == Some(true), format!("{asleep:?}"));
            click(app, target, w);
            wait_for(app, smoke, 929, 10_000, move |app, _| title(app, w).starts_with("clicked:"));
        }
        929 => {
            let t = title(app, w);
            smoke.check("a click wakes an asleep worker and reaches its listener", t.starts_with("clicked:"), &t);
            schedule(app, next, 200);
        }
        _ => return Some(1),
    }
    None
}
