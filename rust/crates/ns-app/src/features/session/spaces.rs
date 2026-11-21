//! Spaces: create/delete/reorder/switch, profile edits, and which WebView2
//! profile (cookie jar) each space's tabs use. Port of the space half of
//! ipc/tabs.js + features/profiles.js.

use ns_store::profiles::ProfilePatch;
use serde_json::{json, Value};

use super::{folders, opt_str};
use crate::{
    app::{App, Target},
    ipc::{Call, Reply},
};

/// A stable WebView2 profile name for a jar (`c:<container>` / `s:<space>`).
/// WebView2 accepts letters, digits and a few separators; anything else
/// becomes `-`.
pub fn profile_name(jar: &str) -> String {
    let body: String = jar.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' { c } else { '-' }).collect();
    format!("ns-{body}")
}

/// The WebView2 profile of container `id`'s jar — the same one a space bound
/// to that container uses (`jar_of` → `c:<id>`), so they share sign-ins.
pub fn container_profile(id: &str) -> String {
    profile_name(&format!("c:{id}"))
}

/// Open `url` in a new tab on container `id`'s jar; a container that is gone
/// gives way to a fresh one for the site (ipc/tabs.js tab:openInContainer).
pub fn open_in_container(app: &mut App, w: u32, id: Option<&str>, url: &str) -> Option<u32> {
    let url = ns_core::url_security::sanitize_url(Some(url));
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return None;
    }
    let space = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_else(|| "1".into());
    let id = match id.filter(|i| app.state.store.containers.meta(i).is_some()) {
        Some(i) => i.to_string(),
        None => app.state.store.containers.instance_for_host(&url, &space).id,
    };
    let opener = app.windows.get(&w).and_then(|x| x.active);
    let opts = crate::app::TabOpts { active: true, opener, profile: Some(container_profile(&id)), container: Some(id), ..Default::default() };
    app.create_tab(w, &url, opts)
}

/// Recompute space → profile for every space, and (once) hand the shell the
/// lookup it uses when it builds a tab view.
pub fn install_profiles(app: &mut App) {
    let store = &app.state.store;
    let mut map = std::collections::HashMap::new();
    for p in store.profiles.list() {
        let name = store.profiles.partition_for(&p.id, &store.containers).map(|_| profile_name(&store.profiles.jar_of(&p.id)));
        map.insert(p.id, name);
    }
    *app.ext.session.profile_map.borrow_mut() = map;
    if app.space_profile.is_none() {
        let m = app.ext.session.profile_map.clone();
        app.space_profile = Some(Box::new(move |ws: &str| m.borrow().get(ws).cloned().flatten()));
    }
}

pub(super) fn broadcast_profiles(app: &App) {
    for win in app.windows.values() {
        win.emit("profiles:changed", &[]);
    }
}

/// Switch window `w` to space `id` in place (WindowManager.switchWorkspace).
pub fn switch(app: &mut App, w: u32, id: &str) {
    if app.windows.get(&w).map(|x| x.workspace == id).unwrap_or(true) {
        return;
    }
    app.switch_workspace(w, id);
    if let Some(win) = app.windows.get(&w) {
        // These are per space: the bookmark bar and the Essentials reload.
        win.emit("bookmarks-changed", &[]);
        win.emit("essentials-changed", &[]);
    }
    super::sync(app);
}

/// A space's jar changed: its open tabs move onto it. Views are dropped (the
/// tab stays, lazy) and the visible one is rebuilt on the new profile.
fn rebind_space(app: &mut App, id: &str) {
    let ids: Vec<u32> = app.windows.keys().copied().collect();
    for w in ids {
        let Some(win) = app.windows.get_mut(&w) else { continue };
        let active = win.active;
        let mut slept = Vec::new();
        for (i, t) in win.tabs.iter_mut() {
            if t.workspace == id && !t.private && t.view.is_some() {
                t.view = None;
                t.loading = false;
                if Some(*i) != active {
                    slept.push(*i);
                }
            }
        }
        for i in slept {
            win.emit("tab-slept", &[json!({"index": i})]);
        }
        app.ensure_active_view(w);
    }
}

fn delete(app: &mut App, w: u32, id: &str) -> bool {
    if id == "1" || app.state.store.profiles.list().len() <= 1 || app.state.store.profiles.meta(id).is_none() {
        return false;
    }
    let Some(other) = app.state.store.profiles.list().into_iter().find(|p| p.id != id).map(|p| p.id) else { return false };
    // Every window, not only the sender: a tab left in a deleted space would
    // be unreachable.
    let ids: Vec<u32> = app.windows.keys().copied().collect();
    for x in ids {
        if app.windows.get(&x).map(|y| y.workspace == id).unwrap_or(false) {
            switch(app, x, &other);
        }
        let Some(win) = app.windows.get_mut(&x) else { continue };
        for idx in win.tabs_in_workspace(id) {
            win.remove_tab(idx);
        }
        // Nothing can be reopened into a space that no longer exists.
        win.closed.retain(|c| c.workspace != id);
        folders::drop_workspace(&mut win.folders, id);
        app.emit_folders(x);
    }
    let _ = w;
    let ok = app.state.store.profiles.remove(id).is_some();
    if ok {
        install_profiles(app);
        broadcast_profiles(app);
    }
    ok
}

fn patch_of(v: &Value) -> ProfilePatch {
    let o = v.as_object();
    let has = |k: &str| o.map(|m| m.contains_key(k)).unwrap_or(false);
    ProfilePatch {
        name: v["name"].as_str().map(String::from),
        emoji: has("emoji").then(|| v["emoji"].as_str().unwrap_or("").to_string()),
        theme: has("theme").then(|| opt_str(&v["theme"])),
        container: has("container").then(|| opt_str(&v["container"])),
    }
}

pub fn route(app: &mut App, _target: &Target, call: &Call, w: u32) -> Option<Reply> {
    let r = match call.channel.as_str() {
        "tab:openInContainer" => {
            let id = call.arg(0).as_str().map(String::from).or_else(|| call.arg(0).as_u64().map(|n| n.to_string()));
            Ok(serde_json::json!(open_in_container(app, w, id.as_deref(), call.str(1))))
        }
        "workspaces:switch" => {
            let id = opt_str(call.arg(0)).unwrap_or_else(|| "1".into());
            if app.state.store.profiles.meta(&id).is_some() {
                switch(app, w, &id);
            }
            Ok(Value::Null)
        }
        "workspaces:create" => {
            let p = app.state.store.profiles.create(None);
            install_profiles(app);
            broadcast_profiles(app);
            switch(app, w, &p.id);
            Ok(serde_json::to_value(p).unwrap_or(Value::Null))
        }
        "workspaces:reorder" => {
            let ids: Vec<String> = call.arg(0).as_array().map(|a| a.iter().filter_map(opt_str).collect()).unwrap_or_default();
            let ok = app.state.store.profiles.reorder(&ids);
            if ok {
                broadcast_profiles(app);
            }
            Ok(json!(ok))
        }
        "workspaces:delete" => {
            let id = opt_str(call.arg(0)).unwrap_or_default();
            Ok(json!(delete(app, w, &id)))
        }
        "profiles:rename" => {
            let id = opt_str(call.arg(0)).unwrap_or_default();
            let p = app.state.store.profiles.rename(&id, call.str(1));
            broadcast_profiles(app);
            Ok(p.and_then(|p| serde_json::to_value(p).ok()).unwrap_or(Value::Null))
        }
        "profiles:update" => {
            let id = opt_str(call.arg(0)).unwrap_or_default();
            let patch = patch_of(call.arg(1));
            let jar_changed = patch.container.is_some();
            let p = app.state.store.profiles.update(&id, &patch);
            broadcast_profiles(app);
            if jar_changed && p.is_some() {
                install_profiles(app);
                rebind_space(app, &id);
            }
            Ok(p.and_then(|p| serde_json::to_value(p).ok()).unwrap_or(Value::Null))
        }
        _ => return None,
    };
    Some(r)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_names_are_safe_and_stable() {
        assert_eq!(profile_name("c:5"), "ns-c-5");
        assert_eq!(profile_name("s:12"), "ns-s-12");
        assert_eq!(profile_name("c:a b/é"), "ns-c-a-b--");
    }
    #[test]
    fn patch_only_touches_named_fields() {
        let p = patch_of(&json!({"name": "Work"}));
        assert_eq!(p.name.as_deref(), Some("Work"));
        assert!(p.emoji.is_none() && p.theme.is_none() && p.container.is_none());
        let p = patch_of(&json!({"emoji": "", "container": null, "theme": "dusk"}));
        assert_eq!(p.emoji.as_deref(), Some(""));
        assert_eq!(p.container, Some(None));
        assert_eq!(p.theme, Some(Some("dusk".into())));
    }
}
