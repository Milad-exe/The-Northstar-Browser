//! The omnibox suggestions overlay.

use serde_json::{json, Value};

use crate::{
    app::{App, Target},
    ipc::{Call, Reply},
    window::Bounds,
};

pub(super) fn route(app: &mut App, _target: &Target, call: &Call, w: u32) -> Option<Reply> {
    let ch = call.channel.as_str();
    Some(match ch {
        // ── Omnibox suggestions overlay ──────────────────────────────────────
        "suggestions-open" | "suggestions-update" => {
            let p = call.arg(0);
            let bounds = &p["bounds"];
            let (l, t, wd) = (bounds["left"].as_f64().unwrap_or(0.0), bounds["top"].as_f64().unwrap_or(0.0), bounds["width"].as_f64().unwrap_or(400.0));
            const PAD_X: f64 = 20.0;
            const PANEL_H: f64 = 8.0 * 38.0 + 26.0 + 8.0;
            let b = Bounds { x: (l - PAD_X).floor(), y: t.floor().max(0.0), w: (wd + PAD_X * 2.0).floor(), h: PANEL_H };
            let data = json!({"items": p["items"], "activeIndex": p["activeIndex"], "query": p["query"], "engine": p["engine"]});
            let first = !app.overlay_visible(w, "suggestions");
            if first {
                app.show_overlay(w, "suggestions", b, 0);
                if let Some(win) = app.windows.get(&w) {
                    win.emit("suggestions-created", &[]);
                }
            }
            app.overlay_emit(w, "suggestions", "suggestions-data", vec![data]);
            Ok(json!(true))
        }
        "suggestions-close" => {
            app.hide_overlay(w, "suggestions");
            Ok(Value::Null)
        }
        "suggestions-select" => forward(app, w, "suggestion-selected", call.args.clone()),
        "suggestions-hover" => forward(app, w, "suggestion-hover", call.args.clone()),
        "suggestions-pointer-down" => forward(app, w, "suggestions-pointer-down", vec![]),
        _ => return None,
    })
}

fn forward(app: &mut App, w: u32, channel: &str, args: Vec<Value>) -> Reply {
    if let Some(win) = app.windows.get(&w) {
        win.emit(channel, &args);
    }
    Ok(Value::Null)
}
