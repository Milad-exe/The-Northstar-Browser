//! Smoke steps for small gaps: a right-click on the title bar's drag region
//! opens the chrome's menu, not the OS's; Widevine content decryption works;
//! an update whose release has a per-file manifest downloads only the files
//! that changed; startup timings are recorded; and what a tab costs in
//! memory, and what sleeping it gives back, is measured.

use std::{
    cell::Cell,
    sync::{Arc, Mutex},
};

use serde_json::json;

use super::{probe_tab, probe_until, probe_value, schedule, serve_page, wait_for, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    event::UserEvent,
};

/// The requests the stand-in release server has answered.
type Seen = Arc<Mutex<Vec<String>>>;

thread_local! {
    static SEEN: std::cell::RefCell<Seen> = std::cell::RefCell::new(Seen::default());
}

fn sha(b: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

/// A stand-in release with the whole package and the per-file layout: the
/// manifest (+ hash) and each file as an asset named by its hash. Returns
/// the feed URL; every request path is noted in `seen`.
fn serve_delta_release(files: &'static [(&'static str, &'static [u8])], seen: Seen) -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().unwrap());
    let mut pkg = std::io::Cursor::new(Vec::new());
    {
        let mut z = zip::ZipWriter::new(&mut pkg);
        for (name, data) in files {
            z.start_file(format!("Northstar/{name}"), zip::write::SimpleFileOptions::default()).unwrap();
            z.write_all(data).unwrap();
        }
        z.finish().unwrap();
    }
    let pkg = pkg.into_inner();
    let manifest = json!({"version": "99.1.0", "files": files.iter().map(|(n, d)| json!({"path": n, "sha256": sha(d), "size": d.len()})).collect::<Vec<_>>()}).to_string();
    let (asset, man) = (crate::features::update::ASSET, crate::features::update::MANIFEST);
    let mut assets = vec![
        json!({"name": asset, "browser_download_url": format!("{base}/pkg.zip")}),
        json!({"name": format!("{asset}.sha256"), "browser_download_url": format!("{base}/pkg.zip.sha256")}),
        json!({"name": man, "browser_download_url": format!("{base}/files.json")}),
        json!({"name": format!("{man}.sha256"), "browser_download_url": format!("{base}/files.json.sha256")}),
    ];
    assets.extend(files.iter().map(|(_, d)| json!({"name": sha(d), "browser_download_url": format!("{base}/f/{}", sha(d))})));
    let feed = json!({"tag_name": "v99.1.0", "html_url": format!("{base}/release"), "body": "Delta release", "assets": assets}).to_string();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten().take(32) {
            let mut req = [0u8; 2048];
            let n = stream.read(&mut req).unwrap_or(0);
            let line = String::from_utf8_lossy(&req[..n]);
            let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
            let body: Vec<u8> = match path.as_str() {
                "/feed.json" => feed.clone().into_bytes(),
                "/pkg.zip" => pkg.clone(),
                "/pkg.zip.sha256" => sha(&pkg).into_bytes(),
                "/files.json" => manifest.clone().into_bytes(),
                "/files.json.sha256" => sha(manifest.as_bytes()).into_bytes(),
                p => p.strip_prefix("/f/").and_then(|h| files.iter().find(|(_, d)| sha(d) == h)).map(|(_, d)| d.to_vec()).unwrap_or_default(),
            };
            if let Ok(mut s) = seen.lock() {
                s.push(path);
            }
            let status = if body.is_empty() { "404 Not Found" } else { "200 OK" };
            let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(&body);
        }
    });
    format!("{base}/feed.json")
}

const NAMED: &str = "<!doctype html><title>Smoke named page</title><p>Named.</p>";

/// The texts of browser window `top`'s page windows (its children of
/// CEF's browser-window class) and of the windows it owns (its panels).
#[cfg(windows)]
fn window_names(top: isize) -> (Vec<String>, Vec<String>) {
    use windows::{
        core::BOOL,
        Win32::{
            Foundation::{HWND, LPARAM},
            UI::WindowsAndMessaging::{EnumChildWindows, EnumWindows, GetClassNameW, GetWindow, GetWindowTextW, GW_OWNER},
        },
    };
    fn text(h: HWND) -> String {
        let mut buf = [0u16; 256];
        // SAFETY: a window handle and a buffer of the length passed.
        let n = unsafe { GetWindowTextW(h, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }
    struct Found {
        top: HWND,
        pages: Vec<String>,
        popups: Vec<String>,
    }
    unsafe extern "system" fn child(h: HWND, lp: LPARAM) -> BOOL {
        // SAFETY: lp is the Found this enumeration was started with.
        let f = unsafe { &mut *(lp.0 as *mut Found) };
        let mut class = [0u16; 64];
        // SAFETY: a window handle and a buffer of the length passed.
        let n = unsafe { GetClassNameW(h, &mut class) };
        // A native page's window, or an off-screen page's input window.
        if matches!(String::from_utf16_lossy(&class[..n.max(0) as usize]).as_str(), "CefBrowserWindow" | "NorthstarOsrPage") {
            f.pages.push(text(h));
        }
        BOOL(1)
    }
    unsafe extern "system" fn owned(h: HWND, lp: LPARAM) -> BOOL {
        // SAFETY: as above.
        let f = unsafe { &mut *(lp.0 as *mut Found) };
        // SAFETY: a window handle.
        if unsafe { GetWindow(h, GW_OWNER) }.is_ok_and(|o| o == f.top) {
            f.popups.push(text(h));
        }
        BOOL(1)
    }
    let mut f = Found { top: HWND(top as _), pages: Vec::new(), popups: Vec::new() };
    let lp = LPARAM(&mut f as *mut Found as isize);
    // SAFETY: the callbacks only read windows and write `f`, which outlives
    // both (synchronous) enumerations.
    unsafe {
        let _ = EnumChildWindows(Some(f.top), Some(child), lp);
        if let Err(e) = EnumWindows(Some(owned), lp) {
            log::warn!("smoke: listing windows: {e}");
        }
    }
    (f.pages, f.popups)
}

/// A page with some weight: a long styled document and a drawn canvas.
const HEAVY: &str = "<!doctype html><title>Smoke heavy page</title><style>p{font:14px serif;margin:4px}</style><canvas id=c width=1200 height=800></canvas><script>const x=document.getElementById('c').getContext('2d');for(let i=0;i<4000;i++){x.fillStyle='hsl('+(i%360)+',60%,50%)';x.fillRect(Math.random()*1200,Math.random()*800,20,20);}const f=document.createDocumentFragment();for(let i=0;i<3000;i++){const p=document.createElement('p');p.textContent='Paragraph '+i+' of a long page, there to give the renderer something to lay out.';f.appendChild(p);}document.body.appendChild(f);window.__data=new Array(200000).fill(0).map((_, i)=>({i, s:'item '+i}));</script>";

/// Serve `html` locally as `http://<name>.localhost:<port>/` (the engine
/// resolves `*.localhost` to this machine; each name is a site of its own).
fn serve_on(name: &str, html: &'static str) -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let url = format!("http://{name}.localhost:{}/heavy.html", listener.local_addr().unwrap().port());
    std::thread::spawn(move || {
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

/// (private MB, process count) of this process and its descendants.
type Mem = (f64, usize);

thread_local! {
    static MEM: std::cell::RefCell<Arc<Mutex<Option<Mem>>>> = std::cell::RefCell::new(Arc::default());
    static MEM_AT: std::cell::RefCell<Vec<Mem>> = const { std::cell::RefCell::new(Vec::new()) };
    static HEAVY_TABS: std::cell::RefCell<Vec<u32>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Measure, off the UI thread (a CIM query takes a second or so).
fn measure_memory() {
    let slot: Arc<Mutex<Option<Mem>>> = Arc::default();
    MEM.with(|m| *m.borrow_mut() = slot.clone());
    let pid = std::process::id();
    std::thread::spawn(move || {
        // Every descendant: the engine's helpers are children of this process
        // (and the crashpad handler a grandchild).
        let script = format!(
            "$all = Get-CimInstance Win32_Process; $ids = @({pid}); do {{ $n = $ids.Count; $ids = @($all | Where-Object {{ $ids -contains $_.ProcessId -or $ids -contains $_.ParentProcessId }} | ForEach-Object ProcessId | Sort-Object -Unique) }} while ($ids.Count -ne $n); $p = $all | Where-Object {{ $ids -contains $_.ProcessId }}; \"$(($p | Measure-Object PrivatePageCount -Sum).Sum) $($p.Count)\""
        );
        let out = std::process::Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &script]).output();
        let got = match out {
            Ok(o) => {
                let text = String::from_utf8_lossy(&o.stdout).to_string();
                let mut it = text.split_whitespace();
                match (it.next().and_then(|b| b.parse::<f64>().ok()), it.next().and_then(|c| c.parse::<usize>().ok())) {
                    (Some(b), Some(c)) => (b / 1_048_576.0, c),
                    _ => {
                        log::warn!("smoke: memory query said {text:?}");
                        (0.0, 0)
                    }
                }
            }
            Err(e) => {
                log::warn!("smoke: memory query: {e}");
                (0.0, 0)
            }
        };
        if let Ok(mut s) = slot.lock() {
            *s = Some(got);
        }
    });
}

fn take_memory() -> Mem {
    MEM.with(|m| m.borrow().lock().ok().and_then(|v| *v)).unwrap_or((0.0, 0))
}

/// The new release: the exe and one UI file changed, the locale did not.
const DELTA_FILES: &[(&str, &[u8])] = &[("northstar.exe", b"delta build"), ("resources/renderer/ui.txt", b"new ui"), ("locales/en-US.pak", b"same locale")];

/// Asks for Widevine every two seconds until the engine has the CDM.
const EME: &str = "<!doctype html><title>Smoke EME</title><script>window.__eme = 'pending'; const cfg = [{ initDataTypes: ['webm'], videoCapabilities: [{ contentType: 'video/webm; codecs=\"vp9\"' }], audioCapabilities: [{ contentType: 'audio/webm; codecs=\"opus\"' }] }]; const ask = () => navigator.requestMediaKeySystemAccess('com.widevine.alpha', cfg).then((a) => a.createMediaKeys().then(() => { window.__eme = 'ok ' + a.keySystem; })).catch((e) => { window.__eme = 'no: ' + e.name + ' ' + e.message; setTimeout(ask, 2000); }); ask();</script>";

pub const FIRST: usize = 680;
pub const LAST: usize = 719;

thread_local! {
    /// A drag-region point of the first window (client layout pixels).
    static CAPTION: Cell<Option<(f64, f64)>> = const { Cell::new(None) };
    static TAB: Cell<u32> = const { Cell::new(0) };
    /// The new-tab page being timed, and when it was asked for.
    static NTP: Cell<Option<(u32, std::time::Instant)>> = const { Cell::new(None) };
}

pub fn step(app: &mut App, _target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let win = app.windows.get(&w)?;
    match n {
        // ── Title-bar right-click ───────────────────────────────────────────
        680 => {
            // Somewhere along the top bar the chrome marks as a drag region.
            let id = win.window.id();
            let (width, _) = win.window.content_size();
            let at = [12.0, 24.0, 40.0]
                .into_iter()
                .flat_map(|y| (0..((width as i32 - 160) / 16)).map(move |i| (80.0 + i as f64 * 16.0, y)))
                .find(|&(x, y)| ns_engine::caption_probe(id, x, y, false));
            CAPTION.with(|c| c.set(at));
            smoke.check("the chrome's drag region is the window's caption to the OS", at.is_some(), "no drag point in the top bar");
            schedule(app, 681, 100);
        }
        681 => {
            if let Some((x, y)) = CAPTION.with(Cell::get) {
                ns_engine::caption_probe(win.window.id(), x, y, true);
            }
            wait_for(app, smoke, 682, 4000, move |app, _| app.overlay_visible(w, "ctxmenu"));
        }
        682 => {
            smoke.check("a right-click on the drag region opens the chrome's menu", app.overlay_visible(w, "ctxmenu"), "no menu");
            app.dismiss_popups(w, None);
            let t = app.create_tab(w, &serve_page(EME), TabOpts { active: true, ..Default::default() })?;
            TAB.with(|c| c.set(t));
            probe_until(app, smoke, 684, 180_000, "eme", move |app| probe_tab(app, w, t, "eme", "window.__eme"), |v| v.as_str().is_some_and(|s| s.starts_with("ok")));
        }
        684 => {
            let v = probe_value(smoke, "eme").cloned().unwrap_or_default();
            let ok = v.as_str().is_some_and(|s| s.starts_with("ok"));
            // The CDM comes from the component updater (Google's servers): a
            // machine offline never gets it, which is not this build's fault.
            if ok || app.state.data_dir.join("engine").join("WidevineCdm").is_dir() {
                smoke.check("Widevine answers requestMediaKeySystemAccess (the CDM the component updater fetched)", ok, &v);
            } else {
                println!("  skip Widevine: the component updater has not fetched the CDM (offline?): {v}");
            }
            if let Some(x) = app.windows.get_mut(&w) {
                x.remove_tab(TAB.with(Cell::get));
            }
            schedule(app, 685, 300);
        }
        // ── Delta updates ───────────────────────────────────────────────────
        685 => {
            // A stand-in install that already has the locale (and an old exe
            // and UI file); never this build's own files.
            let fake = app.state.data_dir.join("delta-install");
            let _ = std::fs::remove_dir_all(&fake);
            let _ = std::fs::create_dir_all(fake.join("resources").join("renderer"));
            let _ = std::fs::create_dir_all(fake.join("locales"));
            let _ = std::fs::write(fake.join("northstar.exe"), b"old build");
            let _ = std::fs::write(fake.join("resources").join("renderer").join("ui.txt"), b"old ui");
            let _ = std::fs::write(fake.join("locales").join("en-US.pak"), b"same locale");
            let seen = Seen::default();
            SEEN.with(|s| *s.borrow_mut() = seen.clone());
            std::env::set_var("NORTHSTAR_UPDATE_FEED", serve_delta_release(DELTA_FILES, seen));
            std::env::set_var("NORTHSTAR_UPDATE_DIR", &fake);
            // Out of any earlier rehearsal's "ready", so a check may start.
            crate::features::update::on_event(app, _target, &UserEvent::Feature("update", "error".into(), json!({"error": "smoke reset"})));
            super::call(app, _target, w, "app:check-update", vec![]);
            wait_for(app, smoke, 686, 15_000, |app, _| matches!(crate::features::update::status(app)["status"].as_str(), Some("ready" | "error")));
        }
        686 => {
            let s = crate::features::update::status(app).clone();
            let seen = SEEN.with(|x| x.borrow().lock().map(|v| v.clone()).unwrap_or_default());
            let files: Vec<&String> = seen.iter().filter(|p| p.starts_with("/f/")).collect();
            smoke.check(
                "an update with a per-file manifest downloads only the changed files",
                s["status"] == "ready" && s["delta"] == true && files.len() == 2 && !seen.iter().any(|p| p == "/pkg.zip"),
                format!("{s} requests {seen:?}"),
            );
            let fake = app.state.data_dir.join("delta-install");
            let staged = fake.join(".update").join("99.1.0");
            let applied = crate::features::update::apply(&staged, &fake).is_ok()
                && std::fs::read(fake.join("northstar.exe")).ok().as_deref() == Some(&b"delta build"[..])
                && std::fs::read(fake.join("resources").join("renderer").join("ui.txt")).ok().as_deref() == Some(&b"new ui"[..])
                && std::fs::read(fake.join("locales").join("en-US.pak")).ok().as_deref() == Some(&b"same locale"[..]);
            smoke.check("and installing it leaves the unchanged files as they were", applied, staged.display());
            schedule(app, 687, 100);
        }
        // ── Startup and memory ──────────────────────────────────────────────
        687 => {
            let marks = app.ext.process.marks.clone();
            println!("  startup: {}", marks.iter().map(|(w, ms)| format!("{w} {ms:.0} ms")).collect::<Vec<_>>().join(", "));
            let has = |what: &str| marks.iter().any(|(w, ms)| *w == what && *ms > 0.0);
            smoke.check("startup is timed: the chrome's first paint and the first tab", has("chrome first paint") && has("first tab loaded"), format!("{marks:?}"));
            // Ctrl+T's new-tab page, from the press to its page loaded.
            let t = app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            NTP.with(|n| n.set(Some((t, std::time::Instant::now()))));
            wait_for(app, smoke, 694, 10_000, move |app, _| app.windows.get(&w).and_then(|x| x.tabs.get(&t)).is_some_and(|t| !t.loading && t.view.as_ref().and_then(|v| v.url().ok()).is_some_and(|u| u.contains("NewTab"))));
        }
        694 => {
            if let Some((t, at)) = NTP.with(Cell::get) {
                let ms = at.elapsed().as_secs_f64() * 1000.0;
                println!("  new-tab page: {ms:.0} ms from opening to loaded");
                smoke.check("a new tab's page loads", ms < 10_000.0, format!("{ms:.0} ms"));
                if let Some(x) = app.windows.get_mut(&w) {
                    x.remove_tab(t);
                }
            }
            measure_memory();
            wait_for(app, smoke, 688, 20_000, |_, _| MEM.with(|m| m.borrow().lock().map(|v| v.is_some()).unwrap_or(false)));
        }
        688 => {
            let before = take_memory();
            MEM_AT.with(|m| m.borrow_mut().push(before));
            // Four tabs on four sites (each its own renderer process).
            let mut tabs = Vec::new();
            for n in 1..5 {
                let url = serve_on(&format!("site{n}"), HEAVY);
                tabs.extend(app.create_tab(w, &url, TabOpts { active: true, ..Default::default() }));
            }
            // A tab in front is never slept: end on a blank one.
            app.create_tab(w, "home", TabOpts { active: true, ..Default::default() });
            HEAVY_TABS.with(|t| *t.borrow_mut() = tabs.clone());
            wait_for(app, smoke, 689, 20_000, move |app, _| tabs.iter().all(|&i| super::page_ready(app, w, i, "Smoke heavy page")));
        }
        689 => {
            // Let the pages settle before measuring.
            schedule(app, 690, 2000);
        }
        690 => {
            measure_memory();
            wait_for(app, smoke, 691, 20_000, |_, _| MEM.with(|m| m.borrow().lock().map(|v| v.is_some()).unwrap_or(false)));
        }
        691 => {
            let loaded = take_memory();
            MEM_AT.with(|m| m.borrow_mut().push(loaded));
            let tabs = HEAVY_TABS.with(|t| t.borrow().clone());
            let slept = tabs.iter().filter(|&&i| crate::features::session::sleep::unload(app, w, i)).count();
            smoke.check("background tabs can be slept", slept == tabs.len(), format!("{slept} of {}", tabs.len()));
            schedule(app, 692, 3000);
        }
        692 => {
            measure_memory();
            wait_for(app, smoke, 693, 20_000, |_, _| MEM.with(|m| m.borrow().lock().map(|v| v.is_some()).unwrap_or(false)));
        }
        693 => {
            let after = take_memory();
            let at = MEM_AT.with(|m| m.borrow().clone());
            let (before, loaded) = (at[0], at[1]);
            let per_tab = (loaded.0 - before.0) / 4.0;
            let back = (loaded.0 - after.0) / 4.0;
            println!(
                "  memory (private MB, all processes): {:.0} before, {:.0} with 4 more tabs ({per_tab:.0} each), {:.0} after sleeping them ({back:.0} back each); processes {} -> {} -> {}",
                before.0, loaded.0, after.0, before.1, loaded.1, after.1
            );
            smoke.check("sleeping a tab gives back most of its memory", per_tab > 0.0 && back >= per_tab * 0.6, format!("{per_tab:.0} MB a tab, {back:.0} MB back"));
            if let Some(x) = app.windows.get_mut(&w) {
                for i in HEAVY_TABS.with(|t| t.borrow().clone()) {
                    x.remove_tab(i);
                }
            }
            schedule(app, 695, 300);
        }
        // ── Screen-reader names ─────────────────────────────────────────────
        695 => {
            let t = app.create_tab(w, &serve_page(NAMED), TabOpts { active: true, ..Default::default() })?;
            TAB.with(|c| c.set(t));
            super::call(app, _target, w, "ctxmenu:open", vec![json!({"kind": "menu", "x": 120, "y": 200, "rows": [{"label": "Rename"}, {"label": "Close"}]})]);
            wait_for(app, smoke, 696, 10_000, move |app, _| super::page_ready(app, w, t, "Smoke named page") && app.overlay_visible(w, "ctxmenu"));
        }
        696 => {
            // What UI Automation reads for a plain window: its text. The
            // page is a child window of the browser window; panels are
            // popup windows it owns.
            let (pages, popups) = window_names(win.window.hwnd());
            smoke.check("a page's window is named after its page", pages.iter().any(|n| n == "Smoke named page"), format!("{pages:?}"));
            smoke.check("a panel's window is named for what it is", popups.iter().any(|n| n == "Context menu"), format!("{popups:?}"));
            // Past the fade (~120 ms), a shown panel is an ordinary window again.
            schedule(app, 697, 400);
        }
        697 => {
            let layered = crate::capture::visible_popups(windows::Win32::Foundation::HWND(win.window.hwnd() as _)).iter().any(|h| {
                use windows::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, GWL_EXSTYLE, WS_EX_LAYERED};
                // SAFETY: reads a window's style.
                let ex = unsafe { GetWindowLongPtrW(*h, GWL_EXSTYLE) };
                ex & WS_EX_LAYERED.0 as isize != 0
            });
            smoke.check("a shown panel's fade has finished (not left layered)", !layered, "still layered");
            app.dismiss_popups(w, None);
            if let Some(x) = app.windows.get_mut(&w) {
                x.remove_tab(TAB.with(Cell::get));
            }
            schedule(app, super::osr::FIRST, 300);
        }
        _ => return Some(1),
    }
    None
}
