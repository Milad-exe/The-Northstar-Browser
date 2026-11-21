//! Boots the real chrome page (renderer/Browser) on the engine with the real
//! bridge and preload.js, answering IPC minimally — a check of the engine's
//! plumbing (files, injection, IPC) on the product's own UI, before the
//! shell is ported. `NORTHSTAR_SHOTS=<dir>` saves a screenshot (Windows).
//!
//!   cargo run -p ns-engine --example chrome

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
};

use ns_engine::{Event, Host, IpcKind, Placement, ViewOpts, WinId};
use serde_json::{json, Value};

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap()
}

fn mime(p: &str) -> &'static str {
    match p.rsplit('.').next().unwrap_or("") {
        "html" => "text/html",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn wrap_preload(name: &str) -> String {
    let src = std::fs::read_to_string(root().join("preload").join(name)).unwrap_or_default();
    let src = src.replace("location.protocol === 'file:'", "(location.protocol === 'file:' || location.origin === 'northstar://app')");
    format!("(function(require, process, __dirname){{\ntry {{\n{src}\n}} catch (e) {{ console.error('[preload {name}]', e); }}\n}})(window.__nsBridge.require, window.__nsBridge.process, '/preload');")
}

struct Demo {
    win: Option<WinId>,
    channels: BTreeMap<String, usize>,
    settings: Value,
}

impl Host for Demo {
    fn handle(&mut self, ev: Event) {
        match ev {
            Event::Ready => {
                let win = ns_engine::create_window(1280.0, 820.0, "Northstar");
                self.win = Some(win);
                ns_engine::create_view(
                    win,
                    ViewOpts {
                        placement: Placement::Chrome,
                        url: ns_engine::url("renderer/Browser/index.html"),
                        preload: wrap_preload("preload.js"),
                        ..Default::default()
                    },
                );
                ns_engine::post_delayed(6000, move || {
                    #[cfg(target_os = "windows")]
                    if let (Ok(dir), Some(h)) = (std::env::var("NORTHSTAR_SHOTS"), ns_engine::native_handle(win)) {
                        shot::save(h, &Path::new(&dir).join("cef-real-chrome.png"));
                    }
                    ns_engine::close_window(win);
                });
            }
            Event::Ipc { kind, channel, trusted, token, .. } => {
                *self.channels.entry(channel.clone()).or_default() += 1;
                let v = match channel.as_str() {
                    "ipc-guard:is-internal" => json!(trusted),
                    "settings-get-sync" | "settings-get" | "getSettings" => self.settings.clone(),
                    "i18n-sync" => serde_json::from_str(&std::fs::read_to_string(root().join("locales/en.json")).unwrap_or_default()).unwrap_or(json!({})),
                    "is-private-window-sync" | "isPrivateWindow" => json!(false),
                    "get-platform" | "platform-sync" => json!("win32"),
                    _ => Value::Null,
                };
                if kind != IpcKind::Send {
                    ns_engine::reply(token, Ok(v));
                }
            }
            Event::Title(_, t) => println!("  title: {t}"),
            Event::WindowCloseRequested(_) => {
                println!("  ipc channels used by the chrome while booting: {}", self.channels.len());
                println!("  {}", self.channels.keys().cloned().collect::<Vec<_>>().join(", "));
                ns_engine::quit();
            }
            _ => {}
        }
    }
}

#[cfg(target_os = "windows")]
mod shot {
    pub fn save(hwnd: usize, out: &std::path::Path) {
        use windows::Win32::{
            Foundation::{HWND, RECT},
            Graphics::Gdi::*,
            Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS},
            UI::WindowsAndMessaging::GetClientRect,
        };
        unsafe {
            let hwnd = HWND(hwnd as _);
            let mut rc = RECT::default();
            if GetClientRect(hwnd, &mut rc).is_err() {
                return;
            }
            let (w, h) = (rc.right - rc.left, rc.bottom - rc.top);
            let screen = GetDC(Some(hwnd));
            let mem = CreateCompatibleDC(Some(screen));
            let bmp = CreateCompatibleBitmap(screen, w, h);
            let old = SelectObject(mem, bmp.into());
            let _ = PrintWindow(hwnd, mem, PRINT_WINDOW_FLAGS(3));
            let mut info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
                ..Default::default()
            };
            let mut buf = vec![0u8; (w * h * 4) as usize];
            GetDIBits(mem, bmp, 0, h as u32, Some(buf.as_mut_ptr() as _), &mut info, DIB_RGB_COLORS);
            SelectObject(mem, old);
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem);
            ReleaseDC(Some(hwnd), screen);
            for px in buf.chunks_exact_mut(4) {
                px.swap(0, 2);
                px[3] = 255;
            }
            if let Ok(f) = std::fs::File::create(out) {
                let mut enc = png::Encoder::new(std::io::BufWriter::new(f), w as u32, h as u32);
                enc.set_color(png::ColorType::Rgba);
                enc.set_depth(png::BitDepth::Eight);
                if let Ok(mut wr) = enc.write_header() {
                    let _ = wr.write_image_data(&buf);
                }
                println!("  shot {}", out.display());
            }
        }
    }
}

fn main() {
    let root = root();
    let vendor = root.join("rust/crates/ns-app/assets/vendor/purify.min.js");
    let assets: ns_engine::Assets = Arc::new(move |rel: &str| {
        let rel = rel.trim_start_matches('/');
        if rel == "node_modules/dompurify/dist/purify.min.js" {
            return std::fs::read(&vendor).ok().map(|b| (mime(rel).to_string(), b));
        }
        if !["renderer/", "locales/", "icons/"].iter().any(|p| rel.starts_with(p)) || rel.contains("..") {
            return None;
        }
        std::fs::read(root.join(rel)).ok().map(|b| (mime(rel).to_string(), b))
    });
    let bridge = std::fs::read_to_string(self::root().join("rust/crates/ns-app/assets/bridge.js"))
        .unwrap_or_default()
        .replace("(window.location.protocol === 'https:' ? 'https' : 'http') + '://nsipc.localhost/'", "'northstar://app/__ipc/'");
    let data = std::env::temp_dir().join(format!("ns-engine-chrome-{}", std::process::id()));
    let config = ns_engine::Config { data_dir: data.clone(), assets, bridge, switches: vec![], user_agent_product: None };
    let code = ns_engine::run(config, || {
        Box::new(Demo { win: None, channels: BTreeMap::new(), settings: json!({"theme": "default", "tabBarSide": "side", "sidebarWidth": 256}) })
    });
    let _ = std::fs::remove_dir_all(&data);
    std::process::exit(code);
}
