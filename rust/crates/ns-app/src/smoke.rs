//! `northstar --smoke`: boot a real window, drive tabs and overlays through the
//! same paths the chrome uses, check what the chrome drew, exit 0/1.

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::{
    app::{post, App, TabOpts, Target},
    event::UserEvent,
    handlers,
    ipc::{Call, Kind, ViewKey},
};

mod auth;
mod behaviour;
mod brand;
mod notify;
mod corners;
mod easy;
mod engine;
mod ext;
mod extflows;
mod ext_live;
mod gaps;
mod pages;
mod osr;
mod osr_a11y;
mod osr_input;
mod real_input;
mod see_through;
mod settings;
mod uia;
pub(crate) mod links;
pub(crate) mod safety;
mod visual;

pub struct Smoke {
    pub failures: Vec<String>,
    pub passes: usize,
    pub probes: Vec<(String, Value)>,
    pub blocked_before: u64,
    pub media_from: Option<u32>,
    pub media_tab: Option<u32>,
    pub popup_tab: Option<u32>,
    /// A plain web page on a local server (Essentials, containers and
    /// downloads act on web pages, not the app's own).
    pub web_page: Option<String>,
    /// How often a window lost the focus (which rightly closes menus and
    /// the glance: another program taking it, on a busy machine).
    pub blurs: usize,
    blurs_at: usize,
    /// The step held until its condition holds (`wait_for`).
    wait: Option<Wait>,
    /// The last step that waited for a fresh frame (shots only), and the
    /// token that frame answers with.
    framed: Option<usize>,
    frame_token: u64,
}

/// A step that runs once `ready` holds, or at `until` regardless.
struct Wait {
    step: usize,
    until: Instant,
    ready: Box<dyn Fn(&App, &Smoke) -> bool>,
}

impl Smoke {
    pub fn new() -> Smoke {
        Smoke { failures: Vec::new(), passes: 0, probes: Vec::new(), blocked_before: 0, media_from: None, media_tab: None, popup_tab: None, web_page: None, blurs: 0, blurs_at: 0, wait: None, framed: None, frame_token: 0 }
    }
    fn check(&mut self, name: &str, ok: bool, detail: impl std::fmt::Display) {
        if ok {
            self.passes += 1;
            println!("  ok   {name}");
        } else {
            println!("  FAIL {name}: {detail}");
            self.failures.push(name.to_string());
        }
    }
}

/// How often a held step looks at its condition again.
const POLL_MS: u64 = 100;

/// Run step `n` once `ready` holds (looked at every 100 ms), or after
/// `max_ms` regardless — its checks then say what never arrived. Fixed
/// sleeps flake when the machine is busy; this waits for the thing itself.
fn wait_for(app: &App, smoke: &mut Smoke, n: usize, max_ms: u64, ready: impl Fn(&App, &Smoke) -> bool + 'static) {
    smoke.wait = Some(Wait { step: n, until: Instant::now() + Duration::from_millis(max_ms), ready: Box::new(ready) });
    schedule(app, n, POLL_MS);
}

/// Ask a probe (`ask`) until its answer passes `ok`, then run step `n`.
/// An earlier answer under the same name does not count.
fn probe_until(app: &App, smoke: &mut Smoke, n: usize, max_ms: u64, name: &'static str, ask: impl Fn(&App) + 'static, ok: impl Fn(&Value) -> bool + 'static) {
    smoke.probes.retain(|(p, _)| p != name);
    ask(app);
    wait_for(app, smoke, n, max_ms, move |app, s| {
        let done = probe_value(s, name).is_some_and(&ok);
        if !done {
            ask(app);
        }
        done
    });
}

/// Tab `i` has finished loading the page titled `title`.
fn page_ready(app: &App, w: u32, i: u32, title: &str) -> bool {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).is_some_and(|t| !t.loading && t.title == title)
}

/// Hold step `n` while its `wait_for` condition is unmet and time is left;
/// true when the step should run now.
fn ready_to_run(app: &App, smoke: &mut Smoke, n: usize) -> bool {
    let Some(wait) = smoke.wait.take_if(|wt| wt.step == n) else { return true };
    if (wait.ready)(app, smoke) {
        return true;
    }
    if Instant::now() >= wait.until {
        println!("  wait for step {n} ran out of time");
        return true;
    }
    smoke.wait = Some(wait);
    schedule(app, n, POLL_MS);
    false
}

/// Where the run starts: the real-input steps alone with
/// `NORTHSTAR_SMOKE_REAL_INPUT=only`, a later step with
/// `NORTHSTAR_SMOKE_FROM=<step>` (for steps that stand alone), else at the
/// beginning.
pub fn first_step() -> usize {
    if std::env::var("NORTHSTAR_SMOKE_REAL_INPUT").is_ok_and(|v| v == "only") {
        real_input::FIRST
    } else {
        std::env::var("NORTHSTAR_SMOKE_FROM").ok().and_then(|v| v.parse().ok()).unwrap_or(0)
    }
}

pub fn schedule(app: &App, step: usize, ms: u64) {
    let p = app.proxy.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(ms));
        post(&p, UserEvent::Smoke(step));
    });
}

/// Ask the chrome page to report something back over the bridge.
fn probe(app: &App, w: u32, name: &str, expr: &str) {
    if let Some(win) = app.windows.get(&w) {
        let js = format!(
            "(function(){{ let v; try {{ v = ({expr}); }} catch (e) {{ v = 'error: ' + e.message; }} window.__nsBridge.ipcRenderer.send('__ns:smoke', {}, v); }})();",
            serde_json::to_string(name).unwrap()
        );
        let _ = win.chrome.evaluate_script(&js);
    }
}

/// When the run takes screenshots, hold each step until every window's
/// chrome has drawn a frame since the step was due (a requestAnimationFrame
/// round trip over IPC), so a shot never catches a stale chrome. A minimized
/// window is restored first: it would never draw. True when the step runs.
fn fresh_frame(app: &App, smoke: &mut Smoke, n: usize) -> bool {
    if std::env::var_os("NORTHSTAR_SHOTS").is_none() || smoke.framed == Some(n) {
        return true;
    }
    use windows::Win32::UI::WindowsAndMessaging::{IsIconic, ShowWindow, SW_SHOWNOACTIVATE};
    smoke.framed = Some(n);
    smoke.frame_token += 1;
    let token = smoke.frame_token;
    let mut names = Vec::new();
    for (id, win) in &app.windows {
        let hwnd = windows::Win32::Foundation::HWND(win.window.hwnd() as _);
        // SAFETY: plain window-state calls on our own top-level window.
        unsafe {
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
        }
        let name = format!("frame-{id}");
        let js = format!("requestAnimationFrame(() => requestAnimationFrame(() => window.__nsBridge.ipcRenderer.send('__ns:smoke', '{name}', {token})));");
        if let Err(e) = win.chrome.evaluate_script(&js) {
            println!("  frame request for window {id} failed: {e}");
        }
        names.push(name);
    }
    wait_for(app, smoke, n, 3000, move |_, s| names.iter().all(|k| probe_value(s, k) == Some(&json!(token))));
    false
}

/// Save a composited screenshot when NORTHSTAR_SHOTS names a folder (what
/// is on screen over the window with NORTHSTAR_SHOTS_SCREEN=1).
fn shot(app: &App, w: u32, name: &str) {
    let Ok(dir) = std::env::var("NORTHSTAR_SHOTS") else { return };
    let Some(win) = app.windows.get(&w) else { return };
    let hwnd = windows::Win32::Foundation::HWND(win.window.hwnd() as _);
    let path = std::path::Path::new(&dir).join(format!("{name}.png"));
    let on_screen = std::env::var("NORTHSTAR_SHOTS_SCREEN").is_ok_and(|v| v == "1");
    let taken = if on_screen { crate::capture::screen_png(hwnd, &path) } else { crate::capture::window_png(hwnd, &path) };
    match taken {
        Ok(()) => println!("  shot {}", path.display()),
        Err(e) => println!("  shot {name} failed: {e}"),
    }
}

/// Serve a stand-in GitHub release (feed JSON, package, hash) on a local
/// port; returns the feed URL.
fn serve_update_feed() -> String {
    use sha2::Digest;
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().unwrap());
    let mut pkg = std::io::Cursor::new(Vec::new());
    {
        let mut z = zip::ZipWriter::new(&mut pkg);
        for (name, data) in [("Northstar/northstar.exe", &b"new build"[..]), ("Northstar/resources/renderer/ui.txt", &b"ui"[..]), ("Northstar/locales/en-US.pak", &b"new locale"[..])] {
            z.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
            z.write_all(data).unwrap();
        }
        z.finish().unwrap();
    }
    let pkg = pkg.into_inner();
    let hash: String = sha2::Sha256::digest(&pkg).iter().map(|b| format!("{b:02x}")).collect();
    let asset = crate::features::update::ASSET;
    let feed = json!({"tag_name": "v99.0.0", "html_url": format!("{base}/release"), "body": "Smoke release", "assets": [
        {"name": asset, "browser_download_url": format!("{base}/pkg.zip")},
        {"name": format!("{asset}.sha256"), "browser_download_url": format!("{base}/pkg.zip.sha256")},
    ]})
    .to_string();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten().take(16) {
            let mut stream = stream;
            let mut req = [0u8; 2048];
            let n = stream.read(&mut req).unwrap_or(0);
            let line = String::from_utf8_lossy(&req[..n]);
            let path = line.split_whitespace().nth(1).unwrap_or("/");
            let body: Vec<u8> = match path {
                "/feed.json" => feed.clone().into_bytes(),
                "/pkg.zip" => pkg.clone(),
                "/pkg.zip.sha256" => format!("{hash}  {asset}").into_bytes(),
                _ => Vec::new(),
            };
            let status = if body.is_empty() { "404 Not Found" } else { "200 OK" };
            let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(&body);
        }
    });
    format!("{base}/feed.json")
}

fn media_fixture() -> String {
    format!("{}/media.html", fixture_site())
}

/// The page `serve_page` hands the Essentials, container and download steps.
const WEB_PAGE: &str = "<!doctype html><title>Smoke site page</title><p>Smoke site page.</p><a id=\"away\" href=\"https://example.invalid/away\">Elsewhere</a>";

/// Serve one HTML page on a local port (an ordinary web origin); returns its URL.
fn serve_page(html: &'static str) -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let url = format!("http://{}/page.html", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        // Lives for the whole run: every step's tabs (and their favicon asks)
        // hit it. One thread per connection: the engine opens spare preconnect
        // sockets that never send a request, and one would block the rest.
        for mut stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut req = [0u8; 2048];
                let _ = stream.read(&mut req);
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", html.len());
                let _ = stream.write_all(html.as_bytes());
            });
        }
    });
    url
}

/// Before the engine starts: an extension in the (fresh, temporary) smoke
/// profile, so the run sees one load the way a user's does at startup. It
/// marks every page its content script runs on.
pub fn seed_profile(data_dir: &std::path::Path) {
    let ext = data_dir.join("smoke-seed-ext");
    let _ = std::fs::create_dir_all(&ext);
    let _ = std::fs::write(
        ext.join("manifest.json"),
        r#"{"manifest_version": 3, "name": "Smoke Seed", "version": "1.0", "permissions": ["storage", "sidePanel", "identity"], "background": {"service_worker": "bg.js"}, "devtools_page": "devtools.html", "action": {"default_title": "Seed", "default_popup": "popup.html"}, "content_scripts": [{"matches": ["<all_urls>"], "js": ["cs.js"], "run_at": "document_end"}], "side_panel": {"default_path": "panel.html"}}"#,
    );
    let _ = std::fs::write(ext.join("popup.html"), "<!doctype html><html><body style='width:220px;height:90px'>Seed popup<script src='popup.js'></script></body></html>");
    let _ = std::fs::write(ext.join("popup.js"), "document.title = 'popup:' + (chrome.runtime && chrome.runtime.id) + ':' + typeof chrome.storage + ':' + typeof chrome.tabs + ':' + typeof chrome.action;");
    // A page asks it (through its content script) to change its action and
    // side panel while it runs (smoke/ext.rs).
    let _ = std::fs::write(ext.join("cs.js"), "document.documentElement.dataset.nsext = '1'; document.addEventListener('ns-seed', (e) => chrome.runtime.sendMessage(e.detail).catch(() => {}));");
    let _ = std::fs::write(
        ext.join("bg.js"),
        concat!(
            "chrome.runtime.onMessage.addListener((m, sender) => {",
            " if (m === 'live') { chrome.action.setBadgeText({ text: '7' }); chrome.action.setBadgeBackgroundColor({ color: '#0a7' });",
            " chrome.action.setTitle({ title: 'Seed live' }); chrome.action.setBadgeText({ tabId: sender.tab.id, text: 'T' }); }",
            " if (m === 'panel') { chrome.sidePanel.setOptions({ path: 'panel2.html' }); chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }); }",
            " if (String(m).startsWith('devtools:')) chrome.action.setTitle({ title: m });",
            " if (m === 'tall') chrome.action.setPopup({ popup: 'tall.html' });",
            " });"
        ),
    );
    let _ = std::fs::write(ext.join("devtools.html"), "<!doctype html><script src='devtools.js'></script>");
    let _ = std::fs::write(ext.join("devtools.js"), "chrome.devtools.panels.create('Seed', '', 'panel.html', () => chrome.runtime.sendMessage('devtools:' + chrome.devtools.inspectedWindow.tabId));");
    let _ = std::fs::write(ext.join("tall.html"), "<!doctype html><title>Tall popup</title><body style='width:300px;height:560px;margin:0'>Tall</body>");
    let _ = std::fs::write(ext.join("panel2.html"), "<!doctype html><title>Seed panel two</title><body>Set at run time</body>");
    let _ = std::fs::write(ext.join("panel.html"), "<!doctype html><title>Seed panel</title><body style=\"font: 14px sans-serif; padding: 12px\">Smoke seed side panel</body>");
    let clicks = extflows::seed(data_dir);
    let (gestures, off) = ext_live::seed(data_dir);
    let reg = json!([
        {"id": null, "name": "Smoke Seed", "version": "1.0", "description": "", "path": ext.to_string_lossy(), "enabled": true},
        {"id": null, "name": "Smoke Clicks", "version": "1.0", "description": "", "path": clicks.to_string_lossy(), "enabled": true},
        {"id": null, "name": "Smoke Gestures", "version": "1.0", "description": "", "path": gestures.to_string_lossy(), "enabled": true},
        {"id": null, "name": "Smoke Off", "version": "1.0", "description": "", "path": off.to_string_lossy(), "enabled": false},
    ]);
    let _ = std::fs::write(data_dir.join("extensions.json"), serde_json::to_vec_pretty(&reg).unwrap_or_default());
}

/// The reader article and the media page, on a local web origin (what a
/// real site is to the browser); started once, returns its base URL.
fn fixture_site() -> &'static str {
    static BASE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BASE.get_or_init(|| {
        use std::io::{Read, Write};
        const ARTICLE: &[u8] = include_bytes!("../assets/fixtures/article.html");
        const MEDIA: &[u8] = include_bytes!("../assets/fixtures/media.html");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                std::thread::spawn(move || {
                    let mut req = [0u8; 2048];
                    let n = stream.read(&mut req).unwrap_or(0);
                    let line = String::from_utf8_lossy(&req[..n]);
                    let (status, body): (&str, &[u8]) = if line.starts_with("GET /article.html") {
                        ("200 OK", ARTICLE)
                    } else if line.starts_with("GET /media.html") {
                        ("200 OK", MEDIA)
                    } else {
                        ("404 Not Found", b"")
                    };
                    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                    let _ = stream.write_all(body);
                });
            }
        });
        base
    })
}

/// Serve one PNG icon on a local port; returns its URL.
fn serve_icon() -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let url = format!("http://{}/icon.png", listener.local_addr().unwrap());
    let mut png_bytes = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut png_bytes, 1, 1);
        enc.set_color(png::ColorType::Rgba);
        let mut wr = enc.write_header().unwrap();
        wr.write_image_data(&[200, 30, 30, 255]).unwrap();
    }
    std::thread::spawn(move || {
        let png_bytes = std::sync::Arc::new(png_bytes);
        for mut stream in listener.incoming().flatten() {
            let png_bytes = png_bytes.clone();
            std::thread::spawn(move || {
                let mut req = [0u8; 2048];
                let _ = stream.read(&mut req);
                let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", png_bytes.len());
                let _ = stream.write_all(&png_bytes);
            });
        }
    });
    url
}

/// The local article the reader and glance steps use.
fn fixture() -> String {
    format!("{}/article.html", fixture_site())
}

fn reading_probe(app: &App, w: u32, i: u32) -> bool {
    // The readerable flag reaches the chrome as `reader-state`; the shell's
    // copy is what decides it, so read that.
    crate::features::reading::readerable(app, w, i)
}

/// Like `probe`, but evaluated in a tab (an internal page there can report).
fn probe_tab(app: &App, w: u32, i: u32, name: &str, expr: &str) {
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) {
        let js = format!(
            "(function(){{ let v; try {{ v = ({expr}); }} catch (e) {{ v = 'error: ' + e.message; }} window.__nsBridge.ipcRenderer.send('__ns:smoke', {}, v); }})();",
            serde_json::to_string(name).unwrap()
        );
        let _ = v.evaluate_script(&js);
    }
}

fn probe_value<'a>(s: &'a Smoke, name: &str) -> Option<&'a Value> {
    s.probes.iter().rev().find(|(n, _)| n == name).map(|(_, v)| v)
}

fn call(app: &mut App, target: &Target, w: u32, channel: &str, args: Vec<Value>) -> Value {
    let c = Call { from: ViewKey::Chrome(w), kind: Kind::Invoke, channel: channel.into(), args, trusted: true };
    handlers::route(app, target, &c).unwrap_or(Value::Null)
}

/// Returns Some(exit code) when finished.
pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    if !ready_to_run(app, smoke, n) || !fresh_frame(app, smoke, n) {
        return None;
    }
    match n {
        0 => {
            println!("smoke: chrome booted");
            let ready = app.windows.get(&w).map(|x| x.chrome_ready).unwrap_or(false);
            smoke.check("chrome page loaded", ready, "no load event");
            let tabs = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            smoke.check("first window opens with one tab", tabs == 1, format!("{tabs} tabs"));
            probe(app, w, "bridges", "['tab','tabsUI','profiles','northstarSettings','windowControls'].filter(k => typeof window[k] !== 'object')");
            probe(app, w, "rows", "document.querySelectorAll('#tabs-container .tab, .tab-item, [data-tab-index], [data-index]').length");
            schedule(app, 1, 800);
        }
        1 => {
            shot(app, w, "1-boot-newtab");
            let missing = probe_value(smoke, "bridges").cloned().unwrap_or(json!("no reply"));
            smoke.check("preload bridges exposed to the chrome", missing == json!([]), missing);
            let a = call(app, target, w, "tab:openAt", vec![json!("northstar://history"), Value::Null, Value::Null, json!(true)]);
            let b = call(app, target, w, "tab:openAt", vec![json!("northstar://app/renderer/StyleGuide/index.html"), Value::Null, Value::Null, json!(true)]);
            smoke.check("tabs open through tab:openAt", a.is_u64() && b.is_u64(), format!("{a} {b}"));
            let blocked = app.state.resolve_input("javascript:alert(1)");
            smoke.check("unsafe schemes never navigate", !blocked.starts_with("javascript:"), blocked);
            schedule(app, 2, 2500);
        }
        2 => {
            let win = app.windows.get(&w)?;
            let n = win.tabs.len();
            smoke.check("three tabs exist", n == 3, n);
            let active = win.active.and_then(|a| win.tabs.get(&a));
            let title = active.map(|t| t.title.clone()).unwrap_or_default();
            smoke.check("page title reaches the tab", title == "Northstar Style Guide", format!("{title:?}"));
            let hist = win.tabs.values().any(|t| t.url == "history");
            smoke.check("internal page keeps its token", hist, "no history tab");
            probe(app, w, "rows", "document.querySelectorAll('[data-index], [data-tab-index]').length");
            probe(app, w, "active-title", "(document.querySelector('.tab.active, .tab-item.active, [data-index].active') || {}).textContent || ''");
            schedule(app, 3, 700);
        }
        3 => {
            shot(app, w, "2-styleguide-tab");
            let rows = probe_value(smoke, "rows").and_then(Value::as_u64).unwrap_or(0);
            smoke.check("chrome draws a row per tab", rows >= 3, rows);
            let t = probe_value(smoke, "active-title").cloned().unwrap_or_default();
            smoke.check("chrome shows the active tab's title", t.as_str().map(|s| s.contains("Style Guide")).unwrap_or(false), t);
            let active = app.windows.get(&w).and_then(|x| x.active)?;
            call(app, target, w, "removeTab", vec![json!(active)]);
            let n = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            smoke.check("closing a tab removes it", n == 2, n);
            call(app, target, w, "tab:reopenClosed", vec![]);
            let n = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            smoke.check("reopen closed tab", n == 3, n);
            call(app, target, w, "open", vec![json!({"left": 1200, "right": 1230, "top": 10, "bottom": 40})]);
            schedule(app, 4, 1500);
        }
        4 => {
            shot(app, w, "3-app-menu");
            smoke.check("app menu overlay opens", app.overlay_visible(w, "menu"), "hidden");
            let popups = app.windows.get(&w).map(|x| crate::capture::visible_popups(windows::Win32::Foundation::HWND(x.window.hwnd() as _)).len()).unwrap_or(0);
            smoke.check("the menu is a popup window of its own", popups >= 1, popups);
            let loaded = app.windows.get(&w).and_then(|x| x.overlays.get("menu")).map(|o| o.loaded).unwrap_or(false);
            smoke.check("app menu page loaded", loaded, "not loaded");
            call(app, target, w, "window-click", vec![json!({"x": 10, "y": 300})]);
            smoke.check("click-away dismisses the menu", !app.overlay_visible(w, "menu"), "still visible");
            let before = app.windows.get(&w).and_then(|x| x.active);
            handlers::run_action(app, target, w, "next-tab");
            let after = app.windows.get(&w).and_then(|x| x.active);
            smoke.check("Ctrl+Tab moves to another tab", before != after, format!("{before:?}"));
            app.create_tab(w, "settings/about", TabOpts { active: true, ..Default::default() });
            call(app, target, w, "ctxmenu:open", vec![json!({"kind": "menu", "x": 120, "y": 200, "rows": [{"label": "Rename"}, {"label": "Duplicate"}, {"sep": true}, {"label": "Close"}]})]);
            // Checked as it opens: anything that takes focus from the window
            // later (another program, under load) rightly dismisses it.
            smoke.check("context menu overlay opens", app.overlay_visible(w, "ctxmenu"), "hidden");
            wait_for(app, smoke, 5, 10_000, move |app, _| app.windows.get(&w).and_then(|x| x.overlays.get("ctxmenu")).is_some_and(|o| o.loaded));
        }
        5 => {
            shot(app, w, "4-context-menu-over-settings");
            call(app, target, w, "ctxmenu:dismiss", vec![]);
            smoke.check("context menu closes on dismiss", !app.overlay_visible(w, "ctxmenu"), "still visible");
            let settings = app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).map(|t| (t.url.clone(), t.preload));
            smoke.check(
                "settings opens with its privileged preload",
                settings == Some(("settings/about".into(), "settings-preload.js")),
                format!("{settings:?}"),
            );
            // A tracker request from a tab must be stopped by the shield.
            smoke.blocked_before = app.state.shield.stats().blocked;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script("new Image().src = 'https://www.google-analytics.com/collect?v=1&smoke=1';");
            }
            schedule(app, 6, 1500);
        }
        6 => {
            let blocked = app.state.shield.stats().blocked;
            smoke.check("tracker requests are blocked", blocked > smoke.blocked_before, format!("{} â†’ {blocked}", smoke.blocked_before));
            // Theme switch: every surface repaints (looks area).
            call(app, target, w, "settings-set", vec![json!("theme"), json!("fog")]);
            schedule(app, 7, 1500);
        }
        7 => {
            shot(app, w, "5-fog-light-theme");
            probe(app, w, "theme", "document.documentElement.getAttribute('data-theme')");
            schedule(app, 8, 600);
        }
        8 => {
            let t = probe_value(smoke, "theme").cloned().unwrap_or_default();
            smoke.check("theme switch repaints the chrome", t == json!("fog"), t);
            // Reader view on a local article (no network needed).
            let a = app.create_tab(w, &fixture(), TabOpts { active: true, ..Default::default() })?;
            wait_for(app, smoke, 9, 15_000, move |app, _| reading_probe(app, w, a));
        }
        9 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            smoke.check("an article page offers reader view", reading_probe(app, w, a), "not readerable");
            call(app, target, w, "reader-toggle", vec![json!(a)]);
            wait_for(app, smoke, 10, 15_000, move |app, _| {
                let t = app.windows.get(&w).and_then(|x| x.tabs.get(&a));
                t.is_some_and(|t| t.title == "Field Notes on Quiet Software" && t.view.as_ref().and_then(|v| v.url().ok()).is_some_and(|u| u.contains("/renderer/Reader/")))
            });
        }
        10 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let t = app.windows.get(&w).and_then(|x| x.tabs.get(&a))?;
            let live = t.view.as_ref().and_then(|v| v.url().ok()).unwrap_or_default();
            smoke.check("reader view loads in the tab", live.contains("/renderer/Reader/"), &live);
            smoke.check("the tab keeps the article's URL", t.url == fixture(), &t.url);
            smoke.check("the tab takes the article's title", t.title == "Field Notes on Quiet Software", format!("{:?}", t.title));
            let ask = move |app: &App| probe_tab(app, w, a, "reader-paras", "document.querySelectorAll('#rd-article p').length");
            probe_until(app, smoke, 11, 10_000, "reader-paras", ask, |v| v.as_u64().is_some_and(|n| n >= 5));
        }
        11 => {
            shot(app, w, "6-reader-view");
            let n = probe_value(smoke, "reader-paras").and_then(Value::as_u64).unwrap_or(0);
            smoke.check("reader view shows the article text", n >= 5, n);
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            call(app, target, w, "reader-toggle", vec![json!(a)]);
            wait_for(app, smoke, 12, 15_000, move |app, _| {
                app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).is_some_and(|u| u == fixture())
            });
        }
        12 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let live = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default();
            smoke.check("leaving reader view restores the page", live == fixture(), &live);
            // Glance: preview the article over a fresh new-tab page.
            app.create_tab(w, "home", TabOpts { active: true, ..Default::default() });
            call(app, target, w, "glance:open", vec![json!(fixture())]);
            smoke.blurs_at = smoke.blurs;
            wait_for(app, smoke, 13, 10_000, move |app, _| app.windows.get(&w).and_then(|x| x.overlays.get("glance")).is_some_and(|o| o.loaded));
        }
        13 => {
            shot(app, w, "7-glance");
            let shown = |n: &str| app.overlay_visible(w, n);
            let all = shown("glance") && shown("glance-backdrop") && shown("glance-bar");
            // Losing the window's focus closes a glance, as it should.
            let blurred = smoke.blurs > smoke.blurs_at;
            smoke.check(
                "glance opens with backdrop and header, and stays open",
                all || blurred,
                format!("{} {} {}", shown("glance"), shown("glance-backdrop"), shown("glance-bar")),
            );
            if !all {
                println!("  the window lost the focus: the glance is opened again");
                call(app, target, w, "glance:open", vec![json!(fixture())]);
            }
            let from_bar = Call { from: ViewKey::Overlay(w, "glance-bar".into()), kind: Kind::Send, channel: "glance:bar-promote".into(), args: vec![], trusted: true };
            handlers::route(app, target, &from_bar).ok();
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.url.clone()).unwrap_or_default();
            smoke.check("expanding a glance loads it into the tab", url == fixture() && !crate::features::reading::is_glancing(app, w), &url);
            call(app, target, w, "glance:open", vec![json!(fixture())]);
            call(app, target, w, "window-click", vec![json!({"x": 10, "y": 300})]);
            smoke.check("a click away closes the glance", !crate::features::reading::is_glancing(app, w) && !app.overlay_visible(w, "glance-backdrop"), "still open");
            call(app, target, w, "glance:open", vec![json!(fixture())]);
            post(&app.proxy, UserEvent::Shortcut(ViewKey::Overlay(w, "glance".into()), crate::event::Chord { ctrl: false, shift: false, alt: false, vk: 0x1B }));
            schedule(app, 14, 600);
        }
        14 => {
            smoke.check("Esc closes the glance", !crate::features::reading::is_glancing(app, w), "still open");
            // Focus mode greys the page out and reports itself to the chrome.
            let on = call(app, target, w, "focus-mode-toggle", vec![]);
            smoke.check("focus mode turns on", on == json!(true) && call(app, target, w, "focus-mode-get", vec![]) == json!(true), on);
            schedule(app, 15, 800);
        }
        15 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            probe_tab(app, w, a, "filter", "getComputedStyle(document.documentElement).filter");
            schedule(app, 16, 600);
        }
        16 => {
            shot(app, w, "8-focus-mode");
            let f = probe_value(smoke, "filter").cloned().unwrap_or_default();
            smoke.check("focus mode greys the page", f.as_str().map(|s| s.contains("grayscale")).unwrap_or(false), &f);
            call(app, target, w, "focus-mode-toggle", vec![]);
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            probe_tab(app, w, a, "filter-off", "getComputedStyle(document.documentElement).filter");
            schedule(app, 17, 600);
        }
        17 => {
            let f = probe_value(smoke, "filter-off").cloned().unwrap_or_default();
            smoke.check("leaving focus mode restores colour", f == json!("none"), &f);
            // Mini player: a muted tab plays a tone, then we walk away from it.
            smoke.media_from = app.windows.get(&w).and_then(|x| x.active);
            app.create_tab(w, &media_fixture(), TabOpts { active: true, ..Default::default() });
            schedule(app, 18, 1500);
        }
        18 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            if let Some(t) = app.windows.get_mut(&w).and_then(|x| x.tabs.get_mut(&a)) {
                t.muted = true;
                if let Some(v) = &t.view {
                    crate::surface::set_muted(v, true);
                    crate::surface::eval_with_gesture(v, "window.startTone()");
                }
            }
            schedule(app, 19, 1500);
        }
        19 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let audible = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.audible).unwrap_or(false);
            smoke.check("a playing tab reports audio (muted)", audible, "not playing");
            smoke.media_tab = Some(a);
            let back = smoke.media_from?;
            call(app, target, w, "switchTab", vec![json!(back)]);
            schedule(app, 20, 2000);
        }
        20 => {
            shot(app, w, "9-mini-player");
            let media = smoke.media_tab?;
            smoke.check(
                "walking away from a playing tab shows the mini player",
                app.overlay_visible(w, "miniplayer") && crate::features::mini::bound_tab(app, w) == Some(media),
                format!("{:?}", crate::features::mini::bound_tab(app, w)),
            );
            let from_panel = Call { from: ViewKey::Overlay(w, "miniplayer".into()), kind: Kind::Invoke, channel: "mp-action".into(), args: vec![json!("goto")], trusted: true };
            handlers::route(app, target, &from_panel).ok();
            let active = app.windows.get(&w).and_then(|x| x.active);
            smoke.check("the mini player's go-to returns to the media tab", active == Some(media) && !app.overlay_visible(w, "miniplayer"), format!("{active:?}"));
            call(app, target, w, "removeTab", vec![json!(media)]);
            // Import from another browser, against a stand-in Edge profile
            // (never the machine's real browsers).
            let root = app.state.data_dir.join("import-fixture");
            let prof = root.join("local").join("Microsoft").join("Edge").join("User Data").join("Default");
            let _ = std::fs::create_dir_all(&prof);
            let _ = std::fs::write(
                prof.join("Bookmarks"),
                r#"{"roots":{"bookmark_bar":{"children":[{"type":"url","name":"Smoke One","url":"https://one.example/"},{"type":"folder","name":"Reading","children":[{"type":"url","name":"Smoke Two","url":"https://two.example/"}]}]},"other":{"children":[]}}}"#,
            );
            std::env::set_var("NORTHSTAR_IMPORT_ROOT", &root);
            let list = call(app, target, w, "import-wizard:sources", vec![]);
            let first = list.get(0).cloned().unwrap_or_default();
            smoke.check(
                "import finds the other browser, without paths",
                list.as_array().map(|a| a.len()) == Some(1) && first["browser"] == "Microsoft Edge" && first["bookmarks"] == 2 && !list.to_string().contains("User Data"),
                &list,
            );
            let r = call(app, target, w, "import-wizard:run", vec![first["id"].clone(), json!(["bookmarks"])]);
            let all = call(app, target, w, "bookmarks-get", vec![]);
            let folder = all.as_array().map(|a| a.iter().any(|b| b["title"] == "Imported from Microsoft Edge")).unwrap_or(false);
            smoke.check("import brings the bookmarks over in their own folder", r["ok"] == true && r["bookmarks"] == 2 && folder, &r);
            app.create_tab(w, "settings/import", TabOpts { active: true, ..Default::default() });
            schedule(app, 21, 3000);
        }
        21 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            probe_tab(app, w, a, "import-page", "(document.getElementById('imp-trigger').click(), document.getElementById('imp-list').textContent.includes('Microsoft Edge'))");
            schedule(app, 22, 700);
        }
        22 => {
            shot(app, w, "10-import");
            let v = probe_value(smoke, "import-page").cloned().unwrap_or_default();
            smoke.check("Settings > Import lists the browser", v == json!(true), &v);
            // Updates, rehearsed against a local release feed and a stand-in
            // install folder (never this build's own files).
            let fake = app.state.data_dir.join("fake-install");
            let _ = std::fs::create_dir_all(fake.join("resources"));
            let _ = std::fs::write(fake.join("northstar.exe"), b"old build");
            let feed = serve_update_feed();
            std::env::set_var("NORTHSTAR_UPDATE_FEED", &feed);
            std::env::set_var("NORTHSTAR_UPDATE_DIR", &fake);
            let s = call(app, target, w, "app:check-update", vec![]);
            smoke.check("an update check starts", s["status"] == "checking" && s["canInstall"] == true, &s);
            schedule(app, 23, 4000);
        }
        23 => {
            let s = call(app, target, w, "app:update-state", vec![]);
            smoke.check("a newer build downloads, verifies and waits for relaunch", s["status"] == "ready" && s["latest"] == "99.0.0", &s);
            let fake = app.state.data_dir.join("fake-install");
            let staged = fake.join(".update").join("99.0.0");
            let applied = crate::features::update::apply(&staged, &fake).is_ok()
                && std::fs::read(fake.join("northstar.exe")).ok().as_deref() == Some(&b"new build"[..])
                && std::fs::read(fake.join("locales").join("en-US.pak")).ok().as_deref() == Some(&b"new locale"[..]);
            smoke.check("installing swaps the new build in", applied, staged.display());
            // Back/forward history: two pages in one tab, then Back.
            app.create_tab(w, &fixture(), TabOpts { active: true, ..Default::default() });
            schedule(app, 24, 1500);
        }
        24 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            app.load_in_tab(w, a, &media_fixture());
            schedule(app, 25, 1500);
        }
        25 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let can = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.can_back).unwrap_or(false);
            smoke.check("a second page offers Back", can, "no Back");
            call(app, target, w, "goBack", vec![json!(a)]);
            schedule(app, 26, 1500);
        }
        26 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let (url, fwd) = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| (t.url.clone(), t.can_forward)).unwrap_or_default();
            smoke.check("Back returns to the first page and offers Forward", url == fixture() && fwd, format!("{url} fwd={fwd}"));
            let saved = crate::features::nav::saved(app, w, a);
            smoke.check(
                "the session keeps the tab's history",
                saved.as_ref().map(|(e, i)| e.len() == 2 && *i == 0 && e[1].0 == media_fixture()).unwrap_or(false),
                format!("{saved:?}"),
            );
            // A restored tab: only its current page is loaded, yet Back works.
            let n = app.create_tab(w, &media_fixture(), TabOpts { active: true, ..Default::default() })?;
            crate::features::nav::restore(app, w, n, &[(fixture(), None), (media_fixture(), None)], 1);
            smoke.media_tab = Some(n);
            schedule(app, 27, 1500);
        }
        27 => {
            let n = smoke.media_tab?;
            let can = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).map(|t| t.can_back).unwrap_or(false);
            smoke.check("a restored tab offers Back to pages from before the restart", can, "no Back");
            call(app, target, w, "goBack", vec![json!(n)]);
            schedule(app, 28, 1500);
        }
        28 => {
            let n = smoke.media_tab?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).map(|t| t.url.clone()).unwrap_or_default();
            smoke.check("Back from a restored tab loads the earlier page", url == fixture(), &url);
            // An Essential stays on its site: an off-site link opens as a glance.
            let page = serve_page(WEB_PAGE);
            call(app, target, w, "essentials:add", vec![json!(page), json!("Smoke site")]);
            call(app, target, w, "essentials:open", vec![json!(page)]);
            smoke.web_page = Some(page);
            schedule(app, 29, 2000);
        }
        29 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()) {
                crate::surface::eval_with_gesture(v, "document.getElementById('away').click()");
            }
            smoke.media_from = Some(a);
            schedule(app, 30, 1500);
        }
        30 => {
            let a = smoke.media_from?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.url.clone()).unwrap_or_default();
            let glance = app.windows.get(&w).and_then(|x| x.overlays.get("glance")).map(|o| o.state["url"].clone()).unwrap_or_default();
            smoke.check(
                "an Essential's off-site link opens as a glance, the tab stays put",
                Some(&url) == smoke.web_page.as_ref() && glance == json!("https://example.invalid/away"),
                format!("tab {url}, glance {glance}"),
            );
            crate::features::reading::close_glance(app, w);
            // Save as: the download waits for a location and goes there.
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            crate::features::panels::prompt_next_download(w, a);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()) {
                crate::surface::eval_with_gesture(v, "(() => { const l = document.createElement('a'); l.href = location.href; l.download = 'article.html'; document.body.append(l); l.click(); })()");
            }
            schedule(app, 31, 2500);
        }
        31 => {
            let saved = app.state.data_dir.join("saved-as.html");
            let ok = std::fs::read_to_string(&saved).map(|s| s.contains("Smoke site page")).unwrap_or(false);
            smoke.check("Save as puts the download where the dialog said", ok, saved.display());
            // The Back/Forward long-press list.
            app.create_tab(w, &fixture(), TabOpts { active: true, ..Default::default() });
            schedule(app, 32, 1500);
        }
        32 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            app.load_in_tab(w, a, &media_fixture());
            schedule(app, 33, 1500);
        }
        33 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let shown = call(app, target, w, "show-nav-history-menu", vec![json!(a), json!(90), json!(60)]);
            let rows = app.windows.get(&w).and_then(|x| x.overlays.get("ctxmenu")).map(|o| o.state["rows"].clone()).unwrap_or_default();
            smoke.check(
                "the Back list shows the tab's pages, newest first, current checked",
                shown == json!(true) && rows[0]["checked"] == true && rows[1]["label"] == "Field Notes on Quiet Software",
                &rows,
            );
            schedule(app, 34, 900);
        }
        34 => {
            shot(app, w, "11-back-list");
            let pick = Call { from: ViewKey::Overlay(w, "ctxmenu".into()), kind: Kind::Invoke, channel: "ctxmenu:pick".into(), args: vec![json!([1])], trusted: true };
            handlers::route(app, target, &pick).ok();
            schedule(app, 35, 1500);
        }
        35 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.url.clone()).unwrap_or_default();
            smoke.check("picking an entry from the Back list goes there", url == fixture() && !app.overlay_visible(w, "ctxmenu"), &url);
            let tail = call(app, target, w, "app:log-tail", vec![]);
            // A favicon the first ask has to fetch still comes back on that ask.
            let icon = serve_icon();
            if let Some(win) = app.windows.get(&w) {
                let js = format!(
                    "window.__nsBridge.ipcRenderer.invoke('favicon-fetch', {}).then(v => window.__nsBridge.ipcRenderer.send('__ns:smoke', 'favicon', String(v).slice(0, 22)));",
                    serde_json::to_string(&icon).unwrap()
                );
                let _ = win.chrome.evaluate_script(&js);
            }
            smoke.check(
                "Settings shows the app's log",
                tail.as_str().map(|t| t.contains("[northstar] profile:") && t.contains("update:")).unwrap_or(false),
                tail.as_str().map(|t| t.lines().last().unwrap_or("").to_string()).unwrap_or_default(),
            );
            schedule(app, 36, 2500);
        }
        36 => {
            let v = probe_value(smoke, "favicon").cloned().unwrap_or_default();
            smoke.check("a favicon that has to be fetched answers the first ask", v == json!("data:image/png;base64,"), &v);
            // Compact mode's edge peek: the docked layout for a moment.
            call(app, target, w, "sidebar:toggleCompact", vec![]);
            let compact_x = app.windows.get(&w).map(|x| x.page_bounds().x).unwrap_or(0.0);
            let tokens = json!({"open": {"ms": 120, "ease": "cubic-bezier(0.2, 0, 0, 1)"}, "close": {"ms": 120, "ease": "cubic-bezier(0.3, 0, 1, 1)"}});
            let on = call(app, target, w, "sidebar:peek", vec![tokens]);
            let (peek_x, side) = app.windows.get(&w).map(|x| (x.page_bounds().x, x.layout.sidebar_width)).unwrap_or_default();
            smoke.check(
                "the edge peek docks the sidebar without leaving compact mode",
                on == json!(true) && peek_x == side && compact_x < side && app.windows.get(&w).map(|x| x.layout.compact).unwrap_or(false),
                format!("on={on} x {compact_x} -> {peek_x}"),
            );
            probe(app, w, "peek-attr", "document.documentElement.dataset.peek || ''");
            schedule(app, 37, 150);
        }
        37 => {
            let v = probe_value(smoke, "peek-attr").cloned().unwrap_or_default();
            smoke.check("the chrome draws the peek", v == json!("on"), &v);
            // The pointer is not over the sidebar (or the window is in the
            // background): the peek puts itself away.
            schedule(app, 38, 1200);
        }
        38 => {
            let open = crate::features::peek::is_open(app, w);
            let x = app.windows.get(&w).map(|x| x.page_bounds().x).unwrap_or(0.0);
            smoke.check("the peek goes when the pointer is elsewhere", !open && x < 20.0, format!("open={open} x={x}"));
            call(app, target, w, "sidebar:toggleCompact", vec![]);
            // Open in container: its own cookie jar.
            let n = call(app, target, w, "tab:openInContainer", vec![Value::Null, json!(smoke.web_page.clone().unwrap_or_default())]);
            let n = n.as_u64().map(|n| n as u32);
            let t = n.and_then(|n| app.windows.get(&w).and_then(|x| x.tabs.get(&n)));
            let (container, profile) = t.map(|t| (t.container.clone(), t.profile.clone())).unwrap_or_default();
            smoke.check(
                "open in container gives the tab its container's jar",
                container.is_some() && profile == container.as_deref().map(crate::features::session::container_profile),
                format!("{container:?} {profile:?}"),
            );
            smoke.media_tab = n;
            schedule(app, 39, 2000);
        }
        39 => {
            let n = smoke.media_tab?;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script("document.cookie = 'nsjar=container; path=/; max-age=600'");
            }
            probe_tab(app, w, n, "jar-container", "document.cookie");
            let page = smoke.web_page.clone().unwrap_or_default();
            let d = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() })?;
            smoke.media_from = Some(d);
            schedule(app, 40, 2000);
        }
        40 => {
            let d = smoke.media_from?;
            probe_tab(app, w, d, "jar-default", "document.cookie");
            schedule(app, 41, 700);
        }
        41 => {
            let c = probe_value(smoke, "jar-container").and_then(Value::as_str).unwrap_or("").to_string();
            let d = probe_value(smoke, "jar-default").and_then(Value::as_str).map(String::from);
            smoke.check(
                "a container's cookies stay out of other tabs",
                c.contains("nsjar=container") && d.as_deref().is_some_and(|d| !d.contains("nsjar")),
                format!("container {c:?}, default {d:?}"),
            );
            // The sidebar drag: with no button held it ends on its first tick,
            // saving the width and bringing the page back.
            call(app, target, w, "sidebar:resize-start", vec![]);
            smoke.check("a sidebar drag starts from the chrome", crate::features::resize::is_dragging(app, w), "not dragging");
            // Its ticks come from a thread: late ones on a busy machine.
            wait_for(app, smoke, 42, 10_000, move |app, _| !crate::features::resize::is_dragging(app, w));
        }
        42 => {
            let saved = app.state.get("sidebarWidth");
            smoke.check("a released drag ends and keeps the width", !crate::features::resize::is_dragging(app, w) && saved.is_number(), &saved);
            // A web page may not navigate itself onto an internal page.
            let page = serve_page(
                "<!doctype html><title>Plain page</title><script>setTimeout(() => { location.href = 'northstar://app/renderer/Settings/index.html'; }, 300);</script>",
            );
            smoke.media_from = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() });
            schedule(app, 43, 2500);
        }
        43 => {
            let a = smoke.media_from?;
            let live = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default();
            smoke.check("a web page cannot navigate itself onto an internal page", live.starts_with("http://127.0.0.1"), &live);
            // The browser itself may still open one in that tab.
            app.load_in_tab(w, a, "history");
            schedule(app, 44, 2000);
        }
        44 => {
            let a = smoke.media_from?;
            let live = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default();
            smoke.check("the browser's own load of an internal page still goes", live.contains("/renderer/History/"), &live);
            // Internal pages live on the browser's own profile; leaving one for
            // the web moves the tab to a view on the space's profile.
            let n = app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            let ui = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).map(|t| t.ui).unwrap_or(false);
            smoke.check("the new-tab page is on the browser's own profile", ui, "not on the UI profile");
            smoke.media_tab = Some(n);
            schedule(app, 45, 1500);
        }
        45 => {
            let n = smoke.media_tab?;
            let page = smoke.web_page.clone().unwrap_or_default();
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script(&format!("location.href = {}", serde_json::to_string(&page).unwrap()));
            }
            schedule(app, 46, 2000);
        }
        46 => {
            let n = smoke.media_tab?;
            let page = smoke.web_page.clone().unwrap_or_default();
            let (url, ui) = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).map(|t| (t.url.clone(), t.ui)).unwrap_or_default();
            smoke.check("leaving the new-tab page for a site moves the tab to a web view", url == page && !ui, format!("{url} ui={ui}"));
            // Extensions: a content script on <all_urls> runs on web pages and
            // never on the browser's own pages.
            let ext = app.state.data_dir.join("smoke-ext");
            let _ = std::fs::create_dir_all(&ext);
            let _ = std::fs::write(
                ext.join("manifest.json"),
                r#"{"manifest_version": 3, "name": "Smoke Marker", "version": "1.0", "description": "Marks pages it runs on.", "content_scripts": [{"matches": ["<all_urls>"], "js": ["cs.js"], "run_at": "document_end"}]}"#,
            );
            let _ = std::fs::write(ext.join("cs.js"), "document.documentElement.dataset.nsext = '1';");
            let t = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() })?;
            smoke.media_from = Some(t);
            schedule(app, 47, 2500);
        }
        47 => {
            let r = call(app, target, w, "extensions-add", vec![json!("unpacked")]);
            let listed = call(app, target, w, "extensions-list", vec![]);
            smoke.check(
                "an unpacked extension installs and is listed",
                r["ok"] == true && listed.as_array().is_some_and(|a| a.iter().any(|e| e["name"] == "Smoke Marker")),
                &r,
            );
            schedule(app, 48, 2500);
        }
        48 => {
            // The engine has the extension by now (adding is asynchronous): a
            // reload loads the page with it in place.
            let t = smoke.media_from?;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.view.as_ref()) {
                let _ = v.reload();
            }
            schedule(app, 51, 2500);
        }
        51 => {
            let t = smoke.media_from?;
            probe_tab(app, w, t, "ext-web", "document.documentElement.dataset.nsext || ''");
            let seed = app.state.data_dir.join("smoke-seed-ext");
            let id = crate::features::extensions::unpacked_id_pub(&seed.to_string_lossy());
            let url = format!("chrome-extension://{id}/popup.html");
            let n = app.create_tab(w, "about:blank", TabOpts { active: false, ..Default::default() });
            if let Some(v) = n.and_then(|n| app.windows.get(&w).and_then(|x| x.tabs.get(&n)).and_then(|t| t.view.as_ref())) {
                let _ = v.load_url(&url);
            }
            smoke.popup_tab = n;
            let n = app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            smoke.media_tab = Some(n);
            schedule(app, 49, 2000);
        }
        49 => {
            let n = smoke.media_tab?;
            probe_tab(app, w, n, "ext-ui", "document.documentElement.dataset.nsext || ''");
            schedule(app, 50, 700);
        }
        50 => {
            // An extension's own page (its action popup) runs with the extension APIs.
            let popup = smoke.popup_tab.and_then(|n| app.windows.get(&w).and_then(|x| x.tabs.get(&n))).map(|t| t.title.clone()).unwrap_or_default();
            smoke.check("an extension's popup page runs with its APIs", popup.starts_with("popup:") && popup.ends_with(":object:object:object"), &popup);
            shot(app, w, "12-extension-isolation");
            // The seeded extension (seed_profile) loaded with the engine.
            let web = probe_value(smoke, "ext-web").cloned().unwrap_or_default();
            let ui = probe_value(smoke, "ext-ui").cloned().unwrap_or_default();
            smoke.check("an extension's content script runs on web pages", web == json!("1"), &web);
            smoke.check("and never on the browser's own pages", ui == json!(""), &ui);
            // One installed now loads from the next launch on.
            let listed = call(app, target, w, "extensions-list", vec![]);
            let marker = listed.as_array().and_then(|a| a.iter().find(|e| e["name"] == "Smoke Marker")).cloned().unwrap_or_default();
            let id = marker["id"].as_str().unwrap_or("").to_string();
            smoke.check("the engine's id is recorded", id.len() == 32, &id);
            let path = app.state.data_dir.join("smoke-ext").to_string_lossy().into_owned();
            let loads = |app: &App| {
                crate::features::extensions::startup_switches(&app.state.data_dir)
                    .iter()
                    .any(|(k, v)| k == "load-extension" && v.as_deref().is_some_and(|v| v.split(',').any(|p| p == path)))
            };
            smoke.check("an installed extension loads from the next launch", loads(app), "not in the engine's switches");
            call(app, target, w, "extensions-remove", vec![json!(id)]);
            let after = call(app, target, w, "extensions-list", vec![]);
            let gone = after.as_array().map(|a| !a.iter().any(|e| e["name"] == "Smoke Marker")).unwrap_or(false);
            smoke.check("removing an extension takes it off the list", gone, &after);
            smoke.check("a removed extension is not loaded on the next launch", !loads(app), "still in the engine's switches");
            if let Some(win) = app.windows.get(&w) {
                let _ = win.chrome.evaluate_script("setTimeout(() => window.__nsBridge.ipcRenderer.send('__ns:smoke', 'ext-notice', document.getElementById('notice-bar')?.classList.contains('hidden') ? '' : (document.getElementById('notice-text')?.textContent || '')), 300);");
            }
            // The toolbar: the seeded extension's action, and its popup.
            let state = call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.getState")]);
            let seed = state["actions"].as_array().and_then(|a| a.iter().find(|x| x["title"] == "Seed")).cloned().unwrap_or_default();
            smoke.check("the toolbar lists an extension's action", seed["popup"] == "popup.html" && seed["id"].as_str().is_some_and(|s| s.len() == 32), &state);
            let id = seed["id"].as_str().unwrap_or("").to_string();
            let anchor = json!({"x": 1100, "y": 10, "width": 28, "height": 28});
            let opened = call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.activate"), json!({"extensionId": id, "anchorRect": anchor})]);
            smoke.check("clicking an action opens its popup", opened == json!(true), &opened);
            // The popup takes its page's size once that page has laid out.
            wait_for(app, smoke, 52, 15_000, move |app, s| popup_fitted(app, w) && probe_value(s, "ext-notice").is_some());
        }
        52 => {
            let notice = probe_value(smoke, "ext-notice").cloned().unwrap_or_default();
            smoke.check("an extension change says it applies at the next start", notice.as_str().is_some_and(|s| s.contains("next time")), &notice);
            let popup = app.windows.get(&w).and_then(|x| x.overlays.get(crate::features::extensions::POPUP)).map(|o| (o.bounds.w, o.bounds.h, o.view.url().unwrap_or_default()));
            shot(app, w, "13-extension-popup");
            smoke.check("the popup is sized to its page", popup_fitted(app, w), format!("{popup:?}"));
            call(app, target, w, "extensions-close-action-popup", vec![]);
            let gone = app.windows.get(&w).is_some_and(|x| !x.overlays.contains_key(crate::features::extensions::POPUP));
            smoke.check("the popup closes", gone, "still open");
            let shown = call(app, target, w, "extensions-panel-toggle", vec![json!({"left": 1180, "right": 1210, "top": 10, "bottom": 40})]);
            smoke.check("the extensions panel opens", shown == json!(true) && app.overlay_visible(w, "extensions"), &shown);
            let id = call(app, target, w, "extensions-list", vec![])
                .as_array()
                .and_then(|a| a.iter().find(|e| e["name"] == "Smoke Seed").map(|e| e["id"].as_str().unwrap_or("").to_string()))
                .unwrap_or_default();
            call(app, target, w, "extensions-set-pinned", vec![json!(id), json!(false)]);
            let row = call(app, target, w, "extensions-list", vec![]).as_array().and_then(|a| a.iter().find(|e| e["id"] == json!(id)).cloned()).unwrap_or_default();
            smoke.check("unpinning an extension is remembered", row["pinned"] == json!(false) && app.state.get("extPinned")[&id] == json!(false), &row);
            call(app, target, w, "extensions-panel-close", vec![]);
            smoke.check("the extensions panel closes", !app.overlay_visible(w, "extensions"), "still open");
            schedule(app, 60, 100);
        }
        n @ 60..=99 => return layout_step(app, target, smoke, w, n),
        n @ 100..=119 => return tools_step(app, target, smoke, w, n),
        n @ corners::FIRST..=corners::LAST => return corners::step(app, target, smoke, w, n),
        n @ visual::FIRST..=visual::LAST => return visual::step(app, target, smoke, n),
        n @ links::FIRST..=links::LAST => return links::step(app, target, smoke, n),
        n @ behaviour::FIRST..=499 => return behaviour::step(app, target, smoke, n),
        n @ easy::FIRST..=easy::LAST => return easy::step(app, target, smoke, n),
        n @ pages::FIRST..=pages::LAST => return pages::step(app, target, smoke, n),
        n @ ext::FIRST..=ext::LAST => return ext::step(app, target, smoke, n),
        n @ engine::FIRST..=engine::LAST => return engine::step(app, target, smoke, n),
        n @ gaps::FIRST..=gaps::LAST => return gaps::step(app, target, smoke, n),
        n @ osr::FIRST..=osr::LAST => return osr::step(app, target, smoke, n),
        n @ brand::FIRST..=brand::LAST => return brand::step(app, target, smoke, n),
        n @ notify::FIRST..=notify::LAST => return notify::step(app, target, smoke, n),
        n @ auth::FIRST..=auth::LAST => return auth::step(app, target, smoke, n),
        n @ see_through::FIRST..=see_through::LAST => return see_through::step(app, target, smoke, n),
        n @ osr_a11y::FIRST..=osr_a11y::LAST => return osr_a11y::step(app, target, smoke, n),
        n @ osr_input::FIRST..=osr_input::LAST => return osr_input::step(app, target, smoke, n),
        n @ extflows::FIRST..=extflows::LAST => return extflows::step(app, target, smoke, n),
        n @ uia::FIRST..=uia::LAST => return uia::step(app, target, smoke, n),
        n @ ext_live::FIRST..=ext_live::LAST => return ext_live::step(app, target, smoke, n),
        n @ settings::FIRST..=settings::LAST => return settings::step(app, target, smoke, n),
        n @ real_input::FIRST..=real_input::LAST => return real_input::step(app, target, smoke, n),
        n if n >= safety::FIRST => return safety::step(app, target, smoke, n),
        _ => return Some(1),
    }
    None
}

/// The extension popup is open at its page's size (the seed popup's body
/// is 220×90 plus the page's margins).
fn popup_fitted(app: &App, w: u32) -> bool {
    let popup = app.windows.get(&w).and_then(|x| x.overlays.get(crate::features::extensions::POPUP));
    popup.is_some_and(|o| {
        o.view.url().is_ok_and(|u| u.starts_with("chrome-extension://")) && (220.0..300.0).contains(&o.bounds.w) && (90.0..200.0).contains(&o.bounds.h)
    })
}

fn finish(smoke: &Smoke) -> Option<i32> {
    println!("smoke: {} passed, {} failed", smoke.passes, smoke.failures.len());
    crate::crashwatch::arm();
    Some(if smoke.failures.is_empty() { 0 } else { 1 })
}

fn view_rect(app: &App, w: u32, i: u32) -> ns_engine::Rect {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()).and_then(|v| v.bounds().ok()).unwrap_or_default()
}

fn from_overlay(app: &mut App, target: &Target, w: u32, name: &str, channel: &str, args: Vec<Value>) -> Value {
    let c = Call { from: ViewKey::Overlay(w, name.into()), kind: Kind::Invoke, channel: channel.into(), args, trusted: true };
    handlers::route(app, target, &c).unwrap_or(Value::Null)
}

/// Split view, the drop sheet, the side panel and tabs moving between
/// windows (features/layout). Calls made here skip the loop's after-event
/// pass, so they run it themselves.
fn layout_step(app: &mut App, target: &Target, smoke: &mut Smoke, w: u32, n: usize) -> Option<i32> {
    use crate::features::{after_event, layout};
    match n {
        60 => {
            let page = smoke.web_page.clone().unwrap_or_default();
            let a = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() })?;
            let b = app.create_tab(w, &fixture(), TabOpts { active: true, ..Default::default() })?;
            call(app, target, w, "tab:split", vec![json!(a), json!("right")]);
            after_event(app);
            let pair = layout::split::is_split(app, w);
            smoke.check("tab:split pairs a tab with the active one, the active on the right", pair == Some((a, b)), format!("{pair:?}"));
            let (ra, rb) = (view_rect(app, w, a), view_rect(app, w, b));
            let page_w = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            smoke.check(
                "the two panes sit side by side, each half the card",
                ra.y == rb.y && ra.x + ra.w + layout::split::GAP == rb.x && (ra.w - rb.w).abs() <= 1.0 && ra.w + rb.w + layout::split::GAP == page_w,
                format!("{ra:?} {rb:?} card {page_w}"),
            );
            let shown = layout::split::CONTROLS.iter().all(|c| app.overlay_visible(w, c));
            smoke.check("the divider and both pane handles show", shown, "hidden");
            smoke.media_from = Some(a);
            smoke.media_tab = Some(b);
            schedule(app, 61, 2000);
        }
        61 => {
            probe_tab(app, w, smoke.media_from?, "pane-a", "innerWidth");
            probe_tab(app, w, smoke.media_tab?, "pane-b", "innerWidth");
            schedule(app, 62, 700);
        }
        62 => {
            shot(app, w, "13-split-light");
            let half = app.windows.get(&w).map(|x| (x.page_bounds().w - layout::split::GAP) / 2.0).unwrap_or(0.0);
            let pa = probe_value(smoke, "pane-a").and_then(Value::as_f64).unwrap_or(0.0);
            let pb = probe_value(smoke, "pane-b").and_then(Value::as_f64).unwrap_or(0.0);
            smoke.check("both pages render at half the card's width", (pa - half).abs() < 10.0 && (pb - half).abs() < 10.0, format!("{pa} {pb} (half {half})"));
            let (a, b) = (smoke.media_from?, smoke.media_tab?);
            from_overlay(app, target, w, "split-pane0", "split:move", vec![json!(0), json!("bottom")]);
            after_event(app);
            let (ra, rb) = (view_rect(app, w, a), view_rect(app, w, b));
            smoke.check(
                "a pane handle sends its pane to the bottom",
                layout::split::is_split(app, w) == Some((b, a)) && ra.x == rb.x && rb.y + rb.h + layout::split::GAP == ra.y,
                format!("{ra:?} {rb:?}"),
            );
            layout::split::set_ratio(app, w, 0.3);
            let card_h = app.windows.get(&w).map(|x| x.page_bounds().h).unwrap_or(0.0);
            let rb = view_rect(app, w, b);
            smoke.check("a new share resizes the panes", (rb.h - ((card_h - layout::split::GAP) * 0.3).round()).abs() < 1.0, format!("{} of {card_h}", rb.h));
            from_overlay(app, target, w, "split-divider", "split:resize-start", vec![]);
            smoke.check("a divider drag starts from the divider", layout::split::is_resizing(app, w), "not resizing");
            schedule(app, 63, 400);
        }
        63 => {
            smoke.check("a released divider drag ends", !layout::split::is_resizing(app, w), "still resizing");
            from_overlay(app, target, w, "split-pane1", "split:move", vec![json!(1), json!("right")]);
            call(app, target, w, "settings-set", vec![json!("theme"), json!("default")]);
            after_event(app);
            schedule(app, 64, 1500);
        }
        64 => {
            shot(app, w, "14-split-dark");
            handlers::run_action(app, target, w, "split");
            after_event(app);
            let full = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            smoke.check("Ctrl+Shift+E ends the split", layout::split::is_split(app, w).is_none() && view_rect(app, w, a).w == full, view_rect(app, w, a).w);
            handlers::run_action(app, target, w, "split");
            after_event(app);
            smoke.check("and splits again against the last tab", layout::split::is_split(app, w).is_some(), "no split");
            let c = app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            after_event(app);
            let hidden = !layout::split::CONTROLS.iter().any(|n| app.overlay_visible(w, n));
            smoke.check("showing a tab outside the pair ends the split", layout::split::is_split(app, w).is_none() && hidden, "still split");
            // A tab dragged onto the left edge of the page card.
            call(app, target, w, "tab-drag-track", vec![json!(true), json!(c)]);
            smoke.check("a tab drag puts the drop sheet over the page", app.overlay_visible(w, layout::drag::SHEET) && layout::drag::is_tracking(app), "no sheet");
            from_overlay(app, target, w, layout::drag::SHEET, "split-drop:drop", vec![json!("left")]);
            after_event(app);
            let pair = layout::split::is_split(app, w);
            smoke.check(
                "dropping it on the left edge splits, the dragged tab on the left",
                pair.map(|p| p.0) == Some(c) && !app.overlay_visible(w, layout::drag::SHEET) && !layout::drag::is_tracking(app),
                format!("{pair:?}"),
            );
            call(app, target, w, "tab:closeSplit", vec![]);
            after_event(app);
            smoke.check("closing the split leaves one pane", layout::split::is_split(app, w).is_none(), "still split");
            schedule(app, 65, 800);
        }
        65 => {
            let listed = call(app, target, w, "extensions-list", vec![]);
            let id = listed.as_array().and_then(|a| a.iter().find(|e| e["name"] == "Smoke Seed")).and_then(|e| e["id"].as_str()).unwrap_or("").to_string();
            let behaviour = call(app, target, w, "side-panel-behavior-get", vec![]);
            // The seed has a popup too: a click opens that, not its side panel.
            smoke.check("an extension with a popup keeps the click for it", behaviour.as_array().is_some_and(|a| !a.contains(&json!(id))), &behaviour);
            let before = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            let r = call(app, target, w, "side-panel-open-for", vec![json!(id)]);
            let after = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            smoke.check(
                "the side panel opens and the page gives it room",
                r["ok"] == true && layout::side_panel::is_open(app, w) && before - after == 340.0,
                format!("{r} {before} -> {after}"),
            );
            schedule(app, 66, 2500);
        }
        66 => {
            let url = app.windows.get(&w).and_then(|x| x.overlays.get(layout::side_panel::PAGE)).and_then(|o| o.view.url().ok()).unwrap_or_default();
            smoke.check("the panel shows the extension's page", url.starts_with("chrome-extension://") && url.ends_with("/panel.html"), &url);
            let page = app.windows.get(&w).map(|x| x.page_bounds()).unwrap_or_default();
            let head = app.windows.get(&w).and_then(|x| x.overlays.get(layout::side_panel::HEADER)).and_then(|o| o.view.bounds().ok()).unwrap_or_default();
            smoke.check(
                "its header sits beside the page card",
                app.overlay_visible(w, layout::side_panel::HEADER) && head.x == page.x + page.w + 6.0 && head.y == page.y,
                format!("{head:?}"),
            );
            shot(app, w, "15-side-panel-dark");
            call(app, target, w, "settings-set", vec![json!("theme"), json!("fog")]);
            schedule(app, 67, 1500);
        }
        67 => {
            shot(app, w, "16-side-panel-light");
            let before = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            let closed = from_overlay(app, target, w, layout::side_panel::HEADER, "side-panel-close", vec![]);
            let after = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            smoke.check(
                "the header's close button gives the page its room back",
                closed == json!(true) && after - before == 340.0 && !app.overlay_visible(w, layout::side_panel::PAGE),
                format!("{before} -> {after}"),
            );
            let page = smoke.web_page.clone().unwrap_or_default();
            smoke.media_from = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() });
            schedule(app, 68, 1500);
        }
        68 => {
            app.load_in_tab(w, smoke.media_from?, &fixture());
            schedule(app, 69, 1500);
        }
        69 => {
            let t = smoke.media_from?;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script("window.__nsLive = 42;");
            }
            let id = call(app, target, w, "get-this-window-id", vec![]);
            smoke.check("the chrome learns its window id", id == json!(w), &id);
            let ok = call(app, target, w, "detach-to-new-window", vec![json!(t), json!(0), json!(0), json!(fixture())]);
            let gone = !app.windows.get(&w).map(|x| x.tabs.contains_key(&t)).unwrap_or(true);
            smoke.check("a tab detaches into a new window", ok == json!(true) && gone && app.windows.len() == 2, format!("{ok} gone={gone}"));
            schedule(app, 70, 3000);
        }
        70 => {
            let w2 = *app.windows.keys().find(|k| **k != w)?;
            let win = app.windows.get(&w2)?;
            let t2 = win.active?;
            let (url, back) = win.tabs.get(&t2).map(|t| (t.url.clone(), t.can_back)).unwrap_or_default();
            smoke.check(
                "the new window holds just that tab, with its history",
                win.tabs.len() == 1 && url == fixture() && back,
                format!("{} tabs, {url}, back={back}", win.tabs.len()),
            );
            probe_tab(app, w2, t2, "live", "window.__nsLive || 0");
            smoke.media_tab = Some(t2);
            schedule(app, 71, 700);
        }
        71 => {
            let w2 = *app.windows.keys().find(|k| **k != w)?;
            shot(app, w2, "17-detached");
            let v = probe_value(smoke, "live").cloned().unwrap_or_default();
            smoke.check("a detached tab keeps its live page", v == json!(42), &v);
            let ok = call(app, target, w, "move-tab-to-window", vec![json!(w2), json!(smoke.media_tab?), json!(w), json!(fixture())]);
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.url.clone()).unwrap_or_default();
            smoke.check(
                "moving its last tab back closes the other window",
                ok == json!(true) && app.windows.len() == 1 && url == fixture(),
                format!("{ok} {} windows, {url}", app.windows.len()),
            );
            probe_tab(app, w, a, "live-back", "window.__nsLive || 0");
            schedule(app, 72, 800);
        }
        72 => {
            let v = probe_value(smoke, "live-back").cloned().unwrap_or_default();
            smoke.check("and the page is still live after moving back", v == json!(42), &v);
            schedule(app, 100, 200);
        }
        _ => return Some(1),
    }
    None
}

/// The tools area: cosmetic hiding, Save page as, spell check, the Alt menu
/// bar, clearing site data, and the channels answered as unavailable.
fn tools_step(app: &mut App, target: &Target, smoke: &mut Smoke, w: u32, n: usize) -> Option<i32> {
    let tab = smoke.media_tab;
    let page_call = |app: &mut App, channel: &str, args: Vec<Value>| {
        let from = ViewKey::Tab(w, tab.unwrap_or(0));
        handlers::route(app, target, &Call { from, kind: Kind::Invoke, channel: channel.into(), args, trusted: false }).unwrap_or(Value::Null)
    };
    let tab_eval = |app: &App, js: &str| {
        if let Some(v) = tab.and_then(|t| app.windows.get(&w)?.tabs.get(&t)?.view.as_ref()) {
            let _ = v.evaluate_script(js);
        }
    };
    let site = ns_shield::privacy::site_of(&fixture()).unwrap_or_default();
    const HIDING: &str = "!!document.getElementById('__northstar-adblock')";
    const BAR: &str = "!document.getElementById('menu-bar').classList.contains('hidden')";
    match n {
        100 => {
            smoke.media_tab = app.create_tab(w, &fixture(), TabOpts { active: true, ..Default::default() });
            schedule(app, 101, 2500);
        }
        101 => {
            probe_tab(app, w, tab?, "cos-on", HIDING);
            tab_eval(app, "document.cookie = 'nsclear=1; max-age=3600'");
            let host = url::Url::parse(&fixture()).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_default();
            let on = page_call(app, "cosmetic-filter-state", vec![json!(host)]);
            app.state.shield.set_protection_off(&site, true);
            let shielded = page_call(app, "cosmetic-filter-state", vec![json!(host)]);
            app.state.shield.set_protection_off(&site, false);
            app.state.set("adBlockEnabled", json!(false));
            let blocking_off = page_call(app, "cosmetic-filter-state", vec![json!(host)]);
            app.state.set("adBlockEnabled", json!(true));
            smoke.check(
                "a web page asks for its cosmetic state: on, off on a shielded site, off with blocking off",
                on == json!(true) && shielded == json!(false) && blocking_off == json!(false),
                format!("{on} {shielded} {blocking_off}"),
            );
            // A shielded site's page drops the hiding when it loads.
            app.state.shield.set_protection_off(&site, true);
            tab_eval(app, "location.reload()");
            schedule(app, 102, 2500);
        }
        102 => {
            probe_tab(app, w, tab?, "cos-off", HIDING);
            schedule(app, 103, 500);
        }
        103 => {
            app.state.shield.set_protection_off(&site, false);
            let on = probe_value(smoke, "cos-on").cloned().unwrap_or_default();
            let off = probe_value(smoke, "cos-off").cloned().unwrap_or_default();
            smoke.check("web tabs hide ads (the cosmetic preload runs)", on == json!(true), &on);
            smoke.check("and a shielded site's page shows them", off == json!(false), &off);
            let _ = std::fs::remove_file(app.state.data_dir.join(crate::features::tools::save_page::file_name(&fixture())));
            call(app, target, w, "menu-save-page", vec![]);
            schedule(app, 104, 2500);
        }
        104 => {
            let saved = app.state.data_dir.join(crate::features::tools::save_page::file_name(&fixture()));
            let text = std::fs::read_to_string(&saved).unwrap_or_default();
            smoke.check("Save page as writes the page as HTML (web page, complete)", text.contains("<!-- saved from url=") && text.contains("Field Notes"), saved.display());
            // Spell check: the chosen languages reach the engine.
            let st = call(app, target, w, "spellcheck:set", vec![json!({"languages": ["de", "en-GB"]})]);
            let langs = ns_engine::spellcheck_languages();
            smoke.check("spell check languages reach the engine", st["automatic"] == false && langs == ["de", "en-GB"], format!("{st} {langs:?}"));
            let st = call(app, target, w, "spellcheck:set", vec![json!({"languages": []})]);
            let langs = ns_engine::spellcheck_languages();
            smoke.check("no languages chosen checks the automatic ones", st["automatic"] == true && langs.contains(&"en-US".to_string()), format!("{langs:?}"));
            call(app, target, w, "spellcheck:add-word", vec![json!("northstarish")]);
            let had = call(app, target, w, "spellcheck:words", vec![]);
            call(app, target, w, "spellcheck:remove-word", vec![json!("northstarish")]);
            let gone = call(app, target, w, "spellcheck:words", vec![]);
            smoke.check("dictionary words are added and removed", had == json!(["northstarish"]) && gone == json!([]), format!("{had} {gone}"));
            // The menu bar: its labels, a menu that drops and closes, a pick.
            let labels = call(app, target, w, "menubar:labels", vec![]);
            smoke.check("the menu bar has its eight menus", labels.as_array().map(|a| a.len()) == Some(8) && labels[7]["key"] == "l", &labels);
            let anchor = json!({"left": 10, "right": 40, "top": 0, "bottom": 30});
            let opened = call(app, target, w, "menubar:open", vec![json!(2), anchor.clone()]);
            let shown = app.overlay_visible(w, "ctxmenu");
            let ov = ViewKey::Overlay(w, "ctxmenu".into());
            let _ = handlers::route(app, target, &Call { from: ov.clone(), kind: Kind::Invoke, channel: "ctxmenu:dismiss".into(), args: vec![], trusted: true });
            smoke.check("a menu bar menu drops and closes", opened == json!(true) && shown && !app.overlay_visible(w, "ctxmenu"), opened);
            let before = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            call(app, target, w, "menubar:open", vec![json!(4), anchor]);
            let _ = handlers::route(app, target, &Call { from: ov, kind: Kind::Invoke, channel: "ctxmenu:pick".into(), args: vec![json!([0])], trusted: true });
            let after = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            smoke.check("picking Bookmarks > Show All Bookmarks opens them", after == before + 1, format!("{before} -> {after}"));
            // F10 shows the bar.
            let f10 = crate::event::Chord { ctrl: false, shift: false, alt: false, vk: 0x79 };
            crate::features::tools::menubar::key(&ViewKey::Chrome(w), &f10);
            schedule(app, 105, 800);
        }
        105 => {
            probe(app, w, "bar", BAR);
            schedule(app, 106, 400);
        }
        106 => {
            let open = probe_value(smoke, "bar").cloned().unwrap_or_default();
            smoke.check("F10 shows the menu bar", open == json!(true), &open);
            shot(app, w, "16-menu-bar");
            // A bare Alt tap hides it again.
            let alt = crate::event::Chord { ctrl: false, shift: false, alt: true, vk: 0x12 };
            crate::features::tools::menubar::key(&ViewKey::Chrome(w), &alt);
            crate::features::tools::menubar::alt_released(&ViewKey::Chrome(w));
            schedule(app, 107, 800);
        }
        107 => {
            probe(app, w, "bar", BAR);
            schedule(app, 108, 400);
        }
        108 => {
            let open = probe_value(smoke, "bar").cloned().unwrap_or_default();
            smoke.check("an Alt tap toggles the menu bar", open == json!(false), &open);
            // Clearing the last hour's cookies clears them for the sites
            // visited in it.
            let r = call(app, target, w, "clear-browsing-data", vec![json!({"range": "hour", "types": {"cookies": true, "downloads": true}})]);
            smoke.check("clear-browsing-data by range answers", r["ok"] == true, &r);
            schedule(app, 109, 1500);
        }
        109 => {
            probe_tab(app, w, tab?, "cookie", "document.cookie");
            schedule(app, 110, 500);
        }
        110 => {
            let c = probe_value(smoke, "cookie").cloned().unwrap_or_default();
            smoke.check("a site visited in the range loses its cookies", c.as_str().map(|s| !s.contains("nsclear")).unwrap_or(false), &c);
            let g = call(app, target, w, "google-login", vec![json!("id"), json!("secret")]);
            let d = call(app, target, w, "devtools-panel-open", vec![json!("x")]);
            smoke.check("dropped channels answer as unavailable", g["success"] == false && d["ok"] == false, format!("{g} {d}"));
            schedule(app, safety::FIRST, 300);
        }
        _ => return Some(1),
    }
    None
}
