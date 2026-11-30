//! `northstar --smoke`: boot a real window, drive tabs and overlays through the
//! same paths the chrome uses, check what the chrome drew, exit 0/1.

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::{
    app::{post, App, Target},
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
mod layout;
mod main_steps;
mod pages;
mod osr;
mod osr_a11y;
mod osr_input;
mod real_input;
mod see_through;
mod tools;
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
        n @ 0..=52 => main_steps::step(app, target, smoke, w, n),
        n @ 60..=99 => layout::step(app, target, smoke, w, n),
        n @ 100..=119 => tools::step(app, target, smoke, w, n),
        n @ corners::FIRST..=corners::LAST => corners::step(app, target, smoke, w, n),
        n @ visual::FIRST..=visual::LAST => visual::step(app, target, smoke, n),
        n @ links::FIRST..=links::LAST => links::step(app, target, smoke, n),
        n @ behaviour::FIRST..=499 => behaviour::step(app, target, smoke, n),
        n @ easy::FIRST..=easy::LAST => easy::step(app, target, smoke, n),
        n @ pages::FIRST..=pages::LAST => pages::step(app, target, smoke, n),
        n @ ext::FIRST..=ext::LAST => ext::step(app, target, smoke, n),
        n @ engine::FIRST..=engine::LAST => engine::step(app, target, smoke, n),
        n @ gaps::FIRST..=gaps::LAST => gaps::step(app, target, smoke, n),
        n @ osr::FIRST..=osr::LAST => osr::step(app, target, smoke, n),
        n @ brand::FIRST..=brand::LAST => brand::step(app, target, smoke, n),
        n @ notify::FIRST..=notify::LAST => notify::step(app, target, smoke, n),
        n @ auth::FIRST..=auth::LAST => auth::step(app, target, smoke, n),
        n @ see_through::FIRST..=see_through::LAST => see_through::step(app, target, smoke, n),
        n @ osr_a11y::FIRST..=osr_a11y::LAST => osr_a11y::step(app, target, smoke, n),
        n @ osr_input::FIRST..=osr_input::LAST => osr_input::step(app, target, smoke, n),
        n @ extflows::FIRST..=extflows::LAST => extflows::step(app, target, smoke, n),
        n @ uia::FIRST..=uia::LAST => uia::step(app, target, smoke, n),
        n @ ext_live::FIRST..=ext_live::LAST => ext_live::step(app, target, smoke, n),
        n @ settings::FIRST..=settings::LAST => settings::step(app, target, smoke, n),
        n @ real_input::FIRST..=real_input::LAST => real_input::step(app, target, smoke, n),
        n if n >= safety::FIRST => safety::step(app, target, smoke, n),
        _ => Some(1),
    }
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
