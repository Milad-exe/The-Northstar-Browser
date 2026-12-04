//! Window-level operations shared by handlers and shortcuts.

use serde_json::{json, Value};

use crate::{app::App, ipc::emit_script};

const ZOOM_STEPS: &[f64] = &[0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0];

impl App {
    pub fn close_window(&mut self, w: u32) {
        // The session snapshot / recently-closed record needs the tabs.
        crate::features::session::on_window_closing(self, w);
        crate::features::extensions::on_window_closing(self, w);
        if let Some(win) = self.windows.remove(&w) {
            drop(win);
        }
    }

    /// The user closes tab `i` (Ctrl+W, its ✕, a middle-click). The last
    /// tab takes its window with it, as in the Electron build and Chrome:
    /// left open, the window sat empty with no tab at all.
    pub fn close_tab_by_user(&mut self, w: u32, i: u32) -> bool {
        let removed = self.windows.get_mut(&w).is_some_and(|win| win.remove_tab(i));
        if removed && self.windows.get(&w).is_some_and(|x| x.tabs.is_empty()) {
            self.close_window(w);
        }
        removed
    }

    /// A panel the chrome opened has closed: the keyboard goes back to the
    /// active page (the chrome when there is none), as in other browsers.
    /// Handing it to the chrome left the address field focused after a
    /// bookmark was saved, so Page Down and the like went nowhere.
    pub fn refocus_page(&self, w: u32) {
        let Some(win) = self.windows.get(&w) else { return };
        let page = win.active.and_then(|a| win.tabs.get(&a)).and_then(|t| t.view.as_ref());
        let r = match page {
            Some(v) => v.focus(),
            None => win.chrome.focus(),
        };
        if let Err(e) = r {
            log::debug!("refocusing after a panel: {e}");
        }
    }

    /// Overlay `name` (a menu, a prompt, a panel) was hidden. If it still had
    /// the keyboard — it took it to open, or was clicked in — the keyboard
    /// goes back to whichever surface had it before: the page, the chrome
    /// (a menu opened from the address field, so Edit > Select All selects
    /// its text), or another panel still showing. Not when something has
    /// taken it since (Find in page focuses its bar; a press on the chrome or
    /// the page that closed it moved the focus there). Left in the hidden
    /// overlay, every key went nowhere (after Save in the password prompt,
    /// for one). Called by `hide_overlay`; features that want the page
    /// whatever had it (a saved bookmark) call `refocus_page` after.
    pub fn hand_back_keyboard(&self, w: u32, name: &str) {
        let Some(win) = self.windows.get(&w) else { return };
        let Some(menu) = win.overlays.get(name).map(|o| o.view.id()) else { return };
        let chrome = win.chrome.id();
        let pages: Vec<_> = win.tabs.values().filter_map(|t| t.view.as_ref().map(|v| v.id())).collect();
        let mut views = vec![chrome];
        views.extend(win.overlays.values().map(|o| o.view.id()));
        views.extend(pages.iter().copied());
        if ns_engine::last_focused(&views) != Some(menu) {
            return;
        }
        // Who had it before: of the chrome, the pages and the panels still up.
        let mut before = vec![chrome];
        before.extend(win.overlays.iter().filter(|(n, o)| n.as_str() != name && o.visible).map(|(_, o)| o.view.id()));
        before.extend(pages);
        let prev = ns_engine::last_focused(&before);
        let panel = prev.and_then(|v| win.overlays.values().find(|o| o.view.id() == v));
        if prev == Some(chrome) {
            log::debug!("keyboard: the hidden {name} had it; back to the chrome");
            win.chrome.take_keyboard();
        } else if let Some(o) = panel {
            log::debug!("keyboard: the hidden {name} had it; back to the panel under it");
            if let Err(e) = o.view.focus() {
                log::debug!("refocusing a panel: {e}");
            }
        } else {
            log::debug!("keyboard: the hidden {name} had it; back to the page");
            self.refocus_page(w);
        }
    }

    /// A URL for a window whose chrome has not loaded yet.
    pub fn pending_url(&mut self, w: u32, url: &str) {
        self.pending_urls.push((w, url.to_string()));
    }

    pub fn next_seq(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    /// Send to an overlay, queuing until its page has loaded (a push to a page
    /// that isn't listening yet is lost — the "first menu opens empty" bug).
    pub fn overlay_emit(&mut self, w: u32, name: &str, channel: &str, args: Vec<Value>) {
        let Some(o) = self.windows.get_mut(&w).and_then(|x| x.overlays.get_mut(name)) else { return };
        let script = emit_script(channel, &args);
        if o.loaded {
            if let Err(e) = o.view.evaluate_script(&script) {
                log::warn!("overlay {name}/{channel}: {e}");
            }
        } else {
            o.pending.push(script);
        }
    }

    pub fn overlay_loaded(&mut self, w: u32, name: &str) {
        let Some(o) = self.windows.get_mut(&w).and_then(|x| x.overlays.get_mut(name)) else { return };
        o.loaded = true;
        for s in o.pending.drain(..) {
            let _ = o.view.evaluate_script(&s);
        }
        if o.visible {
            let _ = o.view.evaluate_script(&emit_script("overlay:enter", &[]));
        }
    }

    pub fn switch_workspace(&mut self, w: u32, id: &str) {
        let Some(win) = self.windows.get_mut(&w) else { return };
        if win.workspace == id {
            return;
        }
        win.workspace = id.to_string();
        let next = win
            .tabs
            .iter()
            .filter(|(_, t)| t.workspace == id)
            .max_by_key(|(_, t)| t.last_active)
            .map(|(i, _)| *i);
        win.emit("workspace-switched", &[json!(id)]);
        match next {
            Some(n) => {
                win.show_tab(n);
            }
            None => {
                for t in win.tabs.values() {
                    if let Some(v) = &t.view {
                        let _ = v.set_visible(false);
                    }
                }
                win.active = None;
                win.emit("tab-switched", &[json!({"index": -1})]);
            }
        }
        self.ensure_active_view(w);
        // A space with no tab opens on a new-tab page, as a new window does
        // (it showed an empty card with nothing to type into).
        if next.is_none() {
            self.create_tab(w, "home", crate::app::TabOpts { active: true, ..Default::default() });
        }
        let payload = self.folders_payload(w);
        if let Some(win) = self.windows.get(&w) {
            win.emit("folders-changed", &[payload]);
        }
    }

    pub fn zoom_active(&mut self, w: u32, action: &str) {
        let Some(win) = self.windows.get_mut(&w) else { return };
        let Some(a) = win.active else { return };
        let cur = *win.zoom.get(&a).unwrap_or(&1.0);
        let next = match action {
            "zoom-in" => ZOOM_STEPS.iter().copied().find(|z| *z > cur + 1e-6).unwrap_or(cur),
            "zoom-out" => ZOOM_STEPS.iter().rev().copied().find(|z| *z < cur - 1e-6).unwrap_or(cur),
            _ => 1.0,
        };
        win.zoom.insert(a, next);
        if let Some(v) = win.tabs.get(&a).and_then(|t| t.view.as_ref()) {
            if let Err(e) = v.zoom(next) {
                log::warn!("zoom: {e}");
            }
        }
        // The next visit opens at this size (features/zoom).
        crate::features::zoom::remember(self, w, a);
    }
}
