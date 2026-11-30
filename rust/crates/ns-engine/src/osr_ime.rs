//! The IME on off-screen pages, after Chromium's `ime_input.cc` (as
//! cefclient's `osr_ime_handler_win.cc` ports it): the composition goes to
//! the page with an underline per clause (the clause being converted
//! thick) and the IME's cursor; the candidate window is placed at that
//! cursor's character (as the page reports the composition's character
//! boxes), with a system caret there for IMEs that follow the caret; and
//! the IME can reconvert the page's selection (`IMR_RECONVERTSTRING`) and
//! ask where a composition character is (`IMR_QUERYCHARPOSITION`).
//!
//! Reconversion offers the selected text only: CEF tells a windowless
//! browser's handler the selection (`OnTextSelectionChanged`), never the
//! text around it, so a bare caret has nothing to reconvert.

use std::{cell::RefCell, collections::HashMap};

use cef::*;
// Some of these serve only the smoke run's hooks (the `dev` feature).
#[cfg_attr(not(feature = "dev"), allow(unused_imports))]
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::Gdi::ClientToScreen,
    UI::{
        Input::{
            Ime::{
                ImmGetCompositionStringW, ImmGetContext, ImmReleaseContext, ImmSetCandidateWindow, ATTR_TARGET_CONVERTED, ATTR_TARGET_NOTCONVERTED, CANDIDATEFORM, CFS_CANDIDATEPOS, CFS_EXCLUDE,
                CS_NOMOVECARET, GCS_COMPATTR, GCS_COMPCLAUSE, GCS_COMPSTR, GCS_CURSORPOS, GCS_RESULTSTR, IMECHARPOSITION, IME_COMPOSITION_STRING, IMR_CONFIRMRECONVERTSTRING, IMR_QUERYCHARPOSITION,
                IMR_RECONVERTSTRING, RECONVERTSTRING,
            },
            KeyboardAndMouse::GetKeyboardLayout,
        },
        WindowsAndMessaging::{CreateCaret, DestroyCaret, SendMessageW, SetCaretPos, WM_IME_REQUEST},
    },
};

const LANG_JAPANESE: u16 = 0x11;
const LANG_KOREAN: u16 = 0x12;

#[derive(Default)]
struct Ime {
    composing: bool,
    /// The composition's character boxes (view DIPs), as the page last
    /// reported them.
    bounds: Vec<cef::Rect>,
    /// The IME's cursor in the composition, -1 when none.
    cursor: i32,
    /// The page's selected text.
    selection: String,
    /// Whether the window has a system caret.
    caret: bool,
}

thread_local! {
    /// Input window → its IME state.
    static IME: RefCell<HashMap<isize, Ime>> = RefCell::new(HashMap::new());
}

fn with<T>(key: isize, f: impl FnOnce(&mut Ime) -> T) -> T {
    IME.with(|m| f(m.borrow_mut().entry(key).or_insert_with(|| Ime { cursor: -1, ..Default::default() })))
}

pub(crate) fn forget(key: isize) {
    IME.with(|m| m.borrow_mut().remove(&key));
}

/// The page reported the composition's character boxes.
pub(crate) fn range_changed(key: isize, bounds: Option<&[cef::Rect]>) {
    with(key, |s| s.bounds = bounds.map(<[_]>::to_vec).unwrap_or_default());
    place_candidates(key);
}

/// The page's selection changed (the text a reconversion offers).
pub(crate) fn selection_changed(key: isize, text: &str) {
    with(key, |s| s.selection = text.to_string());
}

/// The window took (`true`) or lost the focus: its system caret is made or
/// goes; losing it ends a composition.
pub(crate) fn focus(h: HWND, host: &BrowserHost, on: bool) {
    let key = h.0 as isize;
    // SAFETY: the caret of this thread's focused window.
    unsafe {
        if on {
            let made = CreateCaret(h, None, 1, 1).is_ok();
            with(key, |s| s.caret = made);
        } else {
            if with(key, |s| std::mem::replace(&mut s.caret, false)) {
                let _ = DestroyCaret();
            }
            cancel(key, host);
        }
    }
}

fn cancel(key: isize, host: &BrowserHost) {
    if with(key, |s| std::mem::replace(&mut s.composing, false)) {
        host.ime_cancel_composition();
    }
}

/// WM_IME_ENDCOMPOSITION: a composition left without a result is cancelled.
pub(crate) fn end(h: HWND, host: &BrowserHost) {
    cancel(h.0 as isize, host);
}

/// Where the candidate window goes, after Chromium: at the cursor's
/// character (the last one when the cursor is at the end), as a candidate position and as
/// a box to keep clear; the caret goes there too (Japanese IMEs want it
/// under the character). Device pixels in the window: (position, exclude
/// box, caret).
fn candidate_place(bounds: &[cef::Rect], cursor: i32, scale: f64, lang: u16) -> Option<(POINT, RECT, POINT)> {
    let r = bounds.get(cursor.max(0) as usize).or(bounds.last())?;
    let px = |v: i32| (v as f64 * scale).round() as i32;
    let (x, y, w, h) = (px(r.x), px(r.y), px(r.width), px(r.height));
    let caret = if lang == LANG_JAPANESE { POINT { x, y: y + h } } else { POINT { x, y } };
    // Korean IMEs want the box's lower-left corner a pixel lower.
    let ey = if lang == LANG_KOREAN { y + 1 } else { y };
    Some((POINT { x, y }, RECT { left: x, top: ey, right: x + w, bottom: ey + h }, caret))
}

fn language() -> u16 {
    // SAFETY: the thread's keyboard layout.
    (unsafe { GetKeyboardLayout(0) }.0 as usize & 0x3ff) as u16
}

fn place_candidates(key: isize) {
    let h = HWND(key as _);
    let Some(scale) = crate::osr::page_of(h).map(|x| x.1) else { return };
    let Some((pos, area, caret)) = with(key, |s| candidate_place(&s.bounds, s.cursor, scale, language())) else { return };
    // SAFETY: the window's own input context, released here.
    unsafe {
        let imc = ImmGetContext(h);
        if !imc.is_invalid() {
            let _ = ImmSetCandidateWindow(imc, &CANDIDATEFORM { dwIndex: 0, dwStyle: CFS_CANDIDATEPOS, ptCurrentPos: pos, rcArea: RECT::default() });
            let _ = ImmSetCandidateWindow(imc, &CANDIDATEFORM { dwIndex: 0, dwStyle: CFS_EXCLUDE, ptCurrentPos: POINT { x: area.left, y: area.top }, rcArea: area });
            let _ = ImmReleaseContext(h, imc);
        }
        if with(key, |s| s.caret) {
            let _ = SetCaretPos(caret.x, caret.y);
        }
    }
}

/// WM_IME_STARTCOMPOSITION.
pub(crate) fn start(h: HWND) {
    with(h.0 as isize, |s| s.cursor = -1);
    place_candidates(h.0 as isize);
}

fn ime_bytes(h: HWND, which: IME_COMPOSITION_STRING) -> Option<Vec<u8>> {
    // SAFETY: the window's own input context; the buffer is sized by the
    // first call.
    unsafe {
        let imc = ImmGetContext(h);
        if imc.is_invalid() {
            return None;
        }
        let n = ImmGetCompositionStringW(imc, which, None, 0);
        let out = (n > 0).then(|| {
            let mut buf = vec![0u8; n as usize];
            ImmGetCompositionStringW(imc, which, Some(buf.as_mut_ptr().cast()), n as u32);
            buf
        });
        let _ = ImmReleaseContext(h, imc);
        out
    }
}

fn ime_string(h: HWND, which: IME_COMPOSITION_STRING) -> Option<String> {
    let b = ime_bytes(h, which)?;
    let w: Vec<u16> = b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    Some(String::from_utf16_lossy(&w))
}

fn ime_cursor(h: HWND) -> i32 {
    // SAFETY: as ime_bytes.
    unsafe {
        let imc = ImmGetContext(h);
        if imc.is_invalid() {
            return -1;
        }
        let n = ImmGetCompositionStringW(imc, GCS_CURSORPOS, None, 0);
        let _ = ImmReleaseContext(h, imc);
        n & 0xffff
    }
}

/// The composition's underlines, after Chromium: one per clause (the
/// clause boundaries, in UTF-16 units), thick for the clause being
/// converted (the "target", from the attributes); without clauses, one thin
/// underline under all of it. (from, to, thick).
fn clause_underlines(len: u32, clauses: &[u32], attrs: &[u8]) -> Vec<(u32, u32, bool)> {
    let is_target = |a: &u8| *a as u32 == ATTR_TARGET_CONVERTED || *a as u32 == ATTR_TARGET_NOTCONVERTED;
    let ts = attrs.iter().position(is_target).unwrap_or(attrs.len()) as u32;
    let te = attrs.iter().skip(ts as usize).position(|a| !is_target(a)).map(|n| ts + n as u32).unwrap_or(attrs.len() as u32);
    let out: Vec<_> = clauses.windows(2).filter(|c| c[1] > c[0] && c[1] <= len).map(|c| (c[0], c[1], ts < te && c[0] >= ts && c[1] <= te)).collect();
    if out.is_empty() {
        vec![(0, len, false)]
    } else {
        out
    }
}

/// Where the cursor is in the composition: at its start when the IME says
/// not to move it, at the IME's cursor when it gives one, else at the end.
fn composition_cursor(flags: u32, cursor: i32, len: u32) -> u32 {
    if flags & CS_NOMOVECARET != 0 {
        0
    } else if flags & GCS_CURSORPOS.0 != 0 && cursor >= 0 {
        (cursor as u32).min(len)
    } else {
        len
    }
}

/// WM_IME_COMPOSITION: a result is committed; a composition is shown.
pub(crate) fn composition(h: HWND, host: &BrowserHost, lparam: LPARAM) {
    let key = h.0 as isize;
    let flags = lparam.0 as u32;
    let none = cef::Range { from: u32::MAX, to: u32::MAX };
    if flags & GCS_RESULTSTR.0 != 0 {
        if let Some(text) = ime_string(h, GCS_RESULTSTR) {
            host.ime_commit_text(Some(&CefString::from(text.as_str())), Some(&none), 0);
            with(key, |s| s.composing = false);
        }
    }
    if flags & (GCS_COMPSTR.0 | GCS_COMPATTR.0) != 0 {
        let text = ime_string(h, GCS_COMPSTR).unwrap_or_default();
        let len = text.encode_utf16().count() as u32;
        let attrs = ime_bytes(h, GCS_COMPATTR).unwrap_or_default();
        let clauses: Vec<u32> = ime_bytes(h, GCS_COMPCLAUSE).unwrap_or_default().chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
        let raw_cursor = ime_cursor(h);
        let cursor = composition_cursor(flags, raw_cursor, len);
        let underlines: Vec<CompositionUnderline> = clause_underlines(len, &clauses, &attrs)
            .into_iter()
            .map(|(from, to, thick)| CompositionUnderline {
                range: cef::Range { from, to },
                color: 0xff000000,
                background_color: 0,
                thick: thick as i32,
                style: CompositionUnderlineStyle::SOLID,
                ..Default::default()
            })
            .collect();
        let sel = cef::Range { from: cursor, to: cursor };
        host.ime_set_composition(Some(&CefString::from(text.as_str())), Some(&underlines), Some(&none), Some(&sel));
        with(key, |s| {
            s.composing = len > 0;
            s.cursor = cursor as i32;
        });
        place_candidates(key);
    }
}

/// WM_IME_REQUEST.
pub(crate) fn request(h: HWND, wparam: WPARAM, lparam: LPARAM) -> Option<LRESULT> {
    let key = h.0 as isize;
    match wparam.0 as u32 {
        IMR_RECONVERTSTRING => {
            let sel: Vec<u16> = with(key, |s| s.selection.encode_utf16().collect());
            if sel.is_empty() {
                return Some(LRESULT(0));
            }
            let head = std::mem::size_of::<RECONVERTSTRING>();
            let need = head + sel.len() * 2;
            if lparam.0 == 0 {
                return Some(LRESULT(need as isize));
            }
            // SAFETY: the IME's buffer, at least `dwSize` bytes as it says.
            unsafe {
                let rs = lparam.0 as *mut RECONVERTSTRING;
                if ((*rs).dwSize as usize) < need {
                    return Some(LRESULT(0));
                }
                let n = sel.len() as u32;
                *rs = RECONVERTSTRING { dwSize: need as u32, dwVersion: 0, dwStrLen: n, dwStrOffset: head as u32, dwCompStrLen: n, dwCompStrOffset: 0, dwTargetStrLen: n, dwTargetStrOffset: 0 };
                std::ptr::copy_nonoverlapping(sel.as_ptr(), (rs as *mut u8).add(head).cast::<u16>(), sel.len());
            }
            Some(LRESULT(need as isize))
        }
        IMR_CONFIRMRECONVERTSTRING => {
            // Only the whole selection can be reconverted (the page's
            // selection cannot be moved from here).
            let n = with(key, |s| s.selection.encode_utf16().count() as u32);
            // SAFETY: the IME's structure, as it hands it over.
            let ok = lparam.0 != 0 && unsafe {
                let rs = &*(lparam.0 as *const RECONVERTSTRING);
                rs.dwCompStrOffset == 0 && rs.dwCompStrLen == n
            };
            Some(LRESULT(ok as isize))
        }
        IMR_QUERYCHARPOSITION => {
            if lparam.0 == 0 {
                return Some(LRESULT(0));
            }
            let scale = crate::osr::page_of(h).map(|x| x.1)?;
            // SAFETY: the IME's structure, filled in place.
            unsafe {
                let cp = &mut *(lparam.0 as *mut IMECHARPOSITION);
                let Some(r) = with(key, |s| s.bounds.get(cp.dwCharPos as usize).cloned()) else { return Some(LRESULT(0)) };
                let px = |v: i32| (v as f64 * scale).round() as i32;
                let mut pt = POINT { x: px(r.x), y: px(r.y) };
                let _ = ClientToScreen(h, &mut pt);
                let mut doc = (POINT::default(), POINT { x: px(r.x + r.width), y: px(r.y + r.height) });
                let _ = ClientToScreen(h, &mut doc.0);
                let _ = ClientToScreen(h, &mut doc.1);
                cp.pt = pt;
                cp.cLineHeight = px(r.height) as u32;
                cp.rcDocument = RECT { left: doc.0.x, top: doc.0.y, right: doc.1.x.max(doc.0.x), bottom: doc.1.y.max(doc.0.y) };
            }
            Some(LRESULT(1))
        }
        _ => None,
    }
}

/// Ask view `id`'s input window for a reconversion, as an IME does: the
/// text offered and the part of it to reconvert (tests).
#[cfg(feature = "dev")]
pub fn reconversion(id: crate::ViewId) -> Option<(String, String)> {
    let h = HWND(crate::osr::page_window(id)? as _);
    // SAFETY: requests to the engine's own window; the buffer is the size
    // it asks for, 8-byte aligned.
    unsafe {
        let need = SendMessageW(h, WM_IME_REQUEST, Some(WPARAM(IMR_RECONVERTSTRING as usize)), Some(LPARAM(0))).0 as usize;
        if need < std::mem::size_of::<RECONVERTSTRING>() {
            return None;
        }
        let mut buf = vec![0u64; need.div_ceil(8)];
        let rs = buf.as_mut_ptr() as *mut RECONVERTSTRING;
        (*rs).dwSize = need as u32;
        SendMessageW(h, WM_IME_REQUEST, Some(WPARAM(IMR_RECONVERTSTRING as usize)), Some(LPARAM(rs as isize)));
        let r = *rs;
        let text = std::slice::from_raw_parts((rs as *const u8).add(r.dwStrOffset as usize).cast::<u16>(), r.dwStrLen as usize);
        let comp = text.get((r.dwCompStrOffset / 2) as usize..(r.dwCompStrOffset / 2 + r.dwCompStrLen) as usize).unwrap_or_default();
        Some((String::from_utf16_lossy(text), String::from_utf16_lossy(comp)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clauses_underline_and_the_target_is_thick() {
        // "kyou wa" as two clauses, the second being converted.
        let attrs = [2u8, 2, 1, 1, 1];
        assert_eq!(clause_underlines(5, &[0, 2, 5], &attrs), vec![(0, 2, false), (2, 5, true)]);
        // No clauses: one thin underline.
        assert_eq!(clause_underlines(3, &[], &[0, 0, 0]), vec![(0, 3, false)]);
    }

    #[test]
    fn the_cursor_follows_the_ime() {
        assert_eq!(composition_cursor(GCS_CURSORPOS.0, 2, 5), 2);
        assert_eq!(composition_cursor(GCS_CURSORPOS.0 | CS_NOMOVECARET, 2, 5), 0);
        assert_eq!(composition_cursor(0, -1, 5), 5);
    }

    #[test]
    fn candidates_go_at_the_cursor_character() {
        let r = |x| cef::Rect { x, y: 10, width: 8, height: 16 };
        let b = [r(0), r(8), r(16)];
        let (pos, area, caret) = candidate_place(&b, 1, 2.0, LANG_JAPANESE).expect("placed");
        assert_eq!((pos.x, pos.y), (16, 20));
        assert_eq!((area.right, area.bottom), (32, 52));
        assert_eq!(caret.y, 52);
        // No cursor: the composition's first character.
        let (pos, ..) = candidate_place(&b, -1, 1.0, 0).expect("placed");
        assert_eq!(pos.x, 0);
        assert!(candidate_place(&[], 0, 1.0, 0).is_none());
    }
}
