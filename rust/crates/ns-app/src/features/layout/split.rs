//! Split view (features/tabs/split.js, the split parts of ipc/tabs.js).
//!
//! Two tabs share the page card: the window's `split` is (first, second) —
//! left/right in a row, top/bottom in a column — and [`Geom`] holds the
//! orientation and the first pane's share. As in the Electron build the share
//! lives with the window only: every new split starts even, and a pane that
//! swaps ends keeps its own share. Showing a tab outside the pair ends the
//! split; so does closing either pane.
//!
//! The divider sits in the gap between the panes and the pane handles at the
//! top centre of each (renderer/SplitBar). With off-screen pages they are
//! see-through views over the panes (overlays::see_through), as in the
//! Electron build: a 14px grip centred on the gap, the handle's whole strip.
//! Windowed pages draw opaque, so there the divider is exactly the gap wide
//! (the grip would cover both pages' edges) and each handle, a popup window,
//! shows only its pill.

use std::{
    collections::HashMap,
    sync::{atomic::Ordering, Arc, atomic::AtomicBool},
};

use serde_json::{json, Value};

use crate::{
    app::App,
    ipc::{Call, Reply, ViewKey},
    window::{Bounds, BrowserWindow},
};

/// Room between the two panes.
pub const GAP: f64 = 6.0;
/// The divider's grab area when it may overlap the panes (SPLIT_GRIP).
pub const GRIP: f64 = 14.0;
const MIN: f64 = 0.2;
const MAX: f64 = 0.8;
const HANDLE_W: f64 = 108.0;
const HANDLE_H: f64 = 26.0;

pub const CONTROLS: [&str; 3] = ["split-divider", "split-pane0", "split-pane1"];

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Geom {
    /// Stacked (top/bottom) rather than side by side.
    pub col: bool,
    /// The first pane's share of the card.
    pub ratio: f64,
}

impl Default for Geom {
    fn default() -> Self {
        Geom { col: false, ratio: 0.5 }
    }
}

impl Geom {
    /// The two panes in the page card `b` (_splitHalves).
    pub fn halves(&self, b: Bounds) -> (Bounds, Bounds) {
        let r = self.ratio.clamp(MIN, MAX);
        if self.col {
            let h = ((b.h - GAP) * r).round().max(0.0);
            (Bounds { h, ..b }, Bounds { y: b.y + h + GAP, h: (b.h - h - GAP).max(0.0), ..b })
        } else {
            let w = ((b.w - GAP) * r).round().max(0.0);
            (Bounds { w, ..b }, Bounds { x: b.x + w + GAP, w: (b.w - w - GAP).max(0.0), ..b })
        }
    }

    /// The divider, `grip` thick and centred on the gap, and the two pane
    /// handles.
    pub fn controls(&self, b: Bounds, grip: f64) -> (Bounds, [Bounds; 2]) {
        let (a, c) = self.halves(b);
        let divider = if self.col {
            Bounds { x: a.x, y: (a.y + a.h + GAP / 2.0 - grip / 2.0).round(), w: a.w, h: grip }
        } else {
            Bounds { x: (a.x + a.w + GAP / 2.0 - grip / 2.0).round(), y: a.y, w: grip, h: a.h }
        };
        let handle = |p: Bounds| {
            let w = HANDLE_W.min(p.w);
            Bounds { x: (p.x + (p.w - w) / 2.0).round(), y: p.y, w: w.max(0.0), h: HANDLE_H.min(p.h) }
        };
        (divider, [handle(a), handle(c)])
    }
}

#[derive(Default)]
pub struct State {
    /// A divider drag in progress, per window (its ticker runs while set).
    resizing: HashMap<u32, Arc<AtomicBool>>,
}

/// The pair is on the card (the active tab is one of them).
fn shown(win: &BrowserWindow) -> Option<(u32, u32)> {
    win.split.filter(|(a, b)| win.active == Some(*a) || win.active == Some(*b))
}

pub fn place_controls(win: &BrowserWindow, page: Bounds) {
    if shown(win).is_none() {
        return;
    }
    let grip = if crate::overlays::see_through(CONTROLS[0]) { GRIP } else { GAP };
    let (divider, handles) = win.split_geom.controls(page, grip);
    for (name, b) in CONTROLS.iter().zip([divider, handles[0], handles[1]]) {
        if let Some(o) = win.overlays.get(*name) {
            let _ = o.view.set_bounds(b.rect());
        }
    }
}

/// After every event: a split whose pair is no longer on the card ends
/// (showing another tab dissolves it), and the controls follow the pair.
pub fn sync(app: &mut App) {
    let ids: Vec<u32> = app.windows.keys().copied().collect();
    for w in ids {
        let Some(win) = app.windows.get_mut(&w) else { continue };
        if win.split.is_some() && shown(win).is_none() && win.active.is_some() {
            clear(win);
        }
        let want = shown(win).is_some();
        let mut raised = false;
        for name in CONTROLS {
            if let Some(o) = win.overlays.get_mut(name) {
                if o.visible != want {
                    o.visible = want;
                    let _ = o.view.set_visible(want);
                    raised |= want;
                }
            }
        }
        if raised {
            win.relayout();
            win.raise_overlays();
        }
        if !want {
            if let Some(f) = app.ext.layout.split.resizing.remove(&w) {
                f.store(false, Ordering::Relaxed);
            }
        }
    }
}

/// Drop the split without changing which tab shows.
fn clear(win: &mut BrowserWindow) {
    win.split = None;
    win.emit("split-changed", &[Value::Null]);
}

fn send_state(app: &mut App, w: u32) {
    let Some(win) = app.windows.get(&w) else { return };
    let pair = win.split.map(|(a, b)| json!([a, b])).unwrap_or(Value::Null);
    let orient = if win.split_geom.col { "col" } else { "row" };
    win.emit("split-changed", &[pair]);
    for name in CONTROLS {
        app.overlay_emit(w, name, "split:orient", vec![json!(orient)]);
    }
}

/// Two tabs may share the card: both there, one space, neither private.
fn may_pair(win: &BrowserWindow, a: u32, b: u32) -> bool {
    match (win.tabs.get(&a), win.tabs.get(&b)) {
        (Some(x), Some(y)) => a != b && x.workspace == y.workspace && !x.private && !y.private,
        _ => false,
    }
}

/// A tab still lazy (session restore) gets its view before it is shown.
fn wake(app: &mut App, w: u32, i: u32) {
    let lazy = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).filter(|t| t.view.is_none()).map(|t| t.url.clone());
    if let Some(target) = lazy {
        let (url, preload) = app.resolve_target(&target);
        app.rebuild_tab_view(w, i, &url, preload);
    }
}

/// Pair `other` with the active tab; `position` is where the ACTIVE tab
/// lands ('right' | 'left' | 'bottom' | 'top'), so a tab dropped on the
/// right edge of the page ends up on the right (splitWithActive).
pub fn split_with_active(app: &mut App, w: u32, other: u32, position: &str) {
    let Some(a) = app.windows.get(&w).and_then(|x| x.active) else { return };
    if !app.windows.get(&w).map(|x| may_pair(x, a, other)).unwrap_or(false) {
        return;
    }
    for name in CONTROLS {
        app.ensure_overlay(w, name);
    }
    wake(app, w, other);
    let Some(win) = app.windows.get_mut(&w) else { return };
    let first = position == "left" || position == "top";
    win.split_geom = Geom { col: position == "top" || position == "bottom", ratio: 0.5 };
    win.split = Some(if first { (a, other) } else { (other, a) });
    win.show_tab(a);
    send_state(app, w);
}

/// A tab dropped on an edge of the page card: its partner is the page the
/// user was looking at — the most recently active other tab, since the
/// drag itself switched to the tab being dragged (splitDropped).
pub fn split_dropped(app: &mut App, w: u32, dragged: u32, zone: &str) {
    if !["left", "right", "top", "bottom"].contains(&zone) {
        return;
    }
    let Some(win) = app.windows.get(&w) else { return };
    let partner = win
        .tabs
        .iter()
        .filter(|(i, _)| **i != dragged && may_pair(win, dragged, **i))
        .max_by_key(|(_, t)| t.last_active)
        .map(|(i, _)| *i);
    let Some(partner) = partner else { return };
    if win.active != Some(dragged) {
        app.activate(w, dragged);
    }
    split_with_active(app, w, partner, zone);
}

/// Send one pane to a side; the other takes what is left (moveSplitPane).
pub fn move_pane(app: &mut App, w: u32, pane: u32, dir: &str) {
    if !["left", "right", "top", "bottom"].contains(&dir) || pane > 1 {
        return;
    }
    let Some(win) = app.windows.get_mut(&w) else { return };
    let Some((a, b)) = win.split else { return };
    let (me, other) = if pane == 0 { (a, b) } else { (b, a) };
    let col = dir == "top" || dir == "bottom";
    let next = if dir == "left" || dir == "top" { (me, other) } else { (other, me) };
    if win.split_geom.col == col && next == (a, b) {
        return;
    }
    // A pane swapping ends keeps its own share of the card.
    if next.0 != a {
        win.split_geom.ratio = 1.0 - win.split_geom.ratio;
    }
    win.split_geom.col = col;
    win.split = Some(next);
    win.relayout();
    send_state(app, w);
}

pub fn set_ratio(app: &mut App, w: u32, r: f64) {
    let Some(win) = app.windows.get_mut(&w) else { return };
    if win.split.is_none() || !r.is_finite() {
        return;
    }
    let next = r.clamp(MIN, MAX);
    if (next - win.split_geom.ratio).abs() < 0.001 {
        return;
    }
    win.split_geom.ratio = next;
    win.relayout();
}

/// End the split; the active pane (else the first) keeps the card.
pub fn close(app: &mut App, w: u32) {
    let Some(win) = app.windows.get_mut(&w) else { return };
    let Some((a, _)) = win.split else { return };
    let keep = win.active.filter(|x| matches!(win.split, Some((p, q)) if *x == p || *x == q)).unwrap_or(a);
    clear(win);
    win.show_tab(keep);
}

/// Ctrl+Shift+E: split the active tab against the one used before it, or
/// end the split (toggleSplit).
pub fn toggle(app: &mut App, w: u32) {
    let Some(win) = app.windows.get(&w) else { return };
    if win.split.is_some() {
        close(app, w);
        return;
    }
    let Some(a) = win.active else { return };
    let best = win.tabs.iter().filter(|(i, _)| may_pair(win, a, **i)).max_by_key(|(_, t)| t.last_active).map(|(i, _)| *i);
    if let Some(b) = best {
        split_with_active(app, w, b, "right");
    }
}

#[cfg(feature = "dev")]
pub fn is_split(app: &App, w: u32) -> Option<(u32, u32)> {
    app.windows.get(&w).and_then(|x| x.split)
}

// ── Divider drag ─────────────────────────────────────────────────────────────
// The pointer leaves the thin divider on the first move, so the drag follows
// the real cursor until the button comes up.

fn resize_start(app: &mut App, w: u32) {
    if app.windows.get(&w).and_then(|x| x.split).is_none() || app.ext.layout.split.resizing.contains_key(&w) {
        return;
    }
    let alive = super::ticker(&app.proxy, "split-tick", w, 16);
    app.ext.layout.split.resizing.insert(w, alive);
}

fn resize_end(app: &mut App, w: u32) {
    if let Some(f) = app.ext.layout.split.resizing.remove(&w) {
        f.store(false, Ordering::Relaxed);
    }
}

#[cfg(feature = "dev")]
pub fn is_resizing(app: &App, w: u32) -> bool {
    app.ext.layout.split.resizing.contains_key(&w)
}

pub fn tick(app: &mut App, w: u32) {
    if !app.ext.layout.split.resizing.contains_key(&w) {
        return;
    }
    if !app.windows.contains_key(&w) || !super::button_down() {
        resize_end(app, w);
        return;
    }
    let Some(win) = app.windows.get(&w) else { return };
    let Some((x, y)) = super::cursor_in(win) else { return };
    let page = win.page_bounds();
    let r = if win.split_geom.col { (y - page.y) / page.h.max(1.0) } else { (x - page.x) / page.w.max(1.0) };
    set_ratio(app, w, r);
}

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    let from_control = matches!(&call.from, ViewKey::Overlay(_, n) if CONTROLS.contains(&n.as_str()));
    match call.channel.as_str() {
        "tab:split" => {
            let i = call.idx(0)?;
            split_with_active(app, w, i, call.arg(1).as_str().unwrap_or("right"));
        }
        "tab:closeSplit" => close(app, w),
        "split:move" if from_control => {
            let pane = call.arg(0).as_u64().unwrap_or(9) as u32;
            move_pane(app, w, pane, call.str(1));
        }
        "split:resize-start" if from_control => resize_start(app, w),
        "split:resize-end" if from_control => resize_end(app, w),
        _ => return None,
    }
    Some(Ok(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;
    const CARD: Bounds = Bounds { x: 256.0, y: 54.0, w: 1016.0, h: 738.0 };
    #[test]
    fn halves_share_the_card_around_the_gap() {
        let (a, b) = Geom::default().halves(CARD);
        assert_eq!((a.x, a.w, b.x, b.w), (256.0, 505.0, 256.0 + 505.0 + GAP, 505.0));
        assert_eq!(a.h, CARD.h);
        let (a, b) = Geom { col: true, ratio: 0.25 }.halves(CARD);
        assert_eq!((a.h, b.y, a.h + GAP + b.h), (183.0, 54.0 + 183.0 + GAP, CARD.h));
    }
    #[test]
    fn share_is_clamped() {
        let (a, _) = Geom { col: false, ratio: 0.01 }.halves(CARD);
        assert_eq!(a.w, ((CARD.w - GAP) * 0.2).round());
    }
    #[test]
    fn divider_fills_the_gap_and_handles_top_centre() {
        let g = Geom::default();
        let (d, h) = g.controls(CARD, GAP);
        let (a, b) = g.halves(CARD);
        assert_eq!((d.x, d.w, d.h), (a.x + a.w, GAP, a.h));
        // The see-through grip overlaps both panes evenly.
        let (d, _) = g.controls(CARD, GRIP);
        assert_eq!((d.x, d.w), (a.x + a.w - (GRIP - GAP) / 2.0, GRIP));
        let g = Geom { col: true, ratio: 0.5 };
        let (d, _) = g.controls(CARD, GRIP);
        let (a, _) = g.halves(CARD);
        assert_eq!((d.y, d.h, d.w), (a.y + a.h - (GRIP - GAP) / 2.0, GRIP, a.w));
        assert_eq!((h[1].x, h[1].y, h[1].w), ((b.x + (b.w - 108.0) / 2.0).round(), b.y, 108.0));
    }
}
