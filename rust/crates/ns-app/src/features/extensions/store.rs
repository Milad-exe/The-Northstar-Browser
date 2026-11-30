//! The extension store's own buttons (electron-chrome-web-store's main
//! side, ported): on the store's pages assets/page/webstore.js answers
//! `chrome.webstorePrivate` and `chrome.management` from here. "Add" asks
//! first (naming what the extension may do), then installs through the same
//! download as Settings' "install by id"; like every install, it applies
//! the next time the browser starts. Only a tab showing the store may use
//! these channels.

use std::collections::HashSet;

use serde_json::{json, Value};

use super::{find_idx, reg, remove, set_enabled, start_store_install, store_id};
use crate::{
    app::App,
    ipc::{Call, Reply, ViewKey},
};

const STORE_ORIGIN: &str = "https://chromewebstore.google.com/";

/// The page script for a web tab's main frame (it checks the origin itself).
pub const PAGE_SCRIPT: &str = include_str!("../../../assets/page/webstore.js");

/// What permissions an extension asks for, in words (extensions.js
/// PERMISSION_WARNINGS / describePermissions).
const WARNINGS: &[(&str, &str)] = &[
    ("debugger", "Read and change everything on every site, including your passwords"),
    ("proxy", "Route all of your traffic through a server it chooses"),
    ("history", "Read and change your browsing history"),
    ("tabs", "Read the address and title of every tab"),
    ("bookmarks", "Read and change your bookmarks"),
    ("tabCapture", "Capture the contents of a tab you invoke it on"),
    ("desktopCapture", "Capture your screen"),
    ("cookies", "Read and change cookies for the sites it can access"),
    ("downloads", "Manage your downloads"),
    ("management", "Manage your other extensions"),
    ("identity", "Sign you in to services through a web page"),
    ("nativeMessaging", "Talk to programs installed on your computer"),
    ("clipboardRead", "Read what you copy"),
    ("geolocation", "Know your location"),
    ("notifications", "Show notifications"),
    ("declarativeNetRequest", "Block or change network requests"),
    ("declarativeNetRequestWithHostAccess", "Block or change network requests"),
];

pub fn describe_permissions(m: &Value) -> Vec<String> {
    let strs = |v: &Value| -> Vec<String> { v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default() };
    let perms = strs(&m["permissions"]);
    let mut hosts = strs(&m["host_permissions"]);
    hosts.extend(perms.iter().filter(|p| *p == "<all_urls>" || p.contains("://")).cloned());
    for cs in m["content_scripts"].as_array().into_iter().flatten() {
        hosts.extend(strs(&cs["matches"]));
    }
    let mut out = Vec::new();
    let everywhere = hosts.iter().any(|h| h == "<all_urls>" || ["*://*/", "http://*/", "https://*/"].iter().any(|p| h.starts_with(p)));
    if everywhere {
        out.push("Read and change your data on every website".to_string());
    } else if !hosts.is_empty() {
        let mut names: Vec<String> = Vec::new();
        for h in &hosts {
            let n = h.split_once("://").map(|(_, r)| r).unwrap_or(h).split('/').next().unwrap_or("").to_string();
            if !names.contains(&n) {
                names.push(n);
            }
        }
        out.push(if names.len() > 3 {
            format!("Read and change your data on {} and {} more sites", names[..3].join(", "), names.len() - 3)
        } else {
            format!("Read and change your data on {}", names.join(", "))
        });
    }
    let mut seen = HashSet::new();
    for (p, text) in WARNINGS {
        if perms.iter().any(|x| x == p) && seen.insert(*text) {
            out.push(text.to_string());
        }
    }
    out
}

/// The sender is a tab showing the store.
fn from_store(app: &App, call: &Call) -> bool {
    let ViewKey::Tab(w, i) = call.from else { return false };
    let url = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default();
    url.starts_with(STORE_ORIGIN)
}

/// "Add “name”?" — true when the user says yes (the smoke run always does).
fn confirm(app: &App, w: u32, title: &str, detail: &str, yes: &str) -> bool {
    if app.smoke() {
        return true;
    }
    let mut d = rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Info)
        .set_title(title)
        .set_description(detail)
        .set_buttons(rfd::MessageButtons::OkCancelCustom(yes.into(), "Cancel".into()));
    if let Some(win) = app.windows.get(&w) {
        d = d.set_parent(&win.window);
    }
    // (rfd names the chosen custom button; some systems answer Ok for it.)
    match d.show() {
        rfd::MessageDialogResult::Custom(s) => s == yes,
        rfd::MessageDialogResult::Ok => true,
        _ => false,
    }
}

fn status(app: &mut App, id: &str) -> &'static str {
    match find_idx(app, id) {
        Some(n) if reg(app)[n].enabled => "enabled",
        Some(_) => "disabled",
        None => "installable",
    }
}

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let name = call.channel.strip_prefix("webstore:")?;
    if !from_store(app, call) {
        log::warn!("extensions: refused {} from {:?} (not the store)", call.channel, call.from);
        return Some(Err("not the store".into()));
    }
    let w = call.from.window();
    Some(Ok(match name {
        "version" => json!({"version_number": ns_engine::chromium_version(), "app_name": "Northstar"}),
        "status" => json!(status(app, call.str(0))),
        "begin-install" => {
            let d = call.arg(0);
            let Some(id) = d["id"].as_str().and_then(store_id) else {
                return Some(Ok(json!({"ok": false, "error": "That is not an extension id."})));
            };
            if status(app, &id) != "installable" {
                return Some(Ok(json!({"ok": false, "error": "Already added."})));
            }
            let manifest: Value = d["manifest"].as_str().and_then(|m| serde_json::from_str(m).ok()).unwrap_or(Value::Null);
            let shown = d["localizedName"].as_str().filter(|s| !s.is_empty()).or(manifest["name"].as_str()).unwrap_or("this extension").to_string();
            let lines = describe_permissions(&manifest);
            let mut detail = if lines.is_empty() {
                "It asks for no special permissions.".to_string()
            } else {
                format!("It will be able to:\n{}", lines.iter().map(|l| format!("•  {l}")).collect::<Vec<_>>().join("\n"))
            };
            detail.push_str("\n\nIt takes effect the next time Northstar starts.");
            if !confirm(app, w, &format!("Add “{shown}”?"), &detail, "Add extension") {
                return Some(Ok(json!({"ok": false, "canceled": true})));
            }
            return Some(crate::ipc::deferred(start_store_install(app, id)));
        }
        "get-all" => {
            let rows: Vec<Value> = reg(app)
                .iter()
                .filter_map(|e| {
                    let id = e.id.clone()?;
                    Some(json!({"id": id, "name": e.name, "version": e.version, "description": e.description, "enabled": e.enabled, "type": "extension", "installType": "normal", "mayDisable": true, "isApp": false}))
                })
                .collect();
            json!(rows)
        }
        "set-enabled" => json!(set_enabled(app, call.str(0), call.arg(1).as_bool().unwrap_or(true))),
        "uninstall" => {
            let id = call.str(0).to_string();
            let Some(n) = find_idx(app, &id) else { return Some(Ok(json!(false))) };
            let shown = reg(app)[n].name.clone();
            if !confirm(app, w, &format!("Remove “{shown}”?"), "It goes the next time Northstar starts.", "Remove") {
                return Some(Ok(json!(false)));
            }
            json!(remove(app, &id))
        }
        other => {
            log::debug!("extensions: unknown store call {other}");
            Value::Null
        }
    }))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    #[test]
    fn permissions_in_words() {
        let m = json!({"permissions": ["tabs", "storage", "cookies"], "host_permissions": ["https://a.com/*"], "content_scripts": [{"matches": ["https://b.org/*"]}]});
        assert_eq!(super::describe_permissions(&m), vec!["Read and change your data on a.com, b.org", "Read the address and title of every tab", "Read and change cookies for the sites it can access"]);
        let all = json!({"content_scripts": [{"matches": ["<all_urls>"]}]});
        assert_eq!(super::describe_permissions(&all), vec!["Read and change your data on every website"]);
        assert!(super::describe_permissions(&json!({})).is_empty());
    }
}
