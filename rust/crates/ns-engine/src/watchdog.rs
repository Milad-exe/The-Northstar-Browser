//! Hung pages: the engine's own watch on every visible page.
//!
//! Chromium's hang monitor stays silent for a page with a DevTools session
//! attached (it may be sitting on a breakpoint), and the engine attaches one
//! to every view it evaluates in — so CEF's `on_render_process_unresponsive`
//! never fires here. Instead each visible page is pinged (a trivial
//! `Runtime.evaluate`, answered on the page's main thread). As in Chromium,
//! a page is hung only when it leaves the user's input unanswered: a key or
//! a click sent to it, not handled after [`HANG_AFTER`] (no ping sent after
//! it has come back), is reported as [`Event::Unresponsive`] — a page merely
//! busy, that nobody is typing into or clicking, is left alone. The ping's
//! answer arriving later is reported as [`Event::Responsive`]. Keys are seen
//! by the views' keyboard handler; presses and wheel turns (Windows) by a
//! mouse hook on the UI thread. Stopping the page crashes its
//! renderer from the IO thread (`Page.crash`, which a hung main thread
//! cannot block), so the shell sees [`Event::Crashed`] as for any crash.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    time::{Duration, Instant},
};

use serde_json::json;

use crate::{Event, ViewId};

/// How long a page may leave a ping unanswered (Chromium's hung-renderer delay).
pub const HANG_AFTER: Duration = Duration::from_secs(15);
const EVERY_MS: i64 = 1000;
/// How long the print dialog may take to come up after printing starts.
const PRINT_SETTLE: Duration = Duration::from_secs(2);
/// Marks a DevTools request as the watchdog's own (never handed to the shell).
pub(crate) const PING_BIT: u64 = 1 << 63;

#[derive(Default)]
struct Watch {
    /// The outstanding ping: (sequence, sent at).
    ping: Option<(u64, Instant)>,
    /// The earliest input sent to the page that it may not have handled yet.
    input: Option<Instant>,
    /// Reported hung and not answered since.
    hung: bool,
    /// The report the shell has not answered yet.
    report: Option<u64>,
    /// The print dialog is open over it: the page cannot answer until it
    /// closes, which is not a hang (it was reported as one, "isn't
    /// responding", while the user was still choosing a printer). Since when.
    printing: Option<Instant>,
}

thread_local! {
    static WATCH: RefCell<HashMap<ViewId, Watch>> = RefCell::new(HashMap::new());
    static NEXT: Cell<u64> = const { Cell::new(1) };
    static RUNNING: Cell<bool> = const { Cell::new(false) };
}

fn next() -> u64 {
    NEXT.with(|n| n.replace(n.get() + 1))
}

/// Start watching (once; the watch re-arms itself).
pub(crate) fn start() {
    if !RUNNING.with(|r| r.replace(true)) {
        #[cfg(windows)]
        mouse::install();
        crate::cef_app::post_fn_delayed(Box::new(tick), EVERY_MS);
    }
}

/// `view` opened the print dialog: no hang is reported for it until it
/// answers again (the dialog has closed).
pub(crate) fn printing(view: ViewId) {
    WATCH.with(|w| w.borrow_mut().entry(view).or_default().printing = Some(Instant::now()));
}

/// The user sent `view` input (a key, a click). Only a watched page counts.
pub(crate) fn input(view: ViewId) {
    noted(view, Instant::now());
}

fn noted(view: ViewId, at: Instant) {
    WATCH.with(|w| {
        if let Some(x) = w.borrow_mut().get_mut(&view) {
            x.input.get_or_insert(at);
        }
    });
}

fn tick() {
    let pages = crate::views::visible_pages();
    #[cfg(windows)]
    for (h, at) in mouse::take() {
        if let Some(v) = crate::views::page_at_hwnd(&pages, h) {
            noted(v, at);
        }
    }
    let now = Instant::now();
    let mut pings = Vec::new();
    let mut reports = Vec::new();
    WATCH.with(|w| {
        let mut w = w.borrow_mut();
        // A page out of sight is not watched, unless it is already hung.
        w.retain(|v, x| x.hung || pages.contains(v));
        for v in &pages {
            let x = w.entry(*v).or_default();
            match x.ping {
                None => {
                    let seq = next();
                    x.ping = Some((seq, now));
                    pings.push((*v, seq));
                }
                Some(_) if x.printing.is_none() && x.report.is_none() && x.input.is_some_and(|t| now.duration_since(t) >= HANG_AFTER) => {
                    let id = next();
                    x.hung = true;
                    x.report = Some(id);
                    reports.push((*v, id));
                }
                _ => {}
            }
        }
    });
    for (v, seq) in pings {
        crate::views::devtools_internal(v, "Runtime.evaluate", json!({"expression": "0", "returnByValue": true}), PING_BIT | seq);
    }
    for (view, id) in reports {
        log::warn!("engine: view {} stopped responding", view.0);
        crate::emit(Event::Unresponsive { view, id });
    }
    crate::cef_app::post_fn_delayed(Box::new(tick), EVERY_MS);
}

/// A watchdog request came back (its answer or its failure: either way the
/// page's main thread is free).
pub(crate) fn answered(view: ViewId, request: u64) {
    let seq = request & !PING_BIT;
    let recovered = WATCH.with(|w| {
        let mut w = w.borrow_mut();
        let Some(x) = w.get_mut(&view) else { return false };
        let Some((s, sent)) = x.ping else { return false };
        if s != seq {
            return false;
        }
        // The page's main thread got here: input sent before the ping is
        // handled (and after a hang, all of it).
        if x.hung || x.input.is_some_and(|t| t <= sent) {
            x.input = None;
        }
        x.ping = None;
        x.report = None;
        // Only a ping sent once the dialog was surely up proves it closed
        // (one answered just before it opened would end the exemption early).
        if x.printing.is_some_and(|since| sent >= since + PRINT_SETTLE) {
            x.printing = None;
        }
        std::mem::replace(&mut x.hung, false)
    });
    if recovered {
        log::info!("engine: view {} responds again", view.0);
        crate::emit(Event::Responsive(view));
    }
}

/// A navigation started or the view went: an outstanding ping may never be
/// answered by the page now shown, so start over.
pub(crate) fn reset(view: ViewId) {
    WATCH.with(|w| w.borrow_mut().remove(&view));
}

/// Answer hung-page report `id`: crash the page's renderer, or keep waiting
/// (it is reported again if it stays hung another [`HANG_AFTER`]). False
/// when the page recovered meanwhile.
pub fn unresponsive_answer(id: u64, terminate: bool) -> bool {
    let view = WATCH.with(|w| {
        let mut w = w.borrow_mut();
        let (v, x) = w.iter_mut().find(|(_, x)| x.report == Some(id))?;
        x.report = None;
        // Waiting restarts the clock on the input still unanswered.
        if x.input.is_some() {
            x.input = Some(Instant::now());
        }
        Some(*v)
    });
    let Some(view) = view else { return false };
    if terminate {
        crate::views::devtools_internal(view, "Page.crash", json!({}), PING_BIT);
    }
    true
}

/// Mouse presses and wheel turns on the UI thread's windows, picked up by the
/// next tick (Chromium's page windows get them; no CEF handler sees them).
#[cfg(windows)]
mod mouse {
    use std::{cell::RefCell, time::Instant};

    use windows::Win32::{
        Foundation::{LPARAM, LRESULT, WPARAM},
        System::Threading::GetCurrentThreadId,
        UI::WindowsAndMessaging::{
            CallNextHookEx, SetWindowsHookExW, HC_ACTION, MOUSEHOOKSTRUCT, WH_MOUSE, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_MOUSEWHEEL, WM_RBUTTONDOWN, WM_XBUTTONDOWN,
        },
    };

    thread_local! {
        static PRESSES: RefCell<Vec<(usize, Instant)>> = const { RefCell::new(Vec::new()) };
    }

    unsafe extern "system" fn hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        let press = matches!(wparam.0 as u32, WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN | WM_MOUSEWHEEL);
        if code == HC_ACTION as i32 && press && lparam.0 != 0 {
            // SAFETY: for HC_ACTION, lparam points at a MOUSEHOOKSTRUCT.
            let h = unsafe { (*(lparam.0 as *const MOUSEHOOKSTRUCT)).hwnd.0 as usize };
            if wparam.0 as u32 != WM_MOUSEWHEEL {
                crate::native::pressed(h);
            }
            PRESSES.with(|p| {
                if let Ok(mut p) = p.try_borrow_mut() {
                    p.push((h, Instant::now()));
                }
            });
        }
        // SAFETY: passing the hook's own arguments on.
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }

    /// Once, on the UI thread.
    pub(super) fn install() {
        // SAFETY: a thread hook on this (the UI) thread, kept for the process's life.
        if let Err(e) = unsafe { SetWindowsHookExW(WH_MOUSE, Some(hook), None, GetCurrentThreadId()) } {
            log::warn!("engine: no mouse hook for the hang watch: {e}");
        }
    }

    pub(super) fn take() -> Vec<(usize, Instant)> {
        PRESSES.with(|p| p.try_borrow_mut().map(|mut p| std::mem::take(&mut *p)).unwrap_or_default())
    }
}
