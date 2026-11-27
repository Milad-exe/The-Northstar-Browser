//! Rounded corners off Windows (Windows: popup.rs asks DWM for overlays,
//! native.rs clips page windows to a region). Written for macOS and Linux
//! but untested — there is no build on either yet.
//!
//! - **macOS**: Core Animation rounds a view's layer for real (anti-aliased):
//!   an overlay's window gets a clear background and its content view a
//!   layer with `cornerRadius` and `masksToBounds` (the window server then
//!   shadows the rounded shape); a page view's own `NSView` gets the same.
//! - **Linux (X11)**: a popup window is shaped to a rounded rectangle made
//!   of rows of rectangles (XFixes), a pixel mask like Windows' regions; a
//!   desktop compositor is needed for its shadow. A page there is drawn
//!   inside its window by Views (no window of its own to shape), so the page
//!   card stays square until pages become X11 child windows like Windows'
//!   (`WindowInfo::set_as_child`), which `shape_x11` would then clip.

/// A `w`×`h` rounded rectangle of radius `r` as rows of rectangles
/// (x, y, width, height): one per pixel row inside each corner's arc, and
/// one for the straight middle.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn rounded_rows(w: i32, h: i32, r: i32) -> Vec<(i32, i32, i32, i32)> {
    let r = r.clamp(0, w.min(h) / 2);
    if r == 0 || w <= 0 || h <= 0 {
        return vec![(0, 0, w.max(0), h.max(0))];
    }
    let inset = |row: i32| {
        // Row `row` of the arc (0 = the outermost), sampled at its middle.
        let dy = r as f64 - row as f64 - 0.5;
        r - ((r * r) as f64 - dy * dy).max(0.0).sqrt().round() as i32
    };
    let mut out = Vec::with_capacity(2 * r as usize + 1);
    for row in 0..r {
        let i = inset(row);
        out.push((i, row, w - 2 * i, 1));
    }
    out.push((0, r, w, h - 2 * r));
    for row in (0..r).rev() {
        let i = inset(row);
        out.push((i, h - 1 - row, w - 2 * i, 1));
    }
    out
}

#[cfg(target_os = "macos")]
pub(crate) mod mac {
    use objc2::{msg_send, runtime::AnyObject};

    /// Round `view`'s layer (an `NSView*`, as CEF hands out handles).
    ///
    /// # Safety
    /// `view` must be a live `NSView` (main thread).
    unsafe fn round_layer(view: *mut AnyObject, radius: f64) {
        let _: () = msg_send![view, setWantsLayer: true];
        let layer: *mut AnyObject = msg_send![view, layer];
        if layer.is_null() {
            log::warn!("engine: a view has no layer to round");
            return;
        }
        let _: () = msg_send![layer, setCornerRadius: radius];
        let _: () = msg_send![layer, setMasksToBounds: true];
    }

    /// An overlay's window (`handle` its content `NSView`): see-through
    /// outside a rounded content view, with the shadow redone for it.
    pub(crate) fn round_window(handle: usize, radius: f64) {
        let view = handle as *mut AnyObject;
        if view.is_null() {
            return;
        }
        // SAFETY: CEF's handle for a live window, used on the UI (main) thread.
        unsafe {
            let window: *mut AnyObject = msg_send![view, window];
            if window.is_null() {
                return;
            }
            let content: *mut AnyObject = msg_send![window, contentView];
            let clear: *mut AnyObject = msg_send![objc2::class!(NSColor), clearColor];
            let _: () = msg_send![window, setOpaque: false];
            let _: () = msg_send![window, setBackgroundColor: clear];
            let _: () = msg_send![window, setHasShadow: true];
            round_layer(content, radius);
            let _: () = msg_send![window, invalidateShadow];
        }
    }

    /// A page view (`handle` its browser's `NSView`): its corners cut.
    pub(crate) fn round_view(handle: usize, radius: f64) {
        let view = handle as *mut AnyObject;
        if view.is_null() {
            return;
        }
        // SAFETY: as above.
        unsafe { round_layer(view, radius) }
    }
}

#[cfg(target_os = "linux")]
pub(crate) mod x11 {
    use std::sync::OnceLock;

    use x11_dl::{xfixes::Xlib as XFixes, xlib::{Display, XRectangle, Xlib}};

    /// ShapeBounding, from X11's shape extension.
    const SHAPE_BOUNDING: i32 = 0;

    struct Conn {
        xlib: Xlib,
        xfixes: XFixes,
        display: *mut Display,
    }

    // SAFETY: used from the UI thread only.
    unsafe impl Send for Conn {}
    unsafe impl Sync for Conn {}

    fn conn() -> Option<&'static Conn> {
        static CONN: OnceLock<Option<Conn>> = OnceLock::new();
        CONN.get_or_init(|| {
            let xlib = Xlib::open().map_err(|e| log::warn!("engine: corners: no libX11: {e}")).ok()?;
            let xfixes = XFixes::open().map_err(|e| log::warn!("engine: corners: no libXfixes: {e}")).ok()?;
            // SAFETY: opens $DISPLAY or returns null.
            let display = unsafe { (xlib.XOpenDisplay)(std::ptr::null()) };
            (!display.is_null()).then_some(Conn { xlib, xfixes, display })
        })
        .as_ref()
    }

    /// Shape X window `xid` (`w`×`h` device pixels) to a rounded rectangle.
    pub(crate) fn shape(xid: u64, w: i32, h: i32, radius: i32) {
        let Some(c) = conn() else { return };
        let mut rects: Vec<XRectangle> = super::rounded_rows(w, h, radius)
            .into_iter()
            .map(|(x, y, w, h)| XRectangle { x: x as i16, y: y as i16, width: w.max(0) as u16, height: h.max(0) as u16 })
            .collect();
        // SAFETY: a live display and window; the rectangles outlive the call.
        unsafe {
            let region = (c.xfixes.XFixesCreateRegion)(c.display, rects.as_mut_ptr(), rects.len() as i32);
            (c.xfixes.XFixesSetWindowShapeRegion)(c.display, xid, SHAPE_BOUNDING, 0, 0, region);
            (c.xfixes.XFixesDestroyRegion)(c.display, region);
            (c.xlib.XFlush)(c.display);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::rounded_rows;

    #[test]
    fn rows_cover_a_rounded_rectangle() {
        let rows = rounded_rows(40, 30, 8);
        assert_eq!(rows.len(), 17);
        // Rows run top to bottom, without gaps or overlaps.
        let mut y = 0;
        for &(_, ry, _, rh) in &rows {
            assert_eq!(ry, y);
            y += rh;
        }
        assert_eq!(y, 30);
        // The top row is cut most, the middle not at all, symmetric.
        assert!(rows[0].0 >= 4 && rows[0].0 + rows[0].2 == 40 - rows[0].0);
        assert_eq!(rows[8], (0, 8, 40, 14));
        assert_eq!(rows[0].0, rows[16].0);
        assert!(rounded_rows(10, 10, 0) == vec![(0, 0, 10, 10)]);
        assert!(rounded_rows(10, 4, 9).len() == 5, "the radius is capped at half the side");
    }
}
