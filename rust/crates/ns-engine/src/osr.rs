//! Page views rendered off-screen and composited by the shell (Windows,
//! opt-in: `Config::osr` or `NORTHSTAR_OSR=1`).
//!
//! The default page view is CEF's own native child window, clipped with a
//! window region — a pixel mask, so the card's corners are stepped. Here the
//! browser is windowless instead: CEF hands over each frame (a BGRA buffer,
//! or with `NORTHSTAR_OSR_SHARED=1` a D3D11 shared texture), and the frame
//! is drawn over the browser window by DirectComposition, whose rectangle
//! clip rounds the corners anti-aliased, the chrome showing through the
//! arc's part-transparent pixels.
//!
//! Being windowless, the browser gets no input of its own: the host window
//! forwards the mouse, keyboard, focus, IME and its drags to it, and shows
//! its cursor, tooltips and `<select>` popups. Screen readers reach the page
//! through the input window too (osr_a11y.rs); drags leave or enter the page
//! only within it (see ROADMAP).

use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex, OnceLock,
    },
};

use cef::*;
use windows::{
    core::{w, Interface, PCWSTR},
    Win32::{
        Foundation::{HANDLE, HMODULE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::{
            Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP},
            Direct3D11::{D3D11CreateDevice, ID3D11Device, ID3D11Device1, ID3D11DeviceContext, ID3D11Texture2D, D3D11_BOX, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION},
            DirectComposition::{
                DCompositionCreateDevice, IDCompositionDevice, IDCompositionRectangleClip, IDCompositionSurface, IDCompositionTarget, IDCompositionVisual,
                DCOMPOSITION_BORDER_MODE_SOFT,
            },
            Dxgi::{
                Common::{DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM},
                IDXGIDevice,
            },
            Gdi::{ClientToScreen, GetMonitorInfoW, MonitorFromWindow, ScreenToClient, ValidateRect, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        },
        System::{LibraryLoader::GetModuleHandleW, Performance::{QueryPerformanceCounter, QueryPerformanceFrequency}},
        UI::{
            HiDpi::GetDpiForWindow,
            Input::{
                Ime::{
                    ImmGetCompositionStringW, ImmGetContext, ImmReleaseContext, ImmSetCandidateWindow, CANDIDATEFORM, CFS_EXCLUDE, GCS_COMPATTR, GCS_COMPSTR, GCS_CURSORPOS,
                    GCS_RESULTSTR, IME_COMPOSITION_STRING, ISC_SHOWUICOMPOSITIONWINDOW,
                },
                KeyboardAndMouse::{GetDoubleClickTime, GetFocus, GetKeyState, ReleaseCapture, SetCapture, SetFocus, TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT, VK_CAPITAL, VK_CONTROL, VK_ESCAPE, VK_LBUTTON, VK_MBUTTON, VK_MENU, VK_NUMLOCK, VK_RBUTTON, VK_SHIFT},
            },
            WindowsAndMessaging::*,
        },
    },
};

use crate::{Rect, ViewId};

const CLASS: PCWSTR = w!("NorthstarOsrPage");
/// Not in the `windows` crate's window messages.
const WM_MOUSELEAVE: u32 = 0x02A3;
/// The host window's class name, as `GetClassNameW` reports it.
pub(crate) const CLASS_NAME: &str = "NorthstarOsrPage";

static ENABLED: AtomicBool = AtomicBool::new(false);
/// Frames as D3D11 shared textures (`NORTHSTAR_OSR_SHARED=1`) instead of
/// BGRA buffers. Off by default: with shared textures asked for, Chromium
/// gives up (exits) when its GPU process cannot start, where the buffers
/// fall back to software drawing.
static SHARED: AtomicBool = AtomicBool::new(false);

/// Whether page views render off-screen (set once, before CEF starts).
pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// The mode a run uses: `NORTHSTAR_OSR` overrides the configured one either
/// way (`1` off-screen, `0` windowed); anything else leaves it.
pub(crate) fn choose(configured: bool, env: Option<&str>) -> bool {
    match env {
        Some("1") => true,
        Some("0") => false,
        _ => configured,
    }
}

pub(crate) fn enable(on: bool) {
    ENABLED.store(on, Ordering::Relaxed);
    SHARED.store(std::env::var("NORTHSTAR_OSR_SHARED").is_ok_and(|v| v == "1"), Ordering::Relaxed);
}

/// Views whose browser is (or was) windowless (CEF asks for their render
/// handler, possibly off the UI thread).
fn osr_views() -> &'static Mutex<HashSet<ViewId>> {
    static V: OnceLock<Mutex<HashSet<ViewId>>> = OnceLock::new();
    V.get_or_init(Default::default)
}

pub(crate) fn is_osr(id: ViewId) -> bool {
    osr_views().lock().unwrap_or_else(|e| e.into_inner()).contains(&id)
}

/// The render handler a windowless view's client gives CEF.
pub(crate) fn handler(id: ViewId) -> Option<RenderHandler> {
    is_osr(id).then(|| Render::new(id))
}

// ── Frame statistics (the spike example and the smoke run read them) ─────────

static FRAMES: AtomicU64 = AtomicU64::new(0);
static ACCEL_FRAMES: AtomicU64 = AtomicU64::new(0);
static FRAME_US: AtomicU64 = AtomicU64::new(0);

/// Frames presented, how many came as shared textures, and the mean time
/// the browser thread spent presenting one (µs).
pub fn stats() -> (u64, u64, f64) {
    let n = FRAMES.load(Ordering::Relaxed);
    let us = FRAME_US.load(Ordering::Relaxed);
    (n, ACCEL_FRAMES.load(Ordering::Relaxed), if n == 0 { 0.0 } else { us as f64 / n as f64 })
}

fn now_us() -> u64 {
    let (mut c, mut f) = (0i64, 0i64);
    // SAFETY: plain out-parameters.
    unsafe {
        let _ = QueryPerformanceCounter(&mut c);
        let _ = QueryPerformanceFrequency(&mut f);
    }
    if f == 0 {
        0
    } else {
        (c as u128 * 1_000_000 / f as u128) as u64
    }
}

// ── The compositor ───────────────────────────────────────────────────────────
//
// Each browser window gets one DirectComposition target, *topmost*: its
// visuals are drawn over everything in the window, child windows included.
// A page is a visual there at the page's place. The page's own child window
// only takes input: its window region keeps to the pixels the rounded page
// covers fully, so under every part-transparent pixel of the arc lies the
// chrome itself (a window has no redirection surface where its region cuts
// it, and the parent paints there).

struct Gpu {
    _d3d: ID3D11Device,
    d3d1: Option<ID3D11Device1>,
    ctx: ID3D11DeviceContext,
    dcomp: IDCompositionDevice,
}

/// A surface the size of the frame it shows.
struct Layer {
    visual: IDCompositionVisual,
    surface: Option<(IDCompositionSurface, i32, i32)>,
}

struct Page {
    browser: Option<Browser>,
    /// The page's visual (at its place in the window): the page and the
    /// `<select>` popup over it.
    frame: IDCompositionVisual,
    page: Layer,
    clip: IDCompositionRectangleClip,
    popup: Layer,
    /// The browser window whose target shows it, while it is shown.
    shown_in: Option<isize>,
    /// The `<select>` popup's box (view DIPs), while it is shown.
    popup_rect: Option<cef::Rect>,
    /// The view's size (DIPs) and the window's (device pixels).
    size: (i32, i32),
    px: (i32, i32),
    scale: f64,
    radius: f64,
    /// The size and radius the input region was made for.
    region: Option<(i32, i32, i32)>,
    visible: bool,
    cursor: HCURSOR,
    tracking: bool,
    /// The last press: button, time, where (px), and its click count.
    last_press: Option<(MouseButtonType, u32, i32, i32, i32)>,
    /// A drag the page started, the operation it last allowed.
    drag: Option<DragOperationsMask>,
    composing: bool,
    /// Character boxes of the IME composition (view DIPs).
    ime_bounds: Vec<cef::Rect>,
    tooltip: Option<HWND>,
    tooltip_text: String,
}

thread_local! {
    static GPU: RefCell<Option<Gpu>> = const { RefCell::new(None) };
    static GPU_FAILED: RefCell<bool> = const { RefCell::new(false) };
    /// Host window → its page.
    static PAGES: RefCell<HashMap<isize, Page>> = RefCell::new(HashMap::new());
    /// View → host window.
    static BY_VIEW: RefCell<HashMap<ViewId, isize>> = RefCell::new(HashMap::new());
    /// Browser window → its target and root visual.
    static TARGETS: RefCell<HashMap<isize, (IDCompositionTarget, IDCompositionVisual)>> = RefCell::new(HashMap::new());
}

fn gpu<T>(f: impl FnOnce(&Gpu) -> T) -> Option<T> {
    GPU.with(|g| {
        if g.borrow().is_none() && !GPU_FAILED.with(|x| *x.borrow()) {
            match make_gpu() {
                Ok(x) => *g.borrow_mut() = Some(x),
                Err(e) => {
                    log::error!("engine: off-screen pages: no Direct3D/DirectComposition device: {e}");
                    GPU_FAILED.with(|x| *x.borrow_mut() = true);
                }
            }
        }
        g.borrow().as_ref().map(f)
    })
}

fn make_gpu() -> windows::core::Result<Gpu> {
    let mut last = None;
    // Hardware first (it can open the GPU process's shared textures); WARP
    // still composites the BGRA buffers.
    for driver in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
        let (mut d, mut c) = (None, None);
        // SAFETY: out-parameters for a new device.
        let r = unsafe { D3D11CreateDevice(None, driver, HMODULE::default(), D3D11_CREATE_DEVICE_BGRA_SUPPORT, None, D3D11_SDK_VERSION, Some(&mut d), None, Some(&mut c)) };
        match (r, d, c) {
            (Ok(()), Some(d3d), Some(ctx)) => {
                let dxgi: IDXGIDevice = d3d.cast()?;
                // SAFETY: a live DXGI device.
                let dcomp: IDCompositionDevice = unsafe { DCompositionCreateDevice(&dxgi)? };
                let d3d1 = d3d.cast::<ID3D11Device1>().ok();
                log::info!("engine: off-screen pages composite on {}", if driver == D3D_DRIVER_TYPE_HARDWARE { "the GPU" } else { "WARP (software)" });
                return Ok(Gpu { _d3d: d3d, d3d1, ctx, dcomp });
            }
            (Err(e), _, _) => last = Some(e),
            _ => {}
        }
    }
    Err(last.unwrap_or_else(|| windows::core::Error::from_hresult(windows::Win32::Foundation::E_FAIL)))
}

fn new_visual(dc: &IDCompositionDevice) -> windows::core::Result<IDCompositionVisual> {
    // SAFETY: a live device.
    unsafe { dc.CreateVisual() }
}

/// The root visual of a browser window's target, made the first time.
fn root_of(parent: isize) -> Option<IDCompositionVisual> {
    if let Some(r) = TARGETS.with(|t| t.borrow().get(&parent).map(|x| x.1.clone())) {
        return Some(r);
    }
    let made = gpu(|g| -> windows::core::Result<(IDCompositionTarget, IDCompositionVisual)> {
        // SAFETY: DirectComposition objects on a live device and window.
        unsafe {
            let target = g.dcomp.CreateTargetForHwnd(HWND(parent as _), true)?;
            let root = new_visual(&g.dcomp)?;
            target.SetRoot(&root)?;
            Ok((target, root))
        }
    })?;
    match made {
        Ok(x) => {
            let root = x.1.clone();
            TARGETS.with(|t| t.borrow_mut().insert(parent, x));
            Some(root)
        }
        Err(e) => {
            log::error!("engine: off-screen pages: no composition target for the window: {e}");
            None
        }
    }
}

/// Show a page's visual in browser window `parent` (on top of its other
/// pages), or take it out (`None`). A window's target goes with its last page.
fn show_in(page: &mut Page, parent: Option<isize>) {
    if page.shown_in == parent {
        return;
    }
    if let Some(old) = page.shown_in.take() {
        if let Some(root) = TARGETS.with(|t| t.borrow().get(&old).map(|x| x.1.clone())) {
            // SAFETY: a visual that is the root's child.
            if let Err(e) = unsafe { root.RemoveVisual(&page.frame) } {
                log::warn!("engine: hiding an off-screen page: {e}");
            }
        }
        let others = PAGES.with(|p| p.try_borrow().map(|p| p.values().any(|x| x.shown_in == Some(old))).unwrap_or(true));
        if !others {
            TARGETS.with(|t| t.borrow_mut().remove(&old));
        }
    }
    if let Some(new) = parent {
        let Some(root) = root_of(new) else { return };
        // SAFETY: a visual with no parent; added over its siblings.
        match unsafe { root.AddVisual(&page.frame, false, None) } {
            Ok(()) => page.shown_in = Some(new),
            Err(e) => log::warn!("engine: showing an off-screen page: {e}"),
        }
    }
    commit();
}

fn register_class() {
    static DONE: OnceLock<()> = OnceLock::new();
    DONE.get_or_init(|| {
        // SAFETY: registering a window class with a static name and procedure.
        unsafe {
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(wndproc),
                hInstance: GetModuleHandleW(None).unwrap_or_default().into(),
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                lpszClassName: CLASS,
                ..Default::default()
            };
            if RegisterClassExW(&wc) == 0 {
                log::error!("engine: registering the off-screen page window class failed");
            }
        }
    });
}

fn hwnd(h: usize) -> HWND {
    HWND(h as _)
}

/// Make a windowless page browser with a new (hidden) input window in
/// `parent`; returns that window. It is placed and shown by [`apply`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn create(
    id: ViewId,
    parent: usize,
    client: &mut Client,
    url: &str,
    settings: &BrowserSettings,
    extra: Option<&mut DictionaryValue>,
    ctx: Option<&mut RequestContext>,
) -> Option<usize> {
    register_class();
    // SAFETY: a child window of the browser window, of the class above. It
    // draws nothing (the page is the target's visual), so it has no
    // redirection surface.
    let host = unsafe {
        CreateWindowExW(
            WS_EX_NOREDIRECTIONBITMAP,
            CLASS,
            w!(""),
            WS_CHILD | WS_CLIPSIBLINGS,
            0,
            0,
            1,
            1,
            Some(hwnd(parent)),
            None,
            Some(GetModuleHandleW(None).unwrap_or_default().into()),
            None,
        )
    };
    let host = match host {
        Ok(h) => h,
        Err(e) => {
            log::error!("engine: off-screen page window: {e}");
            return None;
        }
    };
    let page = gpu(|g| -> windows::core::Result<Page> {
        // SAFETY: DirectComposition objects on a live device.
        unsafe {
            let frame = new_visual(&g.dcomp)?;
            let page = new_visual(&g.dcomp)?;
            let popup = new_visual(&g.dcomp)?;
            let clip = g.dcomp.CreateRectangleClip()?;
            page.SetBorderMode(DCOMPOSITION_BORDER_MODE_SOFT)?;
            page.SetClip(&clip)?;
            frame.AddVisual(&page, false, None)?;
            frame.AddVisual(&popup, true, &page)?;
            Ok(Page {
                browser: None,
                frame,
                page: Layer { visual: page, surface: None },
                clip,
                popup: Layer { visual: popup, surface: None },
                shown_in: None,
                popup_rect: None,
                size: (1, 1),
                px: (1, 1),
                scale: scale_of(host),
                radius: 0.0,
                region: None,
                visible: false,
                cursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                tracking: false,
                last_press: None,
                drag: None,
                composing: false,
                ime_bounds: Vec::new(),
                tooltip: None,
                tooltip_text: String::new(),
            })
        }
    });
    let page = match page {
        Some(Ok(p)) => p,
        other => {
            if let Some(Err(e)) = other {
                log::error!("engine: off-screen page compositor: {e}");
            }
            // SAFETY: the window made above.
            let _ = unsafe { DestroyWindow(host) };
            return None;
        }
    };
    let key = host.0 as isize;
    PAGES.with(|p| p.borrow_mut().insert(key, page));
    BY_VIEW.with(|b| b.borrow_mut().insert(id, key));
    osr_views().lock().unwrap_or_else(|e| e.into_inner()).insert(id);

    let mut info = WindowInfo::default().set_as_windowless(sys::HWND(host.0 as _));
    info.shared_texture_enabled = SHARED.load(Ordering::Relaxed) as i32;
    let settings = BrowserSettings { windowless_frame_rate: 60, ..settings.clone() };
    if browser_host_create_browser(Some(&info), Some(client), Some(&CefString::from(url)), Some(&settings), extra, ctx) == 0 {
        log::error!("engine: the off-screen page browser was not made");
        forget(id);
        return None;
    }
    Some(host.0 as usize)
}

fn scale_of(h: HWND) -> f64 {
    // SAFETY: a window handle; 0 for a dead one.
    let dpi = unsafe { GetDpiForWindow(h) };
    if dpi == 0 {
        1.0
    } else {
        dpi as f64 / 96.0
    }
}

/// The browser exists: remember it, and tell it its size and visibility.
pub(crate) fn created(id: ViewId, b: &Browser) {
    let Some(key) = BY_VIEW.with(|v| v.borrow().get(&id).copied()) else { return };
    let visible = PAGES.with(|p| {
        let mut p = p.borrow_mut();
        let page = p.get_mut(&key)?;
        page.browser = Some(b.clone());
        Some(page.visible)
    });
    if let (Some(v), Some(h)) = (visible, b.host()) {
        h.was_resized();
        h.was_hidden((!v) as i32);
    }
}

/// Per row of a `w`×`h` box rounded by `r` (device pixels), the columns
/// [left, right) its rounded shape covers *fully*: a pixel the arc crosses
/// is left out (it is drawn part-transparent).
fn covered_rows(w: i32, h: i32, r: i32) -> Vec<(i32, i32)> {
    let rf = r as f64;
    (0..h)
        .map(|y| {
            // Distance into the corner band, from the nearer edge, of the
            // row's edge farther from the arc's centre.
            let dy = if y < r {
                rf - y as f64
            } else if y >= h - r {
                (y + 1 - (h - r)) as f64
            } else {
                return (0, w);
            };
            let reach = rf * rf - dy * dy;
            if reach < 0.0 {
                return (w / 2, w / 2);
            }
            // A pixel's margin more: DirectComposition's edge filter may
            // reach past the exact arc.
            let inset = (rf - reach.sqrt() + 1.0).ceil() as i32;
            (inset.min(w / 2), (w - inset).max(w / 2))
        })
        .collect()
}

/// The input window's region: the rows above, merged.
fn covered_region(w: i32, h: i32, r: i32) -> windows::Win32::Graphics::Gdi::HRGN {
    use windows::Win32::Graphics::Gdi::{CombineRgn, CreateRectRgn, DeleteObject, RGN_OR};
    // SAFETY: regions made and freed here; the result is handed to the window.
    unsafe {
        let all = CreateRectRgn(0, 0, 0, 0);
        let rows = covered_rows(w, h, r);
        let mut y = 0;
        while y < h {
            // Rows alike merge into one rectangle.
            let (l, rt) = rows[y as usize];
            let mut end = y + 1;
            while end < h && rows[end as usize] == (l, rt) {
                end += 1;
            }
            if rt > l {
                let band = CreateRectRgn(l, y, rt, end);
                CombineRgn(Some(all), Some(all), Some(band), RGN_OR);
                let _ = DeleteObject(band.into());
            }
            y = end;
        }
        all
    }
}

/// Put a page where the shell wants it: bounds, corner radius, shown or
/// hidden.
pub(crate) fn apply(child: usize, parent: usize, bounds: Rect, radius: f64, visible: bool) {
    use windows::Win32::Graphics::Gdi::SetWindowRgn;
    let s = scale_of(hwnd(parent));
    let x = (bounds.x * s).round() as i32;
    let y = (bounds.y * s).round() as i32;
    let w = (((bounds.x + bounds.w) * s).round() as i32 - x).max(1);
    let h = (((bounds.y + bounds.h) * s).round() as i32 - y).max(1);
    let r = (radius * s).round() as i32;
    // SAFETY: plain window calls on a live handle (a dead one fails harmlessly).
    unsafe {
        if let Err(e) = SetWindowPos(hwnd(child), None, x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE) {
            log::debug!("engine: off-screen page placement: {e}");
        }
    }
    let size = (bounds.w.round().max(1.0) as i32, bounds.h.round().max(1.0) as i32);
    let Some((browser, resized, shown_changed, region)) = PAGES.with(|p| {
        let mut p = p.borrow_mut();
        let page = p.get_mut(&(child as isize))?;
        let resized = page.size != size || (page.scale - s).abs() > f64::EPSILON;
        let shown_changed = page.visible != visible;
        page.size = size;
        page.px = (w, h);
        page.scale = s;
        page.radius = radius;
        page.visible = visible;
        let region = (page.region != Some((w, h, r))).then(|| {
            page.region = Some((w, h, r));
            (w, h, r)
        });
        // SAFETY: DirectComposition calls on live objects.
        unsafe {
            let _ = page.frame.SetOffsetX2(x as f32);
            let _ = page.frame.SetOffsetY2(y as f32);
        }
        set_clip(page);
        Some((page.browser.clone(), resized, shown_changed, region))
    }) else {
        return;
    };
    // Outside the borrow: showing may drop the window's target.
    set_shown(child as isize, visible.then_some(parent as isize));
    // SAFETY: as above; the region is the window's once set.
    unsafe {
        if let Some((w, h, r)) = region {
            SetWindowRgn(hwnd(child), Some(covered_region(w, h, r)), true);
        }
        let _ = ShowWindow(hwnd(child), if visible { SW_SHOWNA } else { SW_HIDE });
    }
    if let Some(h) = browser.and_then(|b| b.host()) {
        if resized {
            h.notify_screen_info_changed();
            h.was_resized();
        }
        if shown_changed {
            h.was_hidden((!visible) as i32);
        }
    }
    if visible {
        crate::native::lower_chrome_input(parent);
    }
}

/// [`show_in`] for the page of input window `key`, without holding the
/// pages' borrow while the target changes.
fn set_shown(key: isize, parent: Option<isize>) {
    let Some(mut page) = PAGES.with(|p| p.borrow_mut().remove(&key)) else { return };
    let changed = page.shown_in != parent;
    show_in(&mut page, parent);
    PAGES.with(|p| p.borrow_mut().insert(key, page));
    if let (true, Some(parent)) = (changed, parent) {
        restack(parent);
    }
}

/// Stack the window's page visuals as their input windows are stacked (the
/// shell orders those: a glance card over its backdrop, whichever is shown
/// first).
fn restack(parent: isize) {
    let Some(root) = TARGETS.with(|t| t.borrow().get(&parent).map(|x| x.1.clone())) else { return };
    // Top first, as the window manager lists them.
    let mut order = Vec::new();
    // SAFETY: walking the browser window's own child windows.
    unsafe {
        let mut c = GetWindow(HWND(parent as _), GW_CHILD).unwrap_or_default();
        while !c.is_invalid() {
            order.push(c.0 as isize);
            c = GetWindow(c, GW_HWNDNEXT).unwrap_or_default();
        }
    }
    let frames: Vec<IDCompositionVisual> =
        PAGES.with(|p| order.iter().rev().filter_map(|k| p.borrow().get(k).filter(|x| x.shown_in == Some(parent)).map(|x| x.frame.clone())).collect());
    // SAFETY: the root's own children, removed and added back bottom first.
    let res = unsafe {
        (|| -> windows::core::Result<()> {
            root.RemoveAllVisuals()?;
            for f in &frames {
                root.AddVisual(f, false, None)?;
            }
            Ok(())
        })()
    };
    if let Err(e) = res {
        log::warn!("engine: stacking off-screen pages: {e}");
    }
    commit();
}

/// Over the window's other pages (its input window has just been raised).
pub(crate) fn raise(child: usize) {
    if let Some(parent) = PAGES.with(|p| p.borrow().get(&(child as isize)).and_then(|x| x.shown_in)) {
        restack(parent);
    }
}

/// The page's clip: its box, the corners rounded (anti-aliased).
fn set_clip(page: &Page) {
    let r = (page.radius * page.scale) as f32;
    let (w, h) = (page.px.0 as f32, page.px.1 as f32);
    // SAFETY: DirectComposition calls on live objects.
    let res = unsafe {
        (|| -> windows::core::Result<()> {
            let c = &page.clip;
            c.SetLeft2(0.0)?;
            c.SetTop2(0.0)?;
            c.SetRight2(w)?;
            c.SetBottom2(h)?;
            for f in [
                IDCompositionRectangleClip::SetTopLeftRadiusX2,
                IDCompositionRectangleClip::SetTopLeftRadiusY2,
                IDCompositionRectangleClip::SetTopRightRadiusX2,
                IDCompositionRectangleClip::SetTopRightRadiusY2,
                IDCompositionRectangleClip::SetBottomLeftRadiusX2,
                IDCompositionRectangleClip::SetBottomLeftRadiusY2,
                IDCompositionRectangleClip::SetBottomRightRadiusX2,
                IDCompositionRectangleClip::SetBottomRightRadiusY2,
            ] {
                f(c, r)?;
            }
            Ok(())
        })()
    };
    if let Err(e) = res {
        log::warn!("engine: off-screen page clip: {e}");
    }
    commit();
}

fn commit() {
    gpu(|g| {
        // SAFETY: a live device.
        if let Err(e) = unsafe { g.dcomp.Commit() } {
            log::warn!("engine: composition commit: {e}");
        }
    });
}

/// Whether a page's corners are rounded (tests).
pub(crate) fn is_rounded(child: usize) -> bool {
    PAGES.with(|p| p.borrow().get(&(child as isize)).is_some_and(|x| x.radius > 0.0 && x.shown_in.is_some()))
}

/// A page's input window (tests post input to it).
pub fn page_window(id: ViewId) -> Option<usize> {
    key_of(id).map(|k| k as usize)
}

/// Whether a page shows a `<select>` popup (tests).
pub fn popup_shown(id: ViewId) -> bool {
    with_page(id, |p| p.popup_rect.is_some() && p.popup.surface.is_some()).unwrap_or(false)
}

/// Give the page the keyboard: its window takes the focus, which tells the
/// browser (WM_SETFOCUS).
pub(crate) fn focus(id: ViewId) -> bool {
    let Some(key) = BY_VIEW.with(|v| v.borrow().get(&id).copied()) else { return false };
    // SAFETY: a window this module made.
    if let Err(e) = unsafe { SetFocus(Some(HWND(key as _))) } {
        log::debug!("engine: focusing an off-screen page: {e}");
    }
    true
}

/// Close a page: hidden at once, then the browser closed. Its records and
/// window stay until the browser has gone ([`closed`]): CEF asks a closing
/// windowless browser's render handler for its size to the end.
pub(crate) fn close(b: &Browser, child: usize) {
    retire(child as isize);
    if let Some(h) = b.host() {
        h.close_browser(1);
    }
}

/// A page whose browser is still coming: hidden now, gone with the browser
/// (which is closed as soon as it exists).
pub(crate) fn abandon(id: ViewId) {
    if let Some(key) = key_of(id) {
        retire(key);
    }
}

/// Hidden, and out of its browser window: the browser (whose parent window
/// this is) may outlive that window, and CEF fails hard on a closing
/// browser whose parent window has been destroyed.
fn retire(key: isize) {
    hide(key);
    // SAFETY: a window this module made, moved under the message-only parent.
    if let Err(e) = unsafe { SetParent(HWND(key as _), Some(HWND_MESSAGE)) } {
        log::warn!("engine: parking a closing page's window: {e}");
    }
}

fn hide(key: isize) {
    set_shown(key, None);
    // SAFETY: a window this module made.
    unsafe {
        let _ = ShowWindow(HWND(key as _), SW_HIDE);
    }
}

/// The view's browser has closed (on_before_close): its window and
/// compositor objects go.
pub(crate) fn closed(id: ViewId) {
    forget(id);
}

/// The view stays among the windowless ones: CEF may still ask for its
/// render handler after on_before_close, and fails hard without one.
fn forget(id: ViewId) {
    let Some(key) = BY_VIEW.with(|v| v.borrow_mut().remove(&id)) else { return };
    hide(key);
    crate::osr_a11y::forget(key);
    let page = PAGES.with(|p| p.borrow_mut().remove(&key));
    if let Some(t) = page.as_ref().and_then(|p| p.tooltip) {
        // SAFETY: a window this module made.
        let _ = unsafe { DestroyWindow(t) };
    }
    drop(page);
    // Not inside a CEF callback.
    crate::cef_app::post_fn(Box::new(move || {
        // SAFETY: the input window this module made; its browser is gone.
        if let Err(e) = unsafe { DestroyWindow(HWND(key as _)) } {
            log::debug!("engine: closing an off-screen page window: {e}");
        }
    }));
}

/// Into another browser window (the page lives on; it is shown there at
/// its next placement).
pub(crate) fn reparent(child: usize, parent: usize) -> bool {
    set_shown(child as isize, None);
    // SAFETY: window handles.
    let ok = unsafe { SetParent(hwnd(child), Some(hwnd(parent))).is_ok() };
    let b = PAGES.with(|p| p.borrow().get(&(child as isize)).and_then(|x| x.browser.clone()));
    if let Some(h) = b.and_then(|b| b.host()) {
        h.notify_screen_info_changed();
    }
    ok
}

// ── Painting ─────────────────────────────────────────────────────────────────

/// The union of the dirty boxes, cut to the frame.
fn dirty_union(rects: Option<&[cef::Rect]>, w: i32, h: i32) -> RECT {
    let mut u: Option<RECT> = None;
    for r in rects.unwrap_or(&[]) {
        let b = RECT { left: r.x.max(0), top: r.y.max(0), right: (r.x + r.width).min(w), bottom: (r.y + r.height).min(h) };
        if b.right <= b.left || b.bottom <= b.top {
            continue;
        }
        u = Some(match u {
            None => b,
            Some(a) => RECT { left: a.left.min(b.left), top: a.top.min(b.top), right: a.right.max(b.right), bottom: a.bottom.max(b.bottom) },
        });
    }
    u.unwrap_or(RECT { left: 0, top: 0, right: w, bottom: h })
}

/// Draw into a layer's surface (made or remade at `w`×`h`): `draw` gets the
/// surface's texture, the offset of `update` in it, and the update box.
fn present(key: isize, popup: bool, w: i32, h: i32, mut update: RECT, draw: impl FnOnce(&Gpu, &ID3D11Texture2D, POINT, RECT)) {
    let t0 = now_us();
    let done = PAGES.with(|p| {
        let mut p = p.borrow_mut();
        let page = p.get_mut(&key)?;
        let layer = if popup { &mut page.popup } else { &mut page.page };
        gpu(|g| -> windows::core::Result<()> {
            // SAFETY: DirectComposition and D3D11 calls on live objects; the
            // texture is drawn only between BeginDraw and EndDraw.
            unsafe {
                let fresh = !matches!(&layer.surface, Some((_, sw, sh)) if *sw == w && *sh == h);
                if fresh {
                    let s = g.dcomp.CreateSurface(w as u32, h as u32, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_ALPHA_MODE_PREMULTIPLIED)?;
                    layer.visual.SetContent(&s)?;
                    layer.surface = Some((s, w, h));
                    // A new surface is drawn whole.
                    update = RECT { left: 0, top: 0, right: w, bottom: h };
                }
                let (s, _, _) = layer.surface.as_ref().expect("surface");
                let mut off = POINT::default();
                let tex: ID3D11Texture2D = s.BeginDraw(Some(&update), &mut off)?;
                draw(g, &tex, off, update);
                s.EndDraw()?;
                Ok(())
            }
        })
    });
    match done {
        Some(Ok(())) => {
            commit();
            FRAMES.fetch_add(1, Ordering::Relaxed);
            FRAME_US.fetch_add(now_us().saturating_sub(t0), Ordering::Relaxed);
        }
        Some(Err(e)) => log::warn!("engine: presenting an off-screen frame: {e}"),
        _ => {}
    }
}

fn paint(key: isize, type_: PaintElementType, dirty: Option<&[cef::Rect]>, buf: *const u8, w: i32, h: i32) {
    if buf.is_null() || w <= 0 || h <= 0 {
        return;
    }
    let popup = type_ == PaintElementType::POPUP;
    present(key, popup, w, h, dirty_union(dirty, w, h), |g, tex, off, u| {
        let b = D3D11_BOX { left: off.x as u32, top: off.y as u32, front: 0, right: (off.x + u.right - u.left) as u32, bottom: (off.y + u.bottom - u.top) as u32, back: 1 };
        // SAFETY: `buf` is CEF's w×h BGRA frame for this callback; the box
        // starts at the update's first pixel.
        unsafe {
            let src = buf.add(((u.top * w + u.left) * 4) as usize);
            g.ctx.UpdateSubresource(tex, 0, Some(&b), src.cast(), (w * 4) as u32, 0);
        }
    });
}

fn accelerated_paint(key: isize, type_: PaintElementType, dirty: Option<&[cef::Rect]>, info: &AcceleratedPaintInfo) {
    let (w, h) = (info.extra.coded_size.width, info.extra.coded_size.height);
    let (vw, vh) = (info.extra.visible_rect.width.min(w), info.extra.visible_rect.height.min(h));
    let (w, h) = if vw > 0 && vh > 0 { (vw, vh) } else { (w, h) };
    if info.shared_texture_handle.is_null() || w <= 0 || h <= 0 {
        return;
    }
    let src: Option<ID3D11Texture2D> = gpu(|g| {
        let d1 = g.d3d1.as_ref()?;
        // SAFETY: CEF's shared NT handle, valid during this callback.
        match unsafe { d1.OpenSharedResource1::<ID3D11Texture2D>(HANDLE(info.shared_texture_handle)) } {
            Ok(t) => Some(t),
            Err(e) => {
                log::warn!("engine: opening an off-screen frame's texture: {e}");
                None
            }
        }
    })
    .flatten();
    let Some(src) = src else { return };
    let popup = type_ == PaintElementType::POPUP;
    present(key, popup, w, h, dirty_union(dirty, w, h), |g, tex, off, u| {
        let b = D3D11_BOX { left: u.left as u32, top: u.top as u32, front: 0, right: u.right as u32, bottom: u.bottom as u32, back: 1 };
        // SAFETY: both textures live; the copy is queued before CEF reuses
        // its texture (the flush sends it now).
        unsafe {
            g.ctx.CopySubresourceRegion(tex, 0, off.x as u32, off.y as u32, 0, &src, 0, Some(&b));
            g.ctx.Flush();
        }
    });
    ACCEL_FRAMES.fetch_add(1, Ordering::Relaxed);
}

/// Where a `<select>` popup goes: CEF gives its box in view DIPs and it may
/// reach past the view; it is kept inside, as Chromium's own would be.
fn popup_in_view(r: cef::Rect, view: (i32, i32)) -> cef::Rect {
    let mut r = r;
    if r.x + r.width > view.0 {
        r.x = view.0 - r.width;
    }
    if r.y + r.height > view.1 {
        r.y = view.1 - r.height;
    }
    r.x = r.x.max(0);
    r.y = r.y.max(0);
    r
}

fn place_popup(page: &mut Page) {
    // SAFETY: DirectComposition calls on live objects.
    unsafe {
        match page.popup_rect.clone() {
            Some(r) => {
                let r = popup_in_view(r, page.size);
                let _ = page.popup.visual.SetOffsetX2((r.x as f64 * page.scale).round() as f32);
                let _ = page.popup.visual.SetOffsetY2((r.y as f64 * page.scale).round() as f32);
            }
            None => {
                let _ = page.popup.visual.SetContent(None);
                page.popup.surface = None;
            }
        }
    }
    commit();
}

wrap_render_handler! {
    pub(crate) struct Render {
        id: ViewId,
    }

    impl RenderHandler {
        fn view_rect(&self, _browser: Option<&mut Browser>, rect: Option<&mut cef::Rect>) {
            let Some(r) = rect else { return };
            let size = with_page(self.id, |p| p.size).unwrap_or((1, 1));
            *r = cef::Rect { x: 0, y: 0, width: size.0.max(1), height: size.1.max(1) };
        }

        fn screen_info(&self, _browser: Option<&mut Browser>, info: Option<&mut ScreenInfo>) -> i32 {
            let (Some(info), Some(key)) = (info, key_of(self.id)) else { return 0 };
            let s = scale_of(HWND(key as _));
            info.device_scale_factor = s as f32;
            info.depth = 24;
            info.depth_per_component = 8;
            let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
            // SAFETY: a window handle and a sized out-structure.
            if unsafe { GetMonitorInfoW(MonitorFromWindow(HWND(key as _), MONITOR_DEFAULTTONEAREST), &mut mi) }.as_bool() {
                let dip = |r: RECT| cef::Rect {
                    x: (r.left as f64 / s) as i32,
                    y: (r.top as f64 / s) as i32,
                    width: ((r.right - r.left) as f64 / s) as i32,
                    height: ((r.bottom - r.top) as f64 / s) as i32,
                };
                info.rect = dip(mi.rcMonitor);
                info.available_rect = dip(mi.rcWork);
            }
            1
        }

        fn screen_point(&self, _browser: Option<&mut Browser>, view_x: i32, view_y: i32, screen_x: Option<&mut i32>, screen_y: Option<&mut i32>) -> i32 {
            let (Some(sx), Some(sy), Some(key)) = (screen_x, screen_y, key_of(self.id)) else { return 0 };
            let s = scale_of(HWND(key as _));
            let mut p = POINT { x: (view_x as f64 * s).round() as i32, y: (view_y as f64 * s).round() as i32 };
            // SAFETY: a window handle and a point.
            if !unsafe { ClientToScreen(HWND(key as _), &mut p) }.as_bool() {
                return 0;
            }
            *sx = p.x;
            *sy = p.y;
            1
        }

        fn on_popup_show(&self, _browser: Option<&mut Browser>, show: i32) {
            if show == 0 {
                with_page_mut(self.id, |p| {
                    p.popup_rect = None;
                    place_popup(p);
                });
            }
        }

        fn on_popup_size(&self, _browser: Option<&mut Browser>, rect: Option<&cef::Rect>) {
            let Some(r) = rect.cloned() else { return };
            with_page_mut(self.id, |p| {
                p.popup_rect = Some(r);
                place_popup(p);
            });
        }

        fn on_paint(&self, _browser: Option<&mut Browser>, type_: PaintElementType, dirty_rects: Option<&[cef::Rect]>, buffer: *const u8, width: i32, height: i32) {
            if let Some(key) = key_of(self.id) {
                if type_ == PaintElementType::POPUP && with_page(self.id, |p| p.popup_rect.is_none()).unwrap_or(true) {
                    return;
                }
                paint(key, type_, dirty_rects, buffer, width, height);
            }
        }

        fn on_accelerated_paint(&self, _browser: Option<&mut Browser>, type_: PaintElementType, dirty_rects: Option<&[cef::Rect]>, info: Option<&AcceleratedPaintInfo>) {
            if let (Some(key), Some(info)) = (key_of(self.id), info) {
                if type_ == PaintElementType::POPUP && with_page(self.id, |p| p.popup_rect.is_none()).unwrap_or(true) {
                    return;
                }
                accelerated_paint(key, type_, dirty_rects, info);
            }
        }

        fn start_dragging(&self, browser: Option<&mut Browser>, drag_data: Option<&mut DragData>, allowed_ops: DragOperationsMask, x: i32, y: i32) -> i32 {
            // Drags stay inside the page: the page is its own drop target
            // while the button is held (no OLE drag to other windows).
            let (Some(b), Some(data)) = (browser, drag_data) else { return 0 };
            let Some(h) = b.host() else { return 0 };
            // SAFETY: reads the live button state.
            if unsafe { GetKeyState(VK_LBUTTON.0 as i32) } >= 0 {
                return 0;
            }
            with_page_mut(self.id, |p| p.drag = Some(allowed_ops));
            let e = MouseEvent { x, y, modifiers: mouse_modifiers() };
            let mut d = ImplDragData::clone(data).unwrap_or_else(|| Clone::clone(&*data));
            h.drag_target_drag_enter(Some(&mut d), Some(&e), allowed_ops);
            1
        }

        fn update_drag_cursor(&self, _browser: Option<&mut Browser>, operation: DragOperationsMask) {
            with_page_mut(self.id, |p| {
                if p.drag.is_some() {
                    p.drag = Some(operation);
                }
            });
        }

        fn accessibility_handler(&self) -> Option<AccessibilityHandler> {
            key_of(self.id).map(crate::osr_a11y::handler)
        }

        fn on_ime_composition_range_changed(&self, _browser: Option<&mut Browser>, _selected_range: Option<&cef::Range>, character_bounds: Option<&[cef::Rect]>) {
            let bounds = character_bounds.map(|b| b.to_vec()).unwrap_or_default();
            if let Some(key) = key_of(self.id) {
                with_page_mut(self.id, |p| p.ime_bounds = bounds);
                place_candidates(key);
            }
        }
    }
}

fn key_of(id: ViewId) -> Option<isize> {
    BY_VIEW.with(|v| v.borrow().get(&id).copied())
}

fn with_page<T>(id: ViewId, f: impl FnOnce(&Page) -> T) -> Option<T> {
    let key = key_of(id)?;
    PAGES.with(|p| p.try_borrow().ok().and_then(|p| p.get(&key).map(f)))
}

fn with_page_mut<T>(id: ViewId, f: impl FnOnce(&mut Page) -> T) -> Option<T> {
    let key = key_of(id)?;
    PAGES.with(|p| p.try_borrow_mut().ok().and_then(|mut p| p.get_mut(&key).map(f)))
}

// ── Cursor and tooltips (the display handler's, for windowless views) ────────

/// The page asked for a cursor: shown now (the mouse is over the page) and
/// on each WM_SETCURSOR.
pub(crate) fn set_cursor(id: ViewId, cursor: isize) -> bool {
    let Some(key) = key_of(id) else { return false };
    let c = HCURSOR(cursor as _);
    PAGES.with(|p| {
        if let Some(page) = p.borrow_mut().get_mut(&key) {
            page.cursor = c;
        }
    });
    // SAFETY: CEF's cursor handle.
    unsafe {
        SetCursor(Some(c));
    }
    true
}

/// The page's tooltip text (empty hides it), shown under the mouse.
pub(crate) fn tooltip(id: ViewId, text: &str) -> bool {
    let Some(key) = key_of(id) else { return false };
    let host = HWND(key as _);
    let (tip, same) = PAGES.with(|p| {
        let mut p = p.borrow_mut();
        let Some(page) = p.get_mut(&key) else { return (None, true) };
        let same = page.tooltip_text == text;
        page.tooltip_text = text.to_string();
        if page.tooltip.is_none() && !text.is_empty() {
            page.tooltip = make_tooltip(host);
        }
        (page.tooltip, same)
    });
    let Some(tip) = tip else { return true };
    if same {
        return true;
    }
    let mut wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let mut ti = tool_info(host);
    ti.lpszText = windows::core::PWSTR(wide.as_mut_ptr());
    // SAFETY: messages to the tooltip control this module made; the text
    // outlives the synchronous SendMessage.
    unsafe {
        let lp = LPARAM(&ti as *const _ as isize);
        if text.is_empty() {
            SendMessageW(tip, TTM_TRACKACTIVATE, Some(WPARAM(0)), Some(lp));
            return true;
        }
        SendMessageW(tip, TTM_UPDATETIPTEXTW, None, Some(lp));
        let mut pt = POINT::default();
        let _ = GetCursorPos(&mut pt);
        let below = (20.0 * scale_of(host)) as i32;
        SendMessageW(tip, TTM_TRACKPOSITION, None, Some(LPARAM(((pt.x & 0xffff) | (((pt.y + below) & 0xffff) << 16)) as isize)));
        SendMessageW(tip, TTM_TRACKACTIVATE, Some(WPARAM(1)), Some(lp));
    }
    true
}

use windows::Win32::UI::Controls::{TOOLTIPS_CLASSW, TTF_ABSOLUTE, TTF_TRACK, TTM_ADDTOOLW, TTM_SETMAXTIPWIDTH, TTM_TRACKACTIVATE, TTM_TRACKPOSITION, TTM_UPDATETIPTEXTW, TTS_NOPREFIX, TTTOOLINFOW};

fn tool_info(host: HWND) -> TTTOOLINFOW {
    TTTOOLINFOW { cbSize: std::mem::size_of::<TTTOOLINFOW>() as u32, uFlags: TTF_TRACK | TTF_ABSOLUTE, hwnd: host, uId: 1, ..Default::default() }
}

fn make_tooltip(host: HWND) -> Option<HWND> {
    // SAFETY: a tooltip control owned by the page window.
    unsafe {
        let tip = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TRANSPARENT,
            TOOLTIPS_CLASSW,
            None,
            WS_POPUP | WINDOW_STYLE(TTS_NOPREFIX),
            0,
            0,
            0,
            0,
            Some(host),
            None,
            Some(GetModuleHandleW(None).unwrap_or_default().into()),
            None,
        );
        let tip = match tip {
            Ok(t) => t,
            Err(e) => {
                log::warn!("engine: page tooltip window: {e}");
                return None;
            }
        };
        let mut empty = [0u16];
        let mut ti = tool_info(host);
        ti.lpszText = windows::core::PWSTR(empty.as_mut_ptr());
        SendMessageW(tip, TTM_ADDTOOLW, None, Some(LPARAM(&ti as *const _ as isize)));
        SendMessageW(tip, TTM_SETMAXTIPWIDTH, None, Some(LPARAM((400.0 * scale_of(host)) as isize)));
        Some(tip)
    }
}

// ── Input ────────────────────────────────────────────────────────────────────

fn down(vk: u16) -> bool {
    // SAFETY: reads the thread's key state.
    unsafe { GetKeyState(vk as i32) < 0 }
}

fn toggled(vk: u16) -> bool {
    // SAFETY: reads the thread's key state.
    unsafe { GetKeyState(vk as i32) & 1 != 0 }
}

/// CEF's modifier flags from the keyboard and buttons as they are now.
fn mouse_modifiers() -> u32 {
    let mut m = 0;
    for (vk, flag) in [(VK_SHIFT, 2), (VK_CONTROL, 4), (VK_MENU, 8), (VK_LBUTTON, 16), (VK_MBUTTON, 32), (VK_RBUTTON, 64)] {
        if down(vk.0) {
            m |= flag;
        }
    }
    if toggled(VK_CAPITAL.0) {
        m |= 1;
    }
    if toggled(VK_NUMLOCK.0) {
        m |= 256;
    }
    m
}

/// The modifiers of a key message: the held keys, the keypad, which side,
/// and auto-repeat.
fn key_modifiers(vk: usize, lparam: isize) -> u32 {
    let mut m = mouse_modifiers() & !(16 | 32 | 64);
    let extended = lparam & (1 << 24) != 0;
    match vk as u16 {
        // VK_NUMPAD0..VK_DIVIDE
        0x60..=0x6F => m |= 512,
        // Shift, Ctrl, Alt: left or right by scan code / extended bit.
        0x10 => m |= if ((lparam >> 16) & 0xff) == 0x36 { 2048 } else { 1024 },
        0x11 | 0x12 => m |= if extended { 2048 } else { 1024 },
        // Navigation keys off the keypad (not extended) are keypad keys.
        0x21..=0x28 | 0x2D | 0x2E | 0x0C if !extended => m |= 512,
        0x0D if extended => m |= 512,
        _ => {}
    }
    if lparam & (1 << 30) != 0 {
        m |= 8192;
    }
    m
}

fn page_of(h: HWND) -> Option<(Browser, f64)> {
    PAGES.with(|p| p.try_borrow().ok().and_then(|p| p.get(&(h.0 as isize)).and_then(|x| x.browser.clone().map(|b| (b, x.scale)))))
}

fn mouse_at(lparam: LPARAM, scale: f64) -> (i32, i32, MouseEvent) {
    let x = (lparam.0 & 0xffff) as i16 as i32;
    let y = ((lparam.0 >> 16) & 0xffff) as i16 as i32;
    (x, y, MouseEvent { x: (x as f64 / scale).floor() as i32, y: (y as f64 / scale).floor() as i32, modifiers: mouse_modifiers() })
}

/// The click count of a press: one more than the last if it is the same
/// button, soon enough and near enough (the system's double-click rules).
fn click_count(h: HWND, button: MouseButtonType, x: i32, y: i32) -> i32 {
    // SAFETY: plain system queries.
    let (now, dt, dx, dy) = unsafe { (GetMessageTime() as u32, GetDoubleClickTime(), GetSystemMetrics(SM_CXDOUBLECLK) / 2, GetSystemMetrics(SM_CYDOUBLECLK) / 2) };
    PAGES.with(|p| {
        let mut p = p.borrow_mut();
        let Some(page) = p.get_mut(&(h.0 as isize)) else { return 1 };
        let count = match page.last_press {
            Some((b, t, lx, ly, n)) if b == button && now.wrapping_sub(t) <= dt && (x - lx).abs() <= dx && (y - ly).abs() <= dy => n + 1,
            _ => 1,
        };
        page.last_press = Some((button, now, x, y, count));
        count
    })
}

fn finish_drag(h: HWND, host: &BrowserHost, e: &MouseEvent, drop: bool) -> bool {
    let Some(op) = PAGES.with(|p| p.borrow_mut().get_mut(&(h.0 as isize)).and_then(|x| x.drag.take())) else { return false };
    if drop {
        host.drag_target_drop(Some(e));
    } else {
        host.drag_target_drag_leave();
    }
    let op = if drop { op } else { DragOperationsMask::from(sys::cef_drag_operations_mask_t::DRAG_OPERATION_NONE) };
    host.drag_source_ended_at(e.x, e.y, op);
    host.drag_source_system_drag_ended();
    true
}

fn dragging(h: HWND) -> Option<DragOperationsMask> {
    PAGES.with(|p| p.borrow().get(&(h.0 as isize)).and_then(|x| x.drag))
}

fn place_candidates(key: isize) {
    let h = HWND(key as _);
    let Some((r, s)) = PAGES.with(|p| p.borrow().get(&key).and_then(|x| x.ime_bounds.last().cloned().map(|r| (r, x.scale)))) else { return };
    let px = |v: i32| (v as f64 * s).round() as i32;
    let form = CANDIDATEFORM {
        dwIndex: 0,
        dwStyle: CFS_EXCLUDE,
        ptCurrentPos: POINT { x: px(r.x), y: px(r.y + r.height) },
        rcArea: RECT { left: px(r.x), top: px(r.y), right: px(r.x + r.width), bottom: px(r.y + r.height) },
    };
    // SAFETY: the window's own input context, released here.
    unsafe {
        let imc = ImmGetContext(h);
        if !imc.is_invalid() {
            let _ = ImmSetCandidateWindow(imc, &form);
            let _ = ImmReleaseContext(h, imc);
        }
    }
}

fn ime_string(h: HWND, which: IME_COMPOSITION_STRING) -> Option<String> {
    // SAFETY: the window's own input context; the buffer is sized by the
    // first call.
    unsafe {
        let imc = ImmGetContext(h);
        if imc.is_invalid() {
            return None;
        }
        let n = ImmGetCompositionStringW(imc, which, None, 0);
        let out = if n > 0 {
            let mut buf = vec![0u16; n as usize / 2];
            ImmGetCompositionStringW(imc, which, Some(buf.as_mut_ptr().cast()), n as u32);
            Some(String::from_utf16_lossy(&buf))
        } else {
            None
        };
        let _ = ImmReleaseContext(h, imc);
        out
    }
}

fn ime_cursor(h: HWND) -> i32 {
    // SAFETY: as ime_string.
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

fn composition(h: HWND, host: &BrowserHost, lparam: LPARAM) {
    let flags = lparam.0 as u32;
    if flags & GCS_RESULTSTR.0 != 0 {
        if let Some(text) = ime_string(h, GCS_RESULTSTR) {
            let none = cef::Range { from: u32::MAX, to: u32::MAX };
            host.ime_commit_text(Some(&CefString::from(text.as_str())), Some(&none), 0);
            PAGES.with(|p| {
                if let Some(x) = p.borrow_mut().get_mut(&(h.0 as isize)) {
                    x.composing = false;
                }
            });
        }
    }
    if flags & (GCS_COMPSTR.0 | GCS_COMPATTR.0) != 0 {
        let text = ime_string(h, GCS_COMPSTR).unwrap_or_default();
        let len = text.encode_utf16().count() as u32;
        let cursor = if flags & GCS_CURSORPOS.0 != 0 { ime_cursor(h).max(0) as u32 } else { len };
        let underline = CompositionUnderline {
            range: cef::Range { from: 0, to: len },
            color: 0xff000000,
            background_color: 0,
            thick: 0,
            style: CompositionUnderlineStyle::SOLID,
            ..Default::default()
        };
        let none = cef::Range { from: u32::MAX, to: u32::MAX };
        let sel = cef::Range { from: cursor.min(len), to: cursor.min(len) };
        host.ime_set_composition(Some(&CefString::from(text.as_str())), Some(&[underline]), Some(&none), Some(&sel));
        PAGES.with(|p| {
            if let Some(x) = p.borrow_mut().get_mut(&(h.0 as isize)) {
                x.composing = len > 0;
            }
        });
        place_candidates(h.0 as isize);
    }
}

unsafe extern "system" fn wndproc(h: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    // SAFETY: the system's call into this window's procedure.
    unsafe {
        match msg {
            WM_PAINT => {
                let _ = ValidateRect(Some(h), None);
                return LRESULT(0);
            }
            WM_ERASEBKGND => return LRESULT(1),
            WM_SETCURSOR if (lparam.0 & 0xffff) as u32 == HTCLIENT => {
                if let Some(c) = PAGES.with(|p| p.try_borrow().ok().and_then(|p| p.get(&(h.0 as isize)).map(|x| x.cursor))) {
                    SetCursor(Some(c));
                    return LRESULT(1);
                }
            }
            _ => {}
        }
        let Some((b, scale)) = page_of(h) else { return DefWindowProcW(h, msg, wparam, lparam) };
        let Some(host) = b.host() else { return DefWindowProcW(h, msg, wparam, lparam) };
        if let Some(r) = crate::osr_a11y::message(h, msg, wparam, lparam, &host) {
            return r;
        }
        match msg {
            WM_MOUSEMOVE => {
                let (_, _, e) = mouse_at(lparam, scale);
                if let Some(ops) = dragging(h) {
                    host.drag_target_drag_over(Some(&e), ops);
                    return LRESULT(0);
                }
                let tracking = PAGES.with(|p| p.borrow_mut().get_mut(&(h.0 as isize)).map(|x| std::mem::replace(&mut x.tracking, true)).unwrap_or(true));
                if !tracking {
                    let mut t = TRACKMOUSEEVENT { cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32, dwFlags: TME_LEAVE, hwndTrack: h, dwHoverTime: 0 };
                    let _ = TrackMouseEvent(&mut t);
                }
                host.send_mouse_move_event(Some(&e), 0);
                LRESULT(0)
            }
            WM_MOUSELEAVE => {
                PAGES.with(|p| {
                    if let Some(x) = p.borrow_mut().get_mut(&(h.0 as isize)) {
                        x.tracking = false;
                    }
                });
                let mut pt = POINT::default();
                let _ = GetCursorPos(&mut pt);
                let _ = ScreenToClient(h, &mut pt);
                let e = MouseEvent { x: (pt.x as f64 / scale) as i32, y: (pt.y as f64 / scale) as i32, modifiers: mouse_modifiers() };
                host.send_mouse_move_event(Some(&e), 1);
                LRESULT(0)
            }
            WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONUP | WM_MBUTTONUP => {
                let button = match msg {
                    WM_LBUTTONDOWN | WM_LBUTTONUP => MouseButtonType::LEFT,
                    WM_RBUTTONDOWN | WM_RBUTTONUP => MouseButtonType::RIGHT,
                    _ => MouseButtonType::MIDDLE,
                };
                let up = matches!(msg, WM_LBUTTONUP | WM_RBUTTONUP | WM_MBUTTONUP);
                let (x, y, e) = mouse_at(lparam, scale);
                if up {
                    if button == MouseButtonType::LEFT && finish_drag(h, &host, &e, true) {
                        let _ = ReleaseCapture();
                        return LRESULT(0);
                    }
                    let n = PAGES.with(|p| p.borrow().get(&(h.0 as isize)).and_then(|x| x.last_press.map(|l| l.4))).unwrap_or(1);
                    host.send_mouse_click_event(Some(&e), button, 1, n);
                    let _ = ReleaseCapture();
                } else {
                    // A press is the user's: the page takes the keyboard (the
                    // chrome's focus is let go, as for a native page window).
                    if GetFocus() != h {
                        let _ = SetFocus(Some(h));
                    }
                    SetCapture(h);
                    let n = click_count(h, button, x, y);
                    host.send_mouse_click_event(Some(&e), button, 0, n);
                }
                LRESULT(0)
            }
            WM_CAPTURECHANGED => {
                if lparam.0 != h.0 as isize {
                    let (_, _, e) = mouse_at(LPARAM(0), scale);
                    if !finish_drag(h, &host, &e, false) {
                        host.send_capture_lost_event();
                    }
                }
                LRESULT(0)
            }
            WM_MOUSEWHEEL | WM_MOUSEHWHEEL => {
                // Wheel positions are on the screen.
                let mut pt = POINT { x: (lparam.0 & 0xffff) as i16 as i32, y: ((lparam.0 >> 16) & 0xffff) as i16 as i32 };
                let _ = ScreenToClient(h, &mut pt);
                let e = MouseEvent { x: (pt.x as f64 / scale) as i32, y: (pt.y as f64 / scale) as i32, modifiers: mouse_modifiers() };
                let delta = ((wparam.0 >> 16) & 0xffff) as i16 as i32;
                let (dx, dy) = if msg == WM_MOUSEHWHEEL {
                    (-delta, 0)
                } else if down(VK_SHIFT.0) {
                    (delta, 0)
                } else {
                    (0, delta)
                };
                host.send_mouse_wheel_event(Some(&e), dx, dy);
                LRESULT(0)
            }
            WM_SETFOCUS => {
                host.set_focus(1);
                LRESULT(0)
            }
            WM_KILLFOCUS => {
                let composing = PAGES.with(|p| p.borrow_mut().get_mut(&(h.0 as isize)).map(|x| std::mem::replace(&mut x.composing, false)).unwrap_or(false));
                if composing {
                    host.ime_cancel_composition();
                }
                host.set_focus(0);
                LRESULT(0)
            }
            WM_KEYDOWN | WM_KEYUP | WM_SYSKEYDOWN | WM_SYSKEYUP | WM_CHAR | WM_SYSCHAR => {
                if msg == WM_KEYDOWN && wparam.0 == VK_ESCAPE.0 as usize {
                    let (_, _, e) = mouse_at(LPARAM(0), scale);
                    if finish_drag(h, &host, &e, false) {
                        let _ = ReleaseCapture();
                        return LRESULT(0);
                    }
                }
                let type_ = match msg {
                    WM_KEYDOWN | WM_SYSKEYDOWN => KeyEventType::RAWKEYDOWN,
                    WM_KEYUP | WM_SYSKEYUP => KeyEventType::KEYUP,
                    _ => KeyEventType::CHAR,
                };
                let ev = KeyEvent {
                    type_,
                    modifiers: key_modifiers(wparam.0, lparam.0),
                    windows_key_code: wparam.0 as i32,
                    native_key_code: lparam.0 as i32,
                    is_system_key: matches!(msg, WM_SYSKEYDOWN | WM_SYSKEYUP | WM_SYSCHAR) as i32,
                    ..Default::default()
                };
                host.send_key_event(Some(&ev));
                // Alt+F4 still closes the window.
                if msg == WM_SYSKEYDOWN && wparam.0 == 0x73 {
                    return DefWindowProcW(h, msg, wparam, lparam);
                }
                LRESULT(0)
            }
            WM_IME_SETCONTEXT => {
                // The page draws the composition inline.
                let lp = LPARAM(lparam.0 & !(ISC_SHOWUICOMPOSITIONWINDOW as isize));
                DefWindowProcW(h, msg, wparam, lp)
            }
            WM_IME_STARTCOMPOSITION => {
                place_candidates(h.0 as isize);
                LRESULT(0)
            }
            WM_IME_COMPOSITION => {
                composition(h, &host, lparam);
                LRESULT(0)
            }
            WM_IME_ENDCOMPOSITION => {
                let composing = PAGES.with(|p| p.borrow_mut().get_mut(&(h.0 as isize)).map(|x| std::mem::replace(&mut x.composing, false)).unwrap_or(false));
                if composing {
                    host.ime_cancel_composition();
                }
                DefWindowProcW(h, msg, wparam, lparam)
            }
            WM_DPICHANGED_AFTERPARENT => {
                host.notify_screen_info_changed();
                host.was_resized();
                LRESULT(0)
            }
            _ => DefWindowProcW(h, msg, wparam, lparam),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dirty_rects_union_inside_the_frame() {
        let r = |x, y, width, height| cef::Rect { x, y, width, height };
        let u = dirty_union(Some(&[r(10, 10, 5, 5), r(-3, 20, 10, 100)]), 50, 60);
        assert_eq!((u.left, u.top, u.right, u.bottom), (0, 10, 15, 60));
        // Nothing dirty: the whole frame.
        let u = dirty_union(None, 50, 60);
        assert_eq!((u.left, u.top, u.right, u.bottom), (0, 0, 50, 60));
    }

    #[test]
    fn input_region_keeps_to_fully_covered_pixels() {
        let rows = covered_rows(100, 50, 10);
        // The very corner row starts past the arc; the middle is whole.
        assert!(rows[0].0 >= 10 && rows[0].1 <= 90);
        assert_eq!(rows[25], (0, 100));
        // Symmetric top to bottom and left to right.
        assert_eq!(rows[3], rows[46]);
        assert_eq!(rows[3].0, 100 - rows[3].1);
        // Never wider as it nears the corner.
        assert!((1..10).all(|y| rows[y].0 <= rows[y - 1].0));
        // Square: every pixel.
        assert!(covered_rows(20, 20, 0).iter().all(|r| *r == (0, 20)));
    }

    #[test]
    fn select_popups_stay_in_the_view() {
        let r = popup_in_view(cef::Rect { x: 380, y: 290, width: 100, height: 50 }, (400, 300));
        assert_eq!((r.x, r.y), (300, 250));
        let r = popup_in_view(cef::Rect { x: -5, y: 10, width: 100, height: 50 }, (400, 300));
        assert_eq!((r.x, r.y), (0, 10));
    }

    #[test]
    fn the_environment_overrides_either_way() {
        assert!(choose(false, Some("1")));
        assert!(!choose(true, Some("0")));
        assert!(choose(true, None));
        assert!(!choose(false, Some("yes")));
    }
}
