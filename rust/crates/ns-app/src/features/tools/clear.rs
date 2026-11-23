//! Clearing browsing data in the engine (ipc/settings.js
//! `clear-browsing-data`; the history half is the looks area's).
//!
//! The engine's cache and storage clears take no time range: the cache
//! always goes whole (Electron's did too). Cookies and site data ("all
//! time") go whole — every cookie, and the storage (local storage, IndexedDB,
//! service workers, cache storage, …) of every site in history — with the
//! saved HTTP logins, as Electron did. For a shorter range, as in Chrome, the
//! cookies made in it go (each jar's cookies carry their creation time), and
//! the storage of the sites visited in it: the nearest the engine comes to
//! "site data from the last hour", and it signs you out of nothing older.

use std::collections::{BTreeSet, HashSet};

use serde_json::{json, Value};

use crate::{
    app::{App, Target},
    handlers,
    ipc::{Call, Kind, ViewKey},
    view::WebView,
};

/// The web origins in the spaces' history at or after `since` (0 = all).
pub fn visited_origins(app: &mut App, spaces: &[String], since: i64) -> Vec<String> {
    let mut out = BTreeSet::new();
    for id in spaces {
        for e in app.state.store.history_for(id).load_history() {
            if since > 0 && ns_store::util::parse_iso_ms(&e.timestamp).map(|t| t < since).unwrap_or(true) {
                continue;
            }
            if let Some(o) = web_origin(&e.url) {
                out.insert(o);
            }
        }
    }
    out.into_iter().collect()
}

fn web_origin(url: &str) -> Option<String> {
    let u = url::Url::parse(url).ok()?;
    matches!(u.scheme(), "http" | "https").then(|| u.origin().ascii_serialization())
}

/// Forget finished downloads (Electron's `downloadManager.clearFinished`).
pub fn downloads(app: &mut App) {
    let w = app.windows.keys().next().copied().unwrap_or(0);
    let call = Call { from: ViewKey::Chrome(w), kind: Kind::Invoke, channel: "downloads-action".into(), args: vec![json!("clear-finished")], trusted: true };
    if let Err(e) = handlers::route(app, &Target, &call) {
        log::warn!("clear: downloads: {e}");
    }
}

/// One view per profile: the chrome (the default profile) and the first live
/// tab of each space, private ones apart.
fn profile_views(app: &App) -> Vec<&WebView> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for win in app.windows.values() {
        if seen.insert(String::new()) {
            out.push(&win.chrome);
        }
        for t in win.tabs.values() {
            if let Some(v) = &t.view {
                if seen.insert(format!("{}:{}", t.workspace, t.private)) {
                    out.push(v);
                }
            }
        }
    }
    out
}

/// What a ranged clear takes from a visited site: its storage, not its
/// cookies (those go by when they were made).
const SITE_STORAGE: &str = "file_systems,indexeddb,local_storage,websql,service_workers,cache_storage,shader_cache,storage_buckets";

/// Clear the cache and/or cookies and site data made at or after `since`
/// (Unix ms; 0 = all time). All time: every cookie and `sites`' storage;
/// otherwise the cookies made since then and `sites`' storage.
pub fn engine_data(app: &App, cache: bool, cookies: bool, since: i64, sites: &[String]) {
    let all = since == 0;
    if !cache && !cookies {
        return;
    }
    let done = |r: Option<Value>| {
        if r.is_none() {
            log::warn!("clear: clearing browsing data failed");
        }
    };
    for v in profile_views(app) {
        if cache {
            v.cdp("Network.clearBrowserCache", json!({}), done);
        }
        if !cookies {
            continue;
        }
        if all {
            v.cdp("Network.clearBrowserCookies", json!({}), done);
        } else if !ns_engine::delete_cookies_since(v.id(), since) {
            log::warn!("clear: could not read a cookie jar");
        }
        let storage = if all { "all" } else { SITE_STORAGE };
        for origin in sites {
            v.cdp("Storage.clearDataForOrigin", json!({"origin": origin, "storageTypes": storage}), done);
        }
    }
    if cookies && all {
        ns_engine::clear_auth_credentials();
    }
    log::info!("clear: cache={cache} cookies={cookies} since={since} sites={}", sites.len());
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn origins_are_web_only() {
        assert_eq!(web_origin("https://a.example/x?y").as_deref(), Some("https://a.example"));
        assert_eq!(web_origin("northstar://app/renderer/NewTab/index.html"), None);
        assert_eq!(web_origin("file:///c:/x.html"), None);
    }
}
