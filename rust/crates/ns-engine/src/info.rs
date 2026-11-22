//! What the shell asks about the machine and its views: the displays' work
//! areas, whether a view's DevTools are open, how many cookies a profile holds.

use std::sync::{
    atomic::{AtomicI64, Ordering},
    Arc, Mutex,
};

use cef::*;

use crate::{Rect, ViewId};

/// Each display's work area (the screen less the taskbar), in layout
/// pixels; the primary display's first.
pub fn work_areas() -> Vec<Rect> {
    let rect = |d: &Display| {
        let a = d.work_area();
        Rect { x: a.x as f64, y: a.y as f64, w: a.width as f64, h: a.height as f64 }
    };
    let mut out: Vec<Rect> = display_get_primary().map(|d| rect(&d)).into_iter().collect();
    let mut all: Vec<Option<Display>> = vec![None; display_get_count()];
    display_get_alls(Some(&mut all));
    for d in all.iter().flatten() {
        let r = rect(d);
        if !out.contains(&r) {
            out.push(r);
        }
    }
    out
}

/// Whether `view` has its DevTools open.
pub fn has_devtools(view: ViewId) -> bool {
    crate::views::browser_of(view).and_then(|b| b.host()).map(|h| h.has_dev_tools() != 0).unwrap_or(false)
}

/// Reports a visit's total once CEF lets go of the visitor (it visits
/// nothing when there are no cookies, so the end is the visitor's release).
struct Tally {
    /// Cookies seen; -1 when the store could not be read.
    total: AtomicI64,
    done: Mutex<Option<Box<dyn FnOnce(Option<usize>) + Send>>>,
}

impl Drop for Tally {
    fn drop(&mut self) {
        let n = self.total.load(Ordering::SeqCst);
        if let Some(f) = self.done.lock().unwrap_or_else(|e| e.into_inner()).take() {
            f(usize::try_from(n).ok());
        }
    }
}

wrap_cookie_visitor! {
    struct Counter {
        tally: Arc<Tally>,
    }

    impl CookieVisitor {
        fn visit(&self, _cookie: Option<&Cookie>, _count: i32, total: i32, _delete_cookie: Option<&mut i32>) -> i32 {
            self.tally.total.store(total.max(0) as i64, Ordering::SeqCst);
            // The total is all we need.
            0
        }
    }
}

/// Count the cookies in named profile `profile`'s jar; `done` gets `None`
/// when the jar could not be read. Opens the profile if nothing has yet.
pub fn count_cookies(profile: &str, done: impl FnOnce(Option<usize>) + Send + 'static) {
    let tally = Arc::new(Tally { total: AtomicI64::new(0), done: Mutex::new(Some(Box::new(done))) });
    let manager = crate::views::profile_context(profile).and_then(|c| c.cookie_manager(None));
    let Some(manager) = manager else {
        tally.total.store(-1, Ordering::SeqCst);
        return;
    };
    let mut visitor = Counter::new(tally.clone());
    if manager.visit_all_cookies(Some(&mut visitor)) == 0 {
        tally.total.store(-1, Ordering::SeqCst);
    }
}
