//! Per-site zoom (features/zoom.js): the level a site was last read at is
//! kept per origin in `siteZoom` — Chromium's level, 1.2^level = factor,
//! only levels other than 100% — and put back on every navigation. Private
//! tabs read it but never write it: an entry is a record of a visit.

use serde_json::Value;

use crate::{
    app::{App, Target},
    event::UserEvent,
    features::looks::origin_of,
    ipc::ViewKey,
};

fn level_of(factor: f64) -> f64 {
    factor.max(0.01).ln() / 1.2f64.ln()
}

fn factor_of(level: f64) -> f64 {
    1.2f64.powf(level)
}

/// The remembered zoom factor for `url` (1.0 when none).
pub fn factor_for(app: &mut App, url: &str) -> f64 {
    let Some(origin) = origin_of(url) else { return 1.0 };
    app.state.get("siteZoom").get(&origin).and_then(Value::as_f64).filter(|l| l.is_finite()).map(factor_of).unwrap_or(1.0)
}

/// Remember tab `i`'s zoom for its site (ops.rs zoom_active, after a change).
pub fn remember(app: &mut App, w: u32, i: u32) {
    let Some(win) = app.windows.get(&w) else { return };
    let Some(t) = win.tabs.get(&i) else { return };
    if win.private || t.private {
        return;
    }
    let Some(origin) = origin_of(&t.url) else { return };
    let factor = win.zoom.get(&i).copied().unwrap_or(1.0);
    let mut map = app.state.get("siteZoom").as_object().cloned().unwrap_or_default();
    let level = level_of(factor);
    if level.abs() < 0.001 {
        if map.remove(&origin).is_none() {
            return;
        }
    } else {
        // Rounded so the Settings list shows a stable value.
        let level = (level * 1000.0).round() / 1000.0;
        if map.get(&origin).and_then(Value::as_f64) == Some(level) {
            return;
        }
        map.insert(origin, serde_json::json!(level));
    }
    app.state.set("siteZoom", Value::Object(map));
}

/// Put the site's zoom on tab `i` for the page it now shows. The engine
/// resets the level as a page changes, so this runs on every navigation.
fn apply(app: &mut App, w: u32, i: u32, url: &str) {
    let want = factor_for(app, url);
    let Some(win) = app.windows.get_mut(&w) else { return };
    let have = win.zoom.get(&i).copied().unwrap_or(1.0);
    // Set even when the map agrees: a rebuilt view (a slept tab) starts at 100%.
    if (have - 1.0).abs() < 1e-6 && (want - 1.0).abs() < 1e-6 {
        return;
    }
    if (want - 1.0).abs() < 1e-6 {
        win.zoom.remove(&i);
    } else {
        win.zoom.insert(i, want);
    }
    if let Some(v) = win.tabs.get(&i).and_then(|t| t.view.as_ref()) {
        if let Err(e) = v.zoom(want) {
            log::warn!("zoom: apply for {url}: {e}");
        }
    }
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    if let UserEvent::Source(ViewKey::Tab(w, i), url) = ev {
        apply(app, *w, *i, url);
    }
}

/// This area's hooks (features/mod.rs `AREAS`).
pub struct Area;

impl super::Feature for Area {
    fn on_event(&self, app: &mut App, target: &Target, ev: &UserEvent) {
        on_event(app, target, ev)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn levels_round_trip() {
        assert!((factor_of(level_of(1.25)) - 1.25).abs() < 1e-9);
        assert!(level_of(1.0).abs() < 1e-12);
        assert!((level_of(1.2) - 1.0).abs() < 1e-12);
    }
}
