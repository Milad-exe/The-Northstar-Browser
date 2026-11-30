//! Downloads: the session's download list, the toolbar button's feed and the
//! downloads panel (features/download-manager.js + ipc/downloads.js).

use std::{
    collections::BTreeMap,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use serde_json::{json, Value};

use super::{com, util};
use crate::{
    app::App,
    ipc::{Call, Reply},
    overlays::{panel_bounds, Anchor, PANEL_RADIUS, W_MD},
    window::BrowserWindow,
};

const HEAD_H: f64 = 48.0;
const FOOT_H: f64 = 41.0;
const ITEM_H: f64 = 58.0;
const EMPTY_H: f64 = 108.0;
const MAX_PANEL_H: f64 = 500.0;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub id: u64,
    pub filename: String,
    pub save_path: String,
    pub url: String,
    pub total_bytes: i64,
    pub received_bytes: i64,
    /// progressing | completed | cancelled | interrupted
    pub state: String,
    pub paused: bool,
    pub private: bool,
    pub start_time: u64,
    pub dangerous: bool,
}

#[derive(Default)]
pub struct Downloads {
    pub items: BTreeMap<u64, Record>,
}

/// Panel height for `count` rows.
pub fn panel_height(count: usize) -> f64 {
    let body = if count > 0 { count as f64 * ITEM_H + 8.0 } else { EMPTY_H };
    MAX_PANEL_H.min(HEAD_H + FOOT_H + body)
}

/// Private means silent: a window lists private downloads only while it has
/// something private open.
pub fn sees_private(win: &BrowserWindow) -> bool {
    win.private || win.tabs.values().any(|t| t.private)
}

fn file_name(p: &str) -> String {
    Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "download".into())
}

impl Downloads {
    /// Records newest first; private ones only when asked for.
    pub fn list(&self, include_private: bool) -> Vec<Record> {
        let mut v: Vec<Record> = self.items.values().filter(|r| include_private || !r.private).cloned().collect();
        v.sort_by(|a, b| b.start_time.cmp(&a.start_time).then(b.id.cmp(&a.id)));
        v
    }

    pub fn has_active(&self) -> bool {
        self.items.values().any(|r| r.state == "progressing")
    }

    /// Drop finished items; true when anything went.
    pub fn clear_finished(&mut self) -> bool {
        let before = self.items.len();
        self.items.retain(|_, r| r.state == "progressing");
        before != self.items.len()
    }
}

fn list_for(app: &App, w: u32) -> Vec<Record> {
    let private = app.windows.get(&w).map(sees_private).unwrap_or(false);
    app.ext.panels.downloads.list(private)
}

/// Tell every window (chrome button + open panel). `None` = "list changed".
fn broadcast(app: &mut App, rec: Option<Record>) {
    let ws: Vec<u32> = app.windows.keys().copied().collect();
    for w in ws {
        let Some(win) = app.windows.get(&w) else { continue };
        if rec.as_ref().map(|r| r.private && !sees_private(win)).unwrap_or(false) {
            continue;
        }
        win.emit("downloads-changed", &[rec.as_ref().map(|r| json!(r)).unwrap_or(Value::Null)]);
        if win.overlays.contains_key("downloads") {
            let list = json!(list_for(app, w));
            app.overlay_emit(w, "downloads", "downloads-data", vec![list]);
        }
    }
}

/// Events from the COM hooks (com.rs).
pub fn on_feature(app: &mut App, kind: &str, d: &Value) {
    let id = d["id"].as_u64().unwrap_or(0);
    match kind {
        "dl-start" => {
            let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
            let private = app
                .windows
                .get(&w)
                .map(|win| win.private || win.tabs.get(&i).map(|t| t.private).unwrap_or(false))
                .unwrap_or(false);
            let path = d["path"].as_str().unwrap_or("").to_string();
            let filename = file_name(&path);
            let rec = Record {
                id,
                dangerous: util::is_dangerous(&filename),
                filename,
                save_path: path,
                url: d["url"].as_str().unwrap_or("").into(),
                total_bytes: d["total"].as_i64().unwrap_or(0).max(0),
                received_bytes: 0,
                state: "progressing".into(),
                paused: false,
                private,
                start_time: SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0),
            };
            log::info!("download {} → {}", rec.url, rec.save_path);
            app.ext.panels.downloads.items.insert(id, rec.clone());
            broadcast(app, Some(rec));
        }
        "dl-progress" | "dl-state" => {
            let Some(rec) = app.ext.panels.downloads.items.get_mut(&id) else { return };
            rec.received_bytes = d["received"].as_i64().unwrap_or(rec.received_bytes);
            if let Some(t) = d["total"].as_i64().filter(|t| *t > 0) {
                rec.total_bytes = t;
            }
            if kind == "dl-state" {
                let st = d["state"].as_str().unwrap_or("interrupted").to_string();
                if st != "progressing" {
                    rec.paused = false;
                }
                if let Some(p) = d["path"].as_str().filter(|p| !p.is_empty()) {
                    if p != rec.save_path {
                        rec.save_path = p.to_string();
                        rec.filename = file_name(p);
                        rec.dangerous = util::is_dangerous(&rec.filename);
                    }
                }
                if st == "completed" || st == "cancelled" {
                    com::download_forget(id);
                }
                rec.state = st;
            }
            let rec = rec.clone();
            broadcast(app, Some(rec));
        }
        _ => {}
    }
}

fn hide_panel(app: &mut App, w: u32) -> bool {
    let hidden = app.hide_overlay(w, "downloads");
    if let Some(win) = app.windows.get(&w) {
        win.emit("downloads-panel-closed", &[]);
    }
    hidden
}

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    Some(match call.channel.as_str() {
        "downloads-get" => Ok(json!(list_for(app, w))),
        "downloads-panel-toggle" => {
            if app.overlay_visible(w, "downloads") {
                hide_panel(app, w);
                return Some(Ok(json!(false)));
            }
            app.dismiss_popups(w, Some("downloads"));
            let items = list_for(app, w);
            let (cw, ch) = app.windows.get(&w).map(|x| x.content_size())?;
            let b = panel_bounds(cw, ch, Anchor::from(call.arg(0)), W_MD, panel_height(items.len()), false);
            app.show_overlay(w, "downloads", b, PANEL_RADIUS);
            app.overlay_emit(w, "downloads", "downloads-data", vec![json!(items)]);
            app.overlay_emit(w, "downloads", "overlay:enter", vec![]);
            Ok(json!(true))
        }
        "downloads-panel-close" => Ok(json!(hide_panel(app, w))),
        "downloads-panel-hover-report" => {
            if let Some(win) = app.windows.get(&w) {
                win.emit("downloads-panel-hover", &[json!(call.arg(0).as_bool().unwrap_or(false))]);
            }
            Ok(Value::Null)
        }
        "downloads-action" => {
            let id = call.arg(1).as_u64().unwrap_or(0);
            let confirmed = call.arg(2).as_bool() == Some(true);
            action(app, call.str(0), id, confirmed);
            Ok(json!(true))
        }
        _ => return None,
    })
}

fn action(app: &mut App, name: &str, id: u64, confirmed: bool) {
    macro_rules! dl {
        () => {
            app.ext.panels.downloads
        };
    }
    match name {
        "cancel" => {
            com::download_op(id, "cancel");
        }
        "pause" | "resume" => {
            if com::download_op(id, name) {
                if let Some(r) = dl!().items.get_mut(&id) {
                    r.paused = name == "pause";
                    if name == "resume" && r.state == "interrupted" {
                        r.state = "progressing".into();
                    }
                    let r = r.clone();
                    broadcast(app, Some(r));
                }
            }
        }
        "retry" => {
            // Resume where the engine can; otherwise fetch the URL again.
            if !com::download_op(id, "resume") {
                if let Some(url) = dl!().items.get(&id).map(|r| r.url.clone()) {
                    if let Some(w) = app.windows.keys().next().copied() {
                        app.create_tab(w, &url, crate::app::TabOpts { active: true, ..Default::default() });
                    }
                }
            }
        }
        "open-file" | "open" => {
            let Some(r) = dl!().items.get(&id) else { return };
            if r.state != "completed" || (r.dangerous && !confirmed) {
                return;
            }
            com::open_path(Path::new(&r.save_path));
        }
        "show-in-folder" => {
            if let Some(r) = dl!().items.get(&id) {
                com::show_in_folder(Path::new(&r.save_path));
            }
        }
        "remove" => {
            if dl!().items.get(&id).map(|r| r.state != "progressing").unwrap_or(false) {
                dl!().items.remove(&id);
                com::download_forget(id);
                broadcast(app, None);
            }
        }
        "clear-finished" | "clear" => {
            let gone: Vec<u64> = dl!().items.values().filter(|r| r.state != "progressing").map(|r| r.id).collect();
            if dl!().clear_finished() {
                for g in gone {
                    com::download_forget(g);
                }
                broadcast(app, None);
            }
        }
        "show-all" => {
            com::open_path(&crate::platform::shell::downloads_dir());
        }
        other => log::debug!("downloads: unknown action {other}"),
    }
}

/// When nothing private is open any more, its downloads are forgotten.
pub fn forget_private_if_idle(app: &mut App) {
    if !app.ext.panels.downloads.items.values().any(|r| r.private) {
        return;
    }
    if app.windows.values().any(sees_private) {
        return;
    }
    app.ext.panels.downloads.items.retain(|_, r| !r.private);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(id: u64, state: &str, private: bool, t: u64) -> Record {
        Record {
            id,
            filename: format!("f{id}"),
            save_path: String::new(),
            url: String::new(),
            total_bytes: 0,
            received_bytes: 0,
            state: state.into(),
            paused: false,
            private,
            start_time: t,
            dangerous: false,
        }
    }

    #[test]
    fn list_order_privacy_and_clear() {
        let mut d = Downloads::default();
        d.items.insert(1, rec(1, "completed", false, 10));
        d.items.insert(2, rec(2, "progressing", true, 20));
        d.items.insert(3, rec(3, "cancelled", false, 30));
        assert_eq!(d.list(false).iter().map(|r| r.id).collect::<Vec<_>>(), [3, 1]);
        assert_eq!(d.list(true).iter().map(|r| r.id).collect::<Vec<_>>(), [3, 2, 1]);
        assert!(d.has_active());
        assert!(d.clear_finished());
        assert_eq!(d.items.keys().copied().collect::<Vec<_>>(), [2]);
        assert!(!d.clear_finished());
    }

    #[test]
    fn record_shape_is_camel_case() {
        let v = json!(rec(7, "progressing", false, 1));
        for k in ["id", "filename", "savePath", "url", "totalBytes", "receivedBytes", "state", "paused", "private", "startTime", "dangerous"] {
            assert!(v.get(k).is_some(), "{k}");
        }
    }

    #[test]
    fn panel_sizes() {
        assert_eq!(panel_height(0), 48.0 + 41.0 + 108.0);
        assert_eq!(panel_height(2), 48.0 + 41.0 + 124.0);
        assert_eq!(panel_height(50), 500.0);
    }
}
