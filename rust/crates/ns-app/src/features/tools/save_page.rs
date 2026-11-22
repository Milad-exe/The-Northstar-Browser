//! "Save page as…" from the app menu (ipc/tabs.js `menu-save-page`).
//!
//! Electron saved "Web page, complete": the HTML plus a folder of the
//! resources it needs, so the page opens offline. The engine has no such
//! save, so the page is saved as one MHTML file (the DevTools protocol's
//! `Page.captureSnapshot`) — the same page with its resources, offline, in a
//! single file any Chromium browser opens.

use serde_json::json;

use crate::{
    app::{post, App},
    event::UserEvent,
    ipc::{Call, Reply},
};

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    (call.channel == "menu-save-page").then(|| save(app, call.from.window()))
}

/// The suggested file name: the page's host without `www.`.
pub fn file_name(url: &str) -> String {
    let host = url::Url::parse(url).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_default();
    let host = host.trim_start_matches("www.");
    format!("{}.mhtml", if host.is_empty() { "page" } else { host })
}

pub fn save(app: &mut App, w: u32) -> Reply {
    app.hide_overlay(w, "menu");
    let Some(win) = app.windows.get(&w) else { return Ok(json!(false)) };
    let Some(tab) = win.active.and_then(|a| win.tabs.get(&a)) else { return Ok(json!(false)) };
    if tab.view.is_none() || tab.ui {
        return Ok(json!(false));
    }
    let name = file_name(&tab.url);
    // The smoke run cannot click a system dialog: it "chooses" a file in its
    // own data folder.
    let path = if app.smoke {
        Some(app.state.data_dir.join(&name))
    } else {
        rfd::FileDialog::new()
            .set_title("Save page as")
            .set_file_name(&name)
            .add_filter("Web page, single file", &["mhtml"])
            .set_parent(&win.window)
            .save_file()
    };
    let Some(path) = path else { return Ok(json!(false)) };
    let id = app.next_seq();
    let proxy = app.proxy.clone();
    let view = app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).and_then(|t| t.view.as_ref());
    let Some(view) = view else { return Ok(json!(false)) };
    view.cdp("Page.captureSnapshot", json!({"format": "mhtml"}), move |r| {
        let ok = match r.as_ref().and_then(|v| v["data"].as_str()) {
            Some(data) => match std::fs::write(&path, data) {
                Ok(()) => true,
                Err(e) => {
                    log::warn!("save page: could not write {}: {e}", path.display());
                    false
                }
            },
            None => {
                log::warn!("save page: the page could not be captured");
                false
            }
        };
        post(&proxy, UserEvent::Feature("tools", "page-saved".into(), json!({"id": id, "ok": ok})));
    });
    crate::ipc::deferred(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn names() {
        assert_eq!(file_name("https://www.example.com/a/b"), "example.com.mhtml");
        assert_eq!(file_name("about:blank"), "page.mhtml");
    }
}
