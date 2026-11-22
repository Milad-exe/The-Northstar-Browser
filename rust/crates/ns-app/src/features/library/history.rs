//! Browsing history: recording visits as tabs navigate (features/tabs.js
//! addToHistory / updateHistoryTitle) and the history channels
//! (ipc/history.js, settings-clear-history, clear-browsing-data).

use serde_json::{json, Value};

use super::{emit_chromes, is_recordable, space_of};
use crate::{
    app::App,
    ipc::{Call, Reply},
};

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let space = space_of(app, &call.from);
    Some(match call.channel.as_str() {
        "history-get" => {
            let list = app.state.store.history_for(&space).load_history();
            Ok(serde_json::to_value(list).unwrap_or_else(|_| json!([])))
        }
        "history-search" => {
            let q = call.str(0).to_string();
            let limit = limit_arg(call.arg(1));
            if q.trim().is_empty() {
                return Some(Ok(json!([])));
            }
            let list = app.state.store.history_for(&space).search(&q, limit);
            Ok(serde_json::to_value(list).unwrap_or_else(|_| json!([])))
        }
        "remove-history-entry" => {
            let url = call.str(0).to_string();
            let ts = call.arg(1).as_str().map(String::from);
            Ok(json!(app.state.store.history_for(&space).remove(&url, ts.as_deref())))
        }
        "settings-clear-history" => Ok(json!(clear_history_since(app, &space, 0))),
        // clear-browsing-data is answered by the looks area (history + cache + cookies).
        _ => return None,
    })
}

/// `history-search`'s optional limit (default 50, as in ipc/history.js).
fn limit_arg(v: &Value) -> usize {
    match v.as_f64() {
        Some(n) if n.is_finite() && n >= 0.0 => n as usize,
        _ => 50,
    }
}

/// Drop a Space's visits newer than `since_ms` (0 = all). Persists now:
/// deletion is a privacy action.
pub fn clear_history_since(app: &mut App, space: &str, since_ms: i64) -> bool {
    app.state.store.history_for(space).clear_since(since_ms)
}

/// clear-browsing-data `{range, types}`: the history half (the time range
/// applies to it); other types are reported and left to their owners.
fn clear_browsing_data(app: &mut App, space: &str, payload: &Value) -> Value {
    let range = payload["range"].as_str().unwrap_or("all");
    let types = &payload["types"];
    let since = since_for_range(range, ns_store::util::now_ms());
    let mut ok = true;
    if types["history"].as_bool().unwrap_or(false) {
        ok &= clear_history_since(app, space, since);
    }
    for t in ["downloads", "cache", "cookies"] {
        if types[t].as_bool().unwrap_or(false) {
            log::info!("clear-browsing-data: {t} is not cleared by the library area");
        }
    }
    emit_chromes(app, "browsing-data-cleared", &[]);
    if ok {
        json!({"ok": true})
    } else {
        json!({"ok": false, "error": "history could not be written"})
    }
}

/// The start of a clear-browsing-data range (0 = everything).
pub fn since_for_range(range: &str, now_ms: i64) -> i64 {
    let span: i64 = match range {
        "hour" => 3_600_000,
        "day" => 86_400_000,
        "week" => 604_800_000,
        "month" => 2_419_200_000,
        _ => return 0,
    };
    now_ms - span
}

/// A tab committed a new URL: record the visit (non-private, web pages only).
pub fn visited(app: &mut App, w: u32, i: u32, url: &str) {
    let Some(space) = recording_space(app, w, i) else { return };
    if !is_recordable(url) {
        return;
    }
    // The page title isn't known yet; an empty one keeps the title of an
    // earlier visit, and `titled` fills it in.
    app.state.store.history_for(&space).add(url, "", None, None);
}

/// A tab's page reported its title: learn it for the visit.
pub fn titled(app: &mut App, w: u32, i: u32, title: &str) {
    let Some(space) = recording_space(app, w, i) else { return };
    let Some(url) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()) else { return };
    if !is_recordable(&url) || title.trim().is_empty() {
        return;
    }
    app.state.store.history_for(&space).update_title(&url, title, None);
}

/// A page popup committed an address or named its page: recorded as the
/// tab that opened it would be (never from a private tab).
pub fn popup_visit(app: &mut App, d: &Value) {
    let (w, i) = (d["w"].as_u64().unwrap_or(0) as u32, d["i"].as_u64().unwrap_or(0) as u32);
    let Some(space) = recording_space(app, w, i) else { return };
    let url = d["url"].as_str().unwrap_or("");
    if !is_recordable(url) {
        return;
    }
    let history = app.state.store.history_for(&space);
    match d["title"].as_str() {
        Some(t) if !t.trim().is_empty() => {
            history.update_title(url, t, None);
        }
        Some(_) => {}
        None => history.add(url, "", None, None),
    }
}

/// The tab's Space, or `None` when nothing may be recorded for it.
fn recording_space(app: &App, w: u32, i: u32) -> Option<String> {
    let win = app.windows.get(&w)?;
    let t = win.tabs.get(&i)?;
    if win.private || t.private {
        return None;
    }
    Some(t.workspace.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(since_for_range("all", 10_000_000_000), 0);
        assert_eq!(since_for_range("bogus", 10_000_000_000), 0);
        assert_eq!(since_for_range("hour", 10_000_000_000), 10_000_000_000 - 3_600_000);
        assert_eq!(since_for_range("month", 10_000_000_000), 10_000_000_000 - 2_419_200_000);
    }

    #[test]
    fn limits() {
        assert_eq!(limit_arg(&Value::Null), 50);
        assert_eq!(limit_arg(&json!(12)), 12);
        assert_eq!(limit_arg(&json!(-1)), 50);
        assert_eq!(limit_arg(&json!("x")), 50);
    }
}
