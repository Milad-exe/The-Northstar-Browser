//! The setup window: one small native window whose page changes — the
//! question, progress while unpacking, then the result and its options —
//! instead of a row of message boxes. The install runs on the calling
//! thread and drives the window, which lives on a thread of its own so it
//! keeps painting while files are written.

use std::{
    cell::{Cell, RefCell},
    sync::mpsc,
    thread,
};

use windows::{
    core::{HSTRING, PCWSTR},
    Win32::{
        Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::Gdi::{
            BeginPaint, CreateFontIndirectW, DeleteObject, EndPaint, FillRect, GetSysColor, GetSysColorBrush, SetBkMode, SetTextColor, COLOR_BTNFACE, COLOR_WINDOW,
            COLOR_WINDOWTEXT, HDC, HFONT, PAINTSTRUCT, TRANSPARENT,
        },
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Controls::{InitCommonControlsEx, ICC_PROGRESS_CLASS, ICC_STANDARD_CLASSES, INITCOMMONCONTROLSEX, PBM_SETMARQUEE, PBM_SETPOS, PBM_SETRANGE32, PBS_MARQUEE, PROGRESS_CLASSW},
            HiDpi::GetDpiForSystem,
            Input::KeyboardAndMouse::{EnableWindow, SetFocus},
            WindowsAndMessaging::{
                AdjustWindowRectEx, CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyWindow, DispatchMessageW, DrawIconEx, EnableMenuItem, GetClientRect, GetMessageW, GetSystemMenu,
                GetSystemMetrics, IsDialogMessageW, LoadCursorW, LoadImageW, MoveWindow, PostMessageW, PostQuitMessage, RegisterClassExW, SendMessageW, SetForegroundWindow, SetWindowTextW,
                ShowWindow, SystemParametersInfoW, TranslateMessage, BM_GETCHECK, BM_SETCHECK, BS_AUTOCHECKBOX, BS_DEFPUSHBUTTON, BS_PUSHBUTTON, DI_NORMAL, HICON, HMENU, ICON_BIG, ICON_SMALL,
                IDC_ARROW, IMAGE_ICON, LR_DEFAULTCOLOR, MF_BYCOMMAND, MF_ENABLED, MF_GRAYED, MSG, NONCLIENTMETRICSW, SC_CLOSE, SM_CXICON, SM_CXSCREEN, SM_CXSMICON, SM_CYSCREEN,
                SPI_GETNONCLIENTMETRICS, SW_HIDE, SW_SHOW, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS, WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP, WM_CLOSE, WM_COMMAND, WM_CTLCOLORBTN,
                WM_CTLCOLORSTATIC, WM_DESTROY, WM_PAINT, WM_SETFONT, WM_SETICON, WNDCLASSEXW, WS_CAPTION, WS_CHILD, WS_MINIMIZEBOX, WS_OVERLAPPED, WS_SYSMENU, WS_TABSTOP,
            },
        },
    },
};

/// What the window shows.
pub struct Page {
    pub heading: String,
    pub body: String,
    /// Up to two check boxes: (label, checked).
    pub checks: Vec<(String, bool)>,
    /// The main button, then optionally the one that backs out. None while
    /// work runs: the window cannot be closed then.
    pub buttons: Vec<String>,
    pub progress: Progress,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Progress {
    None,
    /// A bar the work moves (see [`Ui::progress`]).
    Bar,
    /// Work of unknown length.
    Busy,
}

impl Page {
    pub fn new(heading: impl Into<String>, body: impl Into<String>) -> Self {
        Page { heading: heading.into(), body: body.into(), checks: Vec::new(), buttons: Vec::new(), progress: Progress::None }
    }
    pub fn check(mut self, label: &str, on: bool) -> Self {
        self.checks.push((label.into(), on));
        self
    }
    pub fn buttons(mut self, labels: &[&str]) -> Self {
        self.buttons = labels.iter().map(|s| s.to_string()).collect();
        self
    }
    pub fn progress(mut self, p: Progress) -> Self {
        self.progress = p;
        self
    }
}

/// The button pressed (0 = the main one), or None when the window was
/// closed; and the state of the page's check boxes.
pub struct Answer {
    pub button: Option<usize>,
    pub checks: Vec<bool>,
}

const MSG_PAGE: u32 = WM_APP + 1;
const MSG_PROGRESS: u32 = WM_APP + 2;
const MSG_CLOSE: u32 = WM_APP + 3;
/// Control ids: the main button answers Enter (IDOK), the second Esc (IDCANCEL).
const ID_MAIN: i32 = 1;
const ID_BACK: i32 = 2;
const ID_CHECK: i32 = 10;

// Layout in 96-DPI pixels (scaled by the system DPI).
const W: i32 = 460;
const H: i32 = 236;
const MARGIN: i32 = 24;
const ICON: i32 = 48;
const TEXT_X: i32 = MARGIN + ICON + 16;
const BAND: i32 = 56;
const BUTTON_W: i32 = 100;
const BUTTON_H: i32 = 28;

/// The running window, seen from the install's thread.
pub struct Ui {
    hwnd: isize,
    answers: mpsc::Receiver<Answer>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Ui {
    pub fn open(title: &str) -> Result<Ui, String> {
        let (ready_tx, ready_rx) = mpsc::channel();
        let (answer_tx, answers) = mpsc::channel();
        let title = title.to_string();
        let thread = thread::spawn(move || match create(&title, answer_tx) {
            Ok(hwnd) => {
                let _ = ready_tx.send(Ok(hwnd.0 as isize));
                pump(hwnd);
            }
            Err(e) => {
                let _ = ready_tx.send(Err(e));
            }
        });
        let hwnd = ready_rx.recv().map_err(|e| e.to_string())??;
        Ok(Ui { hwnd, answers, thread: Some(thread) })
    }

    fn post(&self, msg: u32, w: usize, l: isize) {
        // SAFETY: the window lives until `close`; a failed post means it is gone.
        if let Err(e) = unsafe { PostMessageW(Some(HWND(self.hwnd as _)), msg, WPARAM(w), LPARAM(l)) } {
            eprintln!("setup: window message: {e}");
        }
    }

    /// Show `page` and carry on.
    pub fn show(&self, page: Page) {
        // The window thread takes the page back (MSG_PAGE).
        let p = Box::into_raw(Box::new(page));
        // SAFETY: as in `post`; on failure the page is reclaimed here.
        if unsafe { PostMessageW(Some(HWND(self.hwnd as _)), MSG_PAGE, WPARAM(0), LPARAM(p as isize)) }.is_err() {
            drop(unsafe { Box::from_raw(p) });
        }
    }

    /// Show `page` and wait for a button (or the window closing).
    pub fn ask(&self, page: Page) -> Answer {
        self.show(page);
        self.answers.recv().unwrap_or(Answer { button: None, checks: Vec::new() })
    }

    /// Move the bar: `done` of `total`.
    pub fn progress(&self, done: u64, total: u64) {
        let permille = if total == 0 { 0 } else { (done.min(total) * 1000 / total) as usize };
        self.post(MSG_PROGRESS, permille, 0);
    }

    pub fn close(mut self) {
        self.post(MSG_CLOSE, 0, 0);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

// ── The window thread ───────────────────────────────────────────────────────

struct Window {
    hwnd: HWND,
    heading: HWND,
    body: HWND,
    bar: HWND,
    busy: HWND,
    checks: [HWND; 2],
    main: HWND,
    back: HWND,
    fonts: [HFONT; 2],
    /// The page waits for an answer (its buttons count).
    waiting: bool,
    shown: bool,
    check_count: usize,
    button_count: usize,
    answers: mpsc::Sender<Answer>,
}

thread_local! {
    static WINDOW: RefCell<Option<Window>> = const { RefCell::new(None) };
    /// The 48-pixel app icon drawn beside the text (painting must not wait
    /// on `WINDOW`, which is borrowed while a page is applied).
    static ICON_LARGE: Cell<isize> = const { Cell::new(0) };
    static DPI: Cell<i32> = const { Cell::new(96) };
}

fn px(v: i32) -> i32 {
    v * DPI.with(Cell::get) / 96
}

fn wide(s: &str) -> HSTRING {
    HSTRING::from(s)
}

fn hinstance() -> HINSTANCE {
    // SAFETY: this program's own module handle.
    unsafe { GetModuleHandleW(PCWSTR::null()).map(|m| HINSTANCE(m.0)).unwrap_or_default() }
}

/// The app icon (resource 1) at `size` pixels, if the program carries it.
fn icon(size: i32) -> Option<HICON> {
    // SAFETY: a resource of this module, by number.
    unsafe { LoadImageW(Some(hinstance()), PCWSTR(1 as _), IMAGE_ICON, size, size, LR_DEFAULTCOLOR).ok().map(|h| HICON(h.0)) }
}

/// The message font, and a larger, heavier one for the heading.
fn fonts() -> [HFONT; 2] {
    let mut m = NONCLIENTMETRICSW { cbSize: std::mem::size_of::<NONCLIENTMETRICSW>() as u32, ..Default::default() };
    // SAFETY: the struct is sized for the call.
    if let Err(e) = unsafe { SystemParametersInfoW(SPI_GETNONCLIENTMETRICS, m.cbSize, Some(&mut m as *mut _ as _), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) } {
        eprintln!("setup: system font: {e}");
    }
    let body = m.lfMessageFont;
    let mut heading = body;
    heading.lfHeight = body.lfHeight * 3 / 2;
    heading.lfWeight = 600;
    // SAFETY: valid LOGFONTs; the fonts are deleted when the window goes.
    unsafe { [CreateFontIndirectW(&body), CreateFontIndirectW(&heading)] }
}

fn child(parent: HWND, class: PCWSTR, style: u32, id: i32, font: HFONT) -> Result<HWND, String> {
    // SAFETY: a child of our own window; the id doubles as its menu handle.
    let h = unsafe {
        CreateWindowExW(WINDOW_EX_STYLE(0), class, PCWSTR::null(), WS_CHILD | WINDOW_STYLE(style), 0, 0, 0, 0, Some(parent), Some(HMENU(id as _)), Some(hinstance()), None)
    }
    .map_err(|e| e.to_string())?;
    // SAFETY: a font that outlives the control.
    unsafe { SendMessageW(h, WM_SETFONT, Some(WPARAM(font.0 as usize)), Some(LPARAM(1))) };
    Ok(h)
}

fn create(title: &str, answers: mpsc::Sender<Answer>) -> Result<HWND, String> {
    // SAFETY: plain Win32 window creation on this thread.
    unsafe {
        let icc = INITCOMMONCONTROLSEX { dwSize: std::mem::size_of::<INITCOMMONCONTROLSEX>() as u32, dwICC: ICC_PROGRESS_CLASS | ICC_STANDARD_CLASSES };
        let _ = InitCommonControlsEx(&icc);
        DPI.with(|d| d.set(GetDpiForSystem().max(96) as i32));
        let class = wide("NorthstarSetup");
        let wc = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(proc_),
            hInstance: hinstance(),
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            hbrBackground: GetSysColorBrush(COLOR_WINDOW),
            lpszClassName: PCWSTR(class.as_ptr()),
            hIcon: icon(GetSystemMetrics(SM_CXICON)).unwrap_or_default(),
            hIconSm: icon(GetSystemMetrics(SM_CXSMICON)).unwrap_or_default(),
            ..Default::default()
        };
        if RegisterClassExW(&wc) == 0 {
            return Err("could not register the window class".into());
        }
        let style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX;
        let mut r = RECT { left: 0, top: 0, right: px(W), bottom: px(H) };
        let _ = AdjustWindowRectEx(&mut r, style, false, WINDOW_EX_STYLE(0));
        let (w, h) = (r.right - r.left, r.bottom - r.top);
        let (x, y) = ((GetSystemMetrics(SM_CXSCREEN) - w) / 2, (GetSystemMetrics(SM_CYSCREEN) - h) / 2);
        let hwnd = CreateWindowExW(WINDOW_EX_STYLE(0), &class, &wide(title), style, x, y, w, h, None, None, Some(hinstance()), None).map_err(|e| e.to_string())?;
        if let Some(big) = icon(GetSystemMetrics(SM_CXICON)) {
            SendMessageW(hwnd, WM_SETICON, Some(WPARAM(ICON_BIG as usize)), Some(LPARAM(big.0 as isize)));
        }
        if let Some(small) = icon(GetSystemMetrics(SM_CXSMICON)) {
            SendMessageW(hwnd, WM_SETICON, Some(WPARAM(ICON_SMALL as usize)), Some(LPARAM(small.0 as isize)));
        }
        ICON_LARGE.with(|c| c.set(icon(px(ICON)).map(|i| i.0 as isize).unwrap_or(0)));
        let fonts = fonts();
        const SS_NOPREFIX: u32 = 0x80;
        let stat = wide("STATIC");
        let btn = wide("BUTTON");
        let heading = child(hwnd, PCWSTR(stat.as_ptr()), SS_NOPREFIX, -1, fonts[1])?;
        let body = child(hwnd, PCWSTR(stat.as_ptr()), SS_NOPREFIX, -1, fonts[0])?;
        let bar = child(hwnd, PROGRESS_CLASSW, 0, -1, fonts[0])?;
        let busy = child(hwnd, PROGRESS_CLASSW, PBS_MARQUEE, -1, fonts[0])?;
        let check = |i: i32| child(hwnd, PCWSTR(btn.as_ptr()), BS_AUTOCHECKBOX as u32 | WS_TABSTOP.0, ID_CHECK + i, fonts[0]);
        let checks = [check(0)?, check(1)?];
        let main = child(hwnd, PCWSTR(btn.as_ptr()), BS_DEFPUSHBUTTON as u32 | WS_TABSTOP.0, ID_MAIN, fonts[0])?;
        let back = child(hwnd, PCWSTR(btn.as_ptr()), BS_PUSHBUTTON as u32 | WS_TABSTOP.0, ID_BACK, fonts[0])?;
        let text_w = px(W - TEXT_X - MARGIN);
        let _ = MoveWindow(heading, px(TEXT_X), px(MARGIN), text_w, px(30), false);
        let _ = MoveWindow(body, px(TEXT_X), px(MARGIN + 36), text_w, px(64), false);
        for (i, c) in checks.iter().enumerate() {
            let _ = MoveWindow(*c, px(TEXT_X), px(MARGIN + 104 + 26 * i as i32), text_w, px(22), false);
        }
        let _ = MoveWindow(bar, px(TEXT_X), px(MARGIN + 110), text_w, px(14), false);
        let _ = MoveWindow(busy, px(TEXT_X), px(MARGIN + 110), text_w, px(14), false);
        SendMessageW(bar, PBM_SETRANGE32, Some(WPARAM(0)), Some(LPARAM(1000)));
        for c in [heading, body] {
            let _ = ShowWindow(c, SW_SHOW);
        }
        WINDOW.with(|w| {
            *w.borrow_mut() = Some(Window { hwnd, heading, body, bar, busy, checks, main, back, fonts, waiting: false, shown: false, check_count: 0, button_count: 0, answers })
        });
        Ok(hwnd)
    }
}

fn pump(hwnd: HWND) {
    let mut msg = MSG::default();
    // SAFETY: the standard loop; IsDialogMessage gives Tab, Enter and Esc.
    unsafe {
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            if IsDialogMessageW(hwnd, &msg).as_bool() {
                continue;
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

/// Put the buttons in the bottom band, right-aligned, the main one first.
fn place_buttons(w: &Window, count: usize) {
    let y = px(H - BAND + (BAND - BUTTON_H) / 2);
    let right = px(W - MARGIN - BUTTON_W);
    let left = right - px(BUTTON_W + 8);
    // SAFETY: our own controls.
    unsafe {
        let _ = MoveWindow(w.main, if count > 1 { left } else { right }, y, px(BUTTON_W), px(BUTTON_H), true);
        let _ = MoveWindow(w.back, right, y, px(BUTTON_W), px(BUTTON_H), true);
    }
}

fn apply(w: &mut Window, page: Page) {
    let show = |h: HWND, on: bool| unsafe {
        let _ = ShowWindow(h, if on { SW_SHOW } else { SW_HIDE });
    };
    // SAFETY: our own window and controls, on their thread.
    unsafe {
        let _ = SetWindowTextW(w.heading, &wide(&page.heading));
        let _ = SetWindowTextW(w.body, &wide(&page.body));
        show(w.bar, page.progress == Progress::Bar);
        show(w.busy, page.progress == Progress::Busy);
        SendMessageW(w.bar, PBM_SETPOS, Some(WPARAM(0)), None);
        SendMessageW(w.busy, PBM_SETMARQUEE, Some(WPARAM((page.progress == Progress::Busy) as usize)), Some(LPARAM(30)));
        for (i, c) in w.checks.iter().enumerate() {
            match page.checks.get(i) {
                Some((label, on)) => {
                    let _ = SetWindowTextW(*c, &wide(label));
                    SendMessageW(*c, BM_SETCHECK, Some(WPARAM(*on as usize)), None);
                    show(*c, true);
                }
                None => show(*c, false),
            }
        }
        w.check_count = page.checks.len().min(2);
        w.button_count = page.buttons.len().min(2);
        for (i, b) in [w.main, w.back].iter().enumerate() {
            match page.buttons.get(i) {
                Some(label) => {
                    let _ = SetWindowTextW(*b, &wide(label));
                    let _ = EnableWindow(*b, true);
                    show(*b, true);
                }
                None => show(*b, false),
            }
        }
        place_buttons(w, w.button_count);
        w.waiting = w.button_count > 0;
        // While work runs the window cannot be closed.
        let menu = GetSystemMenu(w.hwnd, false);
        let _ = EnableMenuItem(menu, SC_CLOSE, MF_BYCOMMAND | if w.waiting { MF_ENABLED } else { MF_GRAYED });
        if !w.shown {
            w.shown = true;
            let _ = ShowWindow(w.hwnd, SW_SHOW);
            let _ = SetForegroundWindow(w.hwnd);
        }
        if w.waiting {
            let _ = SetFocus(Some(w.main));
        }
    }
}

/// Send the answer for `button` (None: closed) and wait for the next page.
fn answer(w: &mut Window, button: Option<usize>) {
    if !w.waiting {
        return;
    }
    w.waiting = false;
    // SAFETY: our own controls.
    let checks = (0..w.check_count).map(|i| unsafe { SendMessageW(w.checks[i], BM_GETCHECK, None, None).0 == 1 }).collect();
    for b in [w.main, w.back] {
        unsafe {
            let _ = EnableWindow(b, false);
        }
    }
    if w.answers.send(Answer { button, checks }).is_err() {
        eprintln!("setup: nobody waits for the answer");
    }
}

fn with_window(f: impl FnOnce(&mut Window)) {
    WINDOW.with(|cell| match cell.try_borrow_mut() {
        Ok(mut w) => {
            if let Some(w) = w.as_mut() {
                f(w)
            }
        }
        Err(_) => eprintln!("setup: window busy; message dropped"),
    });
}

fn paint(hwnd: HWND) {
    // SAFETY: painting our own client area between Begin/EndPaint.
    unsafe {
        let mut ps = PAINTSTRUCT::default();
        let dc: HDC = BeginPaint(hwnd, &mut ps);
        let mut r = RECT::default();
        let _ = GetClientRect(hwnd, &mut r);
        let band = RECT { top: r.bottom - px(BAND), ..r };
        FillRect(dc, &band, GetSysColorBrush(COLOR_BTNFACE));
        let large = ICON_LARGE.with(Cell::get);
        if large != 0 {
            let _ = DrawIconEx(dc, px(MARGIN), px(MARGIN), HICON(large as _), px(ICON), px(ICON), 0, None, DI_NORMAL);
        }
        let _ = EndPaint(hwnd, &ps);
    }
}

extern "system" fn proc_(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    // SAFETY: the window procedure contract; pages arrive as boxes made by `Ui::show`.
    unsafe {
        match msg {
            MSG_PAGE => {
                let page = Box::from_raw(lp.0 as *mut Page);
                with_window(|w| apply(w, *page));
                LRESULT(0)
            }
            MSG_PROGRESS => {
                with_window(|w| {
                    SendMessageW(w.bar, PBM_SETPOS, Some(WPARAM(wp.0)), None);
                });
                LRESULT(0)
            }
            MSG_CLOSE => {
                let _ = DestroyWindow(hwnd);
                LRESULT(0)
            }
            WM_COMMAND => {
                let id = (wp.0 & 0xFFFF) as i32;
                with_window(|w| match id {
                    ID_MAIN if w.button_count > 0 => answer(w, Some(0)),
                    // The second button, or Esc.
                    ID_BACK => answer(w, if w.button_count > 1 { Some(1) } else { None }),
                    _ => {}
                });
                LRESULT(0)
            }
            WM_CLOSE => {
                with_window(|w| answer(w, None));
                LRESULT(0)
            }
            WM_CTLCOLORSTATIC => {
                let dc = HDC(wp.0 as _);
                SetBkMode(dc, TRANSPARENT);
                SetTextColor(dc, COLORREF(GetSysColor(COLOR_WINDOWTEXT)));
                LRESULT(GetSysColorBrush(COLOR_WINDOW).0 as isize)
            }
            WM_CTLCOLORBTN => LRESULT(GetSysColorBrush(COLOR_BTNFACE).0 as isize),
            WM_PAINT => {
                paint(hwnd);
                LRESULT(0)
            }
            WM_DESTROY => {
                WINDOW.with(|cell| {
                    if let Ok(Some(w)) = cell.try_borrow_mut().map(|mut w| w.take()) {
                        for f in w.fonts {
                            let _ = DeleteObject(f.into());
                        }
                    }
                });
                let large = ICON_LARGE.with(|c| c.replace(0));
                if large != 0 {
                    let _ = DestroyIcon(HICON(large as _));
                }
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wp, lp),
        }
    }
}
