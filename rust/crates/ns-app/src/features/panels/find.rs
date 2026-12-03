//! Find in page: the bar over the top-right corner of the page it searches
//! (features/find-dialog.js). Uses the engine's find API when the runtime has
//! it, else a script fallback.

use serde_json::{json, Value};

use super::com;
use crate::{
    app::App,
    assets,
    ipc::{Call, Reply},
    overlays::{CARD_TOP, W_MD},
    window::{Bounds, SHELL_PAD},
};

const FIND_H: f64 = 64.0;

#[derive(Default, Clone)]
pub struct Find {
    /// The tab the bar searches.
    pub tab: u32,
    pub term: String,
    /// Script fallback: the active match (1-based) and the count.
    pub js_active: i64,
    pub js_count: i64,
    /// The engine's active match (1-based), kept across its updates: a
    /// later one says -1 when it has not changed.
    pub active: i64,
    /// This search has been stepped onto its first match already.
    pub stepped: bool,
}

fn bounds(app: &App, w: u32) -> Option<Bounds> {
    let win = app.windows.get(&w)?;
    let mut area = win.page_bounds();
    if area.w <= 0.0 {
        let (cw, ch) = win.content_size();
        area = Bounds { x: SHELL_PAD, y: CARD_TOP, w: cw - 2.0 * SHELL_PAD, h: ch - CARD_TOP - SHELL_PAD };
    }
    let width = W_MD.min(area.w.max(200.0));
    Some(Bounds { x: (area.x + area.w - width).round(), y: area.y.round(), w: width, h: FIND_H })
}

/// Ctrl+F / the menu's Find: show the bar for the active tab.
pub fn open(app: &mut App, w: u32) {
    let Some(active) = app.windows.get(&w).and_then(|x| x.active) else { return };
    if let Some(f) = app.ext.panels.find.get(&w).cloned() {
        if f.tab != active {
            close(app, w, false);
        }
    }
    let Some(b) = bounds(app, w) else { return };
    app.ext.panels.find.entry(w).or_insert_with(|| Find { tab: active, ..Default::default() }).tab = active;
    app.show_overlay(w, "find", b, 0);
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get("find")) {
        let _ = o.view.focus();
        let _ = o.view.evaluate_script("try{const i=document.querySelector('input');if(i){i.focus();i.select();}}catch(e){}");
    }
}

/// Hide the bar, clear the highlights and (optionally) hand typing back to the page.
pub fn close(app: &mut App, w: u32, refocus: bool) {
    let Some(f) = app.ext.panels.find.remove(&w) else {
        app.hide_overlay(w, "find");
        return;
    };
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&f.tab)).and_then(|t| t.view.as_ref()) {
        if com::find_native(v) {
            com::find_step(&mut app.ext.panels.com, v, "stop");
        } else {
            let _ = v.evaluate_script("try{window.getSelection().removeAllRanges()}catch(e){}");
        }
        if refocus {
            let _ = v.focus();
        }
    }
    app.hide_overlay(w, "find");
    // A fresh bar next time (the Electron build made a new view per open).
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get("find")) {
        if let Err(e) = o.view.load_url(&assets::url("renderer/FindDialog/index.html")) {
            log::warn!("find: reset: {e}");
        }
    }
}

/// Keep the bar in place across relayouts; close it if its tab went away.
pub fn tick(app: &mut App) {
    let open: Vec<(u32, u32)> = app.ext.panels.find.iter().map(|(w, f)| (*w, f.tab)).collect();
    for (w, tab) in open {
        let active = app.windows.get(&w).and_then(|x| x.active);
        if active != Some(tab) {
            close(app, w, false);
        } else if let Some(b) = bounds(app, w) {
            let cur = app.windows.get(&w).and_then(|x| x.overlays.get("find")).map(|o| o.bounds);
            if cur != Some(b) && app.overlay_visible(w, "find") {
                app.show_overlay(w, "find", b, 0);
            }
        }
    }
}

fn js_find(term: &str, backwards: bool, restart: bool) -> String {
    let t = serde_json::to_string(term).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#"(function(){{try{{var t={t};var s=window.getSelection();if({restart})s.removeAllRanges();
var ok=window.find(t,false,{backwards},true,false,false,false);
var txt=(document.body&&document.body.innerText||'').toLowerCase();var q=t.toLowerCase();var n=0,i=0;
if(q)while((i=txt.indexOf(q,i))!==-1){{n++;i+=q.length;}}return JSON.stringify([ok?1:0,n]);}}catch(e){{return '[0,0]';}}}})()"#
    )
}

fn search(app: &mut App, w: u32, what: &str, term: Option<String>) {
    let Some(f) = app.ext.panels.find.get_mut(&w) else { return };
    if let Some(t) = term {
        f.term = t;
    }
    let (tab, term) = (f.tab, f.term.clone());
    // A new search or step reports its own active match.
    f.active = 0;
    f.stepped = what != "search";
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&tab)).and_then(|t| t.view.as_ref()) else { return };
    if com::find_native(v) {
        match what {
            "search" if !term.is_empty() => {
                com::find_start(&mut app.ext.panels.com, v, &term);
            }
            "search" | "clear" => {
                com::find_step(&mut app.ext.panels.com, v, "stop");
                app.overlay_emit(w, "find", "find-matches-updated", vec![json!(0), json!(0)]);
            }
            _ if !term.is_empty() => com::find_step(&mut app.ext.panels.com, v, what),
            _ => {}
        }
        return;
    }
    if term.is_empty() || what == "clear" {
        let _ = v.evaluate_script("try{window.getSelection().removeAllRanges()}catch(e){}");
        app.overlay_emit(w, "find", "find-matches-updated", vec![json!(0), json!(0)]);
        return;
    }
    let proxy = app.proxy.clone();
    let step = what.to_string();
    let js = js_find(&term, what == "previous", what == "search");
    let r = v.evaluate_script_with_callback(&js, move |res| {
        let parsed: Value = serde_json::from_str(&res).ok().and_then(|s: Value| s.as_str().and_then(|s| serde_json::from_str(s).ok())).unwrap_or(json!([0, 0]));
        crate::app::post(
            &proxy,
            crate::event::UserEvent::Feature("panels", "find-js".into(), json!({"w": w, "step": step, "found": parsed[0], "count": parsed[1]})),
        );
    });
    if let Err(e) = r {
        log::warn!("find: script: {e}");
    }
}

/// Find next (`next`) or previous (`previous`) from the keyboard: the bar's own
/// step while it is open with a term; nothing otherwise (Ctrl+G, F3).
pub fn step(app: &mut App, w: u32, what: &str) {
    if app.ext.panels.find.get(&w).map(|f| !f.term.is_empty()).unwrap_or(false) {
        search(app, w, what, None);
    }
}

pub fn on_feature(app: &mut App, kind: &str, d: &Value) {
    let w = d["w"].as_u64().unwrap_or(0) as u32;
    match kind {
        "find-result" => {
            let i = d["i"].as_u64().unwrap_or(0) as u32;
            if app.ext.panels.find.get(&w).map(|f| f.tab) != Some(i) {
                return;
            }
            let count = d["count"].as_i64().unwrap_or(0).max(0);
            // The engine's index is 1-based, like the bar's; -1 means it has
            // not changed since the last update (which showed "0 of 5").
            let reported = d["active"].as_i64().unwrap_or(-1);
            let Some(f) = app.ext.panels.find.get_mut(&w) else { return };
            if reported > 0 {
                f.active = reported;
            }
            let active = f.active;
            // A new search's last report names no current match ("0 of 139",
            // nothing shown as current): step onto the first one after the
            // view, as other browsers do while you type.
            if d["done"].as_bool() == Some(true) && count > 0 && active == 0 && !f.stepped {
                f.stepped = true;
                step(app, w, "next");
                return;
            }
            let shown = if count == 0 { 0 } else { active.clamp(0, count) };
            app.overlay_emit(w, "find", "find-matches-updated", vec![json!(shown), json!(count)]);
        }
        "find-js" => {
            let Some(f) = app.ext.panels.find.get_mut(&w) else { return };
            let count = d["count"].as_i64().unwrap_or(0);
            f.js_count = count;
            f.js_active = match d["step"].as_str().unwrap_or("") {
                _ if count == 0 => 0,
                "search" => 1,
                "next" => f.js_active % count + 1,
                _ => (f.js_active + count - 2).rem_euclid(count) + 1,
            };
            let (a, c) = (f.js_active, f.js_count);
            app.overlay_emit(w, "find", "find-matches-updated", vec![json!(a), json!(c)]);
        }
        _ => {}
    }
}

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    match call.channel.as_str() {
        "find-search" => search(app, w, "search", Some(call.str(0).to_string())),
        "find-next" => search(app, w, "next", None),
        "find-previous" => search(app, w, "previous", None),
        "find-clear" => search(app, w, "clear", None),
        "find-close" => close(app, w, true),
        "menu-find" => {
            app.hide_overlay(w, "menu");
            if let Some(win) = app.windows.get(&w) {
                win.emit("menu-closed", &[]);
            }
            open(app, w);
        }
        _ => return None,
    }
    Some(Ok(Value::Null))
}
