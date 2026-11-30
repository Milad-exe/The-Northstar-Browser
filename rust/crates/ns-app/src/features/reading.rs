//! Feature area: reading — glance, reader view and picture-in-picture
//! (features/tabs/glance.js, features/tabs/reader.js, features/reader.js).
//!
//! **Glance** is a floating preview of a page over the current tab: Alt+click
//! a link, or `glance:open`. It is three views stacked over the page card —
//! a dim backdrop (a press on it dismisses; views draw opaque, so it shows a
//! dimmed snapshot of the tab rather than the live page), the preview page itself (a web
//! page on the active tab's profile, never themed) and a header strip with
//! "expand" and "close". Esc closes, Ctrl+Enter expands. Expanding adopts
//! the preview as the tab's own page, as Electron did: its view becomes the
//! tab's (the page, scroll and form state survive) and its history joins the
//! tab's, so Back returns to where the glance started.
//!
//! **Reader view** runs a readability probe on every web page load and lights
//! the toolbar button for pages that look like articles. Toggling extracts
//! the article in the page and loads renderer/Reader in the same tab, which
//! asks for it back over `reader-get-article`. The tab keeps showing the
//! original URL; any other navigation leaves reader mode.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use crate::{
    app::{App, TabOpts, Target, ViewOpts},
    assets, bridge,
    event::{Chord, UserEvent},
    ipc::{Call, Reply, ViewKey},
    overlays::{GLANCE, GLANCE_BACKDROP, GLANCE_BAR},
    window::{Bounds, Overlay},
    surface,
};

const PROBE_JS: &str = include_str!("../../assets/page/reader-probe.js");
const EXTRACT_JS: &str = include_str!("../../assets/page/reader-extract.js");
const PIP_JS: &str = include_str!("../../assets/page/pip.js");

const READER_PAGE: &str = "renderer/Reader/index.html";

const VK_RETURN: u32 = 0x0D;
const VK_ESCAPE: u32 = 0x1B;

struct Reader {
    /// The page the article came from (what the tab keeps showing).
    original: String,
    article: Value,
}

/// Per-process state for this area (lives at `app.ext.reading`).
#[derive(Default)]
pub struct State {
    /// Window → the URL its open glance was started with.
    glance: HashMap<u32, String>,
    /// Window → its glance page's last title and favicon, for the tab that
    /// adopts it (the page reports them once, while still a glance).
    meta: HashMap<u32, (Option<String>, Option<String>)>,
    /// (window, tab) → the tab is showing reader view.
    reader: HashMap<(u32, u32), Reader>,
    /// (window, tab) → the last load looked like an article.
    readerable: HashMap<(u32, u32), bool>,
    /// Extractions in flight, so a double press does not run two.
    extracting: HashSet<(u32, u32)>,
    /// The active tab last seen per window (state is re-sent on a switch).
    seen: HashMap<u32, Option<u32>>,
}

fn is_web(url: &str) -> bool {
    let u = url.to_ascii_lowercase();
    u.starts_with("http://") || u.starts_with("https://")
}

fn reader_url() -> String {
    assets::url(READER_PAGE)
}

fn is_reader_page(url: &str) -> bool {
    url.starts_with(&reader_url())
}

/// The app's own pages (NTP, Settings, …) are never articles.
/// Web pages, and the shell's own non-UI pages (its fixtures); never the
/// browser's UI pages.
fn probe_worthy(url: &str) -> bool {
    if assets::is_internal(url) {
        return !url[assets::ORIGIN.len()..].starts_with("/renderer/");
    }
    is_web(url)
}

/// Keys the glance view takes for itself.
pub fn is_glance_key(c: &Chord) -> bool {
    (c.vk == VK_ESCAPE && !c.ctrl && !c.shift && !c.alt) || (c.vk == VK_RETURN && c.ctrl && !c.alt)
}

/// What the tab should show for a navigation to `url`: the original page
/// while reader view is up.
pub fn shown_url(app: &App, w: u32, i: u32, url: &str) -> Option<String> {
    if !is_reader_page(url) {
        return None;
    }
    app.ext.reading.reader.get(&(w, i)).map(|r| r.original.clone())
}

/// Whether the last load of tab `i` looked like an article.
#[cfg(feature = "dev")]
pub fn readerable(app: &App, w: u32, i: u32) -> bool {
    app.ext.reading.readerable.get(&(w, i)).copied().unwrap_or(false)
}

// ── Glance ───────────────────────────────────────────────────────────────────

pub fn is_glancing(app: &App, w: u32) -> bool {
    app.windows.get(&w).map(|x| x.overlays.contains_key(GLANCE)).unwrap_or(false)
}

pub fn open_glance(app: &mut App, w: u32, url: &str) {
    if !is_web(url) {
        return;
    }
    close_glance(app, w);
    let Some(win) = app.windows.get(&w) else { return };
    // Same profile and privacy as the tab it floats over.
    // A private tab's own session, so the page can become the tab's.
    let (private, ws, own) = win
        .active
        .and_then(|a| win.tabs.get(&a))
        .map(|t| (t.private, t.workspace.clone(), t.session.as_ref().map(|s| s.name().to_string()).or_else(|| t.profile.clone())))
        .unwrap_or((win.private, win.workspace.clone(), None));
    let profile = own.or_else(|| app.space_profile.as_ref().and_then(|f| f(&ws)));
    let key = ViewKey::Overlay(w, GLANCE.into());
    let built = App::build_view_pub(
        &win.window,
        &app.proxy,
        &key,
        url,
        Bounds { x: 0.0, y: 0.0, w: 10.0, h: 10.0 },
        &ViewOpts { preload: bridge::preload_for_page(url), chrome: false, private, visible: false, page: true, profile },
    );
    let view = match built {
        Ok(v) => v,
        Err(e) => {
            log::error!("glance: {e}");
            return;
        }
    };
    view.set_title(crate::overlays::accessible_name(GLANCE));
    let furniture = app.ensure_overlay(w, GLANCE_BACKDROP) & app.ensure_overlay(w, GLANCE_BAR);
    let Some(win) = app.windows.get_mut(&w) else { return };
    win.overlays.insert(
        GLANCE.into(),
        Overlay { view, visible: true, bounds: Bounds::default(), state: json!({"url": url}), loaded: false, pending: Vec::new() },
    );
    if !furniture {
        log::warn!("glance: backdrop or header missing");
    }
    for n in [GLANCE_BACKDROP, GLANCE, GLANCE_BAR] {
        if let Some(o) = win.overlays.get_mut(n) {
            o.visible = true;
            // The backdrop waits for its snapshot of the page (below).
            let _ = o.view.set_visible(n != GLANCE_BACKDROP);
        }
    }
    win.relayout();
    win.raise_overlays();
    show_backdrop(win);
    if let Some(o) = win.overlays.get(GLANCE) {
        let _ = o.view.focus();
    }
    app.ext.reading.glance.insert(w, url.to_string());
    // The glance belongs to the tab showing now; only a later switch closes it.
    let active = app.windows.get(&w).and_then(|x| x.active);
    app.ext.reading.seen.insert(w, active);
}

thread_local! {
    /// Bumped on every glance open and close, so a snapshot that arrives
    /// after its glance has gone is dropped. A thread-local: the snapshot's
    /// DevTools callback has no app to read state from.
    static GLANCE_GEN: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Windowed views draw opaque, so the backdrop cannot let the page show
/// through: it shows a snapshot of the tab, dimmed, and appears once that
/// snapshot is in (or without it, if the capture fails). With off-screen
/// pages it is see-through over the live page (overlays.rs `#see-through`).
fn show_backdrop(win: &crate::window::BrowserWindow) {
    let gen = GLANCE_GEN.with(|g| {
        g.set(g.get() + 1);
        g.get()
    });
    let Some(back) = win.overlays.get(GLANCE_BACKDROP) else { return };
    let back_id = back.view.id();
    let origin = back.view.bounds().map(|r| (r.x, r.y)).unwrap_or((0.0, 0.0));
    let tab = win.active.and_then(|a| win.tabs.get(&a)).and_then(|t| t.view.as_ref());
    let reveal = move |shot: Value| {
        if GLANCE_GEN.with(|g| g.get()) != gen {
            return;
        }
        ns_engine::eval(back_id, &format!("window.__glanceShot && window.__glanceShot({shot});"));
        // Already stacked under the preview (raise_overlays); only shown now.
        ns_engine::set_visible(back_id, true);
    };
    // Off-screen pages: the backdrop is see-through, no snapshot needed.
    let Some(tab) = tab.filter(|_| !ns_engine::osr_enabled()) else {
        reveal(Value::Null);
        return;
    };
    let at = tab.bounds().ok().map(|r| (r.x - origin.0, r.y - origin.1, r.w, r.h));
    tab.cdp("Page.captureScreenshot", json!({"format": "jpeg", "quality": 85}), move |r| {
        let shot = match (r.as_ref().and_then(|v| v["data"].as_str()), at) {
            (Some(data), Some((x, y, w, h))) => json!({"src": format!("data:image/jpeg;base64,{data}"), "x": x, "y": y, "w": w, "h": h}),
            _ => {
                log::warn!("glance: no snapshot of the page behind");
                Value::Null
            }
        };
        reveal(shot);
    });
}

/// Tear the preview down and hide its furniture. Returns whether one was open.
pub fn close_glance(app: &mut App, w: u32) -> bool {
    take_glance(app, w).is_some()
}

/// Take the preview's view out of the window and hide its furniture.
fn take_glance(app: &mut App, w: u32) -> Option<crate::view::WebView> {
    app.ext.reading.glance.remove(&w);
    app.ext.reading.meta.remove(&w);
    let win = app.windows.get_mut(&w)?;
    let view = win.overlays.remove(GLANCE)?.view;
    GLANCE_GEN.with(|g| g.set(g.get() + 1));
    for n in [GLANCE_BAR, GLANCE_BACKDROP] {
        if let Some(o) = win.overlays.get_mut(n) {
            o.visible = false;
            let _ = o.view.set_visible(false);
        }
    }
    // The next glance must not flash this one's snapshot.
    if let Some(o) = win.overlays.get(GLANCE_BACKDROP) {
        let _ = o.view.evaluate_script("window.__glanceShot && window.__glanceShot(null);");
    }
    if let Some(v) = win.active.and_then(|a| win.tabs.get(&a)).and_then(|t| t.view.as_ref()) {
        let _ = v.focus();
    }
    Some(view)
}

/// Expand: the previewed page takes over the tab it was opened over — at
/// whatever URL it ended up on (it may have redirected). A web page is
/// adopted as it stands; anything else (an error) loads in the tab.
pub fn promote_glance(app: &mut App, w: u32) {
    let live = app
        .windows
        .get(&w)
        .and_then(|x| x.overlays.get(GLANCE))
        .and_then(|o| o.view.url().ok())
        .filter(|u| is_web(u));
    let url = live.clone().or_else(|| app.ext.reading.glance.get(&w).cloned());
    let meta = app.ext.reading.meta.get(&w).cloned().unwrap_or_default();
    let view = take_glance(app, w);
    let Some(url) = url else { return };
    match (app.windows.get(&w).and_then(|x| x.active), view.filter(|_| live.is_some())) {
        (Some(a), Some(view)) => adopt(app, w, a, view, &url, meta),
        (Some(a), None) => {
            app.load_in_tab(w, a, &url);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()) {
                let _ = v.focus();
            }
        }
        (None, _) => {
            app.create_tab(w, &url, TabOpts { active: true, ..Default::default() });
        }
    }
}

/// Make the glance's view tab `a`'s own: re-keyed, placed where the tab's
/// page was (that page goes), its history added to the tab's.
fn adopt(app: &mut App, w: u32, a: u32, view: crate::view::WebView, url: &str, (title, favicon): (Option<String>, Option<String>)) {
    let key = ViewKey::Tab(w, a);
    view.rekey(&key);
    let Some(win) = app.windows.get_mut(&w) else { return };
    let Some(tab) = win.tabs.get_mut(&a) else { return };
    let prev = std::mem::replace(&mut tab.url, url.to_string());
    let old = tab.view.replace(view);
    tab.title = title.unwrap_or_default();
    tab.favicon = favicon;
    tab.preload = bridge::preload_for_page(url);
    tab.ui = false;
    tab.loading = false;
    drop(old);
    win.relayout();
    win.raise_overlays();
    win.send_tab_update(a);
    win.send_loading(a);
    win.sync_title();
    crate::features::on_view_created(app, &key);
    crate::features::nav::adopt(app, w, a, &prev);
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()) {
        let _ = v.focus();
    }
}

// ── Reader view ──────────────────────────────────────────────────────────────

fn send_state(app: &App, w: u32, i: u32) {
    let Some(win) = app.windows.get(&w) else { return };
    if win.active != Some(i) {
        return;
    }
    let s = &app.ext.reading;
    let active = s.reader.contains_key(&(w, i));
    let available = active || s.readerable.get(&(w, i)).copied().unwrap_or(false);
    win.emit("reader-state", &[json!({"index": i, "active": active, "available": available})]);
}

pub fn toggle_reader(app: &mut App, w: u32, i: u32) {
    if let Some(r) = app.ext.reading.reader.remove(&(w, i)) {
        // Exit: back to the page itself.
        app.load_in_tab(w, i, &r.original);
        send_state(app, w, i);
        return;
    }
    if !app.ext.reading.extracting.insert((w, i)) {
        return;
    }
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) else {
        app.ext.reading.extracting.remove(&(w, i));
        return;
    };
    let original = v.url().unwrap_or_default();
    let proxy = app.proxy.clone();
    let r = v.evaluate_script_with_callback(EXTRACT_JS, move |res| {
        crate::app::post(
            &proxy,
            UserEvent::Feature("reading", "extracted".into(), json!({"w": w, "i": i, "url": original, "article": parse_result(&res)})),
        );
    });
    if let Err(e) = r {
        log::warn!("reader: extract: {e}");
        app.ext.reading.extracting.remove(&(w, i));
    }
}

/// A script's result arrives as JSON; a script that itself returned a JSON
/// string arrives double-encoded.
fn parse_result(res: &str) -> Value {
    let v: Value = serde_json::from_str(res).unwrap_or(Value::Null);
    match v.as_str() {
        Some(s) => serde_json::from_str(s).unwrap_or(v),
        None => v,
    }
}

fn on_extracted(app: &mut App, d: &Value) {
    let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
    app.ext.reading.extracting.remove(&(w, i));
    let article = &d["article"];
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) else { return };
    if article["ok"].as_bool() != Some(true) {
        if let Some(win) = app.windows.get(&w) {
            win.emit("reader-failed", &[json!({"index": i})]);
        }
        return;
    }
    let original = d["url"].as_str().filter(|u| !u.is_empty()).map(String::from).or_else(|| article["url"].as_str().map(String::from)).unwrap_or_default();
    let _ = v;
    // Recorded first: the new view asks for the article as soon as it loads.
    app.ext.reading.reader.insert((w, i), Reader { original, article: article.clone() });
    app.rebuild_tab_view(w, i, &reader_url(), crate::bridge::preload_for_page(&reader_url()));
}

fn probe(app: &App, w: u32, i: u32) {
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) else { return };
    let proxy = app.proxy.clone();
    let r = v.evaluate_script_with_callback(PROBE_JS, move |res| {
        let ok = parse_result(&res).as_bool().unwrap_or(false);
        crate::app::post(&proxy, UserEvent::Feature("reading", "readerable".into(), json!({"w": w, "i": i, "ok": ok})));
    });
    if let Err(e) = r {
        log::debug!("reader: probe: {e}");
    }
}

pub fn toggle_pip(app: &App, w: u32, i: u32) {
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) {
        surface::eval_with_gesture(v, PIP_JS);
    }
}

// ── Essentials stay on their site (essential-rules.js shouldPeek) ──────────

/// (window, tab, home) of each window's ACTIVE tab when an Essential owns it
/// and peeking is on. Read synchronously by the navigation hook, which runs
/// inside the engine's callback and cannot reach `App`.
static PEEK: std::sync::Mutex<Vec<(u32, u32, String)>> = std::sync::Mutex::new(Vec::new());

fn refresh_peek(app: &mut App) {
    let mut out = Vec::new();
    if app.state.get("essentialsPeek").as_bool() != Some(false) {
        let actives: Vec<(u32, u32)> = app.windows.iter().filter_map(|(w, x)| x.active.map(|a| (*w, a))).collect();
        for (w, a) in actives {
            if is_glancing(app, w) {
                continue;
            }
            if let Some(home) = crate::features::session::essential_home(app, w, a) {
                out.push((w, a, home));
            }
        }
    }
    *PEEK.lock().unwrap_or_else(|e| e.into_inner()) = out;
}

/// Watch a tab's link clicks: one that would take an Essential off its site
/// is cancelled and opens as a glance over it instead.
fn attach_peek(app: &App, w: u32, i: u32) {
    let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) else { return };
    let proxy = app.proxy.clone();
    v.on_navigate(move |nav| {
        let home = PEEK.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(pw, pi, _)| *pw == w && *pi == i).map(|(_, _, h)| h.clone());
        let Some(home) = home else { return false };
        if !nav.user_gesture || nav.redirect {
            return false;
        }
        if ns_core::essentials::should_peek(&home, Some(&nav.current), &nav.url) {
            crate::app::post(&proxy, UserEvent::Feature("reading", "peek".into(), json!({"w": w, "url": nav.url})));
            return true;
        }
        false
    });
}

/// A view was built: tabs get the Essential peek hook.
pub fn on_view_created(app: &mut App, key: &ViewKey) {
    if let ViewKey::Tab(w, i) = key {
        attach_peek(app, *w, *i);
    }
}

/// Bindings and settings change outside this area; catch up once a second.
pub fn on_tick(app: &mut App, _target: &Target) {
    refresh_peek(app);
}

// ── Hooks ────────────────────────────────────────────────────────────────────

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    let from_glance = matches!(&call.from, ViewKey::Overlay(_, n) if n == GLANCE);
    let active = app.windows.get(&w).and_then(|x| x.active);
    Some(match call.channel.as_str() {
        // A press inside the preview is not a click away from it.
        "content-view-click" if from_glance => Ok(Value::Null),
        "glance:from-page" | "glance:open" => {
            let url = call.str(0);
            if is_web(url) {
                let url = app.state.resolve_input(url);
                open_glance(app, w, &url);
            }
            Ok(Value::Null)
        }
        "glance:close" | "glance:bar-close" => Ok(json!(close_glance(app, w))),
        "glance:bar-promote" => {
            promote_glance(app, w);
            Ok(Value::Null)
        }
        "reader-toggle" => {
            let Some(i) = call.idx(0).or(active) else { return Some(Ok(json!(false))) };
            toggle_reader(app, w, i);
            Ok(json!(true))
        }
        // Asked by the reader page, from inside the tab it is showing in.
        "reader-get-article" => {
            let ViewKey::Tab(_, i) = call.from else { return Some(Ok(Value::Null)) };
            let on_reader = app
                .windows
                .get(&w)
                .and_then(|x| x.tabs.get(&i))
                .and_then(|t| t.view.as_ref())
                .and_then(|v| v.url().ok())
                .map(|u| is_reader_page(&u))
                .unwrap_or(false);
            Ok(app.ext.reading.reader.get(&(w, i)).filter(|_| on_reader).map(|r| r.article.clone()).unwrap_or(Value::Null))
        }
        "reader-exit" => {
            let ViewKey::Tab(_, i) = call.from else { return Some(Ok(json!(false))) };
            if !app.ext.reading.reader.contains_key(&(w, i)) {
                return Some(Ok(json!(false)));
            }
            toggle_reader(app, w, i);
            Ok(json!(true))
        }
        "toggle-pip" => {
            if let Some(i) = call.idx(0).or(active) {
                toggle_pip(app, w, i);
            }
            Ok(json!(true))
        }
        _ => return None,
    })
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    match ev {
        UserEvent::Feature("reading", kind, d) => match kind.as_str() {
            "extracted" => on_extracted(app, d),
            "peek" => {
                let w = d["w"].as_u64().unwrap_or(0) as u32;
                if let Some(url) = d["url"].as_str() {
                    open_glance(app, w, url);
                }
            }
            "readerable" => {
                let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
                app.ext.reading.readerable.insert((w, i), d["ok"].as_bool().unwrap_or(false));
                send_state(app, w, i);
            }
            other => log::debug!("reading: unknown event {other}"),
        },
        UserEvent::Title(ViewKey::Overlay(w, n), t) if n == GLANCE => {
            app.ext.reading.meta.entry(*w).or_default().0 = Some(t.clone());
        }
        UserEvent::Favicon(ViewKey::Overlay(w, n), f) if n == GLANCE => {
            app.ext.reading.meta.entry(*w).or_default().1 = Some(f.clone());
        }
        UserEvent::Shortcut(ViewKey::Overlay(w, n), c) if n == GLANCE => {
            if c.vk == VK_ESCAPE {
                close_glance(app, *w);
            } else if c.vk == VK_RETURN && c.ctrl {
                promote_glance(app, *w);
            }
        }
        UserEvent::Shortcut(from, c) => match crate::shortcuts::action_for(c) {
            Some("reader") => {
                let w = from.window();
                if let Some(a) = app.windows.get(&w).and_then(|x| x.active) {
                    toggle_reader(app, w, a);
                }
            }
            Some("pip") => {
                let w = from.window();
                if let Some(a) = app.windows.get(&w).and_then(|x| x.active) {
                    toggle_pip(app, w, a);
                }
            }
            _ => {}
        },
        // A link that opens a new window from the preview becomes a real tab
        // (the shell makes it); the preview goes.
        UserEvent::NewWindow(ViewKey::Overlay(w, n), ..) if n == GLANCE => {
            close_glance(app, *w);
        }
        // Leaving the reader page by any route (Back, a link) ends reader mode.
        UserEvent::Source(ViewKey::Tab(w, i), url) if !is_reader_page(url) => {
            if app.ext.reading.reader.remove(&(*w, *i)).is_some() {
                app.ext.reading.readerable.remove(&(*w, *i));
                send_state(app, *w, *i);
            }
        }
        UserEvent::LoadStarted(ViewKey::Tab(w, i)) => {
            app.ext.reading.readerable.remove(&(*w, *i));
        }
        UserEvent::LoadFinished(ViewKey::Tab(w, i), url) => {
            if is_reader_page(url) {
                send_state(app, *w, *i);
            } else if probe_worthy(url) {
                probe(app, *w, *i);
            } else {
                send_state(app, *w, *i);
            }
        }
        _ => {}
    }
}

/// After every event: a tab switch closes the glance and re-sends the reader
/// button's state for the tab now showing (the chrome resets it on switch).
pub fn after_event(app: &mut App) {
    let changed: Vec<(u32, Option<u32>)> = app
        .windows
        .iter()
        .filter(|(w, x)| app.ext.reading.seen.get(w) != Some(&x.active))
        .map(|(w, x)| (*w, x.active))
        .collect();
    let any = !changed.is_empty();
    for (w, active) in changed {
        let first = !app.ext.reading.seen.contains_key(&w);
        app.ext.reading.seen.insert(w, active);
        if !first {
            close_glance(app, w);
        }
        if let Some(a) = active {
            send_state(app, w, a);
        }
    }
    if any {
        refresh_peek(app);
    }
    let s = &mut app.ext.reading;
    if s.seen.len() > app.windows.len() {
        s.seen.retain(|w, _| app.windows.contains_key(w));
        s.glance.retain(|w, _| app.windows.contains_key(w));
        s.meta.retain(|w, _| app.windows.contains_key(w));
        s.reader.retain(|(w, _), _| app.windows.contains_key(w));
        s.readerable.retain(|(w, _), _| app.windows.contains_key(w));
    }
}

/// This area's hooks (features/mod.rs `AREAS`).
pub struct Area;

impl super::Feature for Area {
    fn route(&self, app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
        route(app, target, call)
    }

    fn on_event(&self, app: &mut App, target: &Target, ev: &UserEvent) {
        on_event(app, target, ev)
    }

    fn after_event(&self, app: &mut App) {
        after_event(app)
    }

    fn on_view_created(&self, app: &mut App, key: &ViewKey) {
        on_view_created(app, key)
    }

    fn on_tick(&self, app: &mut App, target: &Target) {
        on_tick(app, target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn glance_keys() {
        let k = |ctrl, alt, vk| Chord { ctrl, shift: false, alt, vk };
        assert!(is_glance_key(&k(false, false, VK_ESCAPE)));
        assert!(is_glance_key(&k(true, false, VK_RETURN)));
        assert!(!is_glance_key(&k(false, false, VK_RETURN)));
        assert!(!is_glance_key(&k(true, false, VK_ESCAPE)));
    }
    #[test]
    fn probes_web_pages_only() {
        assert!(probe_worthy("https://example.com/post"));
        assert!(probe_worthy("northstar://app/__ns/fixtures/article.html"));
        assert!(!probe_worthy("northstar://app/renderer/NewTab/index.html"));
        assert!(!probe_worthy("about:blank"));
        assert!(is_reader_page(&format!("{}/renderer/Reader/index.html", assets::ORIGIN)));
    }
    #[test]
    fn script_results() {
        assert_eq!(parse_result("true"), json!(true));
        assert_eq!(parse_result(r#"{"ok":false}"#), json!({"ok": false}));
        assert_eq!(parse_result(r#""{\"ok\":true}""#), json!({"ok": true}));
        assert_eq!(parse_result("garbage"), Value::Null);
    }
    #[test]
    fn page_scripts_are_the_electron_ones() {
        assert!(PROBE_JS.contains("long >= 3 && total > 900"));
        assert!(EXTRACT_JS.contains("bestScore < 400"));
        assert!(PIP_JS.contains("requestPictureInPicture"));
    }
}
