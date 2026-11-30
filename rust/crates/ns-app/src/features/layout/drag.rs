//! A tab dragged out of the strip (ipc/tabs.js "Tab drag / drop across
//! windows", features/tabs/split.js drop zones).
//!
//! Nothing moves until the release. While the drag is on, the cursor is
//! followed: the window under it is lifted, another window's strip lights
//! up as a merge target, and a page card under it shows the drop sheet
//! (renderer/SplitDrop) with the edge it would split at. On release:
//! another window's strip or page card takes the tab (split against its
//! page when dropped on an edge), this window's own card splits, and
//! anywhere else the tab detaches into a new window.
//!
//! **A moved tab keeps its live page.** The engine moves the tab's browser
//! into the other window's page layer (ns-engine `move_view`), so the page,
//! its scroll and form state, and its history carry over; the shell gives it
//! the next index there and moves its history tree with it. A tab is rebuilt
//! at its URL (with its history tree) instead when its view cannot move: an
//! internal page (its view is guarded under its old key), a tab not loaded
//! yet, or a tab whose space in the new window uses another profile.
//!
//! With off-screen pages the drop sheet is see-through (overlays::see_through):
//! its wash and zone lie over the live panes, as in the Electron build.
//! Windowed pages draw opaque, so there it shows a snapshot of the panes
//! beneath it instead, as the glance backdrop does.

use std::{
    collections::HashMap,
    sync::{atomic::Ordering, Arc, atomic::AtomicBool},
    time::Instant,
};

use serde_json::{json, Value};

use crate::{
    app::{post, App, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
    window::{Bounds, BrowserWindow, Tab, SHELL_TOP, TAB_BAR_H},
};

pub const SHEET: &str = "splitdrop";
/// The top of a window that counts as its tab strip (MERGE_STRIP_H).
const MERGE_STRIP_H: f64 = 48.0;
/// An edge zone is the outer 32% of the card, the drop sheet's own rule.
const DROP_EDGE: f64 = 0.32;
/// A release the chrome never reported ends the drag after this long.
const ORPHAN_MS: u128 = 400;

struct Track {
    src: u32,
    dragged: u32,
    alive: Arc<AtomicBool>,
    raised: Option<u32>,
    /// Another window whose strip is lit as the drop target.
    hover: Option<u32>,
    /// Another window whose drop sheet the cursor is driving.
    card: Option<u32>,
    released: Option<Instant>,
}

#[derive(Default)]
struct Sheet {
    /// The tab being dragged, when the drag started in this window.
    dragged: Option<u32>,
    /// The zone last pushed in (None = not hinted yet).
    hint: Option<Option<String>>,
    /// When the sheet itself last reported a release.
    dropped_at: Option<Instant>,
}

/// A tab on its way to a window whose chrome has not loaded yet.
pub struct Moving {
    tab: Tab,
    nav: Option<(Vec<(String, Option<String>)>, usize)>,
    zoom: Option<f64>,
}

#[derive(Default)]
pub struct State {
    track: Option<Track>,
    sheets: HashMap<u32, Sheet>,
    pending: Vec<(u32, Moving)>,
}

thread_local! {
    /// Bumped whenever a sheet is shown or hidden, so a snapshot that lands
    /// after its sheet has gone is dropped. A thread-local: the snapshot's
    /// DevTools callback has no app to read state from.
    static SHEET_GEN: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Draws the snapshots under the sheet's own wash and zone.
const SHOT_JS: &str = "window.__nsDropShot = window.__nsDropShot || function (i, s) {
  let img = document.getElementById('ns-shot-' + i);
  if (!s) { if (img) img.remove(); return; }
  if (!img) {
    img = document.createElement('img'); img.id = 'ns-shot-' + i; img.alt = '';
    Object.assign(img.style, { position: 'absolute', zIndex: '-1', pointerEvents: 'none', userSelect: 'none' });
    document.body.prepend(img);
  }
  img.src = s.src;
  Object.assign(img.style, { left: s.x + 'px', top: s.y + 'px', width: s.w + 'px', height: s.h + 'px' });
};";

pub fn place_sheet(win: &BrowserWindow, page: Bounds) {
    if let Some(o) = win.overlays.get(SHEET).filter(|o| o.visible) {
        let _ = o.view.set_bounds(page.rect());
        round_sheet(win, &o.view, page);
    }
}

/// A see-through sheet is a page-layer view: its wash keeps to the card's
/// rounded corners. (A popup sheet is square; it only ever shows a snapshot.)
fn round_sheet(win: &BrowserWindow, view: &crate::view::WebView, page: Bounds) {
    if crate::overlays::see_through(SHEET) {
        let radius = if win.layout.top_strip || win.layout.html_fullscreen { 0 } else { crate::window::PAGE_RADIUS };
        crate::surface::round(view, page.w as i32, page.h as i32, radius, win.scale());
    }
}

// ── The drop sheet ───────────────────────────────────────────────────────────

/// Show the sheet over `w`'s page card; `dragged` when the drag is this
/// window's own (showSplitDrop).
fn show_sheet(app: &mut App, w: u32, dragged: Option<u32>) {
    if app.windows.get(&w).map(|x| x.tabs.is_empty()).unwrap_or(true) || !app.ensure_overlay(w, SHEET) {
        return;
    }
    let sheet = app.ext.layout.drag.sheets.entry(w).or_default();
    sheet.dragged = dragged;
    sheet.hint = None;
    app.overlay_emit(w, SHEET, "split-drop:reset", vec![]);
    let Some(win) = app.windows.get_mut(&w) else { return };
    let page = win.page_bounds();
    let Some(o) = win.overlays.get_mut(SHEET) else { return };
    if o.visible {
        return;
    }
    o.visible = true;
    o.bounds = page;
    let _ = o.view.set_bounds(page.rect());
    if crate::overlays::see_through(SHEET) {
        // The live panes show through; lifted over them (a tab made since
        // the sheet was can sit above it).
        let o = win.overlays.get(SHEET).expect("sheet");
        round_sheet(win, &o.view, page);
        let _ = o.view.set_visible(true);
        crate::surface::raise(&o.view);
        return;
    }
    let _ = o.view.evaluate_script(SHOT_JS);
    let sheet_id = o.view.id();
    let gen = SHEET_GEN.with(|g| {
        g.set(g.get() + 1);
        g.get()
    });
    // The panes on the card, the active one first: the sheet appears once
    // that one's snapshot is in (or without it, if the capture fails).
    let mut panes: Vec<u32> = win.active.into_iter().collect();
    if let Some((a, b)) = win.split.filter(|(a, b)| win.active == Some(*a) || win.active == Some(*b)) {
        panes.push(if win.active == Some(a) { b } else { a });
    }
    let views: Vec<&crate::view::WebView> = panes.iter().filter_map(|i| win.tabs.get(i).and_then(|t| t.view.as_ref())).collect();
    if views.is_empty() {
        ns_engine::set_visible(sheet_id, true);
        return;
    }
    for (n, v) in views.into_iter().enumerate() {
        let at = v.bounds().ok().map(|r| (r.x - page.x, r.y - page.y, r.w, r.h));
        v.cdp("Page.captureScreenshot", json!({"format": "jpeg", "quality": 80}), move |r| {
            if SHEET_GEN.with(|g| g.get()) != gen {
                return;
            }
            match (r.as_ref().and_then(|v| v["data"].as_str()), at) {
                (Some(data), Some((x, y, w, h))) => {
                    let shot = json!({"src": format!("data:image/jpeg;base64,{data}"), "x": x, "y": y, "w": w, "h": h});
                    ns_engine::eval(sheet_id, &format!("window.__nsDropShot && window.__nsDropShot({n}, {shot});"));
                }
                _ => log::warn!("layout: no snapshot of the page under the drop sheet"),
            }
            if n == 0 {
                ns_engine::set_visible(sheet_id, true);
            }
        });
    }
}

pub(crate) fn hide_sheet(app: &mut App, w: u32) {
    if let Some(s) = app.ext.layout.drag.sheets.get_mut(&w) {
        s.dragged = None;
        s.hint = None;
    }
    let Some(o) = app.windows.get_mut(&w).and_then(|x| x.overlays.get_mut(SHEET)) else { return };
    if !o.visible {
        return;
    }
    o.visible = false;
    SHEET_GEN.with(|g| g.set(g.get() + 1));
    let _ = o.view.set_visible(false);
    if crate::overlays::see_through(SHEET) {
        return;
    }
    let _ = o.view.evaluate_script("window.__nsDropShot && (window.__nsDropShot(0, null), window.__nsDropShot(1, null));");
}

/// Light the edge `zone` on `w`'s sheet (hintSplitDrop): the sheet of a
/// window the drag only visits gets no pointer events, and the source's
/// own may not either while the drag is the chrome's.
pub(crate) fn hint_sheet(app: &mut App, w: u32, zone: Option<&str>) {
    if !app.overlay_visible(w, SHEET) {
        show_sheet(app, w, app.ext.layout.drag.sheets.get(&w).and_then(|s| s.dragged));
    }
    let Some(s) = app.ext.layout.drag.sheets.get_mut(&w) else { return };
    let zone = zone.map(String::from);
    if s.hint.as_ref() == Some(&zone) {
        return;
    }
    s.hint = Some(zone.clone());
    app.overlay_emit(w, SHEET, "split-drop:hint", vec![json!(zone)]);
}

/// The drag was released over the sheet (handleSplitDrop).
fn sheet_dropped(app: &mut App, w: u32, zone: Option<&str>) {
    let dragged = app.ext.layout.drag.sheets.get(&w).and_then(|s| s.dragged);
    app.ext.layout.drag.sheets.entry(w).or_default().dropped_at = Some(Instant::now());
    stop_track(app);
    hide_sheet(app, w);
    if let (Some(d), Some(z)) = (dragged, zone) {
        super::split::split_dropped(app, w, d, z);
    }
    if let Some(win) = app.windows.get(&w) {
        win.emit("tab-drag-ended", &[]);
    }
}

// ── Geometry ─────────────────────────────────────────────────────────────────

/// Where a window-local point sits in the page card, as fractions.
fn card_point(win: &BrowserWindow, (x, y): (f64, f64)) -> Option<(f64, f64)> {
    let card = win.page_bounds();
    let (x, y) = (x - card.x, y - card.y);
    if x < 0.0 || y < 0.0 || x > card.w || y > card.h {
        return None;
    }
    Some((x / card.w.max(1.0), y / card.h.max(1.0)))
}

/// The edge a card point is nearest, if within the edge band (edgeZone).
pub fn edge_zone((fx, fy): (f64, f64)) -> Option<&'static str> {
    let d = [("left", fx), ("right", 1.0 - fx), ("top", fy), ("bottom", 1.0 - fy)];
    let best = d.iter().copied().fold(d[0], |b, c| if c.1 < b.1 { c } else { b });
    (best.1 <= DROP_EDGE).then_some(best.0)
}

/// Over the window's tab strip: the top band (MERGE_STRIP_H, as Electron),
/// and in the side layout the docked sidebar too.
fn in_strip(win: &BrowserWindow, (x, y): (f64, f64)) -> bool {
    let l = &win.layout;
    let top = MERGE_STRIP_H.max(if l.top_strip { SHELL_TOP + TAB_BAR_H } else { 0.0 });
    y <= top || (!l.top_strip && (!l.compact || l.peek) && x <= l.sidebar_width)
}

fn local(app: &App, w: u32) -> Option<(f64, f64)> {
    app.windows.get(&w).and_then(super::cursor_in)
}

/// The window under the cursor, else one whose client area holds it.
fn window_at_cursor(app: &App) -> Option<u32> {
    super::window_under_cursor(app).or_else(|| {
        app.windows.iter().find(|(_, win)| {
            let (cw, ch) = win.content_size();
            super::cursor_in(win).map(|(x, y)| x >= 0.0 && y >= 0.0 && x <= cw && y <= ch).unwrap_or(false)
        })
        .map(|(k, _)| *k)
    })
}

// ── Following the drag ───────────────────────────────────────────────────────

fn start_track(app: &mut App, src: u32, dragged: u32) {
    show_sheet(app, src, Some(dragged));
    if app.ext.layout.drag.track.is_some() {
        return;
    }
    let alive = super::ticker(&app.proxy, "drag-tick", src, 60);
    app.ext.layout.drag.track = Some(Track { src, dragged, alive, raised: None, hover: None, card: None, released: None });
}

fn stop_track(app: &mut App) {
    let Some(t) = app.ext.layout.drag.track.take() else { return };
    t.alive.store(false, Ordering::Relaxed);
    if let Some(h) = t.hover.and_then(|h| app.windows.get(&h)) {
        h.emit("tab-merge-hover", &[json!(false)]);
    }
    if let Some(c) = t.card {
        hide_sheet(app, c);
    }
}

#[cfg(feature = "dev")]
pub fn is_tracking(app: &App) -> bool {
    app.ext.layout.drag.track.is_some()
}

pub fn tick(app: &mut App, _target: &Target) {
    let Some(t) = app.ext.layout.drag.track.as_ref() else { return };
    let (src, dragged) = (t.src, t.dragged);
    if !app.windows.contains_key(&src) {
        stop_track(app);
        return;
    }
    // A release neither the chrome nor the sheet reported: end the drag here.
    if !super::button_down() {
        let since = app.ext.layout.drag.track.as_mut().map(|t| *t.released.get_or_insert_with(Instant::now));
        if since.map(|s| s.elapsed().as_millis() >= ORPHAN_MS).unwrap_or(false) {
            let zone = local(app, src).and_then(|p| app.windows.get(&src).and_then(|x| card_point(x, p))).and_then(edge_zone);
            log::debug!("layout: a tab drag ended without a reported release");
            stop_track(app);
            hide_sheet(app, src);
            if let Some(z) = zone {
                super::split::split_dropped(app, src, dragged, z);
            }
            if let Some(win) = app.windows.get(&src) {
                win.emit("tab-drag-ended", &[]);
            }
        }
        return;
    }
    let over = window_at_cursor(app);
    let t = app.ext.layout.drag.track.as_mut().expect("track");
    t.released = None;
    if over.is_some() && over != t.raised {
        t.raised = over;
        if let Some(o) = over.and_then(|o| app.windows.get(&o)) {
            o.window.raise();
        }
        // The source stays on top so the chrome's dragged row stays visible.
        if let Some(s) = app.windows.get(&src) {
            s.window.raise();
        }
    }
    let p = over.and_then(|o| local(app, o));
    let other = over.filter(|o| *o != src);
    let strip = match (other, p) {
        (Some(o), Some(p)) => app.windows.get(&o).map(|x| in_strip(x, p)).unwrap_or(false),
        _ => false,
    };
    let hover = other.filter(|_| strip);
    let t = app.ext.layout.drag.track.as_mut().expect("track");
    if hover != t.hover {
        let prev = std::mem::replace(&mut t.hover, hover);
        if let Some(h) = prev.and_then(|h| app.windows.get(&h)) {
            h.emit("tab-merge-hover", &[json!(false)]);
        }
        if let Some(h) = hover.and_then(|h| app.windows.get(&h)) {
            h.emit("tab-merge-hover", &[json!(true)]);
        }
    }
    // Another window's page card: drive its sheet from here.
    let f = match (other, p) {
        (Some(o), Some(p)) if !strip => app.windows.get(&o).and_then(|x| card_point(x, p)),
        _ => None,
    };
    let card = other.filter(|_| f.is_some());
    let prev = app.ext.layout.drag.track.as_ref().and_then(|t| t.card);
    if prev.is_some() && prev != card {
        hide_sheet(app, prev.unwrap_or(0));
    }
    if let Some(t) = app.ext.layout.drag.track.as_mut() {
        t.card = card;
    }
    if let (Some(c), Some(f)) = (card, f) {
        hint_sheet(app, c, edge_zone(f));
    }
    // This window's own card.
    if over == Some(src) {
        match p.and_then(|p| app.windows.get(&src).and_then(|x| card_point(x, p))) {
            Some(f) => hint_sheet(app, src, edge_zone(f)),
            None => {
                let hinted = app.ext.layout.drag.sheets.get_mut(&src).map(|s| s.hint.take().is_some()).unwrap_or(false);
                if hinted {
                    app.overlay_emit(src, SHEET, "split-drop:reset", vec![]);
                }
            }
        }
    }
}

// ── Moving tabs between windows ──────────────────────────────────────────────

/// Take tab `i` out of window `w`, with its history and zoom.
fn take(app: &mut App, w: u32, i: u32) -> Option<Moving> {
    let nav = crate::features::nav::saved(app, w, i);
    let win = app.windows.get_mut(&w)?;
    let zoom = win.zoom.get(&i).copied();
    let tab = win.take_tab(i)?;
    if let Some(v) = &tab.view {
        let _ = v.set_visible(false);
    }
    Some(Moving { tab, nav, zoom })
}

/// The profile a tab's web view is on in space `ws`.
fn web_profile(app: &App, tab: &Tab, ws: &str) -> Option<String> {
    tab.profile.clone().or_else(|| app.space_profile.as_ref().and_then(|f| f(ws)))
}

/// Give window `w` the moving tab, after `after` in its strip (-1 = the
/// front, None = the end), shown. Returns its index there.
fn adopt(app: &mut App, w: u32, m: Moving, after: Option<i64>) -> Option<u32> {
    let Moving { mut tab, nav, zoom } = m;
    let ws = app.windows.get(&w)?.workspace.clone();
    let same_jar = web_profile(app, &tab, &tab.workspace) == web_profile(app, &tab, &ws);
    let win = app.windows.get_mut(&w)?;
    let idx = win.next_tab;
    win.next_tab += 1;
    let key = ViewKey::Tab(w, idx);
    let live = !tab.ui && same_jar && tab.view.as_ref().map(|v| v.move_to(&win.window, &key)).unwrap_or(false);
    if !live {
        // Rebuilt at its URL when shown (App::activate), history below.
        tab.view = None;
    }
    tab.workspace = ws.clone();
    tab.pinned = false;
    tab.folder = None;
    tab.opener = None;
    tab.loading = false;
    let pos = match after {
        Some(-1) => 0,
        Some(a) => win.order.iter().position(|i| *i as i64 == a).map(|p| p + 1).unwrap_or(win.order.len()),
        None => win.order.len(),
    };
    let private = tab.private;
    win.tabs.insert(idx, tab);
    win.order.insert(pos, idx);
    if let Some(z) = zoom {
        win.zoom.insert(idx, z);
    }
    let (durl, title) = win.display(idx);
    win.emit(
        "tab-created",
        &[json!({
            "index": idx, "title": title, "url": durl, "totalTabs": win.tabs.len(),
            "afterIndex": after.map(|a| json!(a)).unwrap_or(Value::Null),
            "active": true, "private": private, "container": null, "containerColor": null,
            "containerMeta": null, "workspace": ws,
        })],
    );
    win.send_tab_update(idx);
    win.send_media(idx);
    if let Some((entries, i)) = nav {
        crate::features::nav::restore(app, w, idx, &entries, i);
    }
    if live {
        crate::features::on_view_created(app, &key);
    }
    app.activate(w, idx);
    if let Some(win) = app.windows.get(&w) {
        win.send_nav_state(idx);
        if let (Some(z), Some(v)) = (zoom, win.tabs.get(&idx).and_then(|t| t.view.as_ref())) {
            if let Err(e) = v.zoom(z) {
                log::warn!("layout: zoom a moved tab: {e}");
            }
        }
        win.window.activate();
    }
    Some(idx)
}

/// A window the last tab left closes (removeTab in the Electron build).
fn close_if_empty(app: &mut App, w: u32) {
    if app.windows.get(&w).map(|x| x.tabs.is_empty()).unwrap_or(false) {
        app.close_window(w);
    }
}

/// Move tab `i` of `src` into `dst`. Returns its index there.
pub fn move_tab(app: &mut App, src: u32, i: u32, dst: u32, after: Option<i64>) -> Option<u32> {
    if src == dst || !app.windows.contains_key(&dst) {
        return None;
    }
    let m = take(app, src, i)?;
    let idx = adopt(app, dst, m, after);
    close_if_empty(app, src);
    idx
}

/// Tab `i` of `src` into a new window at screen (x, y) (layout pixels),
/// `w`×`h`. The tab joins it once its chrome has loaded.
pub fn detach(app: &mut App, target: &Target, src: u32, i: u32, (x, y, w, h): (f64, f64, f64, f64)) -> Option<u32> {
    let private = app.windows.get(&src)?.private;
    if !app.windows.get(&src)?.tabs.contains_key(&i) {
        return None;
    }
    let nw = app.open_window(target, private)?;
    if let Some(win) = app.windows.get(&nw) {
        win.window.set_screen_bounds(x, y, w, h);
    }
    let m = take(app, src, i)?;
    app.ext.layout.drag.pending.push((nw, m));
    close_if_empty(app, src);
    Some(nw)
}

/// A new window's chrome is up: tabs detached into it join it.
pub fn adopt_pending(app: &mut App, w: u32) {
    let (mine, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut app.ext.layout.drag.pending).into_iter().partition(|(pw, _)| *pw == w);
    app.ext.layout.drag.pending = rest;
    for (_, m) in mine {
        adopt(app, w, m, None);
    }
}

/// Where the cursor is on screen, as seen from window `w`.
fn cursor_screen(app: &App, w: u32) -> Option<(f64, f64)> {
    app.windows.get(&w).and_then(super::cursor_screen)
}

/// The release of a drag that left the strip (tab-drag-drop). Returns what
/// happened, or a deferred reply while the target strip says where to insert.
fn drop_outside(app: &mut App, target: &Target, src: u32, i: u32, reply_to: Option<u64>) -> Value {
    let hovered = app.ext.layout.drag.track.as_ref().and_then(|t| t.hover).filter(|h| app.windows.contains_key(h));
    stop_track(app);
    hide_sheet(app, src);
    if !app.windows.contains_key(&src) || !app.windows.get(&src).map(|x| x.tabs.contains_key(&i)).unwrap_or(false) {
        return json!("none");
    }
    let over = hovered.or_else(|| window_at_cursor(app));
    let p = over.and_then(|o| local(app, o));
    let on_strip = hovered.is_some() || matches!((over, p), (Some(o), Some(p)) if app.windows.get(&o).map(|x| in_strip(x, p)).unwrap_or(false));
    // Another window's strip: the tab goes in where the cursor is.
    if let (Some(dst), true) = (over.filter(|o| *o != src), on_strip) {
        if let Some(win) = app.windows.get(&dst) {
            win.emit("tab-merge-hover", &[json!(false)]);
            let x = p.map(|p| p.0.round()).unwrap_or(0.0);
            if let Some(id) = reply_to {
                let proxy = app.proxy.clone();
                win.chrome.eval_value(&format!("window.__tabDropIndex ? window.__tabDropIndex({x}) : null"), move |v| {
                    let after = v.unwrap_or(Value::Null);
                    post(&proxy, UserEvent::Feature("layout", "drop-index".into(), json!({"id": id, "src": src, "i": i, "dst": dst, "after": after})));
                });
                return crate::ipc::deferred(id).unwrap_or(Value::Null);
            }
        }
        move_tab(app, src, i, dst, None);
        return json!("moved");
    }
    // This window's own card: split (when the sheet did not report it).
    let sheet_just_dropped = app.ext.layout.drag.sheets.get(&src).and_then(|s| s.dropped_at).map(|t| t.elapsed().as_millis() <= 400).unwrap_or(false);
    if over == Some(src) && !sheet_just_dropped {
        if let Some(f) = p.and_then(|p| app.windows.get(&src).and_then(|x| card_point(x, p))) {
            if let Some(z) = edge_zone(f) {
                super::split::split_dropped(app, src, i, z);
            }
            return json!("split");
        }
    }
    // Another window's card: join it, splitting when dropped on an edge.
    if let Some(dst) = over.filter(|o| *o != src) {
        if let Some(f) = p.and_then(|p| app.windows.get(&dst).and_then(|x| card_point(x, p))) {
            let prev = app.windows.get(&dst).and_then(|x| x.active);
            move_tab(app, src, i, dst, None);
            if let (Some(z), Some(prev)) = (edge_zone(f), prev) {
                super::split::split_with_active(app, dst, prev, z);
            }
            return json!("moved");
        }
    }
    // Anywhere else: its own window.
    let at = cursor_screen(app, src).unwrap_or((0.0, 0.0));
    let only = app.windows.get(&src).map(|x| x.tabs.len() <= 1).unwrap_or(false);
    if only {
        // The "new window" is this one, moved.
        if let Some(win) = app.windows.get(&src) {
            let (cw, ch) = win.content_size();
            win.window.set_screen_bounds((at.0 - 140.0).round(), (at.1 - 20.0).round(), cw, ch);
            win.window.activate();
        }
        return json!("window-moved");
    }
    match detach(app, target, src, i, ((at.0 - 140.0).round(), (at.1 - 20.0).round(), 900.0, 640.0)) {
        Some(_) => json!("detached"),
        None => json!("none"),
    }
}

/// The target strip answered where the dropped tab goes.
pub fn drop_index_arrived(app: &mut App, d: &Value) {
    let n = |k: &str| d[k].as_u64().unwrap_or(0) as u32;
    let after = d["after"].as_i64();
    let moved = move_tab(app, n("src"), n("i"), n("dst"), after).is_some();
    let id = d["id"].as_u64().unwrap_or(0);
    app.answer(id, json!(if moved { "moved" } else { "none" }));
}

pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    let from_chrome = matches!(call.from, ViewKey::Chrome(_));
    Some(Ok(match call.channel.as_str() {
        "get-this-window-id" if app.windows.contains_key(&w) => json!(w),
        "get-window-at-point" => {
            let hit = window_at_cursor(app).or_else(|| {
                // No cursor to read: the page's own screen point.
                let (sx, sy) = (call.arg(0).as_f64()?, call.arg(1).as_f64()?);
                app.windows.iter().find(|(_, x)| {
                    let (ox, oy) = x.window.origin();
                    let (cw, ch) = x.content_size();
                    sx >= ox && sy >= oy && sx <= ox + cw && sy <= oy + ch
                })
                .map(|(k, _)| *k)
            });
            hit.map(|id| json!({"id": id})).unwrap_or(Value::Null)
        }
        "tab-drag-track" if from_chrome => {
            if call.arg(0).as_bool() == Some(true) {
                if let Some(i) = call.idx(1) {
                    start_track(app, w, i);
                }
            } else {
                stop_track(app);
                hide_sheet(app, w);
            }
            Value::Null
        }
        "tab-drag-drop" if from_chrome => {
            let i = call.idx(0)?;
            let id = app.next_seq();
            drop_outside(app, target, w, i, Some(id))
        }
        "split-drop:drop" if matches!(&call.from, ViewKey::Overlay(_, n) if n == SHEET) => {
            sheet_dropped(app, w, call.arg(0).as_str());
            Value::Null
        }
        "move-tab-to-window" => {
            let (from, i, to) = (call.idx(0)?, call.idx(1)?, call.idx(2)?);
            json!(move_tab(app, from, i, to, None).is_some())
        }
        "detach-to-new-window" => {
            let i = call.idx(0)?;
            let (x, y) = cursor_screen(app, w).or_else(|| Some((call.arg(1).as_f64()?, call.arg(2).as_f64()?))).unwrap_or((0.0, 0.0));
            json!(detach(app, target, w, i, ((x - 400.0).floor().max(0.0), (y - 300.0).floor().max(0.0), 800.0, 600.0)).is_some())
        }
        _ => return None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn edges_take_the_outer_third() {
        assert_eq!(edge_zone((0.1, 0.5)), Some("left"));
        assert_eq!(edge_zone((0.9, 0.4)), Some("right"));
        assert_eq!(edge_zone((0.5, 0.05)), Some("top"));
        assert_eq!(edge_zone((0.4, 0.8)), Some("bottom"));
        assert_eq!(edge_zone((0.5, 0.5)), None);
    }
}
