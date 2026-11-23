//! Smoke steps for small gaps: a right-click on the title bar's drag region
//! opens the chrome's menu, not the OS's; Widevine content decryption works;
//! an update whose release has a per-file manifest downloads only the files
//! that changed.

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
            schedule(app, super::real_input::FIRST, 300);
        }
        _ => return Some(1),
    }
    None
}
