//! Window screenshots for the smoke run (`NORTHSTAR_SHOTS=<dir>`): the whole
//! composited window — chrome, page views, and the overlays' popup windows
//! over it — as PNG. (Popups come out square: the OS rounds them on screen.)

use std::path::Path;

use windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::{
        CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC, SelectObject,
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    },
    Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS},
    UI::WindowsAndMessaging::{EnumWindows, GetClientRect, GetWindow, GetWindowRect, IsWindowVisible, GW_OWNER},
};

/// PW_RENDERFULLCONTENT: include DirectComposition content (the webviews).
const PW_RENDERFULLCONTENT: u32 = 2;

pub fn window_png(hwnd: HWND, out: &Path) -> Result<(), String> {
    unsafe {
        let mut rc = RECT::default();
        GetClientRect(hwnd, &mut rc).map_err(|e| e.to_string())?;
        let (w, h) = (rc.right - rc.left, rc.bottom - rc.top);
        if w <= 0 || h <= 0 {
            return Err("empty window".into());
        }
        let screen = GetDC(Some(hwnd));
        let mem = CreateCompatibleDC(Some(screen));
        let bmp = CreateCompatibleBitmap(screen, w, h);
        let old = SelectObject(mem, bmp.into());
        let ok = PrintWindow(hwnd, mem, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT | 1)).as_bool();
        draw_popups(hwnd, mem);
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
        let lines = GetDIBits(mem, bmp, 0, h as u32, Some(buf.as_mut_ptr() as _), &mut info, DIB_RGB_COLORS);
        SelectObject(mem, old);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem);
        ReleaseDC(Some(hwnd), screen);
        if !ok || lines == 0 {
            return Err("PrintWindow failed".into());
        }
        for px in buf.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }
        let file = std::fs::File::create(out).map_err(|e| e.to_string())?;
        let mut enc = png::Encoder::new(std::io::BufWriter::new(file), w as u32, h as u32);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut wr = enc.write_header().map_err(|e| e.to_string())?;
        wr.write_image_data(&buf).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Paint the visible windows `owner` owns (the overlays' popups) into `dc`,
/// at their place over its client area.
unsafe fn draw_popups(owner: HWND, dc: windows::Win32::Graphics::Gdi::HDC) {
    use windows::{
        core::BOOL,
        Win32::{
            Foundation::{LPARAM, POINT},
            Graphics::Gdi::{BitBlt, ClientToScreen, SRCCOPY},
        },
    };
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        let list = &mut *(l.0 as *mut (HWND, Vec<HWND>));
        if GetWindow(h, GW_OWNER).ok() == Some(list.0) && IsWindowVisible(h).as_bool() {
            list.1.push(h);
        }
        BOOL(1)
    }
    let mut list: (HWND, Vec<HWND>) = (owner, Vec::new());
    let _ = EnumWindows(Some(each), LPARAM(&mut list as *mut _ as isize));
    let mut origin = POINT::default();
    let _ = ClientToScreen(owner, &mut origin);
    // EnumWindows lists top first: paint bottom-up.
    for popup in list.1.into_iter().rev() {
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

