//! A program's own icon (the import page shows each browser's): part of the
//! browser, unlike the smoke run's window capture beside it.

use std::path::Path;

#[cfg(windows)]
/// A program's own icon as a PNG data URL (the import page shows each
/// browser's real icon, as Electron's app.getFileIcon did). Empty on failure.
pub fn exe_icon_data_url(exe: &Path) -> String {
    use windows::{
        core::HSTRING,
        Win32::{
            Graphics::Gdi::{DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS},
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

#[cfg(not(windows))]
/// No program icons off Windows yet (the import page shows its own).
pub fn exe_icon_data_url(_exe: &Path) -> String {
    String::new()
}
