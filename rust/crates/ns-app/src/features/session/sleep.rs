//! Persist mode, unloading tabs by hand, and sleeping idle ones (port of
//! features/tabs/sleep.js + the unload half of organize.js).
//!
//! An unloaded tab keeps its row but drops its view: `App::activate` rebuilds
//! it from the stored URL the next time it is shown.

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::opt_str;
use crate::{
    app::{App, TabOpts},
    ipc::{Call, Reply, ViewKey},
};

const SCAN_EVERY: Duration = Duration::from_secs(60);
const DEFAULT_MINUTES: u64 = 30;
/// Under memory pressure, idle tabs sleep after this long whatever the
/// setting: here each tab is a renderer process of its own, ~75 MB for an
/// ordinary page, ~85% of which sleeping gives back (ROADMAP, measured).
const PRESSED_MINUTES: u64 = 5;
/// The share of physical memory in use (%) that counts as pressure.
const PRESSURE_LOAD: u32 = 85;

/// How long a tab must sit unseen before it sleeps: the setting, or less
/// when the machine is short of memory.
pub fn idle_after(setting_minutes: u64, memory_load: Option<u32>) -> Duration {
    let mins = if memory_load.is_some_and(|l| l >= PRESSURE_LOAD) { setting_minutes.min(PRESSED_MINUTES) } else { setting_minutes };
    Duration::from_secs(mins * 60)
}

/// The share of physical memory in use (%), where the OS says.
#[cfg(windows)]
fn memory_load() -> Option<u32> {
    use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    // SAFETY: a sized out-structure.
    match unsafe { GlobalMemoryStatusEx(&mut m) } {
        Ok(()) => Some(m.dwMemoryLoad),
        Err(e) => {
            log::warn!("tab-sleep: memory status: {e}");
            None
        }
    }
}

#[cfg(not(windows))]
fn memory_load() -> Option<u32> {
    None
}

fn is_web(url: &str) -> bool {
    let l = url.to_ascii_lowercase();
    l.starts_with("http:") || l.starts_with("https:")
}

/// Drop tab `i`'s view, keeping its row. Never the active tab (or its split
/// partner), a blank one, or one already unloaded.
pub fn unload(app: &mut App, w: u32, i: u32) -> bool {
    let Some(win) = app.windows.get_mut(&w) else { return false };
    if win.active == Some(i) || matches!(win.split, Some((a, b)) if a == i || b == i) {
        return false;
    }
    let (_, shown) = win.display(i);
    let Some(t) = win.tabs.get_mut(&i) else { return false };
    if t.url.is_empty() || t.url == "newtab" || t.view.is_none() {
        return false;
    }
    // Keep the title the row shows; the page that reported it is going away.
    if t.title.is_empty() {
        t.title = shown;
    }
    t.view = None;
    t.loading = false;
    win.send_tab_update(i);
    win.send_loading(i);
    // The row shows it is unloaded (dotted ring), like a slept tab.
    win.emit("tab-slept", &[json!({"index": i})]);
    // Woken, it reloads; it lands where it was left (a background tab fires
    // no scroll events, so the last reported position still holds).
    super::arm_scroll(app, w, i);
    true
}

/// ✕ on a pinned tab: close the PAGE, keep the PIN — it goes back to its
/// home and unloads.
fn close_pinned_page(app: &mut App, w: u32, i: u32) -> bool {
    let Some(win) = app.windows.get(&w) else { return false };
    let Some(t) = win.tabs.get(&i) else { return false };
    if !t.pinned {
        return false;
    }
    if win.active == Some(i) {
        let ws = t.workspace.clone();
        let next = win.tabs.iter().filter(|(k, x)| **k != i && x.workspace == ws).max_by_key(|(_, x)| x.last_active).map(|(k, _)| *k);
        match next {
            Some(n) => {
                app.activate(w, n);
            }
            None => {
                app.create_tab(w, "home", TabOpts { active: true, ..Default::default() });
            }
        }
    }
    if let Some(t) = app.windows.get_mut(&w).and_then(|x| x.tabs.get_mut(&i)) {
        if let Some(h) = t.home.clone().filter(|h| is_web(h)) {
            t.url = h;
        }
    }
    unload(app, w, i)
}

pub fn route(app: &mut App, call: &Call, w: u32) -> Option<Reply> {
    let r = match call.channel.as_str() {
        "getPersistMode" => Ok(json!(app.state.store.settings.get_persist_mode())),
        "setPersistMode" => {
            let on = match call.arg(0) {
                Value::Bool(b) => *b,
                v => ns_store::settings::truthy(v),
            };
            app.state.store.settings.set_persist_mode(on);
            app.ext.session.dirty = true;
            Ok(json!(true))
        }
        "tab:unload" => Ok(json!(call.idx(0).map(|i| unload(app, w, i)).unwrap_or(false))),
        "tab:unloadWorkspace" => {
            let ws = opt_str(call.arg(0)).or_else(|| app.windows.get(&w).map(|x| x.workspace.clone())).unwrap_or_else(|| "1".into());
            let ids = app.windows.get(&w).map(|x| x.tabs_in_workspace(&ws)).unwrap_or_default();
            let n = ids.into_iter().filter(|i| unload(app, w, *i)).count();
            Ok(json!(n))
        }
        "tab:closePinnedPage" => Ok(json!(call.idx(0).map(|i| close_pinned_page(app, w, i)).unwrap_or(false))),
        // Observed only (the shell answers them): what keeps a tab awake.
        "page-dirty" => {
            if let ViewKey::Tab(_, i) = call.from {
                app.ext.session.dirty_pages.insert((w, i));
            }
            return None;
        }
        "page-pip" => {
            if let ViewKey::Tab(_, i) = call.from {
                if call.arg(0).as_bool().unwrap_or(false) {
                    app.ext.session.pip.insert((w, i));
                } else {
                    app.ext.session.pip.remove(&(w, i));
                }
            }
            return None;
        }
        _ => return None,
    };
    Some(r)
}

/// Put idle tabs to sleep. Every check fails safe: anything unknown means
/// "don't". Never: the active tab, a pinned or private one, one playing or
/// recently audible, one with edits or in picture-in-picture, one capturing
/// the camera, microphone or screen, one with DevTools open, a non-web page,
/// or a site allowed to send notifications. (Tabs sharing a renderer process
/// need no check here: sleeping closes the tab's browser, it does not end the
/// process as Electron's crash-to-discard did.)
pub fn scan(app: &mut App) {
    let now = Instant::now();
    match app.ext.session.last_sleep_scan {
        Some(t) if now.duration_since(t) < SCAN_EVERY => return,
        None => {
            app.ext.session.last_sleep_scan = Some(now);
            return;
        }
        _ => {}
    }
    app.ext.session.last_sleep_scan = Some(now);
    if app.state.get("tabSleepEnabled").as_bool() == Some(false) {
        return;
    }
    let mins = app.state.get("tabSleepMinutes").as_f64().filter(|m| *m >= 1.0).map(|m| m as u64).unwrap_or(DEFAULT_MINUTES);
    let load = memory_load();
    let idle = idle_after(mins, load);
    if idle < Duration::from_secs(mins * 60) {
        log::info!("tab-sleep: memory {}% in use: idle tabs sleep after {} min", load.unwrap_or(0), idle.as_secs() / 60);
    }
    let mut due = Vec::new();
    for (w, win) in &app.windows {
        for (i, t) in &win.tabs {
            let key = (*w, *i);
            let eligible = win.active != Some(*i)
                && !matches!(win.split, Some((a, b)) if a == *i || b == *i)
                && t.view.is_some()
                && !t.pinned
                && !t.private
                && !t.audible
                && is_web(&t.url)
                && now.duration_since(t.last_active) >= idle
                && app.ext.session.last_audible.get(&key).map(|a| now.duration_since(*a) >= Duration::from_secs(60)).unwrap_or(true)
                && !app.ext.session.dirty_pages.contains(&key)
                && !app.ext.session.pip.contains(&key)
                && !app.ext.session.capturing.contains(&key)
                // Someone is inspecting it.
                && !t.view.as_ref().map(|v| ns_engine::has_devtools(v.id())).unwrap_or(true);
            if eligible {
                due.push((*w, *i, t.url.clone()));
            }
        }
    }
    for (w, i, url) in due {
        let notifies = match ns_store::site_permissions::origin_of(&url) {
            Some(o) => app.state.store.site_permissions.state(&o, "notifications") == "allow",
            None => true,
        };
        if notifies {
            continue;
        }
        if unload(app, w, i) {
            log::debug!("tab-sleep: slept {w}:{i}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_pressure_shortens_the_idle_time() {
        assert_eq!(idle_after(30, Some(50)), Duration::from_secs(30 * 60));
        assert_eq!(idle_after(30, None), Duration::from_secs(30 * 60));
        assert_eq!(idle_after(30, Some(90)), Duration::from_secs(5 * 60));
        assert_eq!(idle_after(2, Some(95)), Duration::from_secs(2 * 60), "a shorter setting stays");
    }
}
