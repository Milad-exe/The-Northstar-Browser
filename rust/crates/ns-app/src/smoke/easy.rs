//! Smoke steps for smaller behaviours: the default-browser offer, one
//! prompt for camera and microphone together, a dropped container's folder,
//! the menu bar's Edit commands following the focus.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{call, probe, probe_value, schedule, Smoke};
use crate::{
    app::{App, Target},
    event::UserEvent,
    features::{self, looks::default_browser},
    handlers,
    ipc::{Call, Kind, ViewKey},
};

pub const FIRST: usize = 500;
pub const LAST: usize = 529;

const STAND_IN: &str = "NORTHSTAR_DEFAULT_BROWSER";

#[derive(Default)]
struct Run {
    /// The container dropped by the GC.
    jar: String,
    /// The active tab's view, focused for the Edit menu check.
    tab_view: Option<ns_engine::ViewId>,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

fn jar_dir(app: &App, id: &str) -> std::path::PathBuf {
    app.state.data_dir.join("engine").join(features::session::container_profile(id))
}

/// Pick `label` from the menu bar's Edit menu.
fn pick_edit(app: &mut App, target: &Target, w: u32, label: &str) {
    let ix = features::tools::menubar::menu(1, &[], "").iter().position(|i| i.label == label).unwrap_or(0);
    call(app, target, w, "menubar:open", vec![json!(1), json!({"left": 40, "right": 80, "top": 0, "bottom": 30})]);
    let c = Call { from: ViewKey::Overlay(w, "ctxmenu".into()), kind: Kind::Invoke, channel: "ctxmenu:pick".into(), args: vec![json!([ix])], trusted: true };
    let _ = handlers::route(app, target, &c);
}

fn notices(app: &mut App, target: &Target, w: u32) -> Value {
    call(app, target, w, "notices:pending", vec![])
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    match n {
        500 => {
            // ── Default browser ──────────────────────────────────────────────
            // A source run is not what Windows would launch: no offer.
            let st = call(app, target, w, "app:default-browser-status", vec![]);
            let none = notices(app, target, w);
            smoke.check("a source run does not offer to become the default", st["supported"] == json!(false) && none == json!([]), format!("{st} {none}"));
            // Stand in for an installed build whose https links go elsewhere.
            std::env::set_var(STAND_IN, "OtherBrowserHTML");
            let offer = notices(app, target, w);
            smoke.check("an installed build that is not the default offers it", offer == json!([{"id": "default-browser"}]), &offer);
            let made = call(app, target, w, "app:make-default-browser", vec![]);
            smoke.check("\"Make default\" opens Windows' default apps on Northstar", made["openedSettings"] == json!(true) && made["uri"] == json!(default_browser::SETTINGS_URI), &made);
            std::env::set_var(STAND_IN, default_browser::PROG_ID);
            let st = call(app, target, w, "app:default-browser-status", vec![]);
            let none = notices(app, target, w);
            smoke.check("once chosen, it reads as the default and stops offering", st["isDefault"] == json!(true) && none == json!([]), format!("{st} {none}"));
            std::env::set_var(STAND_IN, "OtherBrowserHTML");
            call(app, target, w, "notice-dismissed", vec![json!("default-browser")]);
            let none = notices(app, target, w);
            smoke.check("a dismissed offer is not made again", none == json!([]), &none);
            std::env::remove_var(STAND_IN);
            // ── Camera and microphone in one request ─────────────────────────
            let tab = app.windows.get(&w).and_then(|x| x.active)?;
            let origin = "https://camera-and-mic.invalid";
            let req = json!({"id": 9_100_000u64, "w": w, "i": tab, "uri": format!("{origin}/call"), "kind": "microphone", "kinds": ["microphone", "camera"]});
            features::on_event(app, target, &UserEvent::Feature("panels", "perm-request".into(), req));
            let queue = features::panels::permission_queue(app, w);
            smoke.check("camera and microphone together get one prompt naming both", queue.len() == 1 && queue[0].1 == "use your camera and microphone", format!("{queue:?}"));
            schedule(app, 501, 800);
        }
        501 => {
            // Block, remembered: both are blocked for the site.
            let id = features::panels::permission_queue(app, w).first().map(|x| x.0).unwrap_or(0);
            let c = Call { from: ViewKey::Overlay(w, "permission".into()), kind: Kind::Invoke, channel: "permission-decide".into(), args: vec![json!({"id": id, "allowed": false, "remember": true})], trusted: true };
            let _ = handlers::route(app, target, &c);
            let origin = "https://camera-and-mic.invalid";
            let perms = &mut app.state.store.site_permissions;
            let (cam, mic) = (perms.state(origin, "camera"), perms.state(origin, "microphone"));
            smoke.check("its remembered answer covers both", cam == "block" && mic == "block" && features::panels::permission_queue(app, w).is_empty(), format!("{cam} {mic}"));
            // ── A dropped container's folder ─────────────────────────────────
            // Its jar is opened (to count its cookies) before it is dropped.
            let space = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_default();
            let id = app.state.store.containers.create_for_url("https://dropped-jar.invalid/", &space).id;
            RUN.with(|r| r.borrow_mut().jar = id);
            features::process::gc_containers(app);
            schedule(app, 502, 1500);
        }
        502 => {
            let id = RUN.with(|r| r.borrow().jar.clone());
            let dir = jar_dir(app, &id);
            smoke.check("a dormant container is dropped once its jar was opened", app.state.store.containers.meta(&id).is_none() && dir.is_dir(), dir.display());
            // The folder goes once the engine lets go of it (a few seconds).
            schedule(app, 503, 9000);
        }
        503 => {
            let id = RUN.with(|r| r.borrow().jar.clone());
            let dir = jar_dir(app, &id);
            smoke.check("a dropped container's folder is deleted", !dir.exists(), dir.display());
            // ── Menu bar Edit commands follow the focus ──────────────────────
            // Text in the address bar, caret at its end, and the chrome focused.
            probe(app, w, "omnibox-ready", "(() => { const s = document.getElementById('searchBar'); s.focus(); s.value = 'select me'; s.setSelectionRange(9, 9); return true; })()");
            // As a press on the chrome (or Ctrl+L) gives it: telling its
            // browser alone leaves the keyboard in the page, which has it back
            // since the permission prompt above closed.
            if let Some(win) = app.windows.get(&w) {
                win.chrome.take_keyboard();
            }
            schedule(app, 504, 800);
        }
        504 => {
            let chrome = app.windows.get(&w).map(|x| x.chrome.id());
            let target_view = features::tools::menubar::edit_target(app, w);
            smoke.check("the chrome is the Edit menu's target once it has the focus", target_view.is_some() && target_view == chrome, format!("{target_view:?} {chrome:?}"));
            pick_edit(app, target, w, "Select All");
            schedule(app, 505, 600);
        }
        505 => {
            probe(app, w, "omnibox-selection", "(() => { const s = document.getElementById('searchBar'); return [s.selectionStart, s.selectionEnd, s.value.length]; })()");
            schedule(app, 506, 600);
        }
        506 => {
            let sel = probe_value(smoke, "omnibox-selection").cloned().unwrap_or_default();
            smoke.check("Edit > Select All selects the address bar's text", sel[0] == json!(0) && sel[2].as_u64().unwrap_or(0) > 0 && sel[1] == sel[2], &sel);
            probe(app, w, "omnibox-clear", "(() => { const s = document.getElementById('searchBar'); s.value = ''; s.blur(); return true; })()");
            // Back in the page: the page is the target.
            let tab = app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).and_then(|t| t.view.as_ref()).map(|v| v.id());
            if let Some(v) = app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).and_then(|t| t.view.as_ref()) {
                let _ = v.focus();
            }
            RUN.with(|r| r.borrow_mut().tab_view = tab);
            schedule(app, 507, 800);
        }
        507 => {
            let tab = RUN.with(|r| r.borrow().tab_view);
            let target_view = features::tools::menubar::edit_target(app, w);
            smoke.check("and the page once it has the focus again", tab.is_some() && target_view == tab, format!("{target_view:?} {tab:?}"));
            schedule(app, super::pages::FIRST, 300);
        }
        _ => return Some(1),
    }
    None
}
