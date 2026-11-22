//! Smoke steps for smaller behaviours: the default-browser offer, one
//! prompt for camera and microphone together, a dropped container's folder.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{call, finish, schedule, Smoke};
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
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

fn jar_dir(app: &App, id: &str) -> std::path::PathBuf {
    app.state.data_dir.join("engine").join(features::session::container_profile(id))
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
            return finish(smoke);
        }
        _ => return Some(1),
    }
    None
}
