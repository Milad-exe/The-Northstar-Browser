//! Can a page be clipped for real? A browser made as a native child window
//! of a browser window (not a Views view), with a rounded window region,
//! then a screen capture of the result to `clip.png` in the temp folder.
//!
//!   cargo run -p ns-engine --example clip

use std::sync::Arc;

use ns_engine::{Event, Host, Placement, ViewOpts, WinId};

fn page(bg: &str, text: &str) -> String {
    format!("data:text/html,<body style='margin:0;background:{bg};color:white;font:24px sans-serif;display:grid;place-items:center;height:100vh'>{text}</body>")
}

struct Check {
    win: Option<WinId>,
    step: u32,
}

impl Host for Check {
    fn handle(&mut self, ev: Event) {
        match ev {
            Event::Ready => {
                let win = ns_engine::create_window(900.0, 600.0, "clip");
                self.win = Some(win);
                ns_engine::create_view(win, ViewOpts { placement: Placement::Chrome, url: page("%23c0392b", ""), ..Default::default() });
                ns_engine::post_delayed(1500, || ns_engine::wake(Box::new(())));
            }
            Event::User(_) => {
                let win = self.win.unwrap();
                self.step += 1;
                #[cfg(windows)]
                match self.step {
                    1 => {
                        let h = ns_engine::native_handle(win).unwrap();
                        os::child_browser(h, &page("%232c3e50", "a child-window page"));
                    }
                    2 => {
                        let h = ns_engine::native_handle(win).unwrap();
                        os::round_children(h);
                    }
                    3 => {
                        let h = ns_engine::native_handle(win).unwrap();
                        os::capture(h, &std::env::temp_dir().join("clip.png"));
                    }
                    _ => {
                        ns_engine::close_window(win);
                        return;
                    }
                }
                ns_engine::post_delayed(1500, || ns_engine::wake(Box::new(())));
            }
            Event::WindowCloseRequested(_) => ns_engine::quit(),
            _ => {}
        }
    }
}

#[cfg(windows)]
mod os {
    use cef::*;
    use windows::{
        core::BOOL,
        Win32::{
            Foundation::{HWND, LPARAM, RECT},
            Graphics::Gdi::*,
            UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::{EnumChildWindows, GetClassNameW, GetParent, GetWindowRect}},
        },
    };

    pub fn child_browser(parent: usize, url: &str) {
        let scale = unsafe { GetDpiForWindow(HWND(parent as _)) } as f64 / 96.0;
        let px = |v: f64| (v * scale) as i32;
        let mut info = WindowInfo::default().set_as_child(cef::sys::HWND(parent as _), &cef::Rect { x: px(200.0), y: px(120.0), width: px(500.0), height: px(360.0) });
        info.runtime_style = RuntimeStyle::ALLOY;
        let r = browser_host_create_browser(Some(&info), None, Some(&CefString::from(url)), Some(&BrowserSettings::default()), None, None);
        println!("  child browser requested: {r}");
    }

    /// Round every direct browser child of `parent` with a window region.
    pub fn round_children(parent: usize) {
        unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
            let mut name = [0u16; 64];
            let n = GetClassNameW(h, &mut name);
            let class = String::from_utf16_lossy(&name[..n as usize]);
            if GetParent(h).ok().map(|p| p.0 as isize) == Some(l.0) && class == "CefBrowserWindow" {
                let mut r = RECT::default();
                let _ = GetWindowRect(h, &mut r);
                let scale: f64 = GetDpiForWindow(h) as f64 / 96.0;
                let radius = (10.0 * scale * 2.0).round() as i32;
                let rgn = CreateRoundRectRgn(0, 0, r.right - r.left + 1, r.bottom - r.top + 1, radius, radius);
                let ok = SetWindowRgn(h, Some(rgn), true);
                println!("  rounded {class} ({}x{}): {ok}", r.right - r.left, r.bottom - r.top);
            }
            BOOL(1)
        }
        unsafe {
            let _ = EnumChildWindows(Some(HWND(parent as _)), Some(each), LPARAM(parent as isize));
        }
    }

    pub fn capture(h: usize, out: &std::path::Path) {
        unsafe {
            let mut rc = RECT::default();
            let _ = GetWindowRect(HWND(h as _), &mut rc);
            let (w, hgt) = (rc.right - rc.left, rc.bottom - rc.top);
            let screen = GetDC(None);
            let mem = CreateCompatibleDC(Some(screen));
            let bmp = CreateCompatibleBitmap(screen, w, hgt);
            let old = SelectObject(mem, bmp.into());
            let _ = BitBlt(mem, 0, 0, w, hgt, Some(screen), rc.left, rc.top, SRCCOPY);
            let mut info = BITMAPINFO { bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -hgt, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() }, ..Default::default() };
            let mut buf = vec![0u8; (w * hgt * 4) as usize];
            GetDIBits(mem, bmp, 0, hgt as u32, Some(buf.as_mut_ptr() as _), &mut info, DIB_RGB_COLORS);
            SelectObject(mem, old);
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);
            for px in buf.chunks_mut(4) {
                px.swap(0, 2);
                px[3] = 255;
            }
            let f = std::fs::File::create(out).unwrap();
            let mut e = png::Encoder::new(std::io::BufWriter::new(f), w as u32, hgt as u32);
            e.set_color(png::ColorType::Rgba);
            e.set_depth(png::BitDepth::Eight);
            e.write_header().unwrap().write_image_data(&buf).unwrap();
            println!("  saved {}", out.display());
        }
    }
}

fn main() {
    let assets: ns_engine::Assets = Arc::new(|_| None);
    let data = std::env::temp_dir().join(format!("ns-engine-clip-{}", std::process::id()));
    let code = ns_engine::run(ns_engine::Config::new(data.clone(), assets, String::new()), || Box::new(Check { win: None, step: 0 }));
    let _ = std::fs::remove_dir_all(&data);
    std::process::exit(code);
}
