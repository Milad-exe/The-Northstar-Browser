//! Can a panel have rounded corners? A browser view in a popup window (a
//! real native window) over a browser window, rounded by the OS, then a
//! screen capture of the result to `rounded.png` in the temp folder.
//!
//!   cargo run -p ns-engine --example rounded

use std::sync::Arc;

use ns_engine::{Event, Host, Placement, Rect, ViewOpts, WinId};

fn page(bg: &str, text: &str) -> String {
    format!("data:text/html,<body style='margin:0;background:{bg};color:white;font:24px sans-serif;display:grid;place-items:center;height:100vh'>{text}</body>")
}

struct Check {
    win: Option<WinId>,
    popup: Option<u32>,
    step: u32,
}

impl Host for Check {
    fn handle(&mut self, ev: Event) {
        match ev {
            Event::Ready => {
                let win = ns_engine::create_window(900.0, 600.0, "rounded");
                self.win = Some(win);
                ns_engine::create_view(win, ViewOpts { placement: Placement::Chrome, url: page("%23c0392b", "the window"), ..Default::default() });
                ns_engine::post_delayed(1500, || ns_engine::wake(Box::new(())));
            }
            Event::User(_) => {
                let win = self.win.unwrap();
                self.step += 1;
                match self.step {
                    1 => {
                        let (x, y) = ns_engine::window_origin(win);
                        println!("  before: window active {}", ns_engine::window_active(win));
                        let act = std::env::var("ACTIVATE").is_ok();
                        self.popup = ns_engine::create_popup(win, &page("%232c3e50", "a popup"), Rect { x: x + 200.0, y: y + 150.0, w: 360.0, h: 220.0 }, act);
                        println!("  popup made: {:?} (activatable {act})", self.popup);
                    }
                    2 => {
                        println!("  after: window active {}, popup active {}", ns_engine::window_active(win), self.popup.map(ns_engine::popup_active).unwrap_or(false));
                        #[cfg(windows)]
                        if let Some(h) = self.popup.and_then(ns_engine::popup_handle) {
                            os::round(h);
                        }
                    }
                    3 => {
                        #[cfg(windows)]
                        if let Some(h) = ns_engine::native_handle(win) {
                            os::capture(h, &std::env::temp_dir().join("rounded.png"));
                        }
                    }
                    _ => {
                        if let Some(p) = self.popup {
                            ns_engine::close_popup(p);
                        }
                        ns_engine::close_window(win);
                        return;
                    }
                }
                ns_engine::post_delayed(1200, || ns_engine::wake(Box::new(())));
            }
            Event::WindowCloseRequested(_) => ns_engine::quit(),
            _ => {}
        }
    }
}

#[cfg(windows)]
mod os {
    use windows::Win32::{
        Foundation::{HWND, RECT},
        Graphics::{Dwm::*, Gdi::*},
        UI::WindowsAndMessaging::GetWindowRect,
    };

    pub fn round(h: usize) {
        let hwnd = HWND(h as _);
        let pref = DWMWCP_ROUND;
        let r = unsafe { DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &pref as *const _ as _, std::mem::size_of_val(&pref) as u32) };
        println!("  DWM corner preference: {r:?}");
    }

    /// What is on screen over the window (popups included).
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
    let data = std::env::temp_dir().join(format!("ns-engine-rounded-{}", std::process::id()));
    let code = ns_engine::run(ns_engine::Config::new(data.clone(), assets, String::new()), || Box::new(Check { win: None, popup: None, step: 0 }));
    let _ = std::fs::remove_dir_all(&data);
    std::process::exit(code);
}
