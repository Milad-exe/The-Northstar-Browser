//! The clipboard: text, and images as PNG plus a bitmap. Windows has native
//! code; the other systems use their standard tools.

#[cfg(windows)]
pub fn write_text(text: &str) -> bool {
    match clipboard_win::set_clipboard_string(text) {
        Ok(()) => true,
        Err(e) => {
            log::warn!("os: clipboard: {e}");
            false
        }
    }
}

#[cfg(not(windows))]
pub fn write_text(text: &str) -> bool {
    let tools: &[(&str, &[&str])] = if cfg!(target_os = "macos") {
        &[("pbcopy", &[])]
    } else {
        &[("wl-copy", &[]), ("xclip", &["-selection", "clipboard"]), ("xsel", &["--clipboard", "--input"])]
    };
    pipe_to_first(tools, text.as_bytes())
}

/// Hand `data` on stdin to the first of `tools` that starts.
#[cfg(not(windows))]
fn pipe_to_first(tools: &[(&str, &[&str])], data: &[u8]) -> bool {
    use std::io::Write;
    for (cmd, args) in tools {
        if let Ok(mut child) = std::process::Command::new(cmd).args(*args).stdin(std::process::Stdio::piped()).spawn() {
            if let Some(stdin) = child.stdin.as_mut() {
                if let Err(e) = stdin.write_all(data) {
                    log::warn!("os: clipboard ({cmd}): {e}");
                }
            }
            drop(child.stdin.take());
            return child.wait().map(|s| s.success()).unwrap_or(false);
        }
    }
    log::warn!("os: no clipboard tool found");
    false
}

/// A PNG as a 32-bit `.bmp` file (bottom-up BGRA), the form the Windows
/// clipboard's bitmap formats take. `None` when it does not decode.
pub fn bmp_from_png(png: &[u8]) -> Option<Vec<u8>> {
    let mut d = png::Decoder::new(std::io::Cursor::new(png));
    d.set_transformations(png::Transformations::normalize_to_color8());
    let mut r = d.read_info().ok()?;
    let mut buf = vec![0; r.output_buffer_size()];
    let info = r.next_frame(&mut buf).ok()?;
    let (w, h) = (info.width as usize, info.height as usize);
    let px = match info.color_type {
        png::ColorType::Rgba => 4,
        png::ColorType::Rgb => 3,
        _ => return None,
    };
    let size = w * h * 4;
    let mut out = Vec::with_capacity(54 + size);
    // BITMAPFILEHEADER, then BITMAPINFOHEADER.
    out.extend_from_slice(b"BM");
    out.extend_from_slice(&((54 + size) as u32).to_le_bytes());
    out.extend_from_slice(&[0; 4]);
    out.extend_from_slice(&54u32.to_le_bytes());
    out.extend_from_slice(&40u32.to_le_bytes());
    out.extend_from_slice(&(w as i32).to_le_bytes());
    out.extend_from_slice(&(h as i32).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&32u16.to_le_bytes());
    out.extend_from_slice(&[0; 4]);
    out.extend_from_slice(&(size as u32).to_le_bytes());
    out.extend_from_slice(&[0; 16]);
    for row in (0..h).rev() {
        for p in buf[row * info.line_size..].chunks(px).take(w) {
            out.extend_from_slice(&[p[2], p[1], p[0], if px == 4 { p[3] } else { 255 }]);
        }
    }
    Some(out)
}

/// Put an image on the clipboard: as PNG (what browsers and editors paste)
/// and as a bitmap (for everything else).
#[cfg(windows)]
pub fn write_png(png: &[u8]) -> bool {
    use clipboard_win::{options::NoClear, raw};
    let Some(bmp) = bmp_from_png(png) else {
        log::warn!("os: clipboard: the image does not decode");
        return false;
    };
    let _open = match clipboard_win::Clipboard::new_attempts(10) {
        Ok(c) => c,
        Err(e) => {
            log::warn!("os: clipboard: {e}");
            return false;
        }
    };
    let r = raw::empty().and_then(|_| raw::set_bitmap_with(&bmp, NoClear));
    if let Err(e) = r {
        log::warn!("os: clipboard image: {e}");
        return false;
    }
    match raw::register_format("PNG") {
        Some(f) => {
            if let Err(e) = raw::set_without_clear(f.get(), png) {
                log::warn!("os: clipboard PNG: {e}");
            }
        }
        None => log::warn!("os: clipboard: no PNG format"),
    }
    true
}

/// macOS: AppleScript reads the PNG from a temporary file into the
/// clipboard as PNG data (pbcopy takes text only). Untested: no macOS build
/// has been made yet (E4).
#[cfg(target_os = "macos")]
pub fn write_png(png: &[u8]) -> bool {
    let path = std::env::temp_dir().join(format!("northstar-copy-{}.png", std::process::id()));
    if let Err(e) = std::fs::write(&path, png) {
        log::warn!("os: copying an image: {e}");
        return false;
    }
    let script = format!("set the clipboard to (read (POSIX file \"{}\") as «class PNGf»)", path.display().to_string().replace('"', "\\\""));
    let ok = match std::process::Command::new("osascript").args(["-e", &script]).status() {
        Ok(s) => s.success(),
        Err(e) => {
            log::warn!("os: copying an image (osascript): {e}");
            false
        }
    };
    if let Err(e) = std::fs::remove_file(&path) {
        log::debug!("os: {}: {e}", path.display());
    }
    ok
}

/// Linux and the rest: the PNG on stdin of wl-copy (Wayland) or xclip (X11),
/// typed `image/png`. Untested: no Linux build has been made yet (E4).
#[cfg(not(any(windows, target_os = "macos")))]
pub fn write_png(png: &[u8]) -> bool {
    pipe_to_first(&[("wl-copy", &["--type", "image/png"]), ("xclip", &["-selection", "clipboard", "-t", "image/png"])], png)
}

#[cfg(test)]
mod tests {
    #[test]
    fn png_becomes_a_bottom_up_bitmap() {
        let mut png = Vec::new();
        {
            let mut e = png::Encoder::new(&mut png, 2, 2);
            e.set_color(png::ColorType::Rgba);
            e.set_depth(png::BitDepth::Eight);
            let mut w = e.write_header().unwrap();
            // Top row red, bottom row blue.
            w.write_image_data(&[255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 255]).unwrap();
        }
        let bmp = super::bmp_from_png(&png).unwrap();
        assert_eq!(&bmp[..2], b"BM");
        assert_eq!(bmp.len(), 54 + 16);
        // First stored row is the bottom one (blue, as BGRA).
        assert_eq!(&bmp[54..58], &[255, 0, 0, 255]);
        assert_eq!(&bmp[62..66], &[0, 0, 255, 255]);
        assert!(super::bmp_from_png(b"not a png").is_none());
    }
}
