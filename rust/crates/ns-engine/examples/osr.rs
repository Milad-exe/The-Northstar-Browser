//! Off-screen page views: a windowless page composited over the chrome with
//! anti-aliased rounded corners (see src/osr.rs). Checks the corner on
//! screen, then measures frames while the page animates.
//!
//!   cargo run -p ns-engine --example osr
//!   NORTHSTAR_OSR_SHARED=1 … (D3D11 shared textures instead of BGRA buffers;
//!   needs a working GPU process)

use std::sync::Arc;

use ns_engine::{Event, Host, Placement, Rect, ViewOpts, WinId};

const PAGE: Rect = Rect { x: 200.0, y: 120.0, w: 500.0, h: 360.0 };
const RADIUS: f64 = 10.0;

fn page(bg: &str, body: &str) -> String {
    format!("data:text/html,<body style='margin:0;background:{bg};color:white;font:24px sans-serif;display:grid;place-items:center;height:100vh;overflow:hidden'>{body}</body>")
}

struct Check {
    win: Option<WinId>,
    step: u32,
    failed: bool,
    cpu0: (u64, std::time::Instant, (u64, u64, f64)),
}

impl Host for Check {
    fn handle(&mut self, ev: Event) {
        match ev {
            Event::Ready => {
                let win = ns_engine::create_window(900.0, 600.0, "osr");
                self.win = Some(win);
                ns_engine::create_view(win, ViewOpts { placement: Placement::Chrome, url: page("%23c0392b", ""), ..Default::default() });
                // A spinning box keeps the page drawing frames.
                let spin = "<div style='width:120px;height:120px;background:white;animation:s 1s linear infinite'></div><style>@keyframes s{to{transform:rotate(360deg)}}</style>";
                if let Some(v) = ns_engine::create_view(win, ViewOpts { placement: Placement::Page, url: page("%232c3e50", spin), background: 0xff2c3e50, ..Default::default() }) {
                    ns_engine::set_bounds(v, PAGE);
                    ns_engine::set_corner_radius(v, RADIUS);
                }
                println!("  off-screen pages: {}", ns_engine::osr_enabled());
                ns_engine::post_delayed(2500, || ns_engine::wake(Box::new(())));
            }
            Event::User(_) => {
                let win = self.win.unwrap();
                self.step += 1;
                #[cfg(windows)]
                match self.step {
                    1 => {
                        let h = ns_engine::native_handle(win).unwrap();
                        self.failed |= !os::check_corner(h, PAGE, RADIUS);
                        self.cpu0 = (os::cpu_us(), std::time::Instant::now(), ns_engine::osr_stats());
                    }
                    2 => {
                        let (cpu, at, (n0, a0, _)) = self.cpu0;
                        let secs = at.elapsed().as_secs_f64();
                        let (n, a, mean) = ns_engine::osr_stats();
                        let frames = n - n0;
                        println!(
                            "  {frames} frames in {secs:.1} s ({:.0} fps), {} as shared textures; {mean:.0} µs to present one; browser process CPU {:.1} %",
                            frames as f64 / secs,
                            a - a0,
                            (os::cpu_us() - cpu) as f64 / (secs * 1e6) * 100.0
                        );
                        self.failed |= frames < 30;
                    }
                    _ => {
                        println!("  → {}", if self.failed { "FAILED" } else { "ok" });
                        ns_engine::close_window(win);
                        return;
                    }
                }
                ns_engine::post_delayed(3000, || ns_engine::wake(Box::new(())));
            }
            Event::WindowCloseRequested(_) => ns_engine::quit(),
            _ => {}
        }
    }
}

#[cfg(windows)]
mod os {
    use ns_engine::Rect;
    use windows::Win32::{
        Foundation::{FILETIME, HWND, POINT},
        Graphics::Gdi::*,
        System::Threading::{GetCurrentProcess, GetProcessTimes},
        UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::{SetWindowPos, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE}},
    };

    /// What is on screen over the window's client area, as a PNG.
    fn save(hw: HWND, out: &std::path::Path) {
        use windows::Win32::{Foundation::RECT, UI::WindowsAndMessaging::GetClientRect};
        unsafe {
            let mut rc = RECT::default();
            let _ = GetClientRect(hw, &mut rc);
            let (w, h) = (rc.right, rc.bottom);
            let mut o = POINT::default();
            let _ = ClientToScreen(hw, &mut o);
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
            let Ok(f) = std::fs::File::create(out) else { return };
            let mut e = png::Encoder::new(std::io::BufWriter::new(f), w as u32, h as u32);
            e.set_color(png::ColorType::Rgba);
            e.set_depth(png::BitDepth::Eight);
            if let Ok(mut wr) = e.write_header() {
                let _ = wr.write_image_data(&buf);
            }
            println!("  saved {}", out.display());
        }
    }

    /// User + kernel time of this (the browser) process, µs.
    pub fn cpu_us() -> u64 {
        let (mut a, mut b, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        unsafe {
            let _ = GetProcessTimes(GetCurrentProcess(), &mut a, &mut b, &mut k, &mut u);
        }
        let t = |f: FILETIME| ((f.dwHighDateTime as u64) << 32 | f.dwLowDateTime as u64) / 10;
        t(k) + t(u)
    }

    /// The page's top-left corner on screen: along the arc, pixels part
    /// page and part chrome (anti-aliased) — a region clip has none.
    pub fn check_corner(h: usize, page: Rect, radius: f64) -> bool {
        unsafe {
            let hw = HWND(h as _);
            let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
            let _ = SetWindowPos(hw, Some(HWND_TOPMOST), 0, 0, 0, 0, flags);
            std::thread::sleep(std::time::Duration::from_millis(300));
            let s = GetDpiForWindow(hw) as f64 / 96.0;
            let r = (radius * s).round() as i32;
            let mut o = POINT { x: (page.x * s).round() as i32, y: (page.y * s).round() as i32 };
            let _ = ClientToScreen(hw, &mut o);
            let dc = GetDC(None);
            let px = |x: i32, y: i32| {
                let c = GetPixel(dc, o.x + x, o.y + y).0;
                ((c & 0xff) as i32, ((c >> 8) & 0xff) as i32, ((c >> 16) & 0xff) as i32)
            };
            let chrome = px(0, 0);
            let inside = px(r * 2, r * 2);
            // Pixels on the arc (distance from the centre ≈ r).
            let (mut blended, mut total) = (0, 0);
            for y in 0..r {
                for x in 0..r {
                    let (dx, dy) = (x as f64 + 0.5 - r as f64, y as f64 + 0.5 - r as f64);
                    if ((dx * dx + dy * dy).sqrt() - r as f64).abs() > 0.5 {
                        continue;
                    }
                    total += 1;
                    let c = px(x, y);
                    let near = |a: (i32, i32, i32), b: (i32, i32, i32)| (a.0 - b.0).abs() + (a.1 - b.1).abs() + (a.2 - b.2).abs() <= 12;
                    if !near(c, chrome) && !near(c, inside) {
                        blended += 1;
                    }
                }
            }
            ReleaseDC(None, dc);
            save(hw, &std::env::temp_dir().join("osr.png"));
            let _ = SetWindowPos(hw, Some(HWND_NOTOPMOST), 0, 0, 0, 0, flags);
            println!("  corner: chrome {chrome:?}, page {inside:?}; {blended} of {total} arc pixels blended");
            blended * 2 >= total && total > 0
        }
    }
}

fn main() {
    let assets: ns_engine::Assets = Arc::new(|_| None);
    let data = std::env::temp_dir().join(format!("ns-engine-osr-{}", std::process::id()));
    let mut config = ns_engine::Config::new(data.clone(), assets, String::new());
    config.osr = true;
    let code = ns_engine::run(config, || Box::new(Check { win: None, step: 0, failed: false, cpu0: (0, std::time::Instant::now(), (0, 0, 0.0)) }));
    let _ = std::fs::remove_dir_all(&data);
    std::process::exit(code);
}
