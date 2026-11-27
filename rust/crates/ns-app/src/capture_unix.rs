//! Window screenshots for the smoke run off Windows (capture.rs there):
//! macOS asks the window server for one window's image
//! (`CGWindowListCreateImage`, which needs the Screen Recording permission
//! from macOS 10.15 on); Linux reads the X window back (`XGetImage`, which
//! sees only what the window shows — no popups over it, and nothing under a
//! Wayland session without XWayland). Written but untested: there is no
//! macOS or Linux build yet. `handle` is CEF's window handle (an `NSView*`
//! on macOS, an X window id on Linux).

use std::path::Path;

pub fn window_png(handle: usize, out: &Path) -> Result<(), String> {
    let (w, h, buf) = window_rgba(handle)?;
    save_png(&buf, w, h, out)
}

fn save_png(buf: &[u8], w: u32, h: u32, out: &Path) -> Result<(), String> {
    let file = std::fs::File::create(out).map_err(|e| e.to_string())?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(file), w, h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    let mut wr = enc.write_header().map_err(|e| e.to_string())?;
    wr.write_image_data(buf).map_err(|e| e.to_string())
}

/// Rows of 32-bit BGRA/BGRX pixels (`stride` bytes apart) as tight RGBA.
fn bgra_to_rgba(data: &[u8], w: usize, h: usize, stride: usize, opaque: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(w * h * 4);
    for row in data.chunks(stride).take(h) {
        for px in row[..w * 4].chunks_exact(4) {
            out.extend_from_slice(&[px[2], px[1], px[0], if opaque { 255 } else { px[3] }]);
        }
    }
    out
}

/// No program icons off Windows yet (the import page shows its own).
pub fn exe_icon_data_url(_exe: &Path) -> String {
    String::new()
}

#[cfg(target_os = "macos")]
pub fn window_rgba(handle: usize) -> Result<(u32, u32, Vec<u8>), String> {
    use core_graphics::{
        geometry::CGRect,
        window::{create_image, kCGWindowImageBoundsIgnoreFraming, kCGWindowListOptionIncludingWindow},
    };
    use objc2::{msg_send, runtime::AnyObject};

    extern "C" {
        static CGRectNull: CGRect;
    }
    let view = handle as *mut AnyObject;
    if view.is_null() {
        return Err("no window".into());
    }
    // SAFETY: CEF's handle for a live window, on the main thread.
    let number: isize = unsafe {
        let window: *mut AnyObject = msg_send![view, window];
        if window.is_null() {
            return Err("the view is in no window".into());
        }
        msg_send![window, windowNumber]
    };
    // SAFETY: CGRectNull is a constant of the framework.
    let bounds = unsafe { CGRectNull };
    let image = create_image(bounds, kCGWindowListOptionIncludingWindow, number as u32, kCGWindowImageBoundsIgnoreFraming)
        .ok_or("the window server gave no image (Screen Recording permission?)")?;
    if image.bits_per_pixel() != 32 {
        return Err(format!("unexpected {} bits per pixel", image.bits_per_pixel()));
    }
    let (w, h, stride) = (image.width(), image.height(), image.bytes_per_row());
    let data = image.data();
    // The window server's images are BGRA (little-endian, alpha first).
    Ok((w as u32, h as u32, bgra_to_rgba(data.bytes(), w, h, stride, false)))
}

#[cfg(target_os = "linux")]
pub fn window_rgba(handle: usize) -> Result<(u32, u32, Vec<u8>), String> {
    use x11_dl::xlib::{XWindowAttributes, Xlib, ZPixmap};

    let xlib = Xlib::open().map_err(|e| format!("no libX11: {e}"))?;
    // SAFETY: a display of our own, closed below; every pointer is ours or
    // Xlib's, and the image is destroyed after it is copied.
    unsafe {
        let display = (xlib.XOpenDisplay)(std::ptr::null());
        if display.is_null() {
            return Err("no X display".into());
        }
        let mut attrs: XWindowAttributes = std::mem::zeroed();
        let result = if (xlib.XGetWindowAttributes)(display, handle as u64, &mut attrs) == 0 {
            Err("no such window".to_string())
        } else {
            let (w, h) = (attrs.width.max(1) as u32, attrs.height.max(1) as u32);
            let img = (xlib.XGetImage)(display, handle as u64, 0, 0, w, h, !0, ZPixmap);
            if img.is_null() {
                Err("XGetImage failed".to_string())
            } else {
                let i = &*img;
                let out = if i.bits_per_pixel == 32 {
                    let data = std::slice::from_raw_parts(i.data as *const u8, i.bytes_per_line as usize * h as usize);
                    Ok((w, h, bgra_to_rgba(data, w as usize, h as usize, i.bytes_per_line as usize, true)))
                } else {
                    Err(format!("unexpected {} bits per pixel", i.bits_per_pixel))
                };
                (xlib.XDestroyImage)(img);
                out
            }
        };
        (xlib.XCloseDisplay)(display);
        result
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn window_rgba(_handle: usize) -> Result<(u32, u32, Vec<u8>), String> {
    Err("no window capture on this system".into())
}

#[cfg(test)]
mod tests {
    #[test]
    fn bgra_rows_become_rgba() {
        // Two pixels a row, a stride of 12 (4 bytes of padding).
        let data = [1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 0, 9, 10, 11, 12, 13, 14, 15, 16, 0, 0, 0, 0];
        assert_eq!(super::bgra_to_rgba(&data, 2, 2, 12, false), [3, 2, 1, 4, 7, 6, 5, 8, 11, 10, 9, 12, 15, 14, 13, 16]);
        assert_eq!(super::bgra_to_rgba(&data, 1, 1, 12, true), [3, 2, 1, 255]);
    }
}
