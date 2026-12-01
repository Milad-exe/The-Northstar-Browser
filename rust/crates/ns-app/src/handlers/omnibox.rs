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
        // The search engine's suggestions for what is typed. Fetched here:
        // the chrome's own fetch is refused by the engines' CORS rules (its
        // origin is northstar://app). Only the known suggestion services,
        // and never for a private window or tab.
        "search-suggest" => {
            let url = call.str(0).to_string();
            let private = app.windows.get(&w).is_none_or(|x| x.private || x.active.and_then(|a| x.tabs.get(&a)).is_some_and(|t| t.private));
            if private || !is_suggest_url(&url) {
                return Some(Ok(json!("")));
            }
            let id = app.next_seq();
            let proxy = app.proxy.clone();
            std::thread::spawn(move || {
                let text = crate::net::get(&url, SUGGEST_TIMEOUT)
                    .send()
                    .and_then(|r| r.bytes(SUGGEST_MAX))
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .unwrap_or_else(|e| {
                        log::debug!("omnibox: suggestions: {e}");
                        String::new()
                    });
                crate::app::post(&proxy, crate::event::UserEvent::Answer(id, json!(text)));
            });
            crate::ipc::deferred(id)
        }
        _ => return None,
    })
}

const SUGGEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
const SUGGEST_MAX: u64 = 64 * 1024;

/// The suggestion services the chrome asks (renderer.js getSearchSuggestions).
fn is_suggest_url(url: &str) -> bool {
    ["https://suggestqueries.google.com/complete/search?", "https://duckduckgo.com/ac/?", "https://api.bing.com/osjson.aspx?"].iter().any(|p| url.starts_with(p))
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_suggestion_services() {
        assert!(super::is_suggest_url("https://duckduckgo.com/ac/?q=rust&type=list"));
        assert!(!super::is_suggest_url("https://duckduckgo.com/html/?q=rust"));
        assert!(!super::is_suggest_url("https://evil.example/complete/search?q=x"));
        assert!(!super::is_suggest_url("http://suggestqueries.google.com/complete/search?q=x"));
    }
}

fn forward(app: &mut App, w: u32, channel: &str, args: Vec<Value>) -> Reply {
    if let Some(win) = app.windows.get(&w) {
        win.emit(channel, &args);
    }
    Ok(Value::Null)
}
