//! Window screenshots for the smoke run (`NORTHSTAR_SHOTS=<dir>`): the whole
//! composited window — chrome, page views, and the overlays' popup windows
//! over it — as PNG. (Popups come out square and the page card's corner
//! caps are left out: the OS composes those on screen. `screen_png` takes
//! what is on screen instead.) Windows are named by their raw handle
//! (`Window::hwnd`).

use std::path::Path;

use windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{
        CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC, SelectObject,
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    },
    Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS},
    UI::WindowsAndMessaging::{EnumWindows, GetClientRect, GetWindow, GetWindowLongW, GetWindowRect, IsWindowVisible, GWL_EXSTYLE, GW_OWNER, WS_EX_TRANSPARENT},
};

/// PW_RENDERFULLCONTENT: include DirectComposition content (the webviews).
const PW_RENDERFULLCONTENT: u32 = 2;

pub fn window_png(hwnd: isize, out: &Path) -> Result<(), String> {
    let (w, h, buf) = window_rgba(hwnd)?;
    save_png(&buf, w, h, out)
}

/// What is on screen over the window's client area — everything over it
/// included (the page card's corner caps, the popups as the OS rounds
/// them). The window is lifted above other programs' windows for the
/// capture. `NORTHSTAR_SHOTS_SCREEN=1` makes the smoke run's shots use this.
pub fn screen_png(hwnd: isize, out: &Path) -> Result<(), String> {
    let (w, h, buf) = screen_rgba(hwnd)?;
    save_png(&buf, w, h, out)
}

/// [`screen_png`]'s pixels as RGBA.
pub fn screen_rgba(hwnd: isize) -> Result<(u32, u32, Vec<u8>), String> {
    let hwnd = HWND(hwnd as _);
    use windows::Win32::{
        Foundation::POINT,
        Graphics::Gdi::{BitBlt, ClientToScreen, SRCCOPY},
        UI::WindowsAndMessaging::{SetWindowPos, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE},
    };
    let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
    unsafe {
        let (w, h) = client_size(hwnd)?;
        if let Err(e) = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, flags) {
            log::warn!("capture: lifting the window: {e}");
        }
        // A few frames for the compositor to show it.
        std::thread::sleep(std::time::Duration::from_millis(250));
        let mut o = POINT::default();
        let _ = ClientToScreen(hwnd, &mut o);
        let screen = GetDC(None);
        let mem = CreateCompatibleDC(Some(screen));
        let bmp = CreateCompatibleBitmap(screen, w, h);
        let old = SelectObject(mem, bmp.into());
        let ok = BitBlt(mem, 0, 0, w, h, Some(screen), o.x, o.y, SRCCOPY).is_ok();
        let buf = read_bits(mem, bmp, w, h);
        if let Err(e) = SetWindowPos(hwnd, Some(HWND_NOTOPMOST), 0, 0, 0, 0, flags) {
            log::warn!("capture: lowering the window: {e}");
        }
        SelectObject(mem, old);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        match buf {
            Some(buf) if ok => Ok((w as u32, h as u32, buf)),
            _ => Err("screen capture failed".into()),
        }
    }
}

/// The composited window (PrintWindow, popups drawn over it) as RGBA.
pub fn window_rgba(hwnd: isize) -> Result<(u32, u32, Vec<u8>), String> {
    let hwnd = HWND(hwnd as _);
    unsafe {
        let (w, h) = client_size(hwnd)?;
        let screen = GetDC(Some(hwnd));
        let mem = CreateCompatibleDC(Some(screen));
        let bmp = CreateCompatibleBitmap(screen, w, h);
        let old = SelectObject(mem, bmp.into());
        let ok = PrintWindow(hwnd, mem, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT | 1)).as_bool();
        draw_popups(hwnd, mem);
        let buf = read_bits(mem, bmp, w, h);
        SelectObject(mem, old);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem);
        ReleaseDC(Some(hwnd), screen);
        match buf {
            Some(buf) if ok => Ok((w as u32, h as u32, buf)),
            _ => Err("PrintWindow failed".into()),
        }
    }
}

unsafe fn client_size(hwnd: HWND) -> Result<(i32, i32), String> {
    let mut rc = RECT::default();
    GetClientRect(hwnd, &mut rc).map_err(|e| e.to_string())?;
    let (w, h) = (rc.right - rc.left, rc.bottom - rc.top);
    if w <= 0 || h <= 0 {
        return Err("empty window".into());
    }
    Ok((w, h))
}

/// A bitmap's pixels as opaque RGBA, top row first.
unsafe fn read_bits(dc: windows::Win32::Graphics::Gdi::HDC, bmp: windows::Win32::Graphics::Gdi::HBITMAP, w: i32, h: i32) -> Option<Vec<u8>> {
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut buf = vec![0u8; (w * h * 4) as usize];
    if GetDIBits(dc, bmp, 0, h as u32, Some(buf.as_mut_ptr() as _), &mut info, DIB_RGB_COLORS) == 0 {
        return None;
    }
    for px in buf.chunks_exact_mut(4) {
        px.swap(0, 2);
        px[3] = 255;
    }
    Some(buf)
}

fn save_png(buf: &[u8], w: u32, h: u32, out: &Path) -> Result<(), String> {
    let file = std::fs::File::create(out).map_err(|e| e.to_string())?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(file), w, h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    let mut wr = enc.write_header().map_err(|e| e.to_string())?;
    wr.write_image_data(buf).map_err(|e| e.to_string())
}

/// The overlays' popup windows `owner` shows now, top first (not the page
/// card's corner caps: those are click-through).
pub fn visible_popups(owner: isize) -> Vec<isize> {
    owned_popups(HWND(owner as _)).into_iter().map(|h| h.0 as isize).collect()
}

fn owned_popups(owner: HWND) -> Vec<HWND> {
    use windows::{core::BOOL, Win32::Foundation::LPARAM};
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        let list = &mut *(l.0 as *mut (HWND, Vec<HWND>));
        let caps = (GetWindowLongW(h, GWL_EXSTYLE) as u32 & WS_EX_TRANSPARENT.0) != 0;
        if GetWindow(h, GW_OWNER).ok() == Some(list.0) && IsWindowVisible(h).as_bool() && !caps {
            list.1.push(h);
        }
        BOOL(1)
    }
    let mut list: (HWND, Vec<HWND>) = (owner, Vec::new());
    // SAFETY: the callback only reads window state and pushes to `list`,
    // which outlives the enumeration.
    let _ = unsafe { EnumWindows(Some(each), LPARAM(&mut list as *mut _ as isize)) };
    list.1
}

/// Paint the visible windows `owner` owns (the overlays' popups) into `dc`,
/// at their place over its client area. (PrintWindow cannot draw the corner
/// caps' per-pixel alpha, so they are left out.)
unsafe fn draw_popups(owner: HWND, dc: windows::Win32::Graphics::Gdi::HDC) {
    use windows::Win32::{
        Foundation::POINT,
        Graphics::Gdi::{BitBlt, ClientToScreen, SRCCOPY},
    };
    let mut origin = POINT::default();
    let _ = ClientToScreen(owner, &mut origin);
    // Listed top first: paint bottom-up.
    for popup in owned_popups(owner).into_iter().rev() {
        let mut r = RECT::default();
        if GetWindowRect(popup, &mut r).is_err() {
            continue;
        }
        let (w, h) = (r.right - r.left, r.bottom - r.top);
        let pdc = CreateCompatibleDC(Some(dc));
        let bmp = CreateCompatibleBitmap(dc, w, h);
        let old = SelectObject(pdc, bmp.into());
        if PrintWindow(popup, pdc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool() {
            let _ = BitBlt(dc, r.left - origin.x, r.top - origin.y, w, h, Some(pdc), 0, 0, SRCCOPY);
        }
        SelectObject(pdc, old);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(pdc);
    }
}

/// A program's own icon as a PNG data URL (the import page shows each
/// browser's real icon, as Electron's app.getFileIcon did). Empty on failure.
pub fn exe_icon_data_url(exe: &Path) -> String {
    use windows::{
        core::HSTRING,
        Win32::{
            Graphics::Gdi::{GetObjectW, BITMAP},
            UI::{
                Shell::ExtractIconExW,
                WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO},
            },
        },
    };
    unsafe {
        let mut large = HICON::default();
        let n = ExtractIconExW(&HSTRING::from(exe.as_os_str()), 0, Some(&mut large), None, 1);
        if n == 0 || large.is_invalid() {
            return String::new();
        }
        let mut info = ICONINFO::default();
        let got = GetIconInfo(large, &mut info).is_ok();
        let mut out = String::new();
        if got && !info.hbmColor.is_invalid() {
            let mut bm = BITMAP::default();
            GetObjectW(info.hbmColor.into(), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as _));
            let (w, h) = (bm.bmWidth, bm.bmHeight);
            if w > 0 && h > 0 {
                let mut bi = BITMAPINFO {
                    bmiHeader: BITMAPINFOHEADER {
                        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                        biWidth: w,
                        biHeight: -h,
                        biPlanes: 1,
                        biBitCount: 32,
                        biCompression: BI_RGB.0,
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let mut buf = vec![0u8; (w * h * 4) as usize];
                let dc = GetDC(None);
                let lines = GetDIBits(dc, info.hbmColor, 0, h as u32, Some(buf.as_mut_ptr() as _), &mut bi, DIB_RGB_COLORS);
                ReleaseDC(None, dc);
                if lines > 0 {
                    // Old 24-bit icons carry no alpha: treat them as opaque.
                    let no_alpha = buf.chunks_exact(4).all(|p| p[3] == 0);
                    for px in buf.chunks_exact_mut(4) {
                        px.swap(0, 2);
                        if no_alpha {
                            px[3] = 255;
                        }
                    }
                    let mut png_bytes = Vec::new();
                    {
                        let mut enc = png::Encoder::new(&mut png_bytes, w as u32, h as u32);
                        enc.set_color(png::ColorType::Rgba);
                        enc.set_depth(png::BitDepth::Eight);
                        if let Ok(mut wr) = enc.write_header() {
                            let _ = wr.write_image_data(&buf);
                        }
                    }
                    if !png_bytes.is_empty() {
                        out = format!("data:image/png;base64,{}", crate::surface::b64(&png_bytes));
                    }
                }
            }
        }
        if !info.hbmColor.is_invalid() {
            let _ = DeleteObject(info.hbmColor.into());
        }
        if !info.hbmMask.is_invalid() {
            let _ = DeleteObject(info.hbmMask.into());
        }
        let _ = DestroyIcon(large);
        out
    }
}


