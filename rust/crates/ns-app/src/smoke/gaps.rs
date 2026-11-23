//! Smoke steps for small gaps: a right-click on the title bar's drag region
//! opens the chrome's menu, not the OS's.

use std::cell::Cell;

use super::{schedule, wait_for, Smoke};
use crate::app::{App, Target};

pub const FIRST: usize = 680;
pub const LAST: usize = 719;

thread_local! {
    /// A drag-region point of the first window (client layout pixels).
    static CAPTION: Cell<Option<(f64, f64)>> = const { Cell::new(None) };
}

pub fn step(app: &mut App, _target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let win = app.windows.get(&w)?;
    match n {
        // ── Title-bar right-click ───────────────────────────────────────────
        680 => {
            // Somewhere along the top bar the chrome marks as a drag region.
            let id = win.window.id();
            let (width, _) = win.window.content_size();
            let at = [12.0, 24.0, 40.0]
                .into_iter()
                .flat_map(|y| (0..((width as i32 - 160) / 16)).map(move |i| (80.0 + i as f64 * 16.0, y)))
                .find(|&(x, y)| ns_engine::caption_probe(id, x, y, false));
            CAPTION.with(|c| c.set(at));
            smoke.check("the chrome's drag region is the window's caption to the OS", at.is_some(), "no drag point in the top bar");
            schedule(app, 681, 100);
        }
        681 => {
            if let Some((x, y)) = CAPTION.with(Cell::get) {
                ns_engine::caption_probe(win.window.id(), x, y, true);
            }
            wait_for(app, smoke, 682, 4000, move |app, _| app.overlay_visible(w, "ctxmenu"));
        }
        682 => {
            smoke.check("a right-click on the drag region opens the chrome's menu", app.overlay_visible(w, "ctxmenu"), "no menu");
            app.dismiss_popups(w, None);
            schedule(app, super::real_input::FIRST, 300);
        }
        _ => return Some(1),
    }
    None
}
