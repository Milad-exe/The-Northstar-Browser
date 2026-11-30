//! What Chromium does for extensions in browser windows of its own, which
//! CEF has none of — done here over the DevTools protocol, through one of
//! our own views' sessions (`Target.*` works from a page's session).
//!
//! **`chrome.identity.launchWebAuthFlow`.** The engine's own flow loads the
//! sign-in page in a hidden page of its own and, when the page needs the
//! user, waits for a browser window to show it in. That page is a DevTools
//! target no view of ours has: while an extension that may sign in is
//! installed, the targets are looked at each second, and a page target that
//! is nobody's (no opener, not any view's own target — each view's session
//! names its target, `Target.getTargetInfo` — nor a page popup's address,
//! seen twice) is taken for a waiting flow. (Matching views by address
//! took a tab still loading — one waiting on a sign-in, say — for a flow.) Its address opens in a tab (as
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
//! is no user gesture behind that call, so for its duration (the listeners
//! and what they go on to call, within a second) `chrome.sidePanel.open` and
//! `chrome.action.openPopup`, which need one, are routed to the shell:
//! the call is answered when Northstar's side panel or the action's popup
//! has opened (or with why not). `activeTab` cannot be granted: Chromium
//! grants it only from its own toolbar or shortcut, and neither CEF nor
//! DevTools has a call for it, so scripting the page without host
//! permission still fails.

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
    /// Each view's own target, as its DevTools session names it.
    own: HashMap<u64, String>,
    /// Views asked for their target, not answered yet.
    naming: HashSet<u64>,
    /// Targets once seen at a page popup's address.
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
    // Every view names its own target once (a view's target lives as long as it).
    let views = crate::view::all_views();
    let live: HashSet<u64> = views.iter().map(|(id, _)| id.0).collect();
    let flows = &mut app.ext.extensions.flows;
    flows.own.retain(|v, _| live.contains(v));
    flows.naming.retain(|v| live.contains(v));
    for (id, _) in views {
        if flows.own.contains_key(&id.0) || !flows.naming.insert(id.0) {
            continue;
        }
        let proxy = app.proxy.clone();
        cdp_on(id, "Target.getTargetInfo", json!({}), move |r| {
            let target = r.as_ref().and_then(|r| r["targetInfo"]["targetId"].as_str()).map(str::to_string);
            post(&proxy, UserEvent::Feature(AREA, "own-target".into(), json!({"view": id.0, "target": target})));
        });
    }
    app.ext.extensions.flows.asking = true;
    let proxy = app.proxy.clone();
    cdp_on(v, "Target.getTargets", json!({}), move |r| {
        post(&proxy, UserEvent::Feature(AREA, "targets".into(), json!({"via": v.0, "list": r.map(|r| r["targetInfos"].clone())})));
    });
}

/// A view named its own target (`Target.getTargetInfo` in its session).
pub fn own_target(app: &mut App, d: &Value) {
    let view = d["view"].as_u64().unwrap_or(0);
    let flows = &mut app.ext.extensions.flows;
    flows.naming.remove(&view);
    match d["target"].as_str() {
        Some(t) => {
            flows.own.insert(view, t.to_string());
        }
        // Not ready (no page yet): asked again on a later tick.
        None => log::debug!("extensions: view {view} has no target yet"),
    }
}

/// The DevTools targets now (`Target.getTargets`).
pub fn targets(app: &mut App, d: &Value) {
    app.ext.extensions.flows.asking = false;
    let Some(list) = d["list"].as_array() else { return };
    let via = ViewId(d["via"].as_u64().unwrap_or(0) as _);
    // Our own views, by their targets; page popups (no view) by address.
    let views = crate::view::all_views();
    let mine: HashMap<String, ViewKey> = views.iter().filter_map(|(id, key)| app.ext.extensions.flows.own.get(&id.0).map(|t| (t.clone(), key.clone()))).collect();
    // A view not named yet could be any target: nothing is a flow until all are.
    let all_named = views.iter().all(|(id, _)| app.ext.extensions.flows.own.contains_key(&id.0));
    let popups: HashSet<String> = ns_engine::page_popup_urls().into_iter().collect();
    let mut now = HashSet::new();
    let mut found = Vec::new();
    for t in list {
        let (id, url) = (t["targetId"].as_str().unwrap_or("").to_string(), t["url"].as_str().unwrap_or(""));
        now.insert(id.clone());
        let flows = &mut app.ext.extensions.flows;
        let key = mine.get(&id).cloned();
        if key.is_some() || popups.contains(url) {
            flows.ours.insert(id.clone());
            flows.seen.remove(&id);
            if let Some(ViewKey::Tab(w, i)) = &key {
                let profile = app.windows.get(w).and_then(|x| x.tabs.get(i)).map(|tab| super::live::profile_of(app, tab));
                if let (Some(p), Some(ctx)) = (profile, t["browserContextId"].as_str()) {
                    app.ext.extensions.flows.profiles.insert(ctx.to_string(), p);
                }
            }
            continue;
        }
        if flows.ours.contains(&id) || flows.auth.contains_key(&id) || !may_be_flow(t) || !all_named {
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
/// active tab, clicked at `anchor` (the button: an `openPopup` opens
/// under it). Answers asynchronously; failures are logged.
pub fn click(app: &mut App, w: u32, id: &str, anchor: &Value) {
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
    let c = Click { v, w, id: id.to_string(), anchor: anchor.clone(), proxy: app.proxy.clone() };
    cdp_on(v, "Target.getTargetInfo", json!({}), move |r| {
        let ctx = r.as_ref().and_then(|r| r["targetInfo"]["browserContextId"].as_str()).map(str::to_string);
        find_worker(c, ctx, data, 0);
    });
}

/// A click on its way to the extension's worker.
struct Click {
    /// The view whose session reaches the worker.
    v: ViewId,
    w: u32,
    id: String,
    anchor: Value,
    proxy: crate::app::Proxy,
}

/// Find the extension's service worker (in context `ctx`), waking it on
/// the first miss, then dispatch.
fn find_worker(c: Click, ctx: Option<String>, tab: Value, tries: u32) {
    let (v, id) = (c.v, c.id.clone());
    cdp_on(v, "Target.getTargets", json!({}), move |r| {
        let prefix = format!("chrome-extension://{id}/");
        let list = r.and_then(|r| r["targetInfos"].as_array().cloned()).unwrap_or_default();
        let worker = list.iter().find(|t| {
            t["type"] == "service_worker"
                && t["url"].as_str().is_some_and(|u| u.starts_with(&prefix))
                && ctx.as_deref().is_none_or(|c| t["browserContextId"].as_str() == Some(c))
        });
        if let Some(t) = worker {
            dispatch(c, t["targetId"].as_str().unwrap_or("").to_string(), tab);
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
        ns_engine::post_delayed(150, move || find_worker(c, ctx, tab, tries + 1));
    });
}

/// In the worker: call every `chrome.action.onClicked` listener with the
/// tab (Chromium's own Tab for it when the extension can see it), with
/// `sidePanel.open` and `action.openPopup` recorded instead of called (they
/// would fail without a gesture) for as long as the listeners run and then
/// until 150 ms pass with no new call, at most a second. Returns the listener count and those calls, each with the page
/// it opens; `globalThis.__nsClick.done(errors)` answers them later.
const DISPATCH: &str = r#"async function (tab) {
  const ev = chrome.action && chrome.action.onClicked;
  if (!ev) return { n: 0, calls: [] };
  const listeners = this.filter((f) => { try { return ev.hasListener(f); } catch (e) { return false; } });
  const calls = [], waits = [], settle = [], restore = [];
  const strip = (p) => (p || '').replace('chrome-extension://' + chrome.runtime.id + '/', '');
  const wrap = (obj, name, api, page) => {
    if (!obj || typeof obj[name] !== 'function') return;
    const orig = obj[name];
    obj[name] = function (...args) {
      const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
      const i = calls.length;
      calls.push({ api });
      waits.push(Promise.resolve().then(() => page(args[0] || {})).then((p) => { calls[i].page = strip(p); }, (e) => { calls[i].error = String(e && e.message || e); }));
      const p = new Promise((res, rej) => { settle[i] = [res, rej]; });
      if (!cb) return p;
      p.then(() => cb(), (e) => { console.error(e); cb(); });
    };
    restore.push(() => { obj[name] = orig; });
  };
  let t = tab;
  if (chrome.tabs && tab.id >= 0) t = await chrome.tabs.get(tab.id).catch(() => tab);
  wrap(chrome.sidePanel, 'open', 'sidePanel.open', () => chrome.sidePanel.getOptions({ tabId: t.id }).catch(() => chrome.sidePanel.getOptions({})).then((o) => (o.enabled === false ? '' : o.path)));
  wrap(chrome.action, 'openPopup', 'action.openPopup', () => chrome.action.getPopup({ tabId: t.id }).catch(() => chrome.action.getPopup({})));
  try {
    const start = Date.now();
    const ran = listeners.map((f) => { try { return f(t); } catch (e) { console.error(e); } });
    await Promise.race([Promise.allSettled(ran), new Promise((r) => setTimeout(r, 1000))]);
    // Then until nothing new for 150 ms (a call made after an await).
    for (let seen = -1; seen !== calls.length && Date.now() - start < 1000; ) {
      seen = calls.length;
      await new Promise((r) => setTimeout(r, 150));
    }
    await Promise.all(waits);
  } finally {
    restore.forEach((f) => f());
  }
  globalThis.__nsClick = { done: (errors) => settle.forEach(([res, rej], i) => (errors[i] ? rej(new Error(errors[i])) : res())) };
  return { n: listeners.length, calls };
}"#;

fn dispatch(c: Click, target: String, tab: Value) {
    let v = c.v;
    cdp_on(v, "Target.attachToTarget", json!({"targetId": target, "flatten": true}), move |r| {
        let Some(s) = r.as_ref().and_then(|r| r["sessionId"].as_str()).map(str::to_string) else {
            log::warn!("extensions: could not reach an extension's service worker");
            return;
        };
        let s2 = s.clone();
        cdp_session(v, &s, "Runtime.evaluate", json!({"expression": "Function.prototype", "objectGroup": "ns-click"}), move |r| {
            let Some(proto) = r.as_ref().and_then(|r| r["result"]["objectId"].as_str()).map(str::to_string) else {
                log::warn!("extensions: the worker did not answer");
                end_session(v, &s2);
                return;
            };
            let s3 = s2.clone();
            cdp_session(v, &s2, "Runtime.queryObjects", json!({"prototypeObjectId": proto, "objectGroup": "ns-click"}), move |r| {
                let Some(all) = r.as_ref().and_then(|r| r["objects"]["objectId"].as_str()).map(str::to_string) else {
                    log::warn!("extensions: could not list the worker's functions");
                    end_session(v, &s3);
                    return;
                };
                let s4 = s3.clone();
                let args = json!({"objectId": all, "functionDeclaration": DISPATCH, "arguments": [{"value": tab}], "returnByValue": true, "awaitPromise": true});
                cdp_session(v, &s3, "Runtime.callFunctionOn", args, move |r| {
                    let out = r.as_ref().map(|r| r["result"]["value"].clone()).unwrap_or_default();
                    match out["n"].as_u64() {
                        Some(n) => log::info!("extensions: action click sent to {n} listener(s)"),
                        None => log::warn!("extensions: action click not delivered: {r:?}"),
                    }
                    let d = json!({"view": v.0, "session": s4, "w": c.w, "id": c.id, "anchor": c.anchor, "calls": out["calls"]});
                    post(&c.proxy, UserEvent::Feature(AREA, "click-calls".into(), d));
                });
            });
        });
    });
}

/// Let a worker go: drop the click's objects and detach.
fn end_session(v: ViewId, s: &str) {
    let s = s.to_string();
    cdp_session(v, &s.clone(), "Runtime.releaseObjectGroup", json!({"objectGroup": "ns-click"}), move |_| {
        cdp_on(v, "Target.detachFromTarget", json!({"sessionId": s}), |_| {});
    });
}

/// What a click's listeners asked for that needs a gesture: open it, answer
/// each call (an error text, or null), and let the worker go.
pub fn click_calls(app: &mut App, d: &Value) {
    let (v, s) = (ViewId(d["view"].as_u64().unwrap_or(0) as _), d["session"].as_str().unwrap_or("").to_string());
    let (w, id) = (d["w"].as_u64().unwrap_or(0) as u32, d["id"].as_str().unwrap_or(""));
    let mut errors = Vec::new();
    for c in d["calls"].as_array().into_iter().flatten() {
        let page = c["page"].as_str().filter(|p| !p.is_empty());
        let r = match (c["api"].as_str(), c["error"].as_str()) {
            (_, Some(e)) => Err(e.to_string()),
            (Some("sidePanel.open"), _) => match page {
                Some(p) => crate::features::layout::side_panel::open_page(app, w, id, Some(p)),
                None => Err("No active side panel for this tab.".to_string()),
            },
            (Some("action.openPopup"), _) => match page {
                Some(p) if super::toolbar::open_page(app, w, id, p, &d["anchor"]) => Ok(()),
                Some(_) => Err("Could not open the popup.".to_string()),
                None => Err("Extension does not have a popup on the active tab.".to_string()),
            },
            (other, _) => Err(format!("unknown call {other:?}")),
        };
        match &r {
            Ok(()) => log::info!("extensions: {id}'s click opened its {}", c["api"]),
            Err(e) => log::warn!("extensions: {id}'s click could not {}: {e}", c["api"]),
        }
        errors.push(r.err().map(Value::from).unwrap_or(Value::Null));
    }
    if errors.is_empty() {
        end_session(v, &s);
        return;
    }
    let expr = format!("globalThis.__nsClick && globalThis.__nsClick.done({})", Value::Array(errors));
    cdp_session(v, &s.clone(), "Runtime.evaluate", json!({"expression": expr}), move |r| {
        if r.is_none() {
            log::warn!("extensions: could not answer an extension's calls");
        }
        end_session(v, &s);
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
