//! Smoke steps for smaller behaviours: the default-browser offer.

use serde_json::{json, Value};

use super::{call, finish, Smoke};
use crate::{
    app::{App, Target},
    features::looks::default_browser,
};

pub const FIRST: usize = 500;
pub const LAST: usize = 529;

const STAND_IN: &str = "NORTHSTAR_DEFAULT_BROWSER";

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
            return finish(smoke);
        }
        _ => return Some(1),
    }
}
