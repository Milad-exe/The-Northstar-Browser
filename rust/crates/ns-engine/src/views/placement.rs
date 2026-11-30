//! Where views sit: the page layer and its native page windows, overlay
//! popups and their clip, visibility and stacking.

use super::*;

/// The page layer covers the visible page views; each sits inside it.
pub(super) fn relayout_page(win: WinId) {
    let views: Vec<(BrowserView, Rect)> = VIEWS.with(|v| {
        v.borrow().values().filter(|r| r.win == win && r.placement == Placement::Page && r.visible).filter_map(|r| r.view.clone().map(|v| (v, r.bounds))).collect()
    });
    let area = views.iter().map(|(_, b)| *b).reduce(|a, b| {
        let (x, y) = (a.x.min(b.x), a.y.min(b.y));
        Rect { x, y, w: (a.x + a.w).max(b.x + b.w) - x, h: (a.y + a.h).max(b.y + b.h) - y }
    });
    let layer = WINDOWS.with(|w| {
        let mut w = w.borrow_mut();
        let rec = w.get_mut(&win)?;
        let (_, c) = rec.page.as_ref()?;
        match area {
            Some(a) => {
                rec.page_rect = a;
                Some(c.clone())
            }
            None => {
                c.set_visible(0);
                None
            }
        }
    });
    // No registry borrow while CEF lays the layer out (it calls back).
    if let (Some(c), Some(a)) = (layer, area) {
        c.set_bounds(Some(&cef_rect(a)));
        // Showing an overlay view lifts it over its siblings: the layer is
        // shown only when it was hidden.
        if c.is_visible() == 0 {
            c.set_visible(1);
        }
        place_page_children(win);
    }
}

/// Each shown page view at its place in the page layer.
pub(super) fn place_page_children(win: WinId) {
    // Layout callbacks can come while a registry is being changed; skip then
    // (the change places the views itself).
    let Some(a) = WINDOWS.with(|w| w.try_borrow().ok().and_then(|w| w.get(&win).map(|r| r.page_rect))) else { return };
    let Some(views) = VIEWS.with(|v| {
        let v = v.try_borrow().ok()?;
        let list: Vec<(BrowserView, Rect)> = v
            .values()
            .filter(|r| r.win == win && r.placement == Placement::Page && r.visible)
            .filter_map(|r| r.view.clone().map(|v| (v, r.bounds)))
            .collect();
        Some(list)
    }) else {
        return;
    };
    for (v, b) in &views {
        set_if_moved(&View::from(v), cef_rect(Rect { x: b.x - a.x, y: b.y - a.y, ..*b }));
    }
}

fn set_if_moved(view: &View, want: cef::Rect) {
    let now = view.bounds();
    if (now.x, now.y, now.width, now.height) != (want.x, want.y, want.width, want.height) {
        view.set_bounds(Some(&want));
    }
}

/// Move a page view, browser and all, into another window's page layer.
/// The browser lives on (its page, scroll and history stay) because the
/// registry keeps its view referenced while it is between layers.
pub fn move_view(id: ViewId, to: WinId) -> bool {
    let Some((from, placement, view)) = VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.win, r.placement, r.view.clone()))) else { return false };
    if placement != Placement::Page || from == to {
        return false;
    }
    #[cfg(windows)]
    {
        let _ = view;
        let child = VIEWS.with(|v| v.borrow().get(&id).and_then(|r| r.child));
        let Some(parent) = native_handle(to) else { return false };
        VIEWS.with(|v| {
            if let Some(r) = v.borrow_mut().get_mut(&id) {
                r.win = to;
            }
        });
        // Not made yet: it is made in `to` (its record says so) when ready.
        if let Some(h) = child {
            let moved = if crate::osr::is_osr(id) { crate::osr::reparent(h, parent) } else { crate::native::reparent(h, parent) };
            if !moved {
                log::warn!("engine: moving a page window failed");
                return false;
            }
            place_native(id);
        }
        return true;
    }
    #[allow(unreachable_code)]
    let layer = |w: WinId| WINDOWS.with(|x| x.borrow().get(&w).and_then(|r| r.page.as_ref().map(|(p, _)| p.clone())));
    let (Some(src), Some(dst)) = (layer(from), layer(to)) else { return false };
    VIEWS.with(|v| {
        if let Some(r) = v.borrow_mut().get_mut(&id) {
            r.win = to;
        }
    });
    // A view still waiting for its profile is made in `to` when it is ready.
    if let Some(view) = view {
        let mut as_view = View::from(&view);
        src.remove_child_view(Some(&mut as_view));
        dst.add_child_view(Some(&mut as_view));
    }
    relayout_page(from);
    relayout_page(to);
    true
}

/// Where a view was last placed (window layout pixels).
pub fn view_bounds(id: ViewId) -> Option<Rect> {
    VIEWS.with(|v| v.borrow().get(&id).map(|r| r.bounds))
}

/// Place a view (window layout pixels). The chrome always fills its window.
pub fn set_bounds(id: ViewId, b: Rect) {
    let Some((win, placement)) = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let r = v.get_mut(&id)?;
        r.bounds = b;
        Some((r.win, r.placement))
    }) else {
        return;
    };
    match placement {
        Placement::Overlay => place_overlay(id),
        Placement::Page => {
            place_native(id);
            relayout_page(win);
        }
        Placement::Chrome => {}
    }
}

/// Round a page view's corners (layout pixels; 0 = square). On Windows the
/// page's window is clipped to the shape (crate::native).
pub fn set_corner_radius(id: ViewId, radius: f64) {
    let changed = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let Some(r) = v.get_mut(&id) else { return false };
        let changed = (r.radius - radius).abs() > f64::EPSILON;
        r.radius = radius;
        changed
    });
    if changed {
        place_native(id);
    }
}

/// Whether page view `id` is clipped to rounded corners on screen (tests).
#[cfg(feature = "dev")]
pub fn page_is_rounded(id: ViewId) -> bool {
    #[cfg(windows)]
    {
        let rounded = if crate::osr::is_osr(id) { crate::osr::is_rounded } else { crate::native::is_rounded };
        VIEWS.with(|v| v.borrow().get(&id).and_then(|r| r.child)).map(rounded).unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        let _ = id;
        false
    }
}

/// A native page window at its bounds, shape and visibility (no-op for any
/// other view, or before its window exists).
pub(super) fn place_native(id: ViewId) {
    #[cfg(windows)]
    {
        let Some((win, b, radius, visible, Some(child), mut region)) =
            VIEWS.with(|v| v.borrow().get(&id).filter(|r| r.placement == Placement::Page).map(|r| (r.win, r.bounds, r.radius, r.visible, r.child, r.region)))
        else {
            return;
        };
        let Some(parent) = native_handle(win) else { return };
        if crate::osr::is_osr(id) {
            crate::osr::apply(child, parent, b, radius, visible);
            return;
        }
        crate::native::apply(child, parent, b, radius, visible, &mut region);
        VIEWS.with(|v| {
            if let Some(r) = v.borrow_mut().get_mut(&id) {
                r.region = region;
            }
        });
    }
    // macOS: the page's own NSView gets its layer rounded (corners.rs;
    // untested). Linux pages have no window of their own to shape.
    #[cfg(target_os = "macos")]
    {
        let Some(radius) = VIEWS.with(|v| v.borrow().get(&id).filter(|r| r.placement == Placement::Page).map(|r| r.radius)) else { return };
        if let Some(h) = browser_of(id).and_then(|b| b.host()).map(|h| handle_bits(h.window_handle())) {
            crate::corners::mac::round_view(h, radius);
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = id;
}

/// Show only `clip` of an overlay view (its own pixels; None = all of it).
/// The page inside keeps the view's full size, so its layout does not move;
/// presses outside the clip reach whatever is beneath.
pub fn set_clip(id: ViewId, clip: Option<Rect>) {
    let found = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let Some(r) = v.get_mut(&id) else { return false };
        r.clip = clip;
        true
    });
    if found {
        place_overlay(id);
    }
}

/// The shown part of a view of size `b`, cut to `clip` (at least 1×1, so the
/// page is never hidden from the compositor while it is measured).
pub fn clip_rect(b: Rect, clip: Option<Rect>) -> Rect {
    let Some(c) = clip else { return Rect { x: 0.0, y: 0.0, w: b.w, h: b.h } };
    let x = c.x.max(0.0).min((b.w - 1.0).max(0.0)).round();
    let y = c.y.max(0.0).min((b.h - 1.0).max(0.0)).round();
    let w = (c.x + c.w).min(b.w).round() - x;
    let h = (c.y + c.h).min(b.h).round() - y;
    Rect { x, y, w: w.max(1.0), h: h.max(1.0) }
}

fn place_overlay(id: ViewId) {
    let Some((win, b, clip, Some(popup))) = VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.win, r.bounds, r.clip, r.popup.clone()))) else {
        return;
    };
    let shown = clip_rect(b, clip);
    let (ox, oy) = window_origin(win);
    popup.set_bounds(Some(&cef_rect(Rect { x: ox + b.x + shown.x, y: oy + b.y + shown.y, ..shown })));
    place_in_holder(id);
}

/// The browser window moved or resized: its popups follow.
pub(super) fn place_overlays(win: WinId) {
    let ids: Vec<ViewId> = VIEWS.with(|v| v.borrow().iter().filter(|(_, r)| r.win == win && r.placement == Placement::Overlay).map(|(id, _)| *id).collect());
    for id in ids {
        place_overlay(id);
    }
}

/// The browser window a popup belongs to.
pub(crate) fn owner_of_popup(popup: &Window) -> Option<WinId> {
    let id = popup.id();
    VIEWS.with(|v| v.borrow().values().find(|r| r.popup.as_ref().is_some_and(|p| p.id() == id)).map(|r| r.win))
}

/// The browser at its full size inside its holder, offset so the clip shows.
/// A panel lays its children out on its own schedule (it fills them by
/// default), so the offset is a layout: a box whose negative insets give the
/// one child the view's full size, shifted by the clip's corner.
fn place_in_holder(id: ViewId) {
    let Some((b, clip, Some(holder), Some(view))) = VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.bounds, r.clip, r.holder.clone(), r.view.clone()))) else {
        return;
    };
    let shown = cef_rect(clip_rect(b, clip));
    let full = cef_rect(b);
    let settings = BoxLayoutSettings {
        horizontal: 0,
        inside_border_insets: Insets {
            top: -shown.y,
            left: -shown.x,
            bottom: -(full.height - shown.y - shown.height),
            right: -(full.width - shown.x - shown.width),
        },
        main_axis_alignment: AxisAlignment::START,
        cross_axis_alignment: AxisAlignment::STRETCH,
        ..Default::default()
    };
    if let Some(layout) = holder.set_to_box_layout(Some(&settings)) {
        layout.set_flex_for_view(Some(&mut View::from(&view)), 1);
    }
    holder.layout();
}

pub fn set_visible(id: ViewId, on: bool) {
    let Some((win, placement, popup, view)) = VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        let r = v.get_mut(&id)?;
        r.visible = on;
        Some((r.win, r.placement, r.popup.clone(), r.view.clone()))
    }) else {
        return;
    };
    match placement {
        Placement::Overlay => {
            if let Some(p) = popup {
                if on {
                    place_overlay(id);
                    if p.is_visible() != 0 {
                        p.show();
                    } else {
                        crate::popup::fade_in(&p);
                    }
                } else {
                    p.hide();
                }
            }
        }
        Placement::Page => {
            if let Some(v) = &view {
                View::from(v).set_visible(on as i32);
            }
            place_native(id);
            relayout_page(win);
        }
        Placement::Chrome => {
            if let Some(v) = &view {
                View::from(v).set_visible(on as i32);
            }
        }
    }
}

/// Bring a page view above its siblings (overlays keep creation order).
pub fn raise(id: ViewId) {
    let Some((win, placement, view)) = VIEWS.with(|v| v.borrow().get(&id).map(|r| (r.win, r.placement, r.view.clone()))) else { return };
    if placement == Placement::Page {
        #[cfg(windows)]
        if let Some(h) = VIEWS.with(|v| v.borrow().get(&id).and_then(|r| r.child)) {
            crate::native::raise(h);
            if crate::osr::is_osr(id) {
                crate::osr::raise(h);
            }
        }
        let panel = WINDOWS.with(|w| w.borrow().get(&win).and_then(|r| r.page.as_ref().map(|(p, _)| p.clone())));
        if let (Some(p), Some(view)) = (panel, view) {
            p.reorder_child_view(Some(&mut View::from(&view)), -1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_is_cut_to_the_view() {
        let b = Rect { x: 100.0, y: 50.0, w: 400.0, h: 300.0 };
        assert_eq!(clip_rect(b, None), Rect { x: 0.0, y: 0.0, w: 400.0, h: 300.0 });
        let c = clip_rect(b, Some(Rect { x: 10.4, y: 20.0, w: 100.0, h: 50.0 }));
        assert_eq!(c, Rect { x: 10.0, y: 20.0, w: 100.0, h: 50.0 });
        // Past the edges: cut to the view.
        let c = clip_rect(b, Some(Rect { x: 350.0, y: -20.0, w: 100.0, h: 100.0 }));
        assert_eq!(c, Rect { x: 350.0, y: 0.0, w: 50.0, h: 80.0 });
        // Nothing to show: one pixel, never zero.
        let c = clip_rect(b, Some(Rect::default()));
        assert_eq!((c.w, c.h), (1.0, 1.0));
    }
}
