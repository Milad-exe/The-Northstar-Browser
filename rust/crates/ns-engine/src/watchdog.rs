//! Hung pages: the engine's own watch on every visible page.
//!
//! Chromium's hang monitor stays silent for a page with a DevTools session
//! attached (it may be sitting on a breakpoint), and the engine attaches one
//! to every view it evaluates in — so CEF's `on_render_process_unresponsive`
//! never fires here. Instead each visible page is pinged (a trivial
//! `Runtime.evaluate`, answered on the page's main thread); one unanswered
//! for [`HANG_AFTER`] is reported as [`Event::Unresponsive`], and its answer
//! arriving later as [`Event::Responsive`]. Stopping the page crashes its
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
/// Marks a DevTools request as the watchdog's own (never handed to the shell).
pub(crate) const PING_BIT: u64 = 1 << 63;

#[derive(Default)]
struct Watch {
    /// The outstanding ping: (sequence, sent at).
    ping: Option<(u64, Instant)>,
    /// Reported hung and not answered since.
    hung: bool,
    /// The report the shell has not answered yet.
    report: Option<u64>,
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
        crate::cef_app::post_fn_delayed(Box::new(tick), EVERY_MS);
    }
}

fn tick() {
    let pages = crate::views::visible_pages();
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
                Some((_, sent)) if x.report.is_none() && now.duration_since(sent) >= HANG_AFTER => {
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
        if x.ping.map(|(s, _)| s) != Some(seq) {
            return false;
        }
        x.ping = None;
        x.report = None;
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
        if let Some((seq, _)) = x.ping {
            // Waiting restarts the clock on the same ping.
            x.ping = Some((seq, Instant::now()));
        }
        Some(*v)
    });
    let Some(view) = view else { return false };
    if terminate {
        crate::views::devtools_internal(view, "Page.crash", json!({}), PING_BIT);
    }
    true
}
