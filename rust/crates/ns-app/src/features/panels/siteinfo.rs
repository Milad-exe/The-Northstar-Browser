//! The lock-icon site-info panel: connection, permissions, protections and
//! clearing site data (ipc/site-info.js).

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::{com, perms, util};
use crate::{
    app::App,
    assets,
    ipc::{Call, Reply},
    overlays::{panel_bounds, Anchor, PANEL_RADIUS, W_MD},
};

#[derive(Default)]
pub struct Site {
    pub info: Value,
    pub anchor: Anchor,
    pub tab: u32,
    /// The page is reloading with fresh info; show it once it has loaded.
    pub pending_show: bool,
    pub closed_at: Option<Instant>,
}

/// What the panel shows for `url` (computeInfo).
pub fn compute_info(url: &str) -> Value {
    let web = util::is_web(url) && !assets::is_internal(url);
    let origin = if web { ns_store::site_permissions::origin_of(url) } else { None };
    let host = util::host_of(url).unwrap_or_default();
    json!({
        "origin": origin,
        "host": host,
        "secure": url.to_ascii_lowercase().starts_with("https://"),
        "internal": !web || origin.is_none(),
        "permissions": [],
    })
}

fn rows_json(rows: Vec<ns_store::site_permissions::PermissionRow>) -> Value {
    Value::Array(rows.into_iter().map(|r| json!({"name": r.name, "label": r.label, "state": r.state})).collect())
}

fn close(app: &mut App, w: u32) {
    let was = app.hide_overlay(w, "siteinfo");
    if let Some(s) = app.ext.panels.site.get_mut(&w) {
        s.pending_show = false;
        if was {
            s.closed_at = Some(Instant::now());
        }
    }
}

/// A press in the chrome or the page closes popups; remember when, so the
/// lock click that caused it toggles instead of reopening.
pub fn note_click_away(app: &mut App, w: u32) {
    if app.overlay_visible(w, "siteinfo") {
        if let Some(s) = app.ext.panels.site.get_mut(&w) {
            s.closed_at = Some(Instant::now());
        }
    }
}

fn place(app: &mut App, w: u32, height: f64) {
    let Some(s) = app.ext.panels.site.get(&w) else { return };
    let a = s.anchor;
    let Some((cw, ch)) = app.windows.get(&w).map(|x| x.content_size()) else { return };
    let b = panel_bounds(cw, ch, Some(a), W_MD, height, true);
    app.show_overlay(w, "siteinfo", b, PANEL_RADIUS);
}

fn open(app: &mut App, w: u32, anchor: &Value) -> bool {
    if app.overlay_visible(w, "siteinfo") {
        close(app, w);
        return false;
    }
    if app.ext.panels.site.get(&w).and_then(|s| s.closed_at).map(|t| t.elapsed() < Duration::from_millis(350)).unwrap_or(false) {
        return false;
    }
    let Some(win) = app.windows.get(&w) else { return false };
    let Some(active) = win.active else { return false };
    let Some(tab) = win.tabs.get(&active) else { return false };
    let url = tab.view.as_ref().and_then(|v| v.url().ok()).unwrap_or_else(|| tab.url.clone());
    let private = win.private || tab.private;
    let mut info = compute_info(&url);
    if info["internal"].as_bool().unwrap_or(true) {
        return false;
    }
    let origin = info["origin"].as_str().unwrap_or("").to_string();
    let host = info["host"].as_str().unwrap_or("").to_string();
    let site = ns_store::site_permissions::site_of(&host).unwrap_or(host);
    info["private"] = json!(private);
    info["permissions"] = if private {
        perms::list_private(app, &origin)
    } else {
        rows_json(app.state.store.site_permissions.list(&origin))
    };
    info["site"] = json!(site);
    info["protectionOff"] = json!(app.state.store.site_permissions.is_protection_off(&site));
    info["cookieCount"] = json!(0);
    let n = |k: &str| anchor.get(k).and_then(Value::as_f64);
    let (x, y) = (n("x").unwrap_or(12.0).round(), n("y").unwrap_or(50.0).round());
    app.dismiss_popups(w, None);
    app.ext.panels.site.insert(w, Site { info, anchor: Anchor { left: x, right: x, top: y, bottom: y }, tab: active, pending_show: false, closed_at: None });
    let proxy = app.proxy.clone();
    match app.windows.get(&w).and_then(|x| x.tabs.get(&active)).and_then(|t| t.view.as_ref()) {
        Some(v) => com::cookie_count(v, site, proxy, w),
        None => crate::app::post(&proxy, crate::event::UserEvent::Feature("panels", "site-cookies".into(), json!({"w": w, "count": 0}))),
    }
    true
}

/// Cookies counted: reload the panel page (it renders once, on load) and show
/// it when the load finishes.
pub fn on_cookies(app: &mut App, d: &Value) {
    let w = d["w"].as_u64().unwrap_or(0) as u32;
    let Some(s) = app.ext.panels.site.get_mut(&w) else { return };
    s.info["cookieCount"] = json!(d["count"].as_u64().unwrap_or(0));
    s.pending_show = true;
    let existed = app.windows.get(&w).map(|x| x.overlays.contains_key("siteinfo")).unwrap_or(false);
    if !app.ensure_overlay(w, "siteinfo") {
        return;
    }
    if existed {
        if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get("siteinfo")) {
            if let Err(e) = o.view.load_url(&assets::url("renderer/SiteInfo/index.html")) {
                log::warn!("siteinfo: reload: {e}");
            }
        }
    }
}

/// The panel page finished loading.
pub fn on_loaded(app: &mut App, w: u32) {
    let pending = app.ext.panels.site.get(&w).map(|s| s.pending_show).unwrap_or(false);
    if !pending {
        return;
    }
    if let Some(s) = app.ext.panels.site.get_mut(&w) {
        s.pending_show = false;
    }
    place(app, w, 300.0);
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get("siteinfo")) {
        let _ = o.view.focus();
    }
}

fn reload_origin_tabs(app: &mut App, origin: &str, private: bool) {
    for win in app.windows.values() {
        for t in win.tabs.values() {
            if (t.private || win.private) != private {
                continue;
            }
            let Some(v) = &t.view else { continue };
            let url = v.url().unwrap_or_default();
            if ns_store::site_permissions::origin_of(&url).as_deref() == Some(origin) {
                let _ = v.reload();
            }
        }
    }
}

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    Some(match call.channel.as_str() {
        "open-site-info" => Ok(json!(open(app, w, call.arg(0)))),
        "site-info-current" => Ok(app
            .ext
            .panels
            .site
            .get(&w)
            .map(|s| s.info.clone())
            .filter(|i| !i.is_null())
            .unwrap_or_else(|| json!({"internal": true, "permissions": []}))),
        "site-info-resize" => {
            let h = call.arg(0).as_f64().unwrap_or(300.0).round().clamp(80.0, 560.0);
            if app.overlay_visible(w, "siteinfo") {
                place(app, w, h);
            }
            Ok(Value::Null)
        }
        "close-site-info" => {
            close(app, w);
            if let Some(win) = app.windows.get(&w) {
                let _ = win.chrome.focus();
            }
            Ok(Value::Null)
        }
        "site-permission-set" => {
            let (name, value) = (call.str(0).to_string(), call.str(1).to_string());
            let Some(s) = app.ext.panels.site.get(&w) else { return Some(Ok(json!(true))) };
            let origin = s.info["origin"].as_str().unwrap_or("").to_string();
            let private = s.info["private"].as_bool().unwrap_or(false);
            if origin.is_empty() {
                return Some(Ok(json!(true)));
            }
            let prev = perms::effective_state(app, &origin, &name, private);
            let was_usable = prev == "allow" || perms::has_temp_allow(app, &origin, &name);
            perms::set_decision(app, &origin, &name, &value, private);
            if value != "allow" && was_usable && perms::live_use(&name) {
                reload_origin_tabs(app, &origin, private);
            }
            Ok(json!(true))
        }
        "site-protection-set" => {
            let off = call.arg(0).as_bool().unwrap_or(false);
            let Some(s) = app.ext.panels.site.get(&w) else { return Some(Ok(json!(false))) };
            let site = s.info["site"].as_str().unwrap_or("").to_string();
            let tab = s.tab;
            if site.is_empty() {
                return Some(Ok(json!(false)));
            }
            app.state.store.site_permissions.set_protection(&site, off);
            app.state.shield.set_protection_off(&site, off);
            close(app, w);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&tab)).and_then(|t| t.view.as_ref()) {
                let _ = v.reload();
            }
            Ok(json!(true))
        }
        "site-clear-data" => {
            let Some(s) = app.ext.panels.site.get(&w) else { return Some(Ok(json!(false))) };
            let origin = s.info["origin"].as_str().unwrap_or("").to_string();
            let tab = s.tab;
            let view = app.windows.get(&w).and_then(|x| x.tabs.get(&tab)).and_then(|t| t.view.as_ref());
            Ok(json!(match view {
                Some(v) if !origin.is_empty() => com::clear_site_data(v, &origin),
                _ => false,
            }))
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn info_for_urls() {
        let i = compute_info("https://www.example.co.uk/a?b");
        assert_eq!(i["origin"], "https://www.example.co.uk");
        assert_eq!(i["host"], "www.example.co.uk");
        assert_eq!(i["secure"], true);
        assert_eq!(i["internal"], false);
        assert_eq!(compute_info("http://e.com/")["secure"], false);
        assert_eq!(compute_info("about:blank")["internal"], true);
        assert_eq!(compute_info("http://northstar.localhost/renderer/NewTab/index.html")["internal"], true);
    }
}
