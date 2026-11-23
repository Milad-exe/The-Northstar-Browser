//! Smoke steps for extensions while they run: the toolbar shows the badge
//! and title the seed extension sets (for the page's tab, and its global
//! ones elsewhere), and the side panel follows what it sets.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{call, schedule, wait_for, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    features::layout,
};

pub const FIRST: usize = 600;
pub const LAST: usize = 639;

/// Tells the seed extension (through its content script) to change things.
const PAGE: &str = "<!doctype html><title>Smoke extension page</title><script>window.seed = (m) => document.dispatchEvent(new CustomEvent('ns-seed', { detail: m }));</script>";

#[derive(Default)]
struct Run {
    tab: u32,
    id: String,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

/// The seed's toolbar row as window `w`'s chrome would get it.
fn seed_action(app: &mut App, target: &Target, w: u32) -> Value {
    let state = call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.getState")]);
    let id = RUN.with(|r| r.borrow().id.clone());
    state["actions"].as_array().and_then(|a| a.iter().find(|x| x["id"] == json!(id)).cloned()).unwrap_or_default()
}

/// Ask the seed extension for `msg` from the test page.
fn seed(app: &App, w: u32, msg: &str) {
    let t = RUN.with(|r| r.borrow().tab);
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
        let _ = v.evaluate_script(&format!("window.seed({})", json!(msg)));
    }
}

/// What the toolbar would show, without asking it (the waits run often).
fn live(app: &App, w: u32) -> Value {
    let id = RUN.with(|r| r.borrow().id.clone());
    crate::features::extensions::live::state_for(app, w, &id).unwrap_or_default()
}

fn side_url(app: &App, w: u32) -> String {
    app.windows.get(&w).and_then(|x| x.overlays.get(layout::side_panel::PAGE)).and_then(|o| o.view.url().ok()).unwrap_or_default()
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    match n {
        600 => {
            static ROUTES: &[(&str, &str)] = &[("/ext.html", PAGE)];
            let base = super::pages::serve(ROUTES);
            let t = app.create_tab(w, &format!("{base}/ext.html"), TabOpts { active: true, ..Default::default() })?;
            let dir = app.state.data_dir.join("smoke-seed-ext");
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.tab = t;
                r.id = crate::features::extensions::unpacked_id_pub(&dir.to_string_lossy());
            });
            // The toolbar has been asked for: the live views run.
            seed_action(app, target, w);
            schedule(app, 601, 2500);
        }
        601 => {
            seed(app, w, "live");
            wait_for(app, smoke, 602, 15_000, move |app, _| live(app, w)["text"] == json!("T"));
        }
        602 => {
            let a = seed_action(app, target, w);
            smoke.check(
                "a badge and title an extension sets at run time show in the toolbar",
                a["title"] == json!("Seed live") && a["text"] == json!("T") && a["color"] == json!("rgba(0,170,119,1)"),
                &a,
            );
            super::shot(app, w, "60-extension-badge");
            app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            wait_for(app, smoke, 603, 10_000, move |app, _| live(app, w)["text"] == json!("7"));
        }
        603 => {
            let a = seed_action(app, target, w);
            smoke.check("a tab without its own badge shows the extension's global one", a["text"] == json!("7") && a["title"] == json!("Seed live"), &a);
            // Back on the page, which has the extension set a side panel path
            // and the click behaviour.
            let t = RUN.with(|r| r.borrow().tab);
            app.activate(w, t);
            seed(app, w, "panel");
            wait_for(app, smoke, 604, 10_000, move |app, _| live(app, w)["panel"]["path"] == json!("panel2.html"));
        }
        604 => {
            let id = RUN.with(|r| r.borrow().id.clone());
            let behaviour = call(app, target, w, "side-panel-behavior-get", vec![]);
            smoke.check("setPanelBehavior gives the toolbar click to the side panel", behaviour.as_array().is_some_and(|a| a.contains(&json!(id))), &behaviour);
            let r = call(app, target, w, "side-panel-open-for", vec![json!(id)]);
            smoke.check("the side panel opens", r["ok"] == true, &r);
            wait_for(app, smoke, 605, 8_000, move |app, _| side_url(app, w).ends_with("/panel2.html"));
        }
        605 => {
            let url = side_url(app, w);
            smoke.check("and shows the page the extension set with setOptions", url.ends_with("/panel2.html"), &url);
            layout::side_panel::close(app, w);
            schedule(app, super::real_input::FIRST, 300);
            return None;
        }
        _ => return Some(1),
    }
    None
}
