//! Preconnect (ipc/tabs.js "Hover preconnect" / "Omnibox preconnect"): warm
//! DNS, TCP and TLS to an origin before the click, so the navigation starts on
//! a hot connection. CEF has no preconnect call, so the shell puts a
//! `<link rel=preconnect>` into a document that may know of the origin: the
//! hovering page itself for a link, and for the omnibox the active tab only
//! while it shows one of the browser's own pages (the new-tab page) — a web
//! page would see what is being typed. Origins only, capped per page and per
//! window as in Electron, and never from a private tab or window ("private
//! means silent").

use std::collections::HashMap;

use crate::{
    app::{App, Target},
    ipc::{Call, Reply, ViewKey},
};

/// Hover preconnects per page view, as Electron's per-webContents budget.
const LINK_BUDGET: u32 = 60;
/// Omnibox preconnects per window.
const OMNIBOX_BUDGET: u32 = 120;

#[derive(Default)]
pub struct State {
    links: HashMap<ns_engine::ViewId, u32>,
    omnibox: HashMap<u32, u32>,
}

/// `s` when it is exactly an http(s) origin (no path, query or credentials).
fn origin(s: &str) -> Option<String> {
    let u = url::Url::parse(s).ok()?;
    let o = u.origin().ascii_serialization();
    (matches!(u.scheme(), "http" | "https") && o == s).then_some(o)
}

/// Within budget: counts one more against `n`.
fn spend(n: &mut u32, budget: u32) -> bool {
    *n += 1;
    *n <= budget
}

/// The script that starts the connection; the hint is taken out again once
/// it has been acted on (on insertion).
fn hint(origin: &str) -> String {
    let o = serde_json::to_string(origin).unwrap_or_default();
    format!("(() => {{ const l = document.createElement('link'); l.rel = 'preconnect'; l.href = {o}; (document.head || document.documentElement).appendChild(l); setTimeout(() => l.remove(), 1000); }})();")
}

fn link(app: &mut App, call: &Call) {
    let ViewKey::Tab(w, i) = call.from else { return };
    let Some(o) = origin(call.str(0)) else { return };
    let Some(win) = app.windows.get(&w) else { return };
    let Some(tab) = win.tabs.get(&i) else { return };
    if win.private || tab.private {
        return;
    }
    let Some(view) = tab.view.as_ref() else { return };
    if !spend(app.ext.preconnect.links.entry(view.id()).or_default(), LINK_BUDGET) {
        return;
    }
    if let Err(e) = view.evaluate_script(&hint(&o)) {
        log::warn!("preconnect: {e}");
    }
}

fn omnibox(app: &mut App, call: &Call) {
    let ViewKey::Chrome(w) = call.from else { return };
    let Some(o) = origin(call.str(0)) else { return };
    let Some(win) = app.windows.get(&w) else { return };
    let Some(tab) = win.active.and_then(|a| win.tabs.get(&a)) else { return };
    if win.private || tab.private {
        return;
    }
    let Some(view) = tab.view.as_ref() else { return };
    if !view.url().is_ok_and(|u| ns_engine::is_internal(&u)) {
        return;
    }
    if !spend(app.ext.preconnect.omnibox.entry(w).or_default(), OMNIBOX_BUDGET) {
        return;
    }
    if let Err(e) = view.evaluate_script(&hint(&o)) {
        log::warn!("preconnect: {e}");
    }
}

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    match call.channel.as_str() {
        "link-preconnect" => link(app, call),
        "omnibox-preconnect" => omnibox(app, call),
        _ => return None,
    }
    Some(Ok(serde_json::Value::Null))
}

/// This area's hooks (features/mod.rs `AREAS`).
pub struct Area;

impl super::Feature for Area {
    fn route(&self, app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
        route(app, target, call)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_bare_web_origins() {
        assert_eq!(origin("https://example.com").as_deref(), Some("https://example.com"));
        assert_eq!(origin("http://127.0.0.1:8080").as_deref(), Some("http://127.0.0.1:8080"));
        for bad in ["https://example.com/", "https://example.com/a", "https://u:p@example.com", "file:///c:/", "northstar://app", "javascript:alert(1)", "https://example.com?q"] {
            assert_eq!(origin(bad), None, "{bad}");
        }
    }

    #[test]
    fn budget() {
        let mut n = 0;
        assert!((0..3).all(|_| spend(&mut n, 3)));
        assert!(!spend(&mut n, 3));
    }
}
