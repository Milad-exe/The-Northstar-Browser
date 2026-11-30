//! A page's alert / confirm / prompt, the leave-page question and a site's
//! or proxy's sign-in request (HTTP Basic/Digest), as Northstar's own card
//! at the top of the page (assets/js-dialog.html). The engine would
//! otherwise show Chromium's dialog or "Sign in" window, or drop them.
//!
//! Dialogs are tab-modal: each waits on its tab, and shows while that tab
//! is the one on screen. After every event the card is matched to the active
//! tab's oldest waiting dialog.

use std::{cell::RefCell, collections::HashMap};

use serde_json::{json, Value};

use crate::{
    app::App,
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
    overlays::PANEL_RADIUS,
    window::{Bounds, SHELL_PAD},
};

pub const OVERLAY: &str = "jsdialog";
const W: f64 = 420.0;
/// The view's height; the card inside is as tall as its text.
const H: f64 = 300.0;

#[derive(Clone)]
struct Pending {
    w: u32,
    i: u32,
    id: u64,
    /// A sign-in request (answered with ns_engine::auth_answer).
    auth: bool,
    data: Value,
}

thread_local! {
    /// Waiting dialogs, oldest first.
    static PENDING: RefCell<Vec<Pending>> = const { RefCell::new(Vec::new()) };
    /// Per window: the dialog on screen and where.
    static SHOWN: RefCell<HashMap<u32, (u64, Bounds)>> = RefCell::new(HashMap::new());
}

/// The dialog on screen in window `w` (tests): its data.
pub fn shown(w: u32) -> Option<Value> {
    let id = SHOWN.with(|s| s.borrow().get(&w).map(|x| x.0))?;
    PENDING.with(|p| p.borrow().iter().find(|d| d.id == id).map(|d| d.data.clone()))
}

/// What the card says about who is asking: the page's host, or Northstar
/// for its own pages.
fn asker(origin: &str) -> String {
    if crate::assets::is_internal(origin) {
        return "Northstar".into();
    }
    super::safety::host_of(origin)
}

pub fn on_event(app: &mut App, ev: &UserEvent) {
    let UserEvent::Feature("dialogs", kind, d) = ev else { return };
    match kind.as_str() {
        "open" => {
            let (w, i, id) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32, d["id"].as_u64().unwrap_or(0));
            let auth = d["kind"] == "signin";
            let data = if auth {
                signin_data(app, w, i, d)
            } else {
                json!({
                    "kind": d["kind"],
                    "host": asker(d["origin"].as_str().unwrap_or_default()),
                    "message": d["message"],
                    "value": d["default"],
                })
            };
            log::debug!("dialogs: {id} waits on tab {w}:{i} ({})", d["kind"]);
            PENDING.with(|p| p.borrow_mut().push(Pending { w, i, id, auth, data }));
        }
        "closed" => {
            let id = d["id"].as_u64().unwrap_or(0);
            log::debug!("dialogs: {id} went unanswered");
            PENDING.with(|p| p.borrow_mut().retain(|x| x.id != id));
        }
        _ => {}
    }
}

/// What the sign-in card shows: who asks (the site's origin, or the proxy
/// by name), the realm as plain text, whether the connection is private,
/// and a saved login for the site — never in a private tab, nor for a proxy.
fn signin_data(app: &mut App, w: u32, i: u32, d: &Value) -> Value {
    let proxy = d["proxy"].as_bool().unwrap_or(false);
    let origin = d["origin"].as_str().unwrap_or_default();
    let host = d["host"].as_str().unwrap_or_default();
    let port = d["port"].as_i64().unwrap_or(0);
    let site = super::safety::web_origin(origin);
    let who = match (&site, proxy) {
        (Some(o), false) => o.clone(),
        _ if port > 0 => format!("{host}:{port}"),
        _ => host.to_string(),
    };
    let saved = match &site {
        Some(o) if !proxy && !super::safety::tab_private(app, w, i) => app.state.store.passwords.get_for_origin(o).into_iter().next(),
        _ => None,
    };
    json!({
        "kind": "signin",
        "host": who,
        "proxy": proxy,
        "realm": d["realm"],
        "secure": !proxy && origin.starts_with("https:"),
        "username": saved.as_ref().map(|c| c.username.clone()).unwrap_or_default(),
        "password": saved.map(|c| c.password).unwrap_or_default(),
    })
}

/// Answer the dialog shown in window `w`: `text` is a prompt's text or a
/// sign-in's username, `password` a sign-in's password.
fn answer(w: u32, ok: bool, text: Option<&str>, password: Option<&str>) {
    let Some(id) = SHOWN.with(|s| s.borrow().get(&w).map(|x| x.0)) else { return };
    let auth = PENDING.with(|p| {
        let mut p = p.borrow_mut();
        let auth = p.iter().any(|x| x.id == id && x.auth);
        p.retain(|x| x.id != id);
        auth
    });
    let answered = if auth {
        ns_engine::auth_answer(id, ok.then(|| (text.unwrap_or_default(), password.unwrap_or_default())))
    } else {
        ns_engine::dialog_answer(id, ok, text)
    };
    if !answered {
        log::debug!("dialogs: {id} was already gone");
    }
}

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    if call.channel != "dialog:answer" {
        return None;
    }
    let ViewKey::Overlay(w, name) = &call.from else { return Some(Err("not the dialog".into())) };
    if name != OVERLAY {
        return Some(Err("not the dialog".into()));
    }
    let ok = call.args.first().and_then(Value::as_bool).unwrap_or(false);
    let text = call.args.get(1).and_then(Value::as_str);
    let password = call.args.get(2).and_then(Value::as_str);
    answer(*w, ok, text, password);
    after_event(app);
    Some(Ok(Value::Null))
}

/// Show the active tab's oldest waiting dialog in each window, or none.
pub fn after_event(app: &mut App) {
    // Dialogs of tabs that are gone: the engine answered them as it closed
    // the page (ns_engine drop_dialogs, drop_auths).
    PENDING.with(|p| p.borrow_mut().retain(|d| app.windows.get(&d.w).is_some_and(|x| x.tabs.contains_key(&d.i))));
    let mut wins: Vec<u32> = app.windows.keys().copied().collect();
    wins.extend(SHOWN.with(|s| s.borrow().keys().copied().collect::<Vec<_>>()));
    wins.sort_unstable();
    wins.dedup();
    for w in wins {
        let want = app.windows.get(&w).and_then(|win| {
            let a = win.active?;
            let d = PENDING.with(|p| p.borrow().iter().find(|d| d.w == w && d.i == a).cloned())?;
            let area = win.page_bounds();
            let width = W.min((area.w - 2.0 * SHELL_PAD).max(240.0));
            Some((d, Bounds { x: (area.x + (area.w - width) / 2.0).round(), y: (area.y + SHELL_PAD).round(), w: width, h: H.min(area.h - 2.0 * SHELL_PAD).max(120.0) }))
        });
        let shown = SHOWN.with(|s| s.borrow().get(&w).copied());
        match (want, shown) {
            (None, None) => {}
            (None, Some(_)) => {
                SHOWN.with(|s| s.borrow_mut().remove(&w));
                if app.hide_overlay(w, OVERLAY) {
                    refocus(app, w);
                }
            }
            (Some((d, b)), shown) => {
                if shown == Some((d.id, b)) {
                    continue;
                }
                app.show_overlay(w, OVERLAY, b, PANEL_RADIUS);
                if shown.map(|s| s.0) != Some(d.id) {
                    app.overlay_emit(w, OVERLAY, "dialog:data", vec![d.data.clone()]);
                    app.overlay_emit(w, OVERLAY, "overlay:enter", vec![]);
                    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get(OVERLAY)) {
                        if let Err(e) = o.view.focus() {
                            log::warn!("dialogs: focusing the dialog: {e}");
                        }
                    }
                }
                SHOWN.with(|s| s.borrow_mut().insert(w, (d.id, b)));
            }
        }
    }
}

/// The keyboard goes back to the page the dialog belonged to.
fn refocus(app: &App, w: u32) {
    let Some(win) = app.windows.get(&w) else { return };
    let page = win.active.and_then(|a| win.tabs.get(&a)).and_then(|t| t.view.as_ref());
    let r = match page {
        Some(v) => v.focus(),
        None => win.chrome.focus(),
    };
    if let Err(e) = r {
        log::warn!("dialogs: refocusing: {e}");
    }
}

/// This area's hooks (features/mod.rs `AREAS`).
pub struct Area;

impl super::Feature for Area {
    fn route(&self, app: &mut App, _target: &crate::app::Target, call: &Call) -> Option<Reply> {
        route(app, call)
    }

    fn on_event(&self, app: &mut App, _target: &crate::app::Target, ev: &UserEvent) {
        on_event(app, ev)
    }

    fn after_event(&self, app: &mut App) {
        after_event(app)
    }
}
