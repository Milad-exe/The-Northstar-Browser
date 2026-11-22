//! Rounded page-card corners. A view inside a window has no corner radius
//! and cannot be see-through, so the page card is rounded from outside:
//! over each of its corners sits a small "cap", a click-through window with
//! per-pixel alpha painted in the colour of what the chrome shows behind the
//! card there, with an anti-aliased quarter circle cut out of it.
//!
//! Caps are owned by the browser window (they move, minimize and close with
//! it, and never take the taskbar or focus) and sit directly above it, so the
//! overlays' popup windows (owned by the same window, shown later) stay above
//! them.

use crate::Rect;
#[cfg(not(windows))]
use crate::WinId;

/// One page card to round: its box in the window's content (layout pixels)
/// and the colour behind each corner (`0xAARRGGBB`: top-left, top-right,
/// bottom-left, bottom-right).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CardCorners {
    pub rect: Rect,
    pub behind: [u32; 4],
}

#[cfg(windows)]
pub use win32::{page_corners_shown, set_page_corners};
#[cfg(windows)]
pub(crate) use win32::{follow, forget, restack};

/// Round the page cards of `win` with `radius` (layout pixels). An empty
/// list (or a radius of 0) takes the caps away.
///
/// Windows only. On macOS the same caps would be borderless, transparent
/// child `NSWindow`s ignoring mouse events; on Linux, override-redirect ARGB
/// (or shape-extension) windows over the corners, which need a compositing
/// window manager for the alpha.
#[cfg(not(windows))]
pub fn set_page_corners(_win: WinId, _cards: &[CardCorners], _radius: f64) {}

/// The caps showing over `win`'s cards: each one's screen box (device
/// pixels: x, y, size) and colour. For tests.
#[cfg(not(windows))]
pub fn page_corners_shown(_win: WinId) -> Vec<(i32, i32, i32, u32)> {
    Vec::new()
}

#[cfg(not(windows))]
pub(crate) fn follow(_win: WinId) {}

#[cfg(not(windows))]
pub(crate) fn forget(_win: WinId) {}

#[cfg(not(windows))]
pub(crate) fn restack(_win: WinId) {}

/// The cut-out's coverage at a pixel of a corner `n` pixels square whose
/// circle has radius `r` (device pixels), with the circle's centre at
/// (`r`, `r`) — the top-left corner; others are mirrored. 1 = the cap's
/// colour shows, 0 = the page shows. 4×4 supersampled.
fn coverage(x: usize, y: usize, r: f64) -> f64 {
    let mut hit = 0;
    for sy in 0..4 {
        for sx in 0..4 {
            let px = x as f64 + (sx as f64 + 0.5) / 4.0;
            let py = y as f64 + (sy as f64 + 0.5) / 4.0;
            let (dx, dy) = (r - px, r - py);
            if dx > 0.0 && dy > 0.0 && dx * dx + dy * dy > r * r {
                hit += 1;
            }
        }
    }
    hit as f64 / 16.0
}

/// A cap's pixels: premultiplied BGRA rows, top first. `corner` is 0–3 as
/// in [`CardCorners::behind`].
fn cap_pixels(n: usize, r: f64, corner: usize, argb: u32) -> Vec<u8> {
    let a = ((argb >> 24) & 0xff) as f64 / 255.0;
    let (cr, cg, cb) = (((argb >> 16) & 0xff) as f64, ((argb >> 8) & 0xff) as f64, (argb & 0xff) as f64);
    let mut out = vec![0u8; n * n * 4];
    for y in 0..n {
        for x in 0..n {
            let mx = if corner % 2 == 1 { n - 1 - x } else { x };
            let my = if corner >= 2 { n - 1 - y } else { y };
            let k = coverage(mx, my, r) * a;
            let i = (y * n + x) * 4;
            out[i] = (cb * k).round() as u8;
            out[i + 1] = (cg * k).round() as u8;
            out[i + 2] = (cr * k).round() as u8;
            out[i + 3] = (255.0 * k).round() as u8;
        }
    }
    out
}

#[cfg(windows)]
mod win32 {
    use std::{cell::RefCell, collections::HashMap};

    use windows::{
        core::w,
        Win32::{
            Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, SIZE, WPARAM},
            Graphics::Gdi::*,
            System::LibraryLoader::GetModuleHandleW,
            UI::WindowsAndMessaging::*,
        },
    };

    use super::{cap_pixels, CardCorners};
    use crate::WinId;

    unsafe extern "system" fn proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        DefWindowProcW(h, m, w, l)
    }

    struct Cap {
        hwnd: HWND,
        /// What it last showed: screen x, y, size, corner, colour.
        drawn: Option<(i32, i32, i32, usize, u32)>,
    }

    #[derive(Default)]
    struct Set {
        cards: Vec<CardCorners>,
        radius: f64,
        caps: Vec<Cap>,
    }

    thread_local! {
        static SETS: RefCell<HashMap<WinId, Set>> = RefCell::new(HashMap::new());
    }

    const CLASS: windows::core::PCWSTR = w!("NorthstarPageCorner");

    fn register() -> bool {
        thread_local!(static DONE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) });
        if DONE.with(|d| d.get()) {
            return true;
        }
        // SAFETY: a static class name and the default window procedure.
        let ok = unsafe {
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(proc),
                hInstance: GetModuleHandleW(None).map(Into::into).unwrap_or_default(),
                lpszClassName: CLASS,
                ..Default::default()
            };
            RegisterClassExW(&wc) != 0
        };
        if !ok {
            log::warn!("engine: page corners: window class: {}", windows::core::Error::from_thread());
        }
        DONE.with(|d| d.set(ok));
        ok
    }

    fn create(owner: HWND) -> Option<HWND> {
        if !register() {
            return None;
        }
        let ex = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
        // SAFETY: a registered class; the owner is the live browser window.
        let r = unsafe { CreateWindowExW(ex, CLASS, w!(""), WS_POPUP, 0, 0, 1, 1, Some(owner), None, GetModuleHandleW(None).ok().map(Into::into), None) };
        match r {
            Ok(h) => Some(h),
            Err(e) => {
                log::warn!("engine: page corners: create: {e}");
                None
            }
        }
    }

    /// Paint and place a cap (`n` device pixels square at screen `x`, `y`).
    fn paint(cap: &mut Cap, x: i32, y: i32, n: i32, r: f64, corner: usize, argb: u32) {
        let key = (x, y, n, corner, argb);
        if cap.drawn == Some(key) {
            return;
        }
        let px = cap_pixels(n as usize, r, corner, argb);
        // SAFETY: a DIB section of exactly n×n 32-bit pixels, filled from
        // `px` (the same size), selected into a memory DC for the update.
        unsafe {
            let screen = GetDC(None);
            let mem = CreateCompatibleDC(Some(screen));
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: n,
                    biHeight: -n,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits = std::ptr::null_mut();
            match CreateDIBSection(Some(mem), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(bmp) if !bits.is_null() => {
                    std::ptr::copy_nonoverlapping(px.as_ptr(), bits as *mut u8, px.len());
                    let old = SelectObject(mem, bmp.into());
                    let blend = BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: 255, AlphaFormat: AC_SRC_ALPHA as u8 };
                    let (dst, size, src) = (POINT { x, y }, SIZE { cx: n, cy: n }, POINT::default());
                    match UpdateLayeredWindow(cap.hwnd, Some(screen), Some(&dst), Some(&size), Some(mem), Some(&src), COLORREF(0), Some(&blend), ULW_ALPHA) {
                        Ok(()) => cap.drawn = Some(key),
                        Err(e) => log::warn!("engine: page corners: update: {e}"),
                    }
                    SelectObject(mem, old);
                    let _ = DeleteObject(bmp.into());
                }
                Ok(_) => log::warn!("engine: page corners: empty bitmap"),
                Err(e) => log::warn!("engine: page corners: bitmap: {e}"),
            }
            let _ = DeleteDC(mem);
            ReleaseDC(None, screen);
        }
    }

    fn owner_of(win: WinId) -> Option<HWND> {
        crate::views::native_handle(win).map(|h| HWND(h as _))
    }

    /// Put `win`'s caps where its cards are now, making or dropping caps
    /// as the number of cards changes.
    fn place(win: WinId, set: &mut Set) {
        let Some(owner) = owner_of(win) else { return };
        let scale = crate::views::scale_factor(win);
        let r = set.radius * scale;
        let n = r.ceil() as i32;
        // SAFETY: the live browser window's handle.
        let shown = unsafe { IsWindowVisible(owner).as_bool() && !IsIconic(owner).as_bool() };
        let mut origin = POINT::default();
        // SAFETY: as above.
        let _ = unsafe { ClientToScreen(owner, &mut origin) };
        let cards: Vec<&CardCorners> = if n > 0 && shown {
            set.cards.iter().filter(|c| c.rect.w * scale >= 2.0 * r && c.rect.h * scale >= 2.0 * r).collect()
        } else {
            Vec::new()
        };
        let want = cards.len() * 4;
        while set.caps.len() < want {
            let Some(hwnd) = create(owner) else { break };
            set.caps.push(Cap { hwnd, drawn: None });
        }
        for cap in set.caps.drain(want.min(set.caps.len())..) {
            // SAFETY: a cap this module made.
            if let Err(e) = unsafe { DestroyWindow(cap.hwnd) } {
                log::debug!("engine: page corners: destroy: {e}");
            }
        }
        for (i, card) in cards.iter().enumerate() {
            let left = origin.x + (card.rect.x * scale).round() as i32;
            let top = origin.y + (card.rect.y * scale).round() as i32;
            let right = origin.x + ((card.rect.x + card.rect.w) * scale).round() as i32;
            let bottom = origin.y + ((card.rect.y + card.rect.h) * scale).round() as i32;
            let spots = [(left, top), (right - n, top), (left, bottom - n), (right - n, bottom - n)];
            for (corner, (x, y)) in spots.into_iter().enumerate() {
                if let Some(cap) = set.caps.get_mut(i * 4 + corner) {
                    paint(cap, x, y, n, r, corner, card.behind[corner]);
                }
            }
        }
        lower(owner, &set.caps);
    }

    /// Put every cap directly above its owner, under every popup the
    /// window owns (a popup can be shown right above its owner too, so this
    /// runs again whenever one is shown).
    fn lower(owner: HWND, caps: &[Cap]) {
        for cap in caps {
            // SAFETY: live window handles.
            unsafe {
                let above = GetWindow(owner, GW_HWNDPREV).ok().filter(|h| *h != cap.hwnd);
                if let Err(e) = SetWindowPos(cap.hwnd, Some(above.unwrap_or(HWND_TOP)), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW) {
                    log::warn!("engine: page corners: stack: {e}");
                }
            }
        }
    }

    pub fn set_page_corners(win: WinId, cards: &[CardCorners], radius: f64) {
        SETS.with(|s| {
            let mut s = s.borrow_mut();
            let set = s.entry(win).or_default();
            if set.cards == cards && set.radius == radius && !set.caps.is_empty() {
                return;
            }
            set.cards = if radius > 0.0 { cards.to_vec() } else { Vec::new() };
            set.radius = radius;
            place(win, set);
        });
    }

    /// The window moved, resized, minimized or came back: caps follow.
    pub(crate) fn follow(win: WinId) {
        SETS.with(|s| {
            if let Some(set) = s.borrow_mut().get_mut(&win) {
                place(win, set);
            }
        });
    }

    /// The caps showing over `win`'s cards: each one's screen box (device
    /// pixels: x, y, size) and colour. For tests.
    pub fn page_corners_shown(win: WinId) -> Vec<(i32, i32, i32, u32)> {
        SETS.with(|s| {
            s.borrow()
                .get(&win)
                .map(|set| {
                    set.caps
                        .iter()
                        // SAFETY: a cap this module made.
                        .filter(|c| unsafe { IsWindowVisible(c.hwnd).as_bool() })
                        .filter_map(|c| c.drawn.map(|(x, y, n, _, argb)| (x, y, n, argb)))
                        .collect()
                })
                .unwrap_or_default()
        })
    }

    /// A popup of `win` was shown: its caps go back under it.
    pub(crate) fn restack(win: WinId) {
        let Some(owner) = owner_of(win) else { return };
        SETS.with(|s| {
            if let Some(set) = s.borrow().get(&win) {
                lower(owner, &set.caps);
            }
        });
    }

    /// The window is closing (its owned caps close with it).
    pub(crate) fn forget(win: WinId) {
        SETS.with(|s| s.borrow_mut().remove(&win));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cut_out_is_a_quarter_circle() {
        let px = cap_pixels(10, 10.0, 0, 0xff10_2030);
        let alpha = |x: usize, y: usize| px[(y * 10 + x) * 4 + 3];
        assert_eq!(alpha(0, 0), 255, "the very corner is the colour behind");
        assert_eq!(alpha(9, 9), 0, "next to the circle's centre the page shows");
        assert_eq!(alpha(9, 0), 0, "along the card's edge the page shows");
        let edge = alpha(3, 2);
        assert!(edge > 0 && edge < 255, "the arc is anti-aliased ({edge})");
        // Premultiplied: colour channels never exceed alpha.
        assert!(px.chunks(4).all(|p| p[0] <= p[3] && p[1] <= p[3] && p[2] <= p[3]));
    }

    #[test]
    fn corners_mirror() {
        let tl = cap_pixels(8, 8.0, 0, 0xffff_ffff);
        let br = cap_pixels(8, 8.0, 3, 0xffff_ffff);
        assert_eq!(tl[3], br[(63) * 4 + 3]);
        let tr = cap_pixels(8, 8.0, 1, 0xffff_ffff);
        assert_eq!(tr[7 * 4 + 3], 255);
        assert_eq!(tr[3], 0);
    }
}
