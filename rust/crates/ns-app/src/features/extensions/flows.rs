//! What Chromium does for extensions in browser windows of its own, which
//! CEF has none of — done here over the DevTools protocol, through one of
//! our own views' sessions (`Target.*` works from a page's session).
//!
//! **`chrome.identity.launchWebAuthFlow`.** The engine's own flow loads the
//! sign-in page in a hidden page of its own and, when the page needs the
//! user, waits for a browser window to show it in. That page is a DevTools
//! target no view of ours has: while an extension that may sign in is
//! installed, the targets are looked at each second, and a page target that
//! is nobody's (no opener, not any view's or page popup's address, seen
//! twice) is taken for a waiting flow. Its address opens in a tab (as
//! Chrome does, after the active one, on the profile whose pages share its
//! browser context); when that tab heads for `https://<id>.chromiumapp.org/…`
//! the navigation is cancelled and the hidden page is sent there instead —
//! the engine's flow then hands that address to the extension, as for a
//! flow that finished by itself. Closing the tab closes the hidden page,
//! which fails the flow with Chromium's "The user did not approve access.";
//! a flow that ends by itself closes the tab.
//!
//! **`chrome.action.onClicked`** for an action with no popup. Chromium
//! fires it only from its own toolbar, and no API sends it. So the click
//! attaches to the extension's service worker (started first when it is
//! asleep: `ServiceWorker.startWorker`), finds the functions registered
//! with `chrome.action.onClicked` (`Runtime.queryObjects` over every
//! function, kept where `hasListener` says so) and calls them with the
//! active tab (`chrome.tabs.get`, else a tab-like object built here). There
//! is no user gesture behind that call, and `activeTab` is not granted, so
//! listeners that need either (`chrome.sidePanel.open`, scripting the page
//! without host permission) fail as they would from a timer.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use crate::{
    app::{post, App, TabOpts},
    event::UserEvent,
    ipc::ViewKey,
    view::{cdp_on, cdp_session},
};
use ns_engine::ViewId;

#[derive(Default)]
pub struct Flows {
    /// Targets once seen at one of our views' addresses.
    ours: HashSet<String>,
    /// Unclaimed page targets: polls seen in a row.
    seen: HashMap<String, u32>,
    /// Browser context → the profile of a tab seen in it.
    profiles: HashMap<String, Option<String>>,
    /// Sign-in flows shown, by target.
    auth: HashMap<String, Auth>,
    /// Targets of the last poll (flows still waiting).
    live: HashSet<String>,
    asking: bool,
}

struct Auth {
    w: u32,
    tab: u32,
    /// The view whose session reaches the hidden page.
    via: ViewId,
    done: bool,
}

const AREA: &str = "extensions";

/// `https://<32 letters a–p>.chromiumapp.org/…`: where a flow ends.
pub fn is_redirect(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else { return false };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    host.strip_suffix(".chromiumapp.org").is_some_and(|id| id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b)))
}

/// A page target that may be a waiting sign-in flow: a web page with no
/// opener, not a prerender.
fn may_be_flow(t: &Value) -> bool {
    let url = t["url"].as_str().unwrap_or("");
    t["type"] == "page"
        && t["subtype"].as_str().unwrap_or("").is_empty()
        && t["openerId"].as_str().unwrap_or("").is_empty()
        && (url.starts_with("https://") || url.starts_with("http://"))
}

/// Any installed, enabled extension asks for `identity`.
fn wants_identity(app: &mut App) -> bool {
    super::reg(app).iter().filter(|e| e.enabled).any(|e| {
        let m: Value = std::fs::read_to_string(std::path::Path::new(&e.path).join("manifest.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        m["permissions"].as_array().is_some_and(|p| p.iter().any(|x| x == "identity"))
    })
}

/// A view to speak DevTools through: the first normal window's chrome.
fn via(app: &App) -> Option<ViewId> {
    app.windows.values().find(|w| !w.private).map(|w| w.chrome.id())
}

/// Each second: look for sign-in flows waiting for a window, and follow
/// the ones shown.
pub fn on_tick(app: &mut App) {
    // A flow's tab closed by the user: the flow fails.
    let closed: Vec<String> = app
        .ext
        .extensions
        .flows
        .auth
        .iter()
        .filter(|(_, a)| !a.done && !app.windows.get(&a.w).is_some_and(|w| w.tabs.contains_key(&a.tab)))
        .map(|(t, _)| t.clone())
        .collect();
    for t in closed {
        if let Some(a) = app.ext.extensions.flows.auth.remove(&t) {
            log::info!("extensions: sign-in tab closed; the flow is refused");
            cdp_on(a.via, "Target.closeTarget", json!({"targetId": t}), |r| {
                if r.is_none() {
                    log::warn!("extensions: could not close a sign-in flow's page");
                }
            });
        }
    }
    if app.ext.extensions.flows.asking || (app.ext.extensions.flows.auth.is_empty() && !wants_identity(app)) {
        return;
    }
    let Some(v) = via(app) else { return };
    app.ext.extensions.flows.asking = true;
    let proxy = app.proxy.clone();
    cdp_on(v, "Target.getTargets", json!({}), move |r| {
        post(&proxy, UserEvent::Feature(AREA, "targets".into(), json!({"via": v.0, "list": r.map(|r| r["targetInfos"].clone())})));
    });
}

/// The DevTools targets now (`Target.getTargets`).
pub fn targets(app: &mut App, d: &Value) {
    app.ext.extensions.flows.asking = false;
    let Some(list) = d["list"].as_array() else { return };
    let via = ViewId(d["via"].as_u64().unwrap_or(0) as _);
    // What our own views and page popups show now.
    let mut shown: HashMap<String, Option<ViewKey>> = HashMap::new();
    for (id, key) in crate::view::all_views() {
        if let Some(u) = ns_engine::view_url(id) {
            shown.insert(u, Some(key));
        }
    }
    for u in ns_engine::page_popup_urls() {
        shown.entry(u).or_insert(None);
    }
    let mut now = HashSet::new();
    let mut found = Vec::new();
    for t in list {
        let (id, url) = (t["targetId"].as_str().unwrap_or("").to_string(), t["url"].as_str().unwrap_or(""));
        now.insert(id.clone());
        let flows = &mut app.ext.extensions.flows;
        if let Some(key) = shown.get(url) {
            flows.ours.insert(id.clone());
            flows.seen.remove(&id);
            if let Some(ViewKey::Tab(w, i)) = key {
                let profile = app.windows.get(w).and_then(|x| x.tabs.get(i)).map(|tab| super::live::profile_of(app, tab));
                if let (Some(p), Some(ctx)) = (profile, t["browserContextId"].as_str()) {
                    app.ext.extensions.flows.profiles.insert(ctx.to_string(), p);
                }
            }
            continue;
        }
        if flows.ours.contains(&id) || flows.auth.contains_key(&id) || !may_be_flow(t) {
            continue;
        }
        let n = flows.seen.entry(id.clone()).or_insert(0);
        *n += 1;
        if *n == 2 {
            found.push((id, url.to_string(), t["browserContextId"].as_str().unwrap_or("").to_string()));
        }
    }
    let flows = &mut app.ext.extensions.flows;
    flows.seen.retain(|id, _| now.contains(id));
    flows.ours.retain(|id| now.contains(id));
    flows.live = now;
    // A flow that ended by itself (or was answered): its tab goes.
    let ended: Vec<String> = flows.auth.keys().filter(|t| !flows.live.contains(*t)).cloned().collect();
    for t in ended {
        if let Some(a) = app.ext.extensions.flows.auth.remove(&t) {
            if let Some(win) = app.windows.get_mut(&a.w) {
                win.remove_tab(a.tab);
            }
        }
    }
    for (target, url, ctx) in found {
        show(app, via, target, &url, &ctx);
    }
}

/// Show a waiting flow's page in a tab of the active window.
fn show(app: &mut App, via: ViewId, target: String, url: &str, ctx: &str) {
    let Some(w) = crate::features::links::target_window(app) else { return };
    let profile = app.ext.extensions.flows.profiles.get(ctx).cloned().flatten();
    let after = app.windows.get(&w).and_then(|x| x.active);
    log::info!("extensions: a sign-in flow waits for the user; showing {url}");
    let Some(tab) = app.create_tab(w, url, TabOpts { active: true, after, profile, ..Default::default() }) else { return };
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&tab)).and_then(|t| t.view.as_ref()) else { return };
    let proxy = app.proxy.clone();
    let t = target.clone();
    v.on_navigate(move |nav| {
        if !is_redirect(&nav.url) {
            return false;
        }
        post(&proxy, UserEvent::Feature(AREA, "auth-redirect".into(), json!({"target": t, "url": nav.url})));
        true
    });
    app.ext.extensions.flows.auth.insert(target, Auth { w, tab, via, done: false });
}

/// The flow's tab reached the extension's address: the hidden page goes
/// there too (the engine's flow resolves with it), and the tab closes.
pub fn redirected(app: &mut App, d: &Value) {
    let (target, url) = (d["target"].as_str().unwrap_or("").to_string(), d["url"].as_str().unwrap_or("").to_string());
    let Some(a) = app.ext.extensions.flows.auth.get_mut(&target) else { return };
    if a.done {
        return;
    }
    a.done = true;
    let (via, w, tab) = (a.via, a.w, a.tab);
    if let Some(win) = app.windows.get_mut(&w) {
        win.remove_tab(tab);
    }
    cdp_on(via, "Target.attachToTarget", json!({"targetId": target, "flatten": true}), move |r| {
        let Some(s) = r.as_ref().and_then(|r| r["sessionId"].as_str()).map(str::to_string) else {
            log::warn!("extensions: the sign-in flow's page is gone; the extension gets no answer");
            return;
        };
        cdp_session(via, &s, "Page.navigate", json!({"url": url}), |r| {
            if r.is_none() {
                log::warn!("extensions: could not hand the sign-in result to the flow");
            }
        });
    });
}

/// Before the last window goes (quitting): close the pages of flows still
/// waiting — a flow's page left open holds the engine's shutdown. Sent
/// while a window's view can still carry it; unclaimed pages go too.
pub fn on_quit(app: &mut App) {
    let Some(v) = via(app) else { return };
    let flows = &mut app.ext.extensions.flows;
    let waiting: Vec<String> = flows.auth.drain().map(|(t, _)| t).chain(flows.seen.drain().map(|(t, _)| t)).collect();
    for t in waiting {
        cdp_on(v, "Target.closeTarget", json!({"targetId": t}), |_| {});
    }
}

/// Window `w` is closing: flows shown through its view move to another
/// normal window's, or end with the last one.
pub fn window_closing(app: &mut App, w: u32) {
    let Some(old) = app.windows.get(&w).map(|x| x.chrome.id()) else { return };
    let other = app.windows.iter().find(|(k, x)| **k != w && !x.private).map(|(_, x)| x.chrome.id());
    match other {
        Some(v) => app.ext.extensions.flows.auth.values_mut().filter(|a| a.via == old).for_each(|a| a.via = v),
        // No other window to speak through: the flows end with this one.
        None => on_quit(app),
    }
}

/// Fire `chrome.action.onClicked` in extension `id` for window `w`'s
/// active tab. Answers asynchronously; failures are logged.
pub fn click(app: &mut App, w: u32, id: &str) {
    let Some(win) = app.windows.get(&w) else { return };
    let tab = win.active.and_then(|a| win.tabs.get(&a));
    // The active tab's own session: its browser context is the profile the
    // extension runs in for it.
    let Some(v) = tab.and_then(|t| t.view.as_ref()).map(|v| v.id()).or_else(|| via(app)) else { return };
    let (tab_id, window_id) = super::live::tab_id(app, w, id).unwrap_or((-1, -1));
    let data = tab.map(|t| {
        json!({
            "id": tab_id, "windowId": window_id, "index": win.order.iter().position(|i| Some(*i) == win.active).unwrap_or(0),
            "url": t.url, "title": t.title, "active": true, "highlighted": true, "selected": true, "pinned": false,
            "incognito": false, "status": if t.loading { "loading" } else { "complete" }, "audible": false,
            "discarded": false, "autoDiscardable": true, "groupId": -1,
        })
    });
    let data = data.unwrap_or(json!({"id": -1}));
    let id = id.to_string();
    cdp_on(v, "Target.getTargetInfo", json!({}), move |r| {
        let ctx = r.as_ref().and_then(|r| r["targetInfo"]["browserContextId"].as_str()).map(str::to_string);
        find_worker(v, id, ctx, data, 0);
    });
}

/// Find extension `id`'s service worker (in context `ctx`), waking it on
/// the first miss, then dispatch.
fn find_worker(v: ViewId, id: String, ctx: Option<String>, tab: Value, tries: u32) {
    cdp_on(v, "Target.getTargets", json!({}), move |r| {
        let prefix = format!("chrome-extension://{id}/");
        let list = r.and_then(|r| r["targetInfos"].as_array().cloned()).unwrap_or_default();
        let worker = list.iter().find(|t| {
            t["type"] == "service_worker"
                && t["url"].as_str().is_some_and(|u| u.starts_with(&prefix))
                && ctx.as_deref().is_none_or(|c| t["browserContextId"].as_str() == Some(c))
        });
        if let Some(t) = worker {
            dispatch(v, t["targetId"].as_str().unwrap_or("").to_string(), tab);
            return;
        }
        if tries >= 20 {
            log::warn!("extensions: {id}'s service worker did not start; its click is lost");
            return;
        }
        if tries == 0 {
            cdp_on(v, "ServiceWorker.enable", json!({}), move |_| {
                cdp_on(v, "ServiceWorker.startWorker", json!({"scopeURL": prefix}), |r| {
                    if r.is_none() {
                        log::warn!("extensions: could not start an extension's service worker");
                    }
                });
            });
        }
        ns_engine::post_delayed(150, move || find_worker(v, id, ctx, tab, tries + 1));
    });
}

/// In the worker: call every `chrome.action.onClicked` listener with the
/// tab (Chromium's own Tab for it when the extension can see it).
const DISPATCH: &str = r#"function (tab) {
  const ev = chrome.action && chrome.action.onClicked;
  if (!ev) return 0;
  const listeners = this.filter((f) => { try { return ev.hasListener(f); } catch (e) { return false; } });
  const run = (t) => { for (const f of listeners) { try { f(t); } catch (e) { console.error(e); } } return listeners.length; };
  return chrome.tabs && tab.id >= 0 ? chrome.tabs.get(tab.id).then(run, () => run(tab)) : run(tab);
}"#;

fn dispatch(v: ViewId, target: String, tab: Value) {
    cdp_on(v, "Target.attachToTarget", json!({"targetId": target, "flatten": true}), move |r| {
        let Some(s) = r.as_ref().and_then(|r| r["sessionId"].as_str()).map(str::to_string) else {
            log::warn!("extensions: could not reach an extension's service worker");
            return;
        };
        let detach = {
            let s = s.clone();
            move || cdp_on(v, "Target.detachFromTarget", json!({"sessionId": s}), |_| {})
        };
        let s2 = s.clone();
        cdp_session(v, &s, "Runtime.evaluate", json!({"expression": "Function.prototype", "objectGroup": "ns-click"}), move |r| {
            let Some(proto) = r.as_ref().and_then(|r| r["result"]["objectId"].as_str()).map(str::to_string) else {
                log::warn!("extensions: the worker did not answer");
                detach();
                return;
            };
            let s3 = s2.clone();
            cdp_session(v, &s2, "Runtime.queryObjects", json!({"prototypeObjectId": proto, "objectGroup": "ns-click"}), move |r| {
                let Some(all) = r.as_ref().and_then(|r| r["objects"]["objectId"].as_str()).map(str::to_string) else {
                    log::warn!("extensions: could not list the worker's functions");
                    detach();
                    return;
                };
                let s4 = s3.clone();
                let args = json!({"objectId": all, "functionDeclaration": DISPATCH, "arguments": [{"value": tab}], "returnByValue": true, "awaitPromise": true});
                cdp_session(v, &s3, "Runtime.callFunctionOn", args, move |r| {
                    match r.as_ref().map(|r| &r["result"]["value"]) {
                        Some(Value::Number(n)) => log::info!("extensions: action click sent to {n} listener(s)"),
                        other => log::warn!("extensions: action click not delivered: {other:?}"),
                    }
                    cdp_session(v, &s4, "Runtime.releaseObjectGroup", json!({"objectGroup": "ns-click"}), move |_| detach());
                });
            });
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redirect_addresses() {
        assert!(is_redirect("https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/cb?code=1"));
        assert!(is_redirect("https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org"));
        assert!(!is_redirect("http://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/"));
        assert!(!is_redirect("https://evil.example/abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/"));
        assert!(!is_redirect("https://xyz.chromiumapp.org/"));
        assert!(!is_redirect("https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org.evil.example/"));
    }

    #[test]
    fn flow_candidates() {
        assert!(may_be_flow(&json!({"type": "page", "url": "https://id.example/login"})));
        assert!(!may_be_flow(&json!({"type": "page", "url": "https://id.example/login", "openerId": "X"})));
        assert!(!may_be_flow(&json!({"type": "page", "url": "https://id.example/", "subtype": "prerender"})));
        assert!(!may_be_flow(&json!({"type": "service_worker", "url": "https://id.example/sw.js"})));
        assert!(!may_be_flow(&json!({"type": "page", "url": "northstar://app/renderer/Browser/index.html"})));
    }
}
