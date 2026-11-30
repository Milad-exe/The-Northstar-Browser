//! Drag and drop between off-screen pages and other windows (OLE), after
//! cefclient's `osr_dragdrop_win.cc`.
//!
//! Each page's input window is an OLE drop target: what Explorer or another
//! program drags over it (files, text, links, HTML) becomes a `CefDragData`
//! and goes to the page as drag-target events. A drag the page starts
//! (`start_dragging`) runs as a system drag (`DoDragDrop`) with the page's
//! data in a shell data object, so it can be dropped in other programs, in
//! other pages, or back in the page itself; its end goes back to the page as
//! drag-source events.

use std::{
    cell::RefCell,
    collections::HashMap,
    sync::atomic::{AtomicBool, Ordering},
};

use cef::*;
use windows::{
    core::{implement, Interface, Ref, BOOL, HRESULT, PCWSTR},
    Win32::{
        Foundation::{DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, HGLOBAL, HWND, POINT, POINTL, SIZE, S_OK},
        Graphics::Gdi::{CreateDIBSection, DeleteObject, ScreenToClient, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS},
        System::{
            Com::{CoCreateInstance, IDataObject, CLSCTX_INPROC_SERVER, DVASPECT_CONTENT, FORMATETC, STGMEDIUM, STGMEDIUM_0, TYMED_HGLOBAL},
            DataExchange::RegisterClipboardFormatW,
            Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE},
            Ole::{
                DoDragDrop, IDropSource, IDropSource_Impl, IDropTarget, IDropTarget_Impl, OleInitialize, RegisterDragDrop, ReleaseStgMedium, RevokeDragDrop, CF_HDROP, CF_UNICODETEXT,
                DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_LINK, DROPEFFECT_MOVE, DROPEFFECT_NONE,
            },
            SystemServices::{MK_CONTROL, MK_LBUTTON, MK_MBUTTON, MK_RBUTTON, MK_SHIFT, MODIFIERKEYS_FLAGS},
        },
        UI::{
            Input::KeyboardAndMouse::{GetKeyState, VK_LBUTTON},
            Shell::{CLSID_DragDropHelper, DragQueryFileW, IDragSourceHelper, IDropTargetHelper, SHCreateDataObject, DROPFILES, HDROP, SHDRAGIMAGE},
            WindowsAndMessaging::GetCursorPos,
        },
    },
};

// CEF's drag operations (cef_drag_operations_mask_t) and event flags.
const OP_COPY: i32 = 1;
const OP_LINK: i32 = 2;
const OP_MOVE: i32 = 16;
/// OLE's Alt key state (not among the `windows` crate's MK_ flags).
const MK_ALT: MODIFIERKEYS_FLAGS = MODIFIERKEYS_FLAGS(0x20);

thread_local! {
    /// Input window → its drop target (registered with OLE).
    static TARGETS: RefCell<HashMap<isize, IDropTarget>> = RefCell::new(HashMap::new());
    /// Input window → the operation its page last allowed for the drag over
    /// it (`update_drag_cursor`, which comes after the drag-over it answers).
    static OPS: RefCell<HashMap<isize, i32>> = RefCell::new(HashMap::new());
    /// The page's own data while a drag it started runs: dropped on a page
    /// it goes as it is (not rebuilt from the data object).
    static CURRENT: RefCell<Option<DragData>> = const { RefCell::new(None) };
    /// The text of the last drag-out's data object (tests).
    static LAST_OUT: RefCell<Option<String>> = const { RefCell::new(None) };
}

/// While set, a drag the page starts only builds its data object (whose text
/// is kept, [`last_drag_out`]) and ends at once: `DoDragDrop` would wait for
/// the real mouse (tests).
static PROBE: AtomicBool = AtomicBool::new(false);

fn ops_mask(bits: i32) -> DragOperationsMask {
    DragOperationsMask::from(sys::cef_drag_operations_mask_t(bits))
}

fn ops_bits(m: DragOperationsMask) -> i32 {
    sys::cef_drag_operations_mask_t::from(m).0
}

fn effect_to_ops(e: DROPEFFECT) -> i32 {
    let mut ops = 0;
    if e.0 & DROPEFFECT_COPY.0 != 0 {
        ops |= OP_COPY;
    }
    if e.0 & DROPEFFECT_LINK.0 != 0 {
        ops |= OP_LINK;
    }
    if e.0 & DROPEFFECT_MOVE.0 != 0 {
        ops |= OP_MOVE;
    }
    ops
}

fn ops_to_effect(ops: i32) -> DROPEFFECT {
    let mut e = DROPEFFECT_NONE.0;
    if ops & OP_COPY != 0 {
        e |= DROPEFFECT_COPY.0;
    }
    if ops & OP_LINK != 0 {
        e |= DROPEFFECT_LINK.0;
    }
    if ops & OP_MOVE != 0 {
        e |= DROPEFFECT_MOVE.0;
    }
    DROPEFFECT(e)
}

/// CEF's event flags from OLE's key state.
fn key_flags(k: MODIFIERKEYS_FLAGS) -> u32 {
    let mut m = 0;
    for (mk, flag) in [(MK_SHIFT, 2), (MK_CONTROL, 4), (MK_ALT, 8), (MK_LBUTTON, 16), (MK_MBUTTON, 32), (MK_RBUTTON, 64)] {
        if k.0 & mk.0 != 0 {
            m |= flag;
        }
    }
    m
}

fn ole_ready() -> bool {
    thread_local!(static OK: bool = {
        // SAFETY: once on this (the UI) thread; Chromium has usually done it
        // already, which makes this a counted no-op.
        match unsafe { OleInitialize(None) } {
            Ok(()) => true,
            Err(e) => {
                log::error!("engine: OLE is not available for page drag and drop: {e}");
                false
            }
        }
    });
    OK.with(|x| *x)
}

/// Make input window `key` a drop target.
pub(crate) fn register(key: isize) {
    if !ole_ready() {
        return;
    }
    let target: IDropTarget = Target { key, helper: helper() }.into();
    // SAFETY: a window of this thread; OLE keeps its own reference.
    match unsafe { RegisterDragDrop(HWND(key as _), &target) } {
        Ok(()) => {
            TARGETS.with(|t| t.borrow_mut().insert(key, target));
        }
        Err(e) => log::warn!("engine: an off-screen page cannot take drops: {e}"),
    }
}

/// The input window is going: no longer a drop target.
pub(crate) fn revoke(key: isize) {
    OPS.with(|o| o.borrow_mut().remove(&key));
    if TARGETS.with(|t| t.borrow_mut().remove(&key)).is_some() {
        // SAFETY: a window registered above.
        if let Err(e) = unsafe { RevokeDragDrop(HWND(key as _)) } {
            log::debug!("engine: revoking a page's drop target: {e}");
        }
    }
}

/// The page allowed `op` for the drag over it.
pub(crate) fn set_op(key: isize, op: DragOperationsMask) {
    OPS.with(|o| o.borrow_mut().insert(key, ops_bits(op)));
}

fn last_op(key: isize) -> i32 {
    OPS.with(|o| o.borrow().get(&key).copied().unwrap_or(0))
}

/// The shell's drag-image helper (shows the dragged thing's image over
/// windows that take part).
fn helper<T: Interface>() -> Option<T> {
    // SAFETY: an in-process shell object.
    match unsafe { CoCreateInstance(&CLSID_DragDropHelper, None, CLSCTX_INPROC_SERVER) } {
        Ok(h) => Some(h),
        Err(e) => {
            log::debug!("engine: no drag image helper: {e}");
            None
        }
    }
}

/// A point on the screen in the page's view (DIPs), with the flags.
fn page_point(key: isize, scale: f64, x: i32, y: i32, modifiers: u32) -> MouseEvent {
    let mut p = POINT { x, y };
    // SAFETY: a window handle and a point.
    let _ = unsafe { ScreenToClient(HWND(key as _), &mut p) };
    MouseEvent { x: (p.x as f64 / scale).floor() as i32, y: (p.y as f64 / scale).floor() as i32, modifiers }
}

#[implement(IDropTarget)]
struct Target {
    key: isize,
    helper: Option<IDropTargetHelper>,
}

impl Target {
    fn host(&self) -> Option<(BrowserHost, f64)> {
        let (b, s) = crate::osr::page_of(HWND(self.key as _))?;
        Some((b.host()?, s))
    }
}

impl IDropTarget_Impl for Target_Impl {
    fn DragEnter(&self, data: Ref<IDataObject>, keys: MODIFIERKEYS_FLAGS, pt: &POINTL, effect: *mut DROPEFFECT) -> windows::core::Result<()> {
        // SAFETY: OLE's in/out effect.
        let allowed = unsafe { *effect };
        if let (Some(h), Some(d)) = (&self.helper, data.as_ref()) {
            // SAFETY: the helper's own drag image, over this window.
            let _ = unsafe { h.DragEnter(HWND(self.key as _), d, &POINT { x: pt.x, y: pt.y }, allowed) };
        }
        OPS.with(|o| o.borrow_mut().insert(self.key, 0));
        let drag = CURRENT.with(|c| c.borrow().clone()).or_else(|| data.as_ref().and_then(to_drag_data));
        let (Some((host, scale)), Some(mut drag)) = (self.host(), drag) else {
            // SAFETY: as above.
            unsafe { *effect = DROPEFFECT_NONE };
            return Ok(());
        };
        let e = page_point(self.key, scale, pt.x, pt.y, key_flags(keys));
        let ops = ops_mask(effect_to_ops(allowed));
        host.drag_target_drag_enter(Some(&mut drag), Some(&e), ops);
        host.drag_target_drag_over(Some(&e), ops);
        // SAFETY: as above.
        unsafe { *effect = DROPEFFECT(ops_to_effect(last_op(self.key)).0 & allowed.0) };
        Ok(())
    }

    fn DragOver(&self, keys: MODIFIERKEYS_FLAGS, pt: &POINTL, effect: *mut DROPEFFECT) -> windows::core::Result<()> {
        // SAFETY: OLE's in/out effect.
        let allowed = unsafe { *effect };
        let out = match self.host() {
            Some((host, scale)) => {
                let e = page_point(self.key, scale, pt.x, pt.y, key_flags(keys));
                host.drag_target_drag_over(Some(&e), ops_mask(effect_to_ops(allowed)));
                DROPEFFECT(ops_to_effect(last_op(self.key)).0 & allowed.0)
            }
            None => DROPEFFECT_NONE,
        };
        if let Some(h) = &self.helper {
            // SAFETY: as in DragEnter.
            let _ = unsafe { h.DragOver(&POINT { x: pt.x, y: pt.y }, out) };
        }
        // SAFETY: as above.
        unsafe { *effect = out };
        Ok(())
    }

    fn DragLeave(&self) -> windows::core::Result<()> {
        if let Some(h) = &self.helper {
            // SAFETY: as in DragEnter.
            let _ = unsafe { h.DragLeave() };
        }
        if let Some((host, _)) = self.host() {
            host.drag_target_drag_leave();
        }
        Ok(())
    }

    fn Drop(&self, data: Ref<IDataObject>, keys: MODIFIERKEYS_FLAGS, pt: &POINTL, effect: *mut DROPEFFECT) -> windows::core::Result<()> {
        // SAFETY: OLE's in/out effect.
        let allowed = unsafe { *effect };
        let out = match self.host() {
            Some((host, scale)) => {
                let e = page_point(self.key, scale, pt.x, pt.y, key_flags(keys));
                host.drag_target_drag_over(Some(&e), ops_mask(effect_to_ops(allowed)));
                host.drag_target_drop(Some(&e));
                DROPEFFECT(ops_to_effect(last_op(self.key)).0 & allowed.0)
            }
            None => DROPEFFECT_NONE,
        };
        if let (Some(h), Some(d)) = (&self.helper, data.as_ref()) {
            // SAFETY: as in DragEnter.
            let _ = unsafe { h.Drop(d, &POINT { x: pt.x, y: pt.y }, out) };
        }
        // SAFETY: as above.
        unsafe { *effect = out };
        Ok(())
    }
}

#[implement(IDropSource)]
struct Source;

impl IDropSource_Impl for Source_Impl {
    fn QueryContinueDrag(&self, escape: BOOL, keys: MODIFIERKEYS_FLAGS) -> HRESULT {
        if escape.as_bool() {
            DRAGDROP_S_CANCEL
        } else if keys.0 & MK_LBUTTON.0 == 0 {
            DRAGDROP_S_DROP
        } else {
            S_OK
        }
    }

    fn GiveFeedback(&self, _effect: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

/// The page started a drag (`start_dragging`): run it as a system drag,
/// then tell the page where and how it ended. 0 declines (CEF ends it).
pub(crate) fn start(key: isize, host: &BrowserHost, scale: f64, data: &DragData, allowed: DragOperationsMask) -> i32 {
    let probe = PROBE.load(Ordering::Relaxed);
    // SAFETY: reads the live button state.
    if !probe && unsafe { GetKeyState(VK_LBUTTON.0 as i32) } >= 0 {
        return 0;
    }
    if !ole_ready() {
        return 0;
    }
    let obj = match data_object(data, scale) {
        Ok(o) => o,
        Err(e) => {
            log::warn!("engine: a page's drag data: {e}");
            return 0;
        }
    };
    let mut result = 0;
    if probe {
        LAST_OUT.with(|l| *l.borrow_mut() = Some(read_text(&obj, CF_UNICODETEXT.0).unwrap_or_default()));
    } else {
        let own = ImplDragData::clone(data);
        if let Some(d) = &own {
            d.reset_file_contents();
        }
        CURRENT.with(|c| *c.borrow_mut() = own);
        let source: IDropSource = Source.into();
        let mut effect = DROPEFFECT_NONE;
        // SAFETY: a modal OLE drag with our data object and source; the
        // drop targets it calls (ours too) run on this thread meanwhile.
        let hr = unsafe { DoDragDrop(&obj, &source, ops_to_effect(ops_bits(allowed)), &mut effect) };
        CURRENT.with(|c| *c.borrow_mut() = None);
        if hr == DRAGDROP_S_DROP {
            result = effect_to_ops(effect);
        } else if hr.is_err() {
            log::warn!("engine: a page's drag: {}", windows::core::Error::from_hresult(hr));
        }
    }
    let mut p = POINT::default();
    // SAFETY: an out-point.
    let _ = unsafe { GetCursorPos(&mut p) };
    let e = page_point(key, scale, p.x, p.y, 0);
    host.drag_source_ended_at(e.x, e.y, ops_mask(result));
    host.drag_source_system_drag_ended();
    1
}

/// Drags the page starts only build their data object (tests).
#[cfg(feature = "dev")]
pub fn set_probe(on: bool) {
    PROBE.store(on, Ordering::Relaxed);
    LAST_OUT.with(|l| *l.borrow_mut() = None);
}

/// The text of the last drag-out's data object, while probing.
#[cfg(feature = "dev")]
pub fn last_drag_out() -> Option<String> {
    LAST_OUT.with(|l| l.borrow().clone())
}

/// A step of a drag from another program, as OLE makes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg(feature = "dev")]
pub enum DropPhase {
    /// The drag enters (and moves over) the window.
    Enter,
    Over,
    Drop,
}

/// Drive view `id`'s registered drop target with a drag of `text` and
/// `files` at (`x`, `y`) of the page (DIPs), as OLE would; returns the
/// effect it answered (tests).
#[cfg(feature = "dev")]
pub fn offer_drop(id: crate::ViewId, x: f64, y: f64, text: &str, files: &[std::path::PathBuf], phase: DropPhase) -> Result<u32, String> {
    let key = crate::osr::page_window(id).ok_or("not an off-screen page")? as isize;
    let target = TARGETS.with(|t| t.borrow().get(&key).cloned()).ok_or("no drop target")?;
    let scale = crate::osr::page_of(HWND(key as _)).ok_or("no browser")?.1;
    let mut p = POINT { x: (x * scale) as i32, y: (y * scale) as i32 };
    // SAFETY: a window handle and a point.
    let _ = unsafe { windows::Win32::Graphics::Gdi::ClientToScreen(HWND(key as _), &mut p) };
    let pt = POINTL { x: p.x, y: p.y };
    let mut effect = DROPEFFECT(DROPEFFECT_COPY.0 | DROPEFFECT_LINK.0 | DROPEFFECT_MOVE.0);
    // SAFETY: calls into our own drop target, as OLE makes them.
    unsafe {
        match phase {
            DropPhase::Enter => {
                let obj = offered(text, files).map_err(|e| e.to_string())?;
                target.DragEnter(&obj, MK_LBUTTON, pt, &mut effect).map_err(|e| e.to_string())?;
            }
            DropPhase::Over => target.DragOver(MK_LBUTTON, pt, &mut effect).map_err(|e| e.to_string())?,
            DropPhase::Drop => {
                let obj = offered(text, files).map_err(|e| e.to_string())?;
                target.Drop(&obj, MODIFIERKEYS_FLAGS(0), pt, &mut effect).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(effect.0)
}

/// A shell data object with `text` and `files` (as Explorer would offer them).
#[cfg(feature = "dev")]
fn offered(text: &str, files: &[std::path::PathBuf]) -> windows::core::Result<IDataObject> {
    // SAFETY: a new, empty shell data object.
    let o: IDataObject = unsafe { SHCreateDataObject(None, None, None::<&IDataObject>)? };
    if !text.is_empty() {
        put(&o, CF_UNICODETEXT.0, &wide_z(text))?;
    }
    let paths: Vec<String> = files.iter().map(|p| p.to_string_lossy().into_owned()).collect();
    if !paths.is_empty() {
        put(&o, CF_HDROP.0, &hdrop(&paths))?;
    }
    Ok(o)
}

// ── Data objects ─────────────────────────────────────────────────────────────

fn format(name: &str) -> u16 {
    let w: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: a NUL-terminated name.
    unsafe { RegisterClipboardFormatW(PCWSTR(w.as_ptr())) as u16 }
}

fn etc(cf: u16) -> FORMATETC {
    FORMATETC { cfFormat: cf, ptd: std::ptr::null_mut(), dwAspect: DVASPECT_CONTENT.0, lindex: -1, tymed: TYMED_HGLOBAL.0 as u32 }
}

fn wide_z(s: &str) -> Vec<u8> {
    s.encode_utf16().chain(std::iter::once(0)).flat_map(u16::to_le_bytes).collect()
}

/// Bytes into a new global the data object then owns.
fn put(o: &IDataObject, cf: u16, bytes: &[u8]) -> windows::core::Result<()> {
    // SAFETY: a new movable global, filled while locked, handed over with
    // the release flag (the data object frees it).
    unsafe {
        let g = GlobalAlloc(GMEM_MOVEABLE, bytes.len().max(1))?;
        let p = GlobalLock(g);
        if p.is_null() {
            return Err(windows::core::Error::from_thread());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), p.cast::<u8>(), bytes.len());
        let _ = GlobalUnlock(g);
        let medium = STGMEDIUM { tymed: TYMED_HGLOBAL.0 as u32, u: STGMEDIUM_0 { hGlobal: g }, pUnkForRelease: std::mem::ManuallyDrop::new(None) };
        o.SetData(&etc(cf), &medium, true)
    }
}

/// A format's bytes, if the data object has it as a global.
fn read(o: &IDataObject, cf: u16) -> Option<Vec<u8>> {
    // SAFETY: the medium is read while locked and released after.
    unsafe {
        let mut m = o.GetData(&etc(cf)).ok()?;
        let g: HGLOBAL = m.u.hGlobal;
        let p = GlobalLock(g);
        let out = (!p.is_null()).then(|| std::slice::from_raw_parts(p.cast::<u8>(), GlobalSize(g)).to_vec());
        let _ = GlobalUnlock(g);
        ReleaseStgMedium(&mut m);
        out
    }
}

fn read_text(o: &IDataObject, cf: u16) -> Option<String> {
    let b = read(o, cf)?;
    let w: Vec<u16> = b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|&c| c != 0).collect();
    Some(String::from_utf16_lossy(&w))
}

fn read_files(o: &IDataObject) -> Vec<String> {
    // SAFETY: as `read`; the HDROP is the medium's global.
    unsafe {
        let Ok(mut m) = o.GetData(&etc(CF_HDROP.0)) else { return Vec::new() };
        let drop = HDROP(m.u.hGlobal.0);
        let n = DragQueryFileW(drop, u32::MAX, None);
        let files = (0..n)
            .filter_map(|i| {
                let len = DragQueryFileW(drop, i, None) as usize;
                let mut buf = vec![0u16; len + 1];
                (DragQueryFileW(drop, i, Some(&mut buf)) > 0).then(|| String::from_utf16_lossy(&buf[..len]))
            })
            .collect();
        ReleaseStgMedium(&mut m);
        files
    }
}

/// A `CF_HDROP` global's bytes: `DROPFILES`, then the wide paths, each
/// NUL-terminated, and one more NUL.
fn hdrop(paths: &[String]) -> Vec<u8> {
    let head = DROPFILES { pFiles: std::mem::size_of::<DROPFILES>() as u32, fWide: true.into(), ..Default::default() };
    // SAFETY: a plain C struct viewed as its bytes.
    let mut out = unsafe { std::slice::from_raw_parts((&head as *const DROPFILES).cast::<u8>(), std::mem::size_of::<DROPFILES>()) }.to_vec();
    for p in paths {
        out.extend(wide_z(p));
    }
    out.extend([0, 0]);
    out
}

/// What another program offers, as a page drag: files, a link, text, HTML.
fn to_drag_data(o: &IDataObject) -> Option<DragData> {
    let d = drag_data_create()?;
    for f in read_files(o) {
        let name = std::path::Path::new(&f).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        d.add_file(Some(&CefString::from(f.as_str())), Some(&CefString::from(name.as_str())));
    }
    if let Some(url) = read_text(o, format("UniformResourceLocatorW")).filter(|u| !u.is_empty()) {
        d.set_link_url(Some(&CefString::from(url.as_str())));
    }
    if let Some(t) = read_text(o, CF_UNICODETEXT.0) {
        d.set_fragment_text(Some(&CefString::from(t.as_str())));
    }
    if let Some((html, base)) = read(o, format("HTML Format")).and_then(|b| parse_cf_html(&b)) {
        d.set_fragment_html(Some(&CefString::from(html.as_str())));
        d.set_fragment_base_url(Some(&CefString::from(base.as_str())));
    }
    Some(d)
}

fn us(s: &CefStringUserfree) -> String {
    CefString::from(s).to_string()
}

/// The page's drag as a shell data object: text, link, HTML, file paths,
/// and its image for the drag.
fn data_object(d: &DragData, scale: f64) -> windows::core::Result<IDataObject> {
    // SAFETY: a new, empty shell data object.
    let o: IDataObject = unsafe { SHCreateDataObject(None, None, None::<&IDataObject>)? };
    let text = us(&d.fragment_text());
    let url = if d.is_link() != 0 { us(&d.link_url()) } else { String::new() };
    if !url.is_empty() {
        put(&o, format("UniformResourceLocatorW"), &wide_z(&url))?;
    }
    match (text.is_empty(), url.is_empty()) {
        (false, _) => put(&o, CF_UNICODETEXT.0, &wide_z(&text))?,
        (true, false) => put(&o, CF_UNICODETEXT.0, &wide_z(&url))?,
        _ => {}
    }
    let html = us(&d.fragment_html());
    if !html.is_empty() {
        put(&o, format("HTML Format"), &cf_html(&html, &us(&d.fragment_base_url())))?;
    }
    let mut paths = CefStringList::new();
    if d.file_paths(Some(&mut paths)) != 0 {
        let paths: Vec<String> = paths.into_iter().filter(|p| !p.is_empty()).collect();
        if !paths.is_empty() {
            put(&o, CF_HDROP.0, &hdrop(&paths))?;
        }
    }
    if d.has_image() != 0 {
        drag_image(d, &o, scale);
    }
    Ok(o)
}

/// The drag's image (Chromium's picture of the dragged thing) on the data
/// object, for the shell to show under the cursor.
fn drag_image(d: &DragData, o: &IDataObject, scale: f64) {
    let Some(img) = d.image() else { return };
    let (mut w, mut h) = (0, 0);
    let Some(px) = img.as_bitmap(scale as f32, ColorType::BGRA_8888, AlphaType::PREMULTIPLIED, Some(&mut w), Some(&mut h)) else { return };
    let mut bytes = Vec::new();
    px.data(Some(&mut bytes), 0);
    if w <= 0 || h <= 0 || bytes.len() < (w * h * 4) as usize {
        return;
    }
    let Some(helper) = helper::<IDragSourceHelper>() else { return };
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
        ..Default::default()
    };
    let hot = d.image_hotspot();
    // SAFETY: a top-down 32-bit DIB filled with the image's premultiplied
    // BGRA; the helper owns it once it takes it.
    unsafe {
        let mut bits = std::ptr::null_mut();
        let Ok(bmp) = CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) else { return };
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), bits.cast::<u8>(), (w * h * 4) as usize);
        let shdi = SHDRAGIMAGE {
            sizeDragImage: SIZE { cx: w, cy: h },
            ptOffset: POINT { x: (hot.x as f64 * scale) as i32, y: (hot.y as f64 * scale) as i32 },
            hbmpDragImage: bmp,
            crColorKey: windows::Win32::Foundation::COLORREF(0xffff_ffff),
        };
        if let Err(e) = helper.InitializeFromBitmap(&shdi, o) {
            log::debug!("engine: a drag's image: {e}");
            let _ = DeleteObject(bmp.into());
        }
    }
}

/// HTML in the clipboard's "HTML Format": a header of byte offsets, then
/// the fragment between its markers.
fn cf_html(html: &str, base: &str) -> Vec<u8> {
    const HEAD: &str = "Version:0.9\r\nStartHTML:{0000000}\r\nEndHTML:{1111111}\r\nStartFragment:{2222222}\r\nEndFragment:{3333333}\r\n";
    let source = if base.is_empty() { String::new() } else { format!("SourceURL:{base}\r\n") };
    let pre = "<html><body>\r\n<!--StartFragment-->";
    let post = "<!--EndFragment-->\r\n</body></html>";
    let start_html = HEAD.len() + source.len();
    let start_frag = start_html + pre.len();
    let end_frag = start_frag + html.len();
    let end_html = end_frag + post.len();
    let head = HEAD
        .replace("{0000000}", &format!("{start_html:09}"))
        .replace("{1111111}", &format!("{end_html:09}"))
        .replace("{2222222}", &format!("{start_frag:09}"))
        .replace("{3333333}", &format!("{end_frag:09}"));
    let mut out = format!("{head}{source}{pre}{html}{post}").into_bytes();
    out.push(0);
    out
}

/// The fragment and source URL of "HTML Format" bytes.
fn parse_cf_html(b: &[u8]) -> Option<(String, String)> {
    let text = String::from_utf8_lossy(b);
    let field = |name: &str| text.lines().find_map(|l| l.strip_prefix(name)).map(str::trim);
    let num = |name: &str| field(name).and_then(|v| v.parse::<usize>().ok());
    let (start, end) = (num("StartFragment:")?, num("EndFragment:")?);
    let frag = b.get(start..end.min(b.len()))?;
    Some((String::from_utf8_lossy(frag).into_owned(), field("SourceURL:").unwrap_or_default().to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effects_and_operations_round_trip() {
        let all = DROPEFFECT(DROPEFFECT_COPY.0 | DROPEFFECT_LINK.0 | DROPEFFECT_MOVE.0);
        assert_eq!(effect_to_ops(all), OP_COPY | OP_LINK | OP_MOVE);
        assert_eq!(ops_to_effect(OP_COPY), DROPEFFECT_COPY);
        // Chromium's "generic" and "private" have no OLE effect.
        assert_eq!(ops_to_effect(4 | 8), DROPEFFECT_NONE);
        assert_eq!(key_flags(MODIFIERKEYS_FLAGS(MK_SHIFT.0 | MK_LBUTTON.0)), 2 | 16);
    }

    #[test]
    fn html_format_round_trips() {
        let b = cf_html("<b>hé</b>", "https://example.test/");
        let (frag, base) = parse_cf_html(&b).expect("parsed");
        assert_eq!(frag, "<b>hé</b>");
        assert_eq!(base, "https://example.test/");
    }

    #[test]
    fn hdrop_lists_wide_paths() {
        let b = hdrop(&["C:\\a.txt".into(), "C:\\b".into()]);
        let off = std::mem::size_of::<DROPFILES>();
        let w: Vec<u16> = b[off..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        assert_eq!(String::from_utf16_lossy(&w), "C:\\a.txt\0C:\\b\0\0");
    }
}
