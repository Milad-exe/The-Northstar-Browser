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
