//! Feature area: looks — themes on every surface, the theme popup, and the
//! Settings page's own channels. See features/mod.rs for the hook contract.
//!
//! - `theme`  — resolving a surface's theme and painting it (theme-runtime.js)
//! - `editor` — user themes, the theme popup, a space's own theme
//! - `prefs`  — engines, language, zoom, passwords, profiles, About
//! - `data`   — bookmark / password / history import and export
//! - `default_browser` — the default-browser status, offer and "Make default"

mod data;
pub mod default_browser;
mod editor;
mod prefs;

pub use prefs::origin_of;
mod theme;

use crate::{
    app::{App, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
};

/// Per-process state for this area (lives at `app.ext.looks`).
#[derive(Default)]
pub struct State {
    rt: theme::Runtime,
    /// The first-run import offer was considered this run.
    import_checked: bool,
}

/// Answer a channel this area owns, or `None` to let others try.
pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    // A space switch arrives as some other area's (or the shell's) call; the
    // next call after it is where its surfaces get re-resolved.
    theme::sync_spaces(app);
    editor::route(app, call).or_else(|| prefs::route(app, call)).or_else(|| data::route(app, call))
}

/// Every non-IPC event, just before the shell handles it.
pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    if let UserEvent::Feature("looks", kind, d) = ev {
        if kind == "import-prompt" {
            import_prompt(app, d);
        }
    }
    theme::sync_spaces(app);
    if let UserEvent::LoadFinished(key, _) = ev {
        // A fresh document: whatever was on the last one is gone.
        theme::paint_view(app, key, true);
    }
}

/// A view was just built (tab, chrome or overlay): give it the palette now,
/// before its first document paints.
pub fn on_view_created(app: &mut App, key: &ViewKey) {
    theme::paint_view(app, key, false);
    if let ViewKey::Chrome(w) = key {
        let ws = app.windows.get(w).map(|x| x.workspace.clone()).unwrap_or_default();
        app.ext.looks.rt.spaces.insert(*w, ws);
    }
}

/// A window's chrome finished loading (before its first tab is made).
pub fn on_window_ready(app: &mut App, _target: &Target, w: u32) {
    // First launch: open Settings > Import once, the way other browsers offer
    // import — only if there is another browser to import from. Detection
    // reads other browsers' files, so it runs off the UI thread.
    if app.smoke() || app.ext.looks.import_checked || app.state.get("importPrompted").as_bool() == Some(true) {
        return;
    }
    app.ext.looks.import_checked = true;
    let proxy = app.proxy.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1400));
        let found = ns_store::browser_import::sources().len();
        crate::app::post(&proxy, UserEvent::Feature("looks", "import-prompt".into(), serde_json::json!({"w": w, "found": found})));
    });
}

fn import_prompt(app: &mut App, d: &serde_json::Value) {
    if d["found"].as_u64().unwrap_or(0) > 0 {
        let w = d["w"].as_u64().map(|x| x as u32).filter(|w| app.windows.contains_key(w)).or_else(|| app.windows.keys().next().copied());
        if let Some(w) = w {
            // In front only while the window is as it opened (one blank tab):
            // the detection takes a few seconds, and a tab jumping in front
            // took the keyboard from someone already typing an address.
            let untouched = app.windows.get(&w).is_some_and(|x| {
                x.tabs.len() == 1 && x.tabs.values().all(|t| crate::features::session::snapshot::is_blank(&t.url))
            });
            app.create_tab(w, "settings/import", crate::app::TabOpts { active: untouched, ..Default::default() });
        }
    }
    app.state.set("importPrompted", serde_json::json!(true));
}

/// The script that gives a new view of window `w` its theme before its
/// page's own scripts run.
pub fn first_paint(w: u32) -> String {
    theme::first_paint(w)
}

/// A window is about to be made: resolve the theme its first views wear.
pub fn prepare_window(app: &mut App, w: u32) {
    theme::prepare_window(app, w);
}

/// The background a view shows where its document paints nothing, when the
/// theme set one (`None`: the engine's own white).
#[cfg(feature = "dev")]
pub fn view_background(app: &App, key: &ViewKey) -> Option<String> {
    app.ext.looks.rt.bg.get(key).cloned().flatten()
}

/// Roughly once a second, on the UI thread.
pub fn on_tick(app: &mut App, _target: &Target) {
    theme::sync_spaces(app);
    theme::prune(app);
}

/// This area's hooks (features/mod.rs `AREAS`).
pub struct Area;

impl super::Feature for Area {
    fn route(&self, app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
        route(app, target, call)
    }

    fn on_event(&self, app: &mut App, target: &Target, ev: &UserEvent) {
        on_event(app, target, ev)
    }

    fn on_view_created(&self, app: &mut App, key: &ViewKey) {
        on_view_created(app, key)
    }

    fn on_window_ready(&self, app: &mut App, target: &Target, w: u32) {
        on_window_ready(app, target, w)
    }

    fn on_tick(&self, app: &mut App, target: &Target) {
        on_tick(app, target)
    }

    fn on_setting(&self, app: &mut App, key: &str, value: &serde_json::Value) {
        editor::on_setting(app, key, value);
        prefs::on_setting(app, key, value);
    }
}
