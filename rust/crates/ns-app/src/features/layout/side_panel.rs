//! An extension's side panel (features/side-panel.js, `side-panel-open-for`
//! / `side-panel-close` in ipc/extensions.js).
//!
//! Like Chrome's, the panel sits beside the page, not over it: the window
//! reserves its width (`Layout::side_panel_w`, at most 40% of the window)
//! and the page card shrinks. Two views make it up: our own title strip
//! with its close button (renderer/SidePanel) and, under it, the
//! extension's page on the window's space profile, where the extension is
//! loaded. Neither the width nor whether it is open outlives the window, as
//! in the Electron build.
//!
//! Which page: what the extension set with `chrome.sidePanel.setOptions`
//! (globally or for the active tab; read back by extensions/live.rs), else
//! its `side_panel.default_path`. A toolbar click opens the panel when it
//! said so with `setPanelBehavior`, or (before it says) when it has a side
//! panel and no action popup.

use std::collections::HashMap;

use serde_json::{json, Value};

use crate::{
    app::{App, ViewOpts},
    ipc::{Call, Reply, ViewKey},
    window::{side_panel_width, Bounds, BrowserWindow, Overlay},
};

pub const HEADER: &str = "sidepanel";
/// The extension's page (a web view, kept with the overlays so it stacks and
/// resolves to its window like them).
pub const PAGE: &str = "sidepanel-page";
const PANEL_W: f64 = 340.0;
const HEADER_H: f64 = 34.0;
/// Between the header strip and the page, and between the page card and the panel.
const GAP: f64 = 6.0;

struct Open {
    url: String,
    /// The profile the page view was made on (fixed for the view's life).
    profile: Option<String>,
}

#[derive(Default)]
pub struct State {
    open: HashMap<u32, Open>,
}

/// An installed, enabled extension with a side panel in window `w`: (id,
/// name, page path, opens on a toolbar click) — what it set at run time,
/// else its manifest.
fn panels(app: &App, w: u32) -> Vec<(String, String, String, bool)> {
    let reg: Vec<Value> = std::fs::read_to_string(app.state.data_dir.join("extensions.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    reg.iter()
        .filter(|e| e["enabled"].as_bool().unwrap_or(false))
        .filter_map(|e| {
            let id = e["id"].as_str()?.to_string();
            let root = std::path::Path::new(e["path"].as_str()?);
            let manifest: Value = serde_json::from_str(&std::fs::read_to_string(root.join("manifest.json")).ok()?).ok()?;
            let action = if manifest["action"].is_object() { &manifest["action"] } else { &manifest["browser_action"] };
            let no_popup = action["default_popup"].as_str().map(str::is_empty).unwrap_or(true);
            let (path, on_click) = match crate::features::extensions::live::side_panel(app, w, &id) {
                Some((path, behavior)) => (path?, behavior.unwrap_or(no_popup)),
                None => (manifest["side_panel"]["default_path"].as_str()?.trim_start_matches('/').to_string(), no_popup),
            };
            Some((id, e["name"].as_str().unwrap_or("").to_string(), path, on_click))
        })
        .collect()
}

/// Dock extension `ext`'s panel in window `w` (side-panel.js open).
pub fn open(app: &mut App, w: u32, ext: &str) -> Result<(), String> {
    open_page(app, w, ext, None)
}

/// Dock extension `ext`'s panel showing `page` (what it asked for in
/// `chrome.sidePanel.open`), else the page it set or declared.
pub fn open_page(app: &mut App, w: u32, ext: &str, page: Option<&str>) -> Result<(), String> {
    let win = app.windows.get(&w).ok_or("no window")?;
    if win.private {
        return Err("Side panels are not available in private windows".into());
    }
    let (id, name, path) = match page {
        Some(p) => (ext.to_string(), crate::features::extensions::name_of(app, ext), p.trim_start_matches('/').to_string()),
        None => panels(app, w).into_iter().find(|p| p.0 == ext).map(|p| (p.0, p.1, p.2)).ok_or("No side panel path set for this extension")?,
    };
    let win = app.windows.get(&w).ok_or("no window")?;
    let url = format!("chrome-extension://{id}/{path}");
    // The page runs in the profile its extension is loaded into.
    let profile = app.space_profile.as_ref().and_then(|f| f(&win.workspace));
    if !app.ensure_overlay(w, HEADER) {
        return Err("the side panel could not be made".into());
    }
    let stale = app.ext.layout.side.open.get(&w).map(|o| o.profile != profile).unwrap_or(true);
    let Some(win) = app.windows.get_mut(&w) else { return Err("no window".into()) };
    if stale || !win.overlays.contains_key(PAGE) {
        win.overlays.remove(PAGE);
        let key = ViewKey::Overlay(w, PAGE.into());
        let view = App::build_view_pub(
            &win.window,
            &app.proxy,
            &key,
            &url,
            Bounds { x: 0.0, y: 0.0, w: 10.0, h: 10.0 },
            &ViewOpts { preload: "preload.js", chrome: false, private: false, visible: false, page: true, profile: profile.clone() },
        )?;
        view.set_title("Side panel");
        win.overlays.insert(PAGE.into(), Overlay { view, visible: false, bounds: Bounds::default(), state: Value::Null, loaded: false, pending: Vec::new() });
    } else if app.ext.layout.side.open.get(&w).map(|o| o.url != url).unwrap_or(true) {
        if let Some(o) = win.overlays.get(PAGE) {
            o.view.load_url(&url)?;
        }
    }
    app.ext.layout.side.open.insert(w, Open { url, profile });
    let Some(win) = app.windows.get_mut(&w) else { return Err("no window".into()) };
    win.layout.side_panel_w = PANEL_W;
    for n in [HEADER, PAGE] {
        if let Some(o) = win.overlays.get_mut(n) {
            o.visible = true;
            let _ = o.view.set_visible(true);
        }
    }
    win.relayout();
    win.raise_overlays();
    app.overlay_emit(w, HEADER, "side-panel-info", vec![json!({"name": if name.is_empty() { id } else { name }})]);
    Ok(())
}

/// Undock it (side-panel.js close). Returns whether it was open.
pub fn close(app: &mut App, w: u32) -> bool {
    let Some(win) = app.windows.get_mut(&w) else { return false };
    if win.layout.side_panel_w <= 0.0 {
        return false;
    }
    win.layout.side_panel_w = 0.0;
    for n in [HEADER, PAGE] {
        if let Some(o) = win.overlays.get_mut(n) {
            o.visible = false;
            let _ = o.view.set_visible(false);
        }
    }
    win.relayout();
    true
}

#[cfg(feature = "dev")]
pub fn is_open(app: &App, w: u32) -> bool {
    app.windows.get(&w).map(|x| x.layout.side_panel_w > 0.0).unwrap_or(false)
}

/// The two views in the column the page layout left free.
pub fn place(win: &BrowserWindow, page: Bounds) {
    if win.layout.side_panel_w <= 0.0 || win.layout.html_fullscreen {
        return;
    }
    let (cw, _) = win.content_size();
    let x = page.x + page.w + GAP;
    let width = (side_panel_width(win.layout.side_panel_w, cw) - GAP).max(0.0);
    if let Some(o) = win.overlays.get(HEADER) {
        let _ = o.view.set_bounds(Bounds { x, y: page.y, w: width, h: HEADER_H }.rect());
    }
    if let Some(o) = win.overlays.get(PAGE) {
        let _ = o.view.set_bounds(Bounds { x, y: page.y + HEADER_H + GAP, w: width, h: (page.h - HEADER_H - GAP).max(0.0) }.rect());
    }
}

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    Some(Ok(match call.channel.as_str() {
        "side-panel-behavior-get" => json!(panels(app, w).into_iter().filter(|p| p.3).map(|p| p.0).collect::<Vec<_>>()),
        "side-panel-open-for" => match open(app, w, call.str(0)) {
            Ok(()) => json!({"ok": true}),
            Err(e) => json!({"ok": false, "error": e}),
        },
        "side-panel-close" => json!(close(app, w)),
        _ => return None,
    }))
}
