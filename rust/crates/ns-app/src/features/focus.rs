//! Feature area: focus — focus mode and the short-form video blocker
//! (features/focus-mode/).
//!
//! Focus mode is per window. Turning it on greys every tab out, pauses their
//! media and, on YouTube / TikTok / Instagram, injects the blocker that hides
//! feeds and recommendations. Turning it off clears the grey; a page that had
//! a blocker injected reloads (now if it is showing, else when next shown),
//! since an injected observer cannot be taken back out.
//!
//! The `blockShortform` setting injects the lighter short-form blocker into
//! those sites whenever focus mode is off.
//!
//! The Pomodoro timer lives in the chrome; while its overlay is open the
//! chrome asks for the page views to be hidden (`overlay-open` /
//! `overlay-close`) so its panel is not buried under them.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use crate::{
    app::{App, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
};

const GRAY_ON: &str = "document.documentElement.style.setProperty('filter','grayscale(100%)','important')";
const GRAY_OFF: &str = "document.documentElement.style.removeProperty('filter')";
const PAUSE_MEDIA: &str = "document.querySelectorAll('video,audio').forEach(m => { try { m.pause(); } catch (e) {} });";

const YT: &str = include_str!("../../assets/page/focus/yt.js");
const YT_SHORTS: &str = include_str!("../../assets/page/focus/yt-shorts.js");
const TIKTOK: &str = include_str!("../../assets/page/focus/tiktok.js");
const INSTAGRAM: &str = include_str!("../../assets/page/focus/instagram.js");
const YT_SHORTS_ONLY: &str = include_str!("../../assets/page/focus/yt-shorts-only.js");
const TIKTOK_SHORTFORM: &str = include_str!("../../assets/page/focus/tiktok-shortform.js");
const INSTAGRAM_SHORTFORM: &str = include_str!("../../assets/page/focus/instagram-shortform.js");

#[derive(Default)]
pub struct State {
    /// Windows in focus mode.
    active: HashSet<u32>,
    /// `blockShortform`, read from settings when the first window is ready.
    shortform: Option<bool>,
    /// Tabs that carry an injected blocker that must go: reload when shown.
    reload: HashSet<(u32, u32)>,
    /// Page views hidden while the chrome's Pomodoro overlay is open.
    hidden: HashMap<u32, Vec<u32>>,
    /// Active tab last seen per window.
    seen: HashMap<u32, Option<u32>>,
}

fn host_path(url: &str) -> (String, String) {
    match url::Url::parse(url) {
        Ok(u) => (u.host_str().unwrap_or("").to_string(), u.path().to_string()),
        Err(_) => (String::new(), String::new()),
    }
}

/// The focus-mode blocker for a page, if it is one of the feed sites
/// (getFocusInjectionForUrl).
fn focus_injection(url: &str) -> Option<&'static str> {
    let (host, path) = host_path(url);
    if host.contains("youtube.com") {
        return Some(if path.starts_with("/shorts") { YT_SHORTS } else { YT });
    }
    if host.contains("tiktok.com") {
        return Some(TIKTOK);
    }
    if host.contains("instagram.com") {
        return Some(INSTAGRAM);
    }
    None
}

/// The short-form blocker for a page (getShortformInjectionForUrl).
fn shortform_injection(url: &str) -> Option<&'static str> {
    let (host, path) = host_path(url);
    if host.contains("youtube.com") && path.starts_with("/shorts") {
        return Some(YT_SHORTS_ONLY);
    }
    if host.contains("tiktok.com") {
        return Some(TIKTOK_SHORTFORM);
    }
    if host.contains("instagram.com") && (path.starts_with("/reel") || path.starts_with("/explore")) {
        return Some(INSTAGRAM_SHORTFORM);
    }
    None
}

fn shortform_on(app: &mut App) -> bool {
    if app.ext.focus.shortform.is_none() {
        let on = app.state.get("blockShortform").as_bool().unwrap_or(false);
        app.ext.focus.shortform = Some(on);
    }
    app.ext.focus.shortform.unwrap_or(false)
}

/// Whether short-form blocking is on as the tabs were last given it (smoke).
#[cfg(feature = "dev")]
pub fn shortform_applied(app: &App) -> Option<bool> {
    app.ext.focus.shortform
}

pub fn is_active(app: &App, w: u32) -> bool {
    app.ext.focus.active.contains(&w)
}

fn run(app: &App, w: u32, i: u32, js: &str) {
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) {
        if let Err(e) = v.evaluate_script(js) {
            log::debug!("focus: script in {w}/{i}: {e}");
        }
    }
}

fn live_url(app: &App, w: u32, i: u32) -> String {
    app.windows
        .get(&w)
        .and_then(|x| x.tabs.get(&i))
        .and_then(|t| t.view.as_ref())
        .and_then(|v| v.url().ok())
        .unwrap_or_default()
}

fn built_tabs(app: &App, w: u32) -> Vec<u32> {
    app.windows.get(&w).map(|x| x.tabs.iter().filter(|(_, t)| t.view.is_some()).map(|(i, _)| *i).collect()).unwrap_or_default()
}

fn reload(app: &App, w: u32, i: u32) {
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) {
        if let Err(e) = v.reload() {
            log::warn!("focus: reload: {e}");
        }
    }
}

/// Reload now if the tab is showing, else when it is next shown.
fn reload_or_defer(app: &mut App, w: u32, i: u32) {
    if app.windows.get(&w).and_then(|x| x.active) == Some(i) {
        reload(app, w, i);
    } else {
        app.ext.focus.reload.insert((w, i));
    }
}

/// A page finished loading: bring it in line with the window's mode.
fn apply_to_tab(app: &mut App, w: u32, i: u32, url: &str) {
    if is_active(app, w) {
        run(app, w, i, GRAY_ON);
        if let Some(js) = focus_injection(url) {
            run(app, w, i, js);
        }
    } else if shortform_on(app) {
        if let Some(js) = shortform_injection(url) {
            run(app, w, i, js);
        }
    }
}

pub fn set_active(app: &mut App, w: u32, on: bool) {
    if !app.windows.contains_key(&w) {
        return;
    }
    if on {
        app.ext.focus.active.insert(w);
    } else {
        app.ext.focus.active.remove(&w);
    }
    let shortform = shortform_on(app);
    for i in built_tabs(app, w) {
        let url = live_url(app, w, i);
        if on {
            run(app, w, i, GRAY_ON);
            run(app, w, i, PAUSE_MEDIA);
            if let Some(js) = focus_injection(&url) {
                run(app, w, i, js);
            }
            continue;
        }
        run(app, w, i, GRAY_OFF);
        if focus_injection(&url).is_some() {
            reload_or_defer(app, w, i);
        } else if shortform {
            if let Some(js) = shortform_injection(&url) {
                run(app, w, i, js);
            }
        }
    }
    if let Some(win) = app.windows.get(&w) {
        win.emit("focus-mode-changed", &[json!(on)]);
    }
}

fn set_shortform(app: &mut App, on: bool) {
    app.ext.focus.shortform = Some(on);
    let windows: Vec<u32> = app.windows.keys().copied().filter(|w| !app.ext.focus.active.contains(w)).collect();
    for w in windows {
        for i in built_tabs(app, w) {
            let url = live_url(app, w, i);
            let Some(js) = shortform_injection(&url) else { continue };
            if on {
                run(app, w, i, js);
            } else {
                reload_or_defer(app, w, i);
            }
        }
    }
}

/// The Pomodoro overlay opened in the chrome: hide the page views under it.
fn collapse(app: &mut App, w: u32) {
    let Some(win) = app.windows.get(&w) else { return };
    // What show_tab leaves visible: the active tab and, in split view, its pair.
    let mut shown: Vec<u32> = win.active.into_iter().collect();
    if let (Some(a), Some((x, y))) = (win.active, win.split) {
        if a == x || a == y {
            shown = vec![x, y];
        }
    }
    for i in &shown {
        if let Some(v) = win.tabs.get(i).and_then(|t| t.view.as_ref()) {
            let _ = v.set_visible(false);
        }
    }
    app.ext.focus.hidden.entry(w).or_default().extend(shown);
}

fn restore(app: &mut App, w: u32) {
    let Some(hidden) = app.ext.focus.hidden.remove(&w) else { return };
    let Some(win) = app.windows.get(&w) else { return };
    let split = win.split;
    for i in hidden {
        // Only what should still be showing: the tab may have changed meanwhile.
        let wanted = win.active == Some(i) || matches!(split, Some((a, b)) if (a == i || b == i) && (win.active == Some(a) || win.active == Some(b)));
        if wanted {
            if let Some(v) = win.tabs.get(&i).and_then(|t| t.view.as_ref()) {
                let _ = v.set_visible(true);
            }
        }
    }
}

// ── Hooks ────────────────────────────────────────────────────────────────────

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    Some(match call.channel.as_str() {
        "focus-mode-toggle" => {
            let on = !is_active(app, w);
            set_active(app, w, on);
            Ok(json!(on))
        }
        "focus-mode-get" => Ok(json!(is_active(app, w))),
        "overlay-open" if matches!(call.from, ViewKey::Chrome(_)) => {
            collapse(app, w);
            Ok(Value::Null)
        }
        "overlay-close" if matches!(call.from, ViewKey::Chrome(_)) => {
            restore(app, w);
            Ok(Value::Null)
        }
        _ => return None,
    })
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    match ev {
        UserEvent::LoadFinished(ViewKey::Tab(w, i), url) => {
            app.ext.focus.reload.remove(&(*w, *i));
            apply_to_tab(app, *w, *i, url);
        }
        UserEvent::Shortcut(from, c) if crate::shortcuts::action_for(c) == Some("focus-mode") => {
            let w = from.window();
            let on = !is_active(app, w);
            set_active(app, w, on);
        }
        _ => {}
    }
}

/// Settings → `blockShortform` changed. Compared with what the tabs were
/// given (the store already holds the new value); before any tab has asked,
/// the tabs are brought in line either way.
pub fn on_setting(app: &mut App, key: &str, value: &Value) {
    if key != "blockShortform" {
        return;
    }
    let on = value.as_bool().unwrap_or(false);
    if app.ext.focus.shortform != Some(on) {
        set_shortform(app, on);
    }
}

/// After every event: a tab shown for the first time since its blocker had to
/// go is reloaded; a closed window's state is dropped.
pub fn after_event(app: &mut App) {
    let changed: Vec<(u32, Option<u32>)> = app
        .windows
        .iter()
        .filter(|(w, x)| app.ext.focus.seen.get(w) != Some(&x.active))
        .map(|(w, x)| (*w, x.active))
        .collect();
    for (w, a) in changed {
        app.ext.focus.seen.insert(w, a);
        let Some(a) = a else { continue };
        if app.ext.focus.reload.remove(&(w, a)) {
            reload(app, w, a);
        }
    }
    let f = &mut app.ext.focus;
    if f.seen.len() > app.windows.len() {
        f.seen.retain(|w, _| app.windows.contains_key(w));
        f.active.retain(|w| app.windows.contains_key(w));
        f.hidden.retain(|w, _| app.windows.contains_key(w));
        f.reload.retain(|(w, _)| app.windows.contains_key(w));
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

    fn after_event(&self, app: &mut App) {
        after_event(app)
    }

    fn on_setting(&self, app: &mut App, key: &str, value: &Value) {
        on_setting(app, key, value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn focus_blockers_by_site() {
        assert_eq!(focus_injection("https://www.youtube.com/watch?v=x"), Some(YT));
        assert_eq!(focus_injection("https://www.youtube.com/shorts/abc"), Some(YT_SHORTS));
        assert_eq!(focus_injection("https://www.tiktok.com/@a"), Some(TIKTOK));
        assert_eq!(focus_injection("https://www.instagram.com/"), Some(INSTAGRAM));
        assert_eq!(focus_injection("https://example.com/"), None);
        assert_eq!(focus_injection("not a url"), None);
    }
    #[test]
    fn shortform_blockers_by_path() {
        assert_eq!(shortform_injection("https://www.youtube.com/watch?v=x"), None);
        assert_eq!(shortform_injection("https://www.youtube.com/shorts/abc"), Some(YT_SHORTS_ONLY));
        assert_eq!(shortform_injection("https://www.instagram.com/reels/abc"), Some(INSTAGRAM_SHORTFORM));
        assert_eq!(shortform_injection("https://www.instagram.com/explore/"), Some(INSTAGRAM_SHORTFORM));
        assert_eq!(shortform_injection("https://www.instagram.com/someone/"), None);
        assert_eq!(shortform_injection("https://www.tiktok.com/foryou"), Some(TIKTOK_SHORTFORM));
    }
    #[test]
    fn scripts_are_the_electron_ones() {
        for s in [YT, YT_SHORTS, TIKTOK, INSTAGRAM, YT_SHORTS_ONLY, TIKTOK_SHORTFORM, INSTAGRAM_SHORTFORM] {
            assert!(s.len() > 200, "empty blocker");
        }
    }
}
