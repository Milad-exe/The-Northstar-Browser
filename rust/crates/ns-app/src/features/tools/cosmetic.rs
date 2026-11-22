//! Cosmetic ad hiding (preload/ad-block-cosmetic.js + ipc/site-info.js
//! `cosmetic-filter-state`). Every web tab runs the preload, which hides the
//! built-in ad selectors at once and asks whether hiding stays on for its
//! host: off when ad blocking is off or the site's shield is down.
//!
//! On top of the preload's generic list, the shield's filter lists name
//! selectors for particular sites (the engine's cosmetic resources); when
//! there are any, they are added to the same stylesheet, so the preload's
//! live switch (`adblock-set-enabled`) removes them with it.

use serde_json::json;

use crate::{
    app::App,
    ipc::{Call, Reply, ViewKey},
};

/// The id of the preload's stylesheet.
const STYLE_ID: &str = "__northstar-adblock";

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    match call.channel.as_str() {
        "cosmetic-filter-state" => Some(Ok(json!(state(app, &call.from, call.str(0))))),
        // Electron sends the live switch to every page; the looks area tells
        // the app's own surfaces, this tells the web tabs.
        "settings-set" if call.str(0) == "adBlockEnabled" => {
            let on = ns_store::settings::truthy(call.arg(1));
            let script = crate::ipc::emit_script("adblock-set-enabled", &[json!(on)]);
            for win in app.windows.values() {
                for t in win.tabs.values().filter(|t| !t.ui) {
                    if let Some(v) = &t.view {
                        let _ = v.evaluate_script(&script);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

/// Whether hiding stays on for `host`, pushing the site's own selectors into
/// the sending page when the lists have some.
fn state(app: &mut App, from: &ViewKey, host: &str) -> bool {
    let shield = app.state.shield.clone();
    let page = page_url(app, from, host);
    if !shield.config().adblock_enabled {
        return false;
    }
    if page.is_empty() {
        // No host (about:blank and the like): nothing is shielded there.
        return true;
    }
    if !shield.cosmetic_enabled(&page) {
        return false;
    }
    let css = shield.cosmetic_css(&page);
    if css.trim_end().len() > ns_shield::cosmetic::builtin_css().len() {
        if let Some(v) = view_of(app, from) {
            if let Err(e) = v.evaluate_script(&site_script(host, &css)) {
                log::debug!("cosmetic: {e}");
            }
        }
    }
    true
}

/// The tab's page when it is on `host`, else the host as an https page.
fn page_url(app: &App, from: &ViewKey, host: &str) -> String {
    if host.is_empty() {
        return String::new();
    }
    let tab = match from {
        ViewKey::Tab(w, i) => app.windows.get(w).and_then(|x| x.tabs.get(i)).map(|t| t.url.clone()),
        _ => None,
    };
    match tab {
        Some(u) if url::Url::parse(&u).ok().and_then(|p| p.host_str().map(|h| h == host)).unwrap_or(false) => u,
        _ => format!("https://{host}/"),
    }
}

fn view_of<'a>(app: &'a App, from: &ViewKey) -> Option<&'a crate::view::WebView> {
    match from {
        ViewKey::Tab(w, i) => app.windows.get(w)?.tabs.get(i)?.view.as_ref(),
        _ => None,
    }
}

/// Put `css` (the generic list and the site's selectors) in the preload's
/// stylesheet, if the page is still on `host`.
pub fn site_script(host: &str, css: &str) -> String {
    let q = |s: &str| serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into());
    format!(
        r#";(() => {{
  if (location.hostname !== {host}) return;
  const put = () => {{
    let s = document.getElementById({id});
    if (!s) {{
      s = document.createElement('style');
      s.id = {id};
      (document.head || document.documentElement).appendChild(s);
    }}
    s.textContent = {css};
  }};
  if (document.documentElement) put();
  else document.addEventListener('DOMContentLoaded', put, {{ once: true }});
}})();"#,
        host = q(host),
        id = q(STYLE_ID),
        css = q(css),
    )
}
