//! A web page's right-click menu, drawn by the app's own overlay menu
//! (features/tab-context-menu.js through features/overlay-menu.js).

use serde_json::{json, Value};

use super::{
    com,
    util::truncate,
    menu_rows::{self, Act, Row, Target},
};
use crate::{
    app::{App, TabOpts, Target as Loop},
    ipc::{Call, Reply},
    window::Bounds,
};

/// The menu this area raised and still owns (picks come back to us).
pub struct Owner {
    pub id: u64,
    pub tab: u32,
    pub rows: Vec<Row>,
    /// Engine command ids by name.
    pub native: Vec<(String, i32, bool)>,
    /// Where the menu was opened, in the page's CSS pixels, and the media
    /// source under it (to find the element again).
    pub point: (f64, f64),
    pub src: String,
}

fn str_opt(v: &Value) -> Option<String> {
    v.as_str().map(String::from)
}

/// com.rs `ctx-request`: build the rows and open the overlay at the pointer.
pub fn on_request(app: &mut App, d: &Value) {
    let id = d["id"].as_u64().unwrap_or(0);
    let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
    // A menu still up from before is closed with nothing picked.
    if let Some(old) = app.ext.panels.menu.remove(&w) {
        com::menu_finish(old.id, None);
    }
    let engine = default_engine(app);
    let Some(win) = app.windows.get(&w) else {
        com::menu_finish(id, None);
        return;
    };
    let Some(tab) = win.tabs.get(&i) else {
        com::menu_finish(id, None);
        return;
    };
    let native: Vec<(String, i32, bool)> = d["native"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| Some((x[0].as_str()?.to_string(), x[1].as_i64()? as i32, x[2].as_bool().unwrap_or(false))))
                .collect()
        })
        .unwrap_or_default();
    let t = Target {
        page_url: d["page"].as_str().unwrap_or("").to_string(),
        link_url: str_opt(&d["link"]),
        link_text: str_opt(&d["linkText"]),
        src_url: str_opt(&d["src"]),
        media: d["media"].as_str().unwrap_or("").to_string(),
        selection: str_opt(&d["selection"]),
        editable: d["editable"].as_bool().unwrap_or(false),
        can_back: tab.can_back,
        can_forward: tab.can_forward,
        engine_name: engine.name,
        misspelled: str_opt(&d["misspelled"]),
        suggestions: d["suggestions"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default(),
        media_loop: d["mediaLoop"].as_bool().unwrap_or(false),
        media_controls: d["mediaControls"].as_bool().unwrap_or(false),
    };
    let rows = menu_rows::build(&t, |n| native.iter().find(|(x, _, _)| x == n).map(|(_, _, e)| *e));
    if rows.is_empty() {
        com::menu_finish(id, None);
        return;
    }
    // Page point → window coordinates (the view's own origin + the point).
    // The engine reports the point in the view's layout pixels in both page
    // modes; it was divided by the display scale as if device pixels, and the
    // menu opened two-thirds of the way toward the page's corner at 150%.
    let origin = tab
        .view
        .as_ref()
        .and_then(|v| v.bounds().ok())
        .map(|r| (r.x, r.y))
        .unwrap_or_else(|| {
            let b = win.page_bounds();
            (b.x, b.y)
        });
    let x = origin.0 + d["x"].as_f64().unwrap_or(0.0);
    let y = origin.1 + d["y"].as_f64().unwrap_or(0.0);
    // The same point in the page's CSS pixels (it may be zoomed).
    let zoom = win.zoom.get(&i).copied().unwrap_or(1.0);
    let point = (d["x"].as_f64().unwrap_or(0.0) / zoom, d["y"].as_f64().unwrap_or(0.0) / zoom);
    let src = t.src_url.clone().unwrap_or_default();
    let (cw, ch) = win.content_size();
    let seq = app.next_seq();
    let data = json!({"rows": menu_rows::to_json(&rows), "x": x.round(), "y": y.round(), "mnemonics": false, "seq": seq});
    app.dismiss_popups(w, None);
    app.ensure_overlay(w, "ctxmenu");
    if let Some(o) = app.windows.get_mut(&w).and_then(|x| x.overlays.get_mut("ctxmenu")) {
        o.state = data.clone();
    }
    app.show_overlay(w, "ctxmenu", Bounds { x: 0.0, y: 0.0, w: cw, h: ch }, 0);
    if let Some(win) = app.windows.get(&w) {
        win.emit("menu-capture", &[json!(true)]);
    }
    app.overlay_emit(w, "ctxmenu", "ctxmenu:data", vec![data]);
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get("ctxmenu")) {
        let _ = o.view.focus();
    }
    app.ext.panels.menu.insert(w, Owner { id, tab: i, rows, native, point, src });
}

struct Engine {
    name: String,
    engine: Option<ns_core::search::Engine>,
}

fn default_engine(app: &mut App) -> Engine {
    let id = app.state.get("searchEngine").as_str().unwrap_or("google").to_string();
    let all = app.state.engines.all();
    let e = all.iter().find(|e| e.id == id).or_else(|| all.first()).cloned();
    Engine { name: e.as_ref().map(|e| e.name.clone()).unwrap_or_else(|| "the web".into()), engine: e }
}

fn hide(app: &mut App, w: u32) {
    app.hide_overlay(w, "ctxmenu");
    if let Some(win) = app.windows.get_mut(&w) {
        if let Some(o) = win.overlays.get_mut("ctxmenu") {
            o.state = Value::Null;
        }
        win.emit("menu-capture", &[json!(false)]);
    }
}

fn tab_view(app: &App, w: u32, tab: u32) -> Option<&crate::view::WebView> {
    app.windows.get(&w)?.tabs.get(&tab)?.view.as_ref()
}

fn run(app: &mut App, target: &Loop, w: u32, owner: Owner, act: Act) {
    let tab = owner.tab;
    if let Act::Native(name) = act {
        if matches!(name, "saveLinkAs" | "saveImageAs" | "saveAs" | "saveMediaAs") {
            com::prompt_next(w, tab);
        }
        let cmd = owner.native.iter().find(|(n, _, _)| n == name).map(|(_, c, _)| *c);
        com::menu_finish(owner.id, cmd);
        return;
    }
    match &act {
        Act::Respell(word) => {
            ns_engine::context_spelling(owner.id, Some(word));
            return;
        }
        Act::AddToDictionary(word) => {
            // Into every space's dictionary, not only this tab's (features/spellcheck.js).
            ns_engine::context_spelling(owner.id, None);
            crate::features::tools::spell::add_word(app, word);
            return;
        }
        _ => {}
    }
    com::menu_finish(owner.id, None);
    match act {
        Act::Native(_) | Act::Respell(_) | Act::AddToDictionary(_) | Act::Inert => {}
        Act::HistoryIndex(ix) => {
            crate::features::nav::go_to_index(app, w, tab, ix);
        }
        // Back/Forward follow the tab's own history (features/nav).
        Act::Back | Act::Forward => {
            crate::features::nav::go(app, w, tab, if act == Act::Back { -1 } else { 1 });
        }
        Act::Reload | Act::Print => {
            let Some(v) = tab_view(app, w, tab) else { return };
            let r = if act == Act::Reload { v.reload() } else { v.print() };
            log_err(r, "page command");
        }
        Act::CopyText(s) => {
            com::clipboard_write(&s);
        }
        Act::NewTab(url) => {
            let u = ns_core::url_security::sanitize_url(Some(&url));
            app.create_tab(w, &u, TabOpts { active: false, opener: Some(tab), ..Default::default() });
        }
        Act::Glance(url) => {
            let u = ns_core::url_security::sanitize_url(Some(&url));
            app.create_tab(w, &u, TabOpts { active: true, opener: Some(tab), ..Default::default() });
        }
        Act::NewWindow(url, private) => {
            let u = ns_core::url_security::sanitize_url(Some(&url));
            if let Some(nw) = app.open_window(target, private) {
                app.pending_url(nw, &u);
            }
        }
        Act::Search(q) => {
            if let Some(engine) = default_engine(app).engine {
                let u = ns_core::search::build_url(&engine, &q);
                app.create_tab(w, &u, TabOpts { active: false, opener: Some(tab), ..Default::default() });
            }
        }
        Act::BookmarkLink(url) => {
            // Into this window's space, where the star and the bar write.
            let u = ns_core::url_security::sanitize_url(Some(&url));
            let space = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_else(|| "1".into());
            app.state.store.bookmarks_for(&space).add(&u, &u, None);
            crate::features::library::broadcast_bookmarks(app);
        }
        Act::OpenBeside(url) => {
            let u = ns_core::url_security::sanitize_url(Some(&url));
            if let Some(n) = app.create_tab(w, &u, TabOpts { active: false, opener: Some(tab), ..Default::default() }) {
                crate::features::layout::split::split_with_active(app, w, n, "left");
            }
        }
        Act::MediaToggle(prop) => {
            let Some(v) = tab_view(app, w, tab) else { return };
            let at = json!({"x": owner.point.0, "y": owner.point.1, "src": owner.src, "prop": prop});
            let js = format!("(() => {{ const a = {at}; {FIND_MEDIA} if (m) m[a.prop] = !m[a.prop]; }})()");
            log_err(v.evaluate_script(&js), "media toggle");
        }
        Act::PictureInPicture => {
            let Some(v) = tab_view(app, w, tab) else { return };
            let at = json!({"src": owner.src});
            let js = format!(
                "(async () => {{ if (document.pictureInPictureElement) {{ await document.exitPictureInPicture(); return; }} const a = {at}; const vids = Array.from(document.querySelectorAll('video')); const v = vids.find(x => x.currentSrc === a.src || x.src === a.src) || vids.filter(x => !x.paused)[0] || vids[0]; if (v && v.requestPictureInPicture) await v.requestPictureInPicture(); }})().catch(() => {{}})"
            );
            crate::surface::eval_with_gesture(v, &js);
        }
        Act::CopyVideoFrame | Act::SaveVideoFrame => video_frame(app, w, tab, &owner, act == Act::SaveVideoFrame),
    }
}

/// Finds the clicked media element `m` from `a` ({x, y, src}): by the point,
/// else by its address.
const FIND_MEDIA: &str = "const hit = document.elementFromPoint(a.x, a.y); let m = hit && hit.closest && hit.closest('video, audio'); if (!m) m = Array.from(document.querySelectorAll('video, audio')).find(x => x.currentSrc === a.src || x.src === a.src);";

/// The clicked video's current frame as a PNG, copied or saved. Drawn
/// through a canvas in the page; a cross-origin video taints that canvas, so
/// then the frame is taken from the screen instead (what you see).
fn video_frame(app: &mut App, w: u32, tab: u32, owner: &Owner, save: bool) {
    let Some(v) = tab_view(app, w, tab) else { return };
    let at = json!({"x": owner.point.0, "y": owner.point.1, "src": owner.src});
    let js = format!(
        "(() => {{ const a = {at}; {FIND_MEDIA} if (!m || m.tagName !== 'VIDEO') return null; const r = m.getBoundingClientRect(); const rect = {{ x: r.x, y: r.y, width: r.width, height: r.height }}; try {{ const c = document.createElement('canvas'); c.width = m.videoWidth; c.height = m.videoHeight; c.getContext('2d').drawImage(m, 0, 0); return JSON.stringify({{ data: c.toDataURL('image/png'), rect }}); }} catch (e) {{ return JSON.stringify({{ data: null, rect }}); }} }})()"
    );
    let proxy = app.proxy.clone();
    let r = v.evaluate_script_with_callback(&js, move |res| {
        // The page answers with JSON text.
        let v: Value = serde_json::from_str::<Value>(&res).ok().and_then(|s| s.as_str().and_then(|s| serde_json::from_str(s).ok())).unwrap_or(Value::Null);
        crate::app::post(&proxy, crate::event::UserEvent::Feature("panels", "video-frame".into(), json!({"w": w, "i": tab, "save": save, "res": v})));
    });
    log_err(r, "video frame");
}

/// The frame came back (panels `video-frame`): as data, or only where the
/// video is, to take from the screen.
pub fn on_frame(app: &mut App, d: &Value) {
    let (w, i, save) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32, d["save"].as_bool().unwrap_or(false));
    let res = &d["res"];
    if let Some(b64) = res["data"].as_str().and_then(|s| s.strip_prefix("data:image/png;base64,")).filter(|s| s.len() > 30) {
        frame_ready(app, w, b64, save);
        return;
    }
    if let Some(png) = d["png"].as_str() {
        frame_ready(app, w, png, save);
        return;
    }
    let r = &res["rect"];
    let (Some(width), Some(height)) = (r["width"].as_f64().filter(|x| *x > 0.0), r["height"].as_f64().filter(|x| *x > 0.0)) else {
        log::warn!("ctxmenu: no video frame to take");
        return;
    };
    let Some(v) = tab_view(app, w, i) else { return };
    let clip = json!({"x": r["x"].as_f64().unwrap_or(0.0), "y": r["y"].as_f64().unwrap_or(0.0), "width": width, "height": height, "scale": 1});
    let proxy = app.proxy.clone();
    v.cdp("Page.captureScreenshot", json!({"format": "png", "clip": clip}), move |out| match out.as_ref().and_then(|o| o["data"].as_str()) {
        Some(png) => crate::app::post(&proxy, crate::event::UserEvent::Feature("panels", "video-frame".into(), json!({"w": w, "i": i, "save": save, "png": png}))),
        None => log::warn!("ctxmenu: video frame capture failed"),
    });
}

fn frame_ready(app: &mut App, w: u32, b64: &str, save: bool) {
    use base64::Engine;
    let png = match base64::engine::general_purpose::STANDARD.decode(b64) {
        Ok(p) => p,
        Err(e) => {
            log::warn!("ctxmenu: video frame: {e}");
            return;
        }
    };
    if !save {
        crate::platform::clipboard::write_png(&png);
        return;
    }
    // The smoke run cannot click a system dialog: it "chooses" a file in its own data folder.
    let path = if app.smoke() {
        Some(app.state.data_dir.join("video-frame.png"))
    } else {
        let mut dlg = rfd::FileDialog::new().set_title("Save video frame as").set_file_name("video-frame.png").add_filter("PNG image", &["png"]);
        if let Some(win) = app.windows.get(&w) {
            dlg = dlg.set_parent(&win.window);
        }
        dlg.save_file()
    };
    if let Some(p) = path {
        if let Err(e) = std::fs::write(&p, &png) {
            log::warn!("ctxmenu: could not save the video frame to {}: {e}", p.display());
        }
    }
}

fn log_err(r: crate::view::Result<()>, what: &str) {
    if let Err(e) = r {
        log::warn!("ctxmenu {what}: {e}");
    }
}

/// A compact label for an entry with no title yet: host and path.
fn entry_label(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(u) if u.host_str().is_some() => {
            let host = u.host_str().unwrap_or("").trim_start_matches("www.");
            let path = u.path().trim_end_matches('/');
            if path.is_empty() {
                host.to_string()
            } else {
                format!("{host}{path}")
            }
        }
        _ => match url.split('/').next().unwrap_or("") {
            "home" => "New tab".into(),
            "settings" => "Settings".into(),
            "history" => "History".into(),
            "bookmarks" => "Bookmarks".into(),
            other => other.to_string(),
        },
    }
}

/// The Back/Forward long-press list (ipc/tabs.js show-nav-history-menu):
/// newest first, the current entry checked, each with its site's icon.
fn history_menu(app: &mut App, w: u32, tab: u32, x: f64, y: f64) -> bool {
    let Some(h) = crate::features::nav::history(app, w, tab) else { return false };
    if h.entries.len() < 2 {
        return false;
    }
    let mut rows: Vec<Row> = Vec::new();
    for e in h.entries.iter().rev().filter(|e| e.data != ns_core::nav_history::NEWTAB) {
        let host = url::Url::parse(&e.data).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_default();
        let icon = if host.is_empty() { None } else { Some(app.state.store.favicons.get_for_host(&host)).filter(|f| f.starts_with("data:image/")) };
        let label = e.title.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| entry_label(&e.data));
        rows.push(Row::history(truncate(&label, 80), e.index, e.index == h.current_index, icon));
    }
    if let Some(old) = app.ext.panels.menu.remove(&w) {
        com::menu_finish(old.id, None);
    }
    let Some((cw, ch)) = app.windows.get(&w).map(|x| x.content_size()) else { return false };
    let seq = app.next_seq();
    let data = json!({"rows": menu_rows::to_json(&rows), "x": x.round(), "y": y.round(), "mnemonics": false, "seq": seq});
    app.dismiss_popups(w, None);
    app.ensure_overlay(w, "ctxmenu");
    if let Some(o) = app.windows.get_mut(&w).and_then(|x| x.overlays.get_mut("ctxmenu")) {
        o.state = data.clone();
    }
    app.show_overlay(w, "ctxmenu", Bounds { x: 0.0, y: 0.0, w: cw, h: ch }, 0);
    if let Some(win) = app.windows.get(&w) {
        win.emit("menu-capture", &[json!(true)]);
    }
    app.overlay_emit(w, "ctxmenu", "ctxmenu:data", vec![data]);
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get("ctxmenu")) {
        let _ = o.view.focus();
    }
    // Not an engine menu: id 0 has nothing to release.
    app.ext.panels.menu.insert(w, Owner { id: 0, tab, rows, native: Vec::new(), point: (0.0, 0.0), src: String::new() });
    true
}

/// Picks and dismissals of a menu we own; a menu the chrome opens takes over.
pub fn route(app: &mut App, target: &Loop, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    match call.channel.as_str() {
        "ctxmenu:open" => {
            if let Some(old) = app.ext.panels.menu.remove(&w) {
                com::menu_finish(old.id, None);
            }
            None
        }
        "show-nav-history-menu" => {
            let Some(tab) = call.idx(0).or_else(|| app.windows.get(&w).and_then(|x| x.active)) else { return Some(Ok(json!(false))) };
            let (x, y) = (call.arg(1).as_f64().unwrap_or(0.0), call.arg(2).as_f64().unwrap_or(0.0));
            Some(Ok(json!(history_menu(app, w, tab, x, y))))
        }
        "ctxmenu:pick" | "ctxmenu:dismiss" => {
            let owner = app.ext.panels.menu.remove(&w)?;
            hide(app, w);
            let picked = if call.channel == "ctxmenu:pick" { call.arg(0).as_array().and_then(|p| p.first()).and_then(Value::as_u64) } else { None };
            match picked.and_then(|ix| owner.rows.get(ix as usize)).and_then(|r| r.act.clone()) {
                Some(act) => run(app, target, w, owner, act),
                None => com::menu_finish(owner.id, None),
            }
            app.menu_closed(w, "ctxmenu");
            Some(Ok(Value::Null))
        }
        _ => None,
    }
}

/// The overlay was hidden by popup dismissal: release the engine's request.
pub fn tick(app: &mut App) {
    let stale: Vec<u32> = app.ext.panels.menu.keys().filter(|w| !app.overlay_visible(**w, "ctxmenu")).copied().collect();
    for w in stale {
        if let Some(o) = app.ext.panels.menu.remove(&w) {
            com::menu_finish(o.id, None);
        }
    }
}
