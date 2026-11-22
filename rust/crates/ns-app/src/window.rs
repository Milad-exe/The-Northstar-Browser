//! One browser window: the native frame, the chrome view, its tabs and its
//! overlay views. Mirrors features/window-manager.js + features/tabs.js.

use std::{
    collections::{BTreeMap, HashMap},
    time::Instant,
};

use serde_json::{json, Value};

use crate::{
    assets,
    ipc::{emit_script, ViewKey},
    surface,
    view::{WebView, Window},
};

/// The chrome's mirrored geometry: must equal the METRICS block in ui.css.
/// Must equal renderer/styles/ui.css METRICS and features/overlay-bounds.js.
pub const SHELL_TOP: f64 = 6.0;
pub const SHELL_PAD: f64 = 8.0;
pub const UTILITY_BAR_H: f64 = 40.0;
pub const TAB_BAR_H: f64 = 44.0;
pub const PAGE_RADIUS: i32 = 10;
pub const BAR_H_PUB: f64 = UTILITY_BAR_H;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Bounds {
    pub fn rect(&self) -> ns_engine::Rect {
        ns_engine::Rect { x: self.x, y: self.y, w: self.w.max(0.0), h: self.h.max(0.0) }
    }
}

pub struct Layout {
    pub top_strip: bool,
    pub sidebar_width: f64,
    pub compact: bool,
    /// Compact mode's edge peek has the sidebar out (features/peek): the
    /// docked layout for now, without touching the `compact` setting.
    pub peek: bool,
    pub chrome_extra_h: f64,
    /// The side panel's width while it is open (0 = closed); the page gives
    /// up [`side_panel_width`] of it.
    pub side_panel_w: f64,
    pub html_fullscreen: bool,
}

/// How wide an open side panel is in a window `content_w` wide: never more
/// than 40% of it, so a narrow window keeps a page (side-panel.js widthFor).
pub fn side_panel_width(open_w: f64, content_w: f64) -> f64 {
    if open_w <= 0.0 {
        return 0.0;
    }
    open_w.min((content_w * 0.4).floor()).max(220.0)
}

/// Port of Tabs.getTabBounds (features/tabs.js).
pub fn page_bounds(l: &Layout, content_w: f64, content_h: f64) -> Bounds {
    if l.html_fullscreen {
        return Bounds { x: 0.0, y: 0.0, w: content_w, h: content_h };
    }
    let side_panel = side_panel_width(l.side_panel_w, content_w);
    if !l.top_strip {
        let y = UTILITY_BAR_H + SHELL_PAD + SHELL_TOP + l.chrome_extra_h;
        let left = if l.compact && !l.peek { SHELL_PAD } else { l.sidebar_width };
        let w = (content_w - left - SHELL_PAD - side_panel).max(0.0);
        let h = (content_h - y - SHELL_PAD).max(0.0);
        return Bounds { x: left, y, w: w.floor(), h: h.floor() };
    }
    let y = TAB_BAR_H + UTILITY_BAR_H + SHELL_TOP + l.chrome_extra_h;
    Bounds { x: 0.0, y, w: (content_w - side_panel).max(0.0).floor(), h: (content_h - y).max(0.0).floor() }
}

pub struct Tab {
    pub view: Option<WebView>,
    /// A web URL, or an internal token (`home`, `settings/privacy`, …).
    pub url: String,
    pub title: String,
    pub favicon: Option<String>,
    pub loading: bool,
    pub workspace: String,
    pub pinned: bool,
    pub private: bool,
    pub muted: bool,
    pub audible: bool,
    pub folder: Option<String>,
    pub label: Option<String>,
    pub icon: Option<String>,
    pub home: Option<String>,
    pub can_back: bool,
    pub can_forward: bool,
    pub last_active: Instant,
    pub opener: Option<u32>,
    /// The preload its view was built with (fixed for the view's life).
    pub preload: &'static str,
    /// Opened in a container (`tab:openInContainer`): its id, and the
    /// profile (cookie jar) its views use instead of the space's.
    pub container: Option<String>,
    pub profile: Option<String>,
    /// Its view is on the browser's own profile (an internal page).
    pub ui: bool,
    /// A private tab's own in-memory session.
    pub session: Option<PrivateSession>,
}

/// A private tab's own in-memory session (features/private-session.js):
/// its cookies, cache and storage reach no other tab, private or not, and
/// are wiped when the tab closes. A tab moved to another window keeps it.
pub struct PrivateSession(String);

impl PrivateSession {
    pub fn new() -> PrivateSession {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        PrivateSession(format!("tab-{}", NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)))
    }

    /// The engine's name for it (a private view's profile).
    pub fn name(&self) -> &str {
        &self.0
    }
}

impl Drop for PrivateSession {
    fn drop(&mut self) {
        // A tick later, once the tab's view has gone (as Electron's destroyTab).
        let name = std::mem::take(&mut self.0);
        ns_engine::post(move || ns_engine::forget_private(&name));
    }
}

impl Tab {
    pub fn new(url: &str, workspace: &str, private: bool) -> Tab {
        Tab {
            view: None,
            url: url.to_string(),
            title: String::new(),
            favicon: None,
            loading: false,
            workspace: workspace.to_string(),
            pinned: false,
            private,
            muted: false,
            audible: false,
            folder: None,
            label: None,
            icon: None,
            home: None,
            can_back: false,
            can_forward: false,
            last_active: Instant::now(),
            opener: None,
            preload: "preload.js",
            container: None,
            profile: None,
            ui: false,
            session: None,
        }
    }
}

pub struct Overlay {
    pub view: WebView,
    pub visible: bool,
    pub bounds: Bounds,
    /// Arbitrary per-overlay state (e.g. the anchor it was opened from).
    pub state: Value,
    /// The page finished loading; until then events are queued in `pending`.
    pub loaded: bool,
    pub pending: Vec<String>,
}

pub struct ClosedTab {
    pub url: String,
    pub title: String,
    pub workspace: String,
}

pub struct BrowserWindow {
    pub id: u32,
    pub window: Window,
    pub chrome: WebView,
    pub chrome_ready: bool,
    pub tabs: BTreeMap<u32, Tab>,
    /// Strip order (the chrome's `tabOrder`), across all spaces.
    pub order: Vec<u32>,
    /// Drawn order of the current space, reported by the chrome (Ctrl+1–9).
    pub visual: Vec<u32>,
    pub active: Option<u32>,
    pub next_tab: u32,
    pub workspace: String,
    pub private: bool,
    pub layout: Layout,
    pub overlays: HashMap<String, Overlay>,
    pub closed: Vec<ClosedTab>,
    /// The split pair: (first, second) — left/right, or top/bottom.
    pub split: Option<(u32, u32)>,
    /// The split's orientation and the first pane's share (features/layout).
    pub split_geom: crate::features::layout::split::Geom,
    pub folders: Vec<Value>,
    /// Children opened from the active tab since it was shown (Chrome's opener rule).
    pub related_anchor: Option<u32>,
    pub zoom: HashMap<u32, f64>,
}

impl BrowserWindow {
    pub fn key(&self) -> ViewKey {
        ViewKey::Chrome(self.id)
    }

    pub fn emit(&self, channel: &str, args: &[Value]) {
        if let Err(e) = self.chrome.evaluate_script(&emit_script(channel, args)) {
            log::warn!("emit {channel}: {e}");
        }
    }

    pub fn emit_overlay(&self, name: &str, channel: &str, args: &[Value]) {
        if let Some(o) = self.overlays.get(name) {
            if let Err(e) = o.view.evaluate_script(&emit_script(channel, args)) {
                log::warn!("emit {name}/{channel}: {e}");
            }
        }
    }

    pub fn emit_all(&self, channel: &str, args: &[Value]) {
        self.emit(channel, args);
        let script = emit_script(channel, args);
        for t in self.tabs.values() {
            if let Some(v) = &t.view {
                if v.url().map(|u| assets::is_internal(&u)).unwrap_or(false) {
                    let _ = v.evaluate_script(&script);
                }
            }
        }
        for o in self.overlays.values() {
            let _ = o.view.evaluate_script(&script);
        }
    }

    pub fn scale(&self) -> f64 {
        self.window.scale_factor()
    }

    pub fn content_size(&self) -> (f64, f64) {
        self.window.content_size()
    }

    pub fn page_bounds(&self) -> Bounds {
        let (w, h) = self.content_size();
        page_bounds(&self.layout, w, h)
    }

    /// Re-place the chrome and every visible page view.
    pub fn relayout(&self) {
        let (w, h) = self.content_size();
        let _ = self.chrome.set_bounds(Bounds { x: 0.0, y: 0.0, w, h }.rect());
        let b = self.page_bounds();
        let radius = if self.layout.top_strip || self.layout.html_fullscreen { 0 } else { PAGE_RADIUS };
        let cards = std::cell::RefCell::new(Vec::new());
        let place = |idx: u32, b: Bounds| {
            if let Some(v) = self.tabs.get(&idx).and_then(|t| t.view.as_ref()) {
                let _ = v.set_bounds(b.rect());
                cards.borrow_mut().push(b);
            }
        };
        match self.split {
            Some((a, c)) if self.active == Some(a) || self.active == Some(c) => {
                let (first, second) = self.split_geom.halves(b);
                place(a, first);
                place(c, second);
            }
            _ => {
                if let Some(a) = self.active {
                    place(a, b);
                }
            }
        }
        crate::features::looks::corners::place(self.id, self.window.id(), cards.into_inner(), radius as f64);
        crate::features::layout::place(self, b);
        self.place_glance(b, radius);
        if let Some(o) = self.overlays.get(crate::features::mini::NAME).filter(|o| o.visible) {
            let m = crate::features::mini::bar_bounds(w, h);
            let _ = o.view.set_bounds(m.rect());
            surface::round(&o.view, m.w as i32, m.h as i32, crate::overlays::PANEL_RADIUS, self.scale());
        }
    }

    /// The glance trio follows the page card (features/tabs/glance.js).
    fn place_glance(&self, page: Bounds, radius: i32) {
        use crate::overlays::{glance_layout, GLANCE, GLANCE_BACKDROP, GLANCE_BAR, PANEL_RADIUS};
        let Some(g) = self.overlays.get(GLANCE) else { return };
        let (bar, card) = glance_layout(page);
        let _ = g.view.set_bounds(card.rect());
        surface::round(&g.view, card.w as i32, card.h as i32, PANEL_RADIUS, self.scale());
        if let Some(o) = self.overlays.get(GLANCE_BAR) {
            let _ = o.view.set_bounds(bar.rect());
        }
        if let Some(o) = self.overlays.get(GLANCE_BACKDROP) {
            let _ = o.view.set_bounds(page.rect());
            surface::round(&o.view, page.w as i32, page.h as i32, radius, self.scale());
        }
    }

    pub fn raise_overlays(&self) {
        let mut shown: Vec<(&String, &Overlay)> = self.overlays.iter().filter(|(_, o)| o.visible).collect();
        shown.sort_by_key(|(n, _)| crate::overlays::stack_rank(n));
        for (_, o) in shown {
            surface::raise(&o.view);
        }
    }

    /// The current space's tabs in the order the chrome draws them (Ctrl+1–9,
    /// Ctrl+Tab). The chrome's report can lag a just-created tab; if it does
    /// not cover `must_have`, strip order stands in.
    pub fn drawn_order(&self, ws: &str, must_have: Option<u32>) -> Vec<u32> {
        let v: Vec<u32> = self.visual.iter().copied().filter(|i| self.tabs.get(i).map(|t| t.workspace == ws).unwrap_or(false)).collect();
        if v.is_empty() || must_have.map(|a| !v.contains(&a)).unwrap_or(false) {
            self.tabs_in_workspace(ws)
        } else {
            v
        }
    }

    pub fn tabs_in_workspace(&self, ws: &str) -> Vec<u32> {
        self.order.iter().copied().filter(|i| self.tabs.get(i).map(|t| t.workspace == ws).unwrap_or(false)).collect()
    }

    /// What the chrome shows for a tab's URL and title (sendTabUpdate).
    pub fn display(&self, idx: u32) -> (String, String) {
        let Some(t) = self.tabs.get(&idx) else { return (String::new(), String::new()) };
        let base = t.url.split('/').next().unwrap_or("");
        let internal = ["settings", "bookmarks", "history"].contains(&base);
        let blank = t.url == "newtab" || t.url == "home" || t.url.is_empty();
        let title = if let Some(l) = &t.label {
            l.clone()
        } else if internal {
            match base {
                "settings" => "Settings".into(),
                "bookmarks" => "Bookmarks".into(),
                _ => "History".into(),
            }
        } else if blank {
            "New Tab".into()
        } else if !t.title.is_empty() {
            t.title.clone()
        } else {
            t.url.clone()
        };
        let url = if blank { String::new() } else { t.url.clone() };
        (url, title)
    }

    /// The window is titled after its active tab (tabs.js updateWindowTitle).
    pub fn sync_title(&self) {
        if let Some(a) = self.active.filter(|a| self.tabs.contains_key(a)) {
            let (_, title) = self.display(a);
            if self.window.title() != title {
                self.window.set_title(&title);
            }
        }
    }

    pub fn send_tab_update(&self, idx: u32) {
        let Some(t) = self.tabs.get(&idx) else { return };
        if self.active == Some(idx) {
            self.sync_title();
        }
        let (url, title) = self.display(idx);
        self.emit(
            "url-updated",
            &[json!({
                "index": idx, "url": url, "title": title, "favicon": t.favicon,
                "private": t.private, "container": null, "containerMeta": null,
                "hasCustomLabel": t.label.is_some(), "icon": t.icon,
            })],
        );
    }

    pub fn send_loading(&self, idx: u32) {
        if let Some(t) = self.tabs.get(&idx) {
            self.emit("tab-loading", &[json!({"index": idx, "loading": t.loading, "phase": "loading"})]);
        }
    }

    pub fn send_nav_state(&self, idx: u32) {
        if let Some(t) = self.tabs.get(&idx) {
            self.emit("navigation-updated", &[json!({"index": idx, "canGoBack": t.can_back, "canGoForward": t.can_forward})]);
        }
    }

    pub fn send_media(&self, idx: u32) {
        if let Some(t) = self.tabs.get(&idx) {
            self.emit(
                "tab-media-indicator",
                &[json!({"index": idx, "audible": t.audible, "capture": null, "muted": t.muted, "playing": t.audible})],
            );
        }
    }

    /// Show `idx` and hide whatever was active.
    pub fn show_tab(&mut self, idx: u32) -> bool {
        if !self.tabs.contains_key(&idx) {
            return false;
        }
        let prev = self.active;
        self.active = Some(idx);
        self.related_anchor = None;
        if let Some(t) = self.tabs.get_mut(&idx) {
            t.last_active = Instant::now();
            if t.workspace != self.workspace {
                self.workspace = t.workspace.clone();
            }
        }
        let keep_split = matches!(self.split, Some((a, b)) if a == idx || b == idx);
        for (i, t) in &self.tabs {
            if let Some(v) = &t.view {
                let show = *i == idx || (keep_split && matches!(self.split, Some((a, b)) if *i == a || *i == b));
                let _ = v.set_visible(show);
            }
        }
        self.relayout();
        self.raise_overlays();
        if let Some(v) = self.tabs.get(&idx).and_then(|t| t.view.as_ref()) {
            if prev != Some(idx) {
                let _ = v.focus();
            }
        }
        let (url, _) = self.display(idx);
        self.emit("tab-switched", &[json!({"index": idx, "url": url, "totalTabs": self.tabs.len()})]);
        self.sync_title();
        true

    }

    /// The tab to activate after `closing` goes: the most recently used tab
    /// of the same space.
    pub fn successor(&self, closing: u32) -> Option<u32> {
        let ws = self.tabs.get(&closing).map(|t| t.workspace.clone()).unwrap_or_else(|| self.workspace.clone());
        self.tabs
            .iter()
            .filter(|(i, t)| **i != closing && t.workspace == ws)
            .max_by_key(|(_, t)| t.last_active)
            .map(|(i, _)| *i)
    }

    pub fn remove_tab(&mut self, idx: u32) -> bool {
        let Some(tab) = self.take_tab(idx) else { return false };
        if !tab.private && !tab.url.is_empty() && tab.url != "newtab" {
            self.closed.push(ClosedTab { url: tab.url.clone(), title: tab.title.clone(), workspace: tab.workspace.clone() });
            if self.closed.len() > 20 {
                self.closed.remove(0);
            }
        }
        drop(tab);
        true
    }

    /// Take a tab out of the window (closing it, or moving it to another
    /// window): the chrome drops its row and the next tab is shown.
    pub fn take_tab(&mut self, idx: u32) -> Option<Tab> {
        let tab = self.tabs.remove(&idx)?;
        let was_active = self.active == Some(idx);
        let next = if was_active { self.successor_from(&tab) } else { None };
        self.order.retain(|i| *i != idx);
        self.visual.retain(|i| *i != idx);
        if matches!(self.split, Some((a, b)) if a == idx || b == idx) {
            self.split = None;
            self.emit("split-changed", &[Value::Null]);
        }
        self.zoom.remove(&idx);
        self.emit("tab-removed", &[json!({"index": idx, "totalTabs": self.tabs.len()})]);
        if was_active {
            self.active = None;
            match next {
                Some(n) => {
                    self.show_tab(n);
                }
                None => {
                    self.emit("tab-switched", &[json!({"index": -1})]);
                    // No page left on the card: its corner caps go.
                    self.relayout();
                }
            }
        } else {
            // The other pane may have closed: the one left takes the card.
            self.relayout();
        }
        Some(tab)
    }

    fn successor_from(&self, closing: &Tab) -> Option<u32> {
        self.tabs
            .iter()
            .filter(|(_, t)| t.workspace == closing.workspace)
            .max_by_key(|(_, t)| t.last_active)
            .map(|(i, _)| *i)
    }

    /// Where a new tab goes in the strip (Chrome's opener rule).
    pub fn insert_position(&mut self, opener: Option<u32>) -> usize {
        match opener.and_then(|o| self.order.iter().position(|i| *i == o).map(|p| (o, p))) {
            Some((o, p)) => {
                let anchor = self.related_anchor.and_then(|a| self.order.iter().position(|i| *i == a));
                let pos = anchor.filter(|a| *a >= p).unwrap_or(p) + 1;
                let _ = o;
                pos
            }
            None => self.order.len(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn layout() -> Layout {
        Layout { top_strip: false, sidebar_width: 256.0, compact: false, peek: false, chrome_extra_h: 0.0, side_panel_w: 0.0, html_fullscreen: false }
    }
    #[test]
    fn side_layout_matches_electron() {
        let b = page_bounds(&layout(), 1280.0, 800.0);
        assert_eq!(b, Bounds { x: 256.0, y: 54.0, w: 1016.0, h: 738.0 });
    }
    #[test]
    fn compact_and_top() {
        let mut l = layout();
        l.compact = true;
        assert_eq!(page_bounds(&l, 1000.0, 700.0).x, SHELL_PAD);
        l.top_strip = true;
        let b = page_bounds(&l, 1000.0, 700.0);
        assert_eq!((b.x, b.y, b.w, b.h), (0.0, 90.0, 1000.0, 610.0));
    }
    #[test]
    fn side_panel_is_capped_at_two_fifths() {
        let mut l = layout();
        l.side_panel_w = 340.0;
        assert_eq!(page_bounds(&l, 1280.0, 800.0).w, 1016.0 - 340.0);
        assert_eq!(side_panel_width(340.0, 700.0), 280.0);
        assert_eq!(side_panel_width(340.0, 400.0), 220.0);
        assert_eq!(side_panel_width(0.0, 1280.0), 0.0);
    }
    #[test]
    fn fullscreen_fills() {
        let mut l = layout();
        l.html_fullscreen = true;
        assert_eq!(page_bounds(&l, 800.0, 600.0), Bounds { x: 0.0, y: 0.0, w: 800.0, h: 600.0 });
    }
}
