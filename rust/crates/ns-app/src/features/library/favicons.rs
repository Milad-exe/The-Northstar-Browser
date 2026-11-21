//! Favicons: the host → data-URL cache (ns-store FaviconStore) and the
//! favicon-cached / favicon-fetch / favicon-remote channels.
//!
//! A page's own icon arrives from WebView2 (`UserEvent::Favicon`) and is
//! remembered for its host. The two fetching channels never block the UI
//! thread: they answer with what is cached now and fetch on a background
//! thread, so the next ask finds it. Nothing is fetched for a private window.

use std::time::Duration;

use serde_json::{json, Value};

use super::{is_private, is_recordable, web_host};
use crate::{
    app::{post, App},
    event::UserEvent,
    ipc::{Call, Reply},
};

const FETCH_TIMEOUT: Duration = Duration::from_secs(6);
const URL_CACHE_MAX: usize = 1000;

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    Some(match call.channel.as_str() {
        "favicon-cached" => Ok(json!(app.state.store.favicons.get_for_host(call.str(0)))),
        "favicon-fetch" => fetch(app, call),
        "favicon-remote" => remote(app, call),
        _ => return None,
    })
}

/// A tab's page reported its icon (a data: URL): remember it for the host.
pub fn page_icon(app: &mut App, w: u32, i: u32, data: &str) {
    let Some(win) = app.windows.get(&w) else { return };
    let Some(t) = win.tabs.get(&i) else { return };
    if win.private || t.private || !data.starts_with("data:image/") || !is_recordable(&t.url) {
        return;
    }
    let key = ns_store::favicons::key_for(&web_host(&t.url));
    app.state.store.favicons.insert(&key, data);
}

/// Park a call until the fetch for `key` lands (answered in `fetched`).
fn wait_for(app: &mut App, key: &str) -> Reply {
    let id = app.next_seq();
    app.ext.library.icon_waiters.entry(key.to_string()).or_default().push(id);
    crate::ipc::deferred(id)
}

fn wake(app: &mut App, key: &str, data: &str) {
    for id in app.ext.library.icon_waiters.remove(key).unwrap_or_default() {
        app.answer(id, json!(data));
    }
}

/// favicon-fetch(url): the tab strip's fallback loader for an icon URL. The
/// answer waits for the download, as Electron's awaited fetch did.
fn fetch(app: &mut App, call: &Call) -> Reply {
    let url = call.str(0).to_string();
    if !is_http(&url) {
        return Ok(json!(""));
    }
    if let Some(v) = app.ext.library.icon_urls.get(&url) {
        return Ok(json!(v));
    }
    // A site we have an icon for already.
    let cached = app.state.store.favicons.get_for_host(&web_host(&url));
    if !cached.is_empty() {
        return Ok(json!(cached));
    }
    if is_private(app, &call.from) {
        return Ok(json!(""));
    }
    if app.ext.library.icon_fetching.insert(url.clone()) {
        let proxy = app.proxy.clone();
        let candidates = candidates(&url);
        let u = url.clone();
        spawn(move || {
            let data = candidates.iter().map(|c| fetch_data_url(c)).find(|d| !d.is_empty()).unwrap_or_default();
            post(&proxy, UserEvent::Feature("library", "favicon".into(), json!({"kind": "url", "url": u, "data": data})));
        });
    }
    wait_for(app, &url)
}

/// favicon-remote(host): an omnibox suggestion's icon from the search
/// engine's favicon service — never from a private window or tab.
fn remote(app: &mut App, call: &Call) -> Reply {
    if is_private(app, &call.from) {
        return Ok(json!(""));
    }
    match app.state.store.favicons.remote_lookup(call.str(0)) {
        Ok(v) => Ok(json!(v)),
        Err(None) => {
            // Already being fetched for another row: wait for that one.
            let key = ns_store::favicons::key_for(call.str(0));
            if !key.is_empty() && app.ext.library.icon_waiters.contains_key(&key) {
                wait_for(app, &key)
            } else {
                Ok(json!(""))
            }
        }
        Err(Some(key)) => {
            let engine = app.state.get("searchEngine").as_str().unwrap_or("duckduckgo").to_string();
            let url = service_url(&engine, &key);
            let proxy = app.proxy.clone();
            let k = key.clone();
            spawn(move || {
                let data = fetch_data_url(&url);
                post(&proxy, UserEvent::Feature("library", "favicon".into(), json!({"kind": "remote", "key": k, "data": data})));
            });
            wait_for(app, &key)
        }
    }
}

/// A background fetch finished (UI thread).
pub fn fetched(app: &mut App, v: &Value) {
    let data = v["data"].as_str().unwrap_or("");
    match v["kind"].as_str() {
        Some("remote") => {
            let key = v["key"].as_str().unwrap_or("");
            if data.is_empty() {
                app.state.store.favicons.fetch_failed(key, true);
            } else {
                app.state.store.favicons.insert(key, data);
            }
            let key = key.to_string();
            wake(app, &key, data);
        }
        Some("url") => {
            let url = v["url"].as_str().unwrap_or("").to_string();
            let st = &mut app.ext.library;
            st.icon_fetching.remove(&url);
            if st.icon_urls.len() > URL_CACHE_MAX {
                st.icon_urls.clear();
            }
            st.icon_urls.insert(url.clone(), data.to_string());
            wake(app, &url, data);
        }
        other => log::debug!("library: favicon result of unknown kind {other:?}"),
    }
}

fn spawn(f: impl FnOnce() + Send + 'static) {
    if let Err(e) = std::thread::Builder::new().name("favicon-fetch".into()).spawn(f) {
        log::warn!("favicon: could not start a fetch thread: {e}");
    }
}

fn is_http(url: &str) -> bool {
    let l = url.to_ascii_lowercase();
    l.starts_with("http://") || l.starts_with("https://")
}

/// The icon itself, then the site's root /favicon.ico (faviconCandidates).
pub fn candidates(url: &str) -> Vec<String> {
    match url::Url::parse(url) {
        Ok(u) => {
            let root = format!("{}/favicon.ico", u.origin().ascii_serialization());
            if root == url {
                vec![root]
            } else {
                vec![url.to_string(), root]
            }
        }
        Err(_) => vec![url.to_string()],
    }
}

/// Domain-favicon service per search engine (favicon-store.js FAVICON_SERVICE).
pub fn service_url(engine: &str, domain: &str) -> String {
    let d: String = url::form_urlencoded::byte_serialize(domain.as_bytes()).collect();
    match engine {
        "google" | "bing" => format!("https://www.google.com/s2/favicons?domain={d}&sz=64"),
        _ => format!("https://icons.duckduckgo.com/ip3/{d}.ico"),
    }
}

/// GET one URL → data: URL, or "" on any failure (blocking; worker threads only).
fn fetch_data_url(url: &str) -> String {
    if !is_http(url) {
        return String::new();
    }
    let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(FETCH_TIMEOUT)).build().into();
    let mut res = match agent.get(url).call() {
        Ok(r) => r,
        Err(e) => {
            log::debug!("favicon: {url}: {e}");
            return String::new();
        }
    };
    if res.status().as_u16() != 200 {
        return String::new();
    }
    let ctype = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("image/x-icon").to_string();
    let cap = ns_store::favicons::FETCH_CAP as u64 + 1;
    match res.body_mut().with_config().limit(cap).read_to_vec() {
        Ok(body) => ns_store::favicons::to_data_url(&ctype, &body),
        Err(e) => {
            log::debug!("favicon: {url}: {e}");
            String::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidate_order() {
        assert_eq!(candidates("https://a.com/i.png"), vec!["https://a.com/i.png", "https://a.com/favicon.ico"]);
        assert_eq!(candidates("https://a.com/favicon.ico"), vec!["https://a.com/favicon.ico"]);
    }

    #[test]
    fn services() {
        assert_eq!(service_url("duckduckgo", "a.com"), "https://icons.duckduckgo.com/ip3/a.com.ico");
        assert_eq!(service_url("google", "a.com"), "https://www.google.com/s2/favicons?domain=a.com&sz=64");
        assert!(service_url("other", "a b").contains("a+b"));
    }
}
