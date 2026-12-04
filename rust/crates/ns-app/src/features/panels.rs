//! Feature area: panels — downloads, find in page, site info, permissions,
//! the web page context menu, the tab hover card and page actions.
//! See features/mod.rs for the hook contract.

mod com;
mod ctx;
mod downloads;
mod find;
mod menu_rows;
mod perms;
mod popups;
mod siteinfo;
mod util;

pub use find::step as find_step;

use std::collections::HashMap;

use crate::{
    app::{App, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
};

/// Per-process state for this area (lives at `app.ext.panels`).
#[derive(Default)]
pub struct State {
    downloads: downloads::Downloads,
    find: HashMap<u32, find::Find>,
    site: HashMap<u32, siteinfo::Site>,
    perms: perms::Perms,
    menu: HashMap<u32, ctx::Owner>,
    hover: HashMap<u32, popups::Hover>,
    thumbs: popups::Thumbs,
    com: com::Com,
}

/// The next download from tab (w, i) asks where to save.
#[cfg(feature = "dev")]
pub fn prompt_next_download(w: u32, i: u32) {
    com::prompt_next(w, i);
}

/// Answer a channel this area owns, or `None` to let others try.
pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    match call.channel.as_str() {
        // Observed, not answered: the shell still handles these.
        "window-click" | "content-view-click" => {
            siteinfo::note_click_away(app, call.from.window());
            None
        }
        "switchTab" if matches!(call.from, ViewKey::Chrome(_)) => {
            popups::capture_active(app, call.from.window());
            None
        }
        _ => downloads::route(app, call)
            .or_else(|| find::route(app, call))
            .or_else(|| siteinfo::route(app, call))
            .or_else(|| perms::route(app, call))
            .or_else(|| ctx::route(app, target, call))
            .or_else(|| popups::route(app, call)),
    }
}

/// Every non-IPC event, just before the shell handles it.
pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    match ev {
        UserEvent::Feature("panels", kind, d) => match kind.as_str() {
            "engine-download" => com::engine_download(&mut app.ext.panels.com, d, &app.proxy),
            "dl-start" | "dl-progress" | "dl-state" => downloads::on_feature(app, kind, d),
            "find-result" | "find-js" => find::on_feature(app, kind, d),
            "site-cookies" => siteinfo::on_cookies(app, d),
            "video-frame" => ctx::on_frame(app, d),
            "perm-request" => perms::on_request(app, d),
            "perm-anchor" => {
                let w = d["w"].as_u64().unwrap_or(0) as u32;
                perms::present(app, w, d["id"].as_u64().unwrap_or(0), &d["at"]);
            }
            "ctx-request" => ctx::on_request(app, d),
            // The mouse went from the chrome onto the page: the chrome's
            // hover label and hover looks go (its document saw no pointer leave).
            "pointer-on-page" => {
                let w = d["w"].as_u64().unwrap_or(0) as u32;
                if let Some(win) = app.windows.get(&w) {
                    win.chrome.pointer_left();
                    if let Err(e) = win.chrome.evaluate_script("window.Northstar && window.Northstar.hoverLabel && window.Northstar.hoverLabel.hide()") {
                        log::debug!("panels: hiding the hover label: {e}");
                    }
                }
            }
            "thumb" => popups::on_thumb(app, d),
            "save-as" => {
                // A modal Save dialog over the window; the download waits.
                let w = d["w"].as_u64().unwrap_or(0) as u32;
                let mut dlg = rfd::FileDialog::new()
                    .set_title("Save as")
                    .set_directory(d["dir"].as_str().unwrap_or(""))
                    .set_file_name(d["name"].as_str().unwrap_or("download"));
                if let Some(win) = app.windows.get(&w) {
                    dlg = dlg.set_parent(&win.window);
                }
                // The smoke run cannot click a system dialog: it "chooses" a
                // file in its own data folder.
                let chosen = if app.smoke() { Some(app.state.data_dir.join("saved-as.html")) } else { dlg.save_file() };
                com::save_as_answer(&mut app.ext.panels.com, d["key"].as_u64().unwrap_or(0), chosen, &app.proxy);
            }
            other => log::debug!("panels: unknown event {other}"),
        },
        UserEvent::Shortcut(from, chord) if crate::shortcuts::action_for(chord) == Some("find") => {
            find::open(app, from.window());
        }
        UserEvent::LoadStarted(key @ ViewKey::Tab(..)) => perms::on_navigate(app, key),
        UserEvent::LoadFinished(ViewKey::Overlay(w, name), _) if name == "siteinfo" => siteinfo::on_loaded(app, *w),
        _ => {}
    }
}

/// A view was just built (tab, chrome or overlay).
pub fn on_view_created(app: &mut App, key: &ViewKey) {
    if let ViewKey::Tab(w, i) = key {
        if let Some(v) = app.windows.get(w).and_then(|x| x.tabs.get(i)).and_then(|t| t.view.as_ref()) {
            com::attach_tab(v, *w, *i, app.proxy.clone());
        }
    }
}

/// The permission request the doorhanger in window `w` shows (0 = none).
#[cfg(feature = "dev")]
pub fn pending_permission(app: &App, w: u32) -> u64 {
    app.ext.panels.perms.showing.get(&w).map(|s| s.0).unwrap_or(0)
}

/// Whether a site may use a managed permission in a tab now (perms::allows).
pub fn site_allows(app: &mut App, w: u32, i: u32, origin: &str, name: &str, private: bool) -> bool {
    perms::allows(app, w, i, origin, name, private)
}

/// The rows of the page menu open in window `w` (the smoke run picks by label).
#[cfg(feature = "dev")]
pub fn menu_labels(app: &App, w: u32) -> Vec<String> {
    app.ext.panels.menu.get(&w).map(|o| o.rows.iter().map(|r| r.label.clone()).collect()).unwrap_or_default()
}

/// The permission requests waiting in window `w`: (id, what the prompt asks).
#[cfg(feature = "dev")]
pub fn permission_queue(app: &App, w: u32) -> Vec<(u64, String)> {
    app.ext.panels.perms.queue.get(&w).map(|q| q.iter().map(|x| (x.id, x.action.clone())).collect()).unwrap_or_default()
}

/// Roughly once a second, on the UI thread.
pub fn on_tick(app: &mut App, _target: &Target) {
    find::tick(app);
    perms::tick(app);
    ctx::tick(app);
    downloads::forget_private_if_idle(app);
    let windows = &app.windows;
    let p = &mut app.ext.panels;
    p.site.retain(|w, _| windows.contains_key(w));
    p.hover.retain(|w, _| windows.contains_key(w));
    p.thumbs.0.retain(|(w, i), _| windows.get(w).map(|x| x.tabs.contains_key(i)).unwrap_or(false));
}

/// The app is quitting: flush anything pending.
pub fn on_quit(app: &mut App) {
    perms::on_quit(app);
    if app.ext.panels.downloads.has_active() {
        log::info!("panels: quitting with downloads in progress");
    }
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

    fn on_tick(&self, app: &mut App, target: &Target) {
        on_tick(app, target)
    }

    fn on_quit(&self, app: &mut App) {
        on_quit(app)
    }
}
