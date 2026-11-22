//! Can the page card look rounded? A page view in the page layer, corner
//! caps over its corners in the chrome's colour, a popup over one corner
//! (it must stay above the cap), then a screen capture: the card's corner
//! pixels must be the chrome's colour, its edges the page's, and the popup
//! must show over its cap; a press on a corner must reach the window. Saves `corners.png` in the temp folder.
//!
//!   cargo run -p ns-engine --example corners

use std::sync::Arc;

use ns_engine::{CardCorners, Event, Host, Placement, Rect, ViewOpts, WinId};

fn page(bg: &str) -> String {
    format!("data:text/html,<body style='margin:0;background:{bg}'></body>")
}

const CARD: Rect = Rect { x: 120.0, y: 80.0, w: 600.0, h: 400.0 };
const SHELL: u32 = 0xff2a_4d7a;

struct Check {
    win: Option<WinId>,
    popup: Option<u32>,
    step: u32,
    failed: bool,
}

impl Host for Check {
    fn handle(&mut self, ev: Event) {
        match ev {
            Event::Ready => {
                let win = ns_engine::create_window(900.0, 600.0, "corners");
                self.win = Some(win);
                ns_engine::create_view(win, ViewOpts { placement: Placement::Chrome, url: page("%232a4d7a"), ..Default::default() });
                let v = ns_engine::create_view(win, ViewOpts { placement: Placement::Page, url: page("%23f0f0f0"), visible: true, ..Default::default() }).unwrap();
                ns_engine::set_bounds(v, CARD);
                ns_engine::post_delayed(2500, || ns_engine::wake(Box::new(())));
            }
            Event::User(_) => {
                let win = self.win.unwrap();
                self.step += 1;
                match self.step {
                    1 => ns_engine::set_page_corners(win, &[CardCorners { rect: CARD, behind: [SHELL; 4] }], 10.0),
                    2 => {
                        #[cfg(windows)]
                        {
                            self.failed |= !os::check(win, false);
                        }
                        // A popup over the bottom-right corner, made after the caps.
                        let (x, y) = ns_engine::window_origin(win);
                        let r = Rect { x: x + CARD.x + CARD.w - 60.0, y: y + CARD.y + CARD.h - 20.0, w: 120.0, h: 80.0 };
                        self.popup = ns_engine::create_popup(win, &page("%23c0392b"), r, false);
                    }
                    3 => {
                        #[cfg(windows)]
                        {
                            self.failed |= !os::check(win, true);
                        }
                    }
                    _ => {
                        if let Some(p) = self.popup {
                            ns_engine::close_popup(p);
                        }
                        println!("{}", if self.failed { "  → FAILED" } else { "  → ok" });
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
        Foundation::{HWND, POINT},
        Graphics::Gdi::*,
    };

    use super::CARD;

    /// What is on screen over the window's client area (layered windows
    /// included: PrintWindow would leave them out).
    fn grab(hwnd: HWND, w: i32, h: i32) -> Vec<u8> {
        unsafe {
            let mut o = POINT::default();
            let _ = ClientToScreen(hwnd, &mut o);
            let screen = GetDC(None);
            let mem = CreateCompatibleDC(Some(screen));
            let bmp = CreateCompatibleBitmap(screen, w, h);
            let old = SelectObject(mem, bmp.into());
            let _ = BitBlt(mem, 0, 0, w, h, Some(screen), o.x, o.y, SRCCOPY);
            let mut info = BITMAPINFO { bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() }, ..Default::default() };
            let mut buf = vec![0u8; (w * h * 4) as usize];
            GetDIBits(mem, bmp, 0, h as u32, Some(buf.as_mut_ptr() as _), &mut info, DIB_RGB_COLORS);
            SelectObject(mem, old);
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);
            for px in buf.chunks_mut(4) {
                px.swap(0, 2);
                px[3] = 255;
            }
            buf
        }
    }

    pub fn check(win: ns_engine::WinId, popup: bool) -> bool {
        let hwnd = HWND(ns_engine::native_handle(win).unwrap() as _);
        let s = ns_engine::scale_factor(win);
        let (w, h) = ((900.0 * s) as i32, (600.0 * s) as i32);
        let buf = grab(hwnd, w, h);
        let at = |x: f64, y: f64| {
            let (x, y) = ((x * s) as i32, (y * s) as i32);
            let i = ((y * w + x) * 4) as usize;
            (buf[i], buf[i + 1], buf[i + 2])
        };
        let near = |a: (u8, u8, u8), b: (u8, u8, u8)| (a.0 as i32 - b.0 as i32).abs() < 12 && (a.1 as i32 - b.1 as i32).abs() < 12 && (a.2 as i32 - b.2 as i32).abs() < 12;
        let (shell, paper, red) = ((0x2a, 0x4d, 0x7a), (0xf0, 0xf0, 0xf0), (0xc0, 0x39, 0x2b));
        let (l, t, r, b) = (CARD.x, CARD.y, CARD.x + CARD.w, CARD.y + CARD.h);
        let corners = [at(l + 0.5, t + 0.5), at(r - 1.5, t + 0.5), at(l + 0.5, b - 1.5)];
        let edges = [at(l + 30.0, t + 0.5), at(l + 0.5, t + 30.0), at(r - 1.5, b - 30.0), at(l + 10.0, t + 10.0)];
        let br = at(r - 1.5, b - 1.5);
        let mut ok = corners.iter().all(|c| near(*c, shell)) && edges.iter().all(|c| near(*c, paper));
        ok &= if popup { near(br, red) } else { near(br, shell) };
        println!("  {}: corners {corners:?}, edges {edges:?}, bottom-right {br:?} → {}", if popup { "with a popup" } else { "caps" }, if ok { "ok" } else { "wrong" });
        if popup {
            save(&buf, w, h);
        } else {
            ok &= click_through(hwnd, s);
        }
        ok
    }

    /// Whether a press at the card's top-left corner reaches the browser
    /// window rather than a cap.
    fn click_through(owner: HWND, s: f64) -> bool {
        use windows::Win32::UI::WindowsAndMessaging::*;
        unsafe {
            let mut p = POINT { x: (CARD.x * s) as i32 + 1, y: (CARD.y * s) as i32 + 1 };
            let _ = ClientToScreen(owner, &mut p);
            let hit = WindowFromPoint(p);
            let top = GetAncestor(hit, GA_ROOT);
            let mut name = [0u16; 64];
            let n = GetClassNameW(hit, &mut name);
            println!("  press at the corner reaches {}", String::from_utf16_lossy(&name[..n as usize]));
            top == owner
        }
    }

    fn save(buf: &[u8], w: i32, h: i32) {
        let out = std::env::temp_dir().join("corners.png");
        let f = std::fs::File::create(&out).unwrap();
        let mut e = png::Encoder::new(std::io::BufWriter::new(f), w as u32, h as u32);
        e.set_color(png::ColorType::Rgba);
        e.set_depth(png::BitDepth::Eight);
        e.write_header().unwrap().write_image_data(buf).unwrap();
        println!("  saved {}", out.display());
    }
}

fn main() {
    let assets: ns_engine::Assets = Arc::new(|_| None);
    let data = std::env::temp_dir().join(format!("ns-engine-corners-{}", std::process::id()));
    let code = ns_engine::run(ns_engine::Config::new(data.clone(), assets, String::new()), || Box::new(Check { win: None, popup: None, step: 0, failed: false }));
    let _ = std::fs::remove_dir_all(&data);
    std::process::exit(code);
}
