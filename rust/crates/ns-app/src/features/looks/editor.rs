//! Theme channels (the user-theme half of ipc/settings.js), the theme popup
//! overlay (ipc/theme-panel.js) and a space's own theme (profiles:update).

use ns_store::profiles::ProfilePatch;
use ns_theme::{derive, registry, validate, Seed};
use serde_json::{json, Map, Value};

use super::theme;
use crate::{
    app::App,
    ipc::{emit_script, Call, Reply},
    overlays::{panel_bounds, Anchor, PANEL_RADIUS, W_MD},
};

pub const PANEL: &str = "themepanel";
/// Tall enough for the whole instrument without an inner scroll.
const PANEL_H: f64 = 520.0;

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    Some(match call.channel.as_str() {
        "themes-list" => {
            let customs = theme::customs(app);
            Ok(json!({"themes": registry::all(&customs), "current": theme::global_theme(app)}))
        }
        "theme-preview" => Ok(preview(call.arg(0))),
        "theme-live" => {
            let seed = call.arg(0);
            if seed.is_null() {
                theme::clear_preview(app, w);
                return Some(Ok(json!(true)));
            }
            let s = Seed::from_json(seed);
            if !validate(&s).ok {
                return Some(Ok(json!(false)));
            }
            theme::preview(app, w, &derive(&s).tokens);
            Ok(json!(true))
        }
        "theme-save" => Ok(save(app, w, call.arg(0))),
        "theme-delete" => Ok(delete(app, call.str(0))),
        "profiles:update" => Ok(update_profile(app, call.str(0), call.arg(1))),
        "theme-panel-toggle" => Ok(toggle(app, w, call.arg(0), call.arg(1))),
        "theme-panel-close" => Ok(json!(close(app, w))),
        "theme-panel-context" => {
            let scope = app
                .windows
                .get(&w)
                .and_then(|x| x.overlays.get(PANEL))
                .map(|o| o.state["scope"].clone())
                .unwrap_or(Value::Null);
            Ok(json!({"scope": scope}))
        }
        _ => return None,
    })
}

/// Settings → the theme changed: every surface repaints. A value that is not
/// a theme id stores as the default theme.
pub fn on_setting(app: &mut App, key: &str, value: &Value) {
    if key != "theme" {
        return;
    }
    if !value.is_string() {
        app.state.set("theme", json!("default"));
    }
    theme::repaint_all(app);
}

/// theme-preview: the palette and contrast numbers, without saving.
pub fn preview(seed: &Value) -> Value {
    let s = Seed::from_json(seed);
    let v = validate(&s);
    if !v.ok {
        return json!({"ok": false, "errors": v.errors, "contrast": v.contrast});
    }
    let d = derive(&s);
    json!({"ok": true, "tokens": tokens_object(&d.tokens), "mode": d.mode, "icon": d.icon, "contrast": v.contrast})
}

pub fn tokens_object(tokens: &[(String, String)]) -> Value {
    Value::Object(tokens.iter().map(|(k, v)| (k.clone(), json!(v))).collect::<Map<_, _>>())
}

/// Insert or replace a user theme in the stored list (pure: list in, list out).
/// Each scope edits one deterministic slot, so the id the editor passes is
/// honoured even on a first save.
pub fn upsert_custom(list: &[Value], input: &Value) -> Result<(Vec<Value>, Value, Value), Vec<String>> {
    let want = input.get("id").and_then(Value::as_str).filter(|s| !s.is_empty());
    let pos = want.and_then(|id| list.iter().position(|t| t.get("id").and_then(Value::as_str) == Some(id)));
    match registry::prepare_custom(input, want) {
        registry::Prepared::Err { errors } => Err(errors),
        registry::Prepared::Ok { theme, contrast } => {
            let t = serde_json::to_value(&theme).unwrap_or(Value::Null);
            let mut out = list.to_vec();
            match pos {
                Some(i) => out[i] = t.clone(),
                None => out.push(t.clone()),
            }
            Ok((out, t, json!(contrast)))
        }
    }
}

fn save(app: &mut App, w: u32, input: &Value) -> Value {
    let list = app.state.get("customThemes").as_array().cloned().unwrap_or_default();
    match upsert_custom(&list, input) {
        Err(errors) => json!({"ok": false, "errors": errors}),
        Ok((list, saved, contrast)) => {
            app.state.set("customThemes", Value::Array(list));
            theme::clear_preview(app, w);
            // Every window whose space wears this theme repaints, not only the
            // global one.
            theme::repaint_all(app);
            theme::broadcast(app, "themes-changed", &[]);
            json!({"ok": true, "theme": saved, "contrast": contrast})
        }
    }
}

fn delete(app: &mut App, id: &str) -> Value {
    let list: Vec<Value> = app
        .state
        .get("customThemes")
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|t| t.get("id").and_then(Value::as_str) != Some(id))
        .collect();
    app.state.set("customThemes", Value::Array(list));
    // Deleting the theme in use would leave windows wearing a palette that
    // no longer exists.
    if theme::global_theme(app) == id {
        app.state.set("theme", json!("default"));
    }
    theme::repaint_all(app);
    theme::broadcast(app, "themes-changed", &[]);
    json!({"ok": true})
}

/// `{ name?, emoji?, theme?, container? }` → a store patch. A key that is
/// present with `null` clears (theme: follow the global setting).
pub fn profile_patch(p: &Value) -> ProfilePatch {
    let s = |k: &str| p.get(k).map(|v| v.as_str().map(String::from));
    ProfilePatch {
        name: p.get("name").and_then(Value::as_str).map(String::from),
        emoji: p.get("emoji").map(|v| v.as_str().unwrap_or("").to_string()),
        theme: s("theme"),
        container: s("container"),
    }
}

fn update_profile(app: &mut App, id: &str, patch: &Value) -> Value {
    let pp = profile_patch(patch);
    let themed = pp.theme.is_some();
    let updated = app.state.store.profiles.update(id, &pp);
    if updated.is_none() {
        log::warn!("looks: profiles:update for unknown space {id}");
        return Value::Null;
    }
    theme::broadcast(app, "profiles:changed", &[]);
    if pp.container.is_some() {
        theme::broadcast(app, "login-profiles:changed", &[]);
    }
    if themed {
        theme::repaint_all(app);
    }
    serde_json::to_value(updated).unwrap_or(Value::Null)
}

// ── The theme popup ──────────────────────────────────────────────────────────

fn toggle(app: &mut App, w: u32, anchor: &Value, scope: &Value) -> Value {
    if app.overlay_visible(w, PANEL) {
        return json!(close(app, w));
    }
    let Some((cw, ch)) = app.windows.get(&w).map(|x| x.content_size()) else { return json!(false) };
    app.dismiss_popups(w, Some(PANEL));
    if !app.ensure_overlay(w, PANEL) {
        return json!(false);
    }
    let scope = match scope {
        Value::String(s) if !s.is_empty() => json!(s),
        Value::Number(n) => json!(n.to_string()),
        _ => Value::Null,
    };
    if let Some(o) = app.windows.get_mut(&w).and_then(|x| x.overlays.get_mut(PANEL)) {
        o.state = json!({"scope": scope});
    }
    let b = panel_bounds(cw, ch, Anchor::from(anchor), W_MD, PANEL_H, true);
    app.show_overlay(w, PANEL, b, PANEL_RADIUS);
    app.overlay_emit(w, PANEL, "theme-panel-scope", vec![scope]);
    if let Some(win) = app.windows.get(&w) {
        if let Some(o) = win.overlays.get(PANEL) {
            // A panel that already loaded misses overlay_loaded's enter signal.
            if o.loaded {
                let _ = o.view.evaluate_script(&emit_script("overlay:enter", &[]));
            }
            let _ = o.view.focus();
        }
        win.emit("menu-capture", &[json!(true)]);
    }
    json!(true)
}

fn close(app: &mut App, w: u32) -> bool {
    let hidden = app.hide_overlay(w, PANEL);
    if hidden {
        theme::clear_preview(app, w);
        if let Some(win) = app.windows.get(&w) {
            win.emit("menu-capture", &[json!(false)]);
            let _ = win.chrome.focus();
        }
    }
    hidden
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_reports_tokens_or_errors() {
        let ok = preview(&json!({"mode": "dark", "colors": ["#3366aa"]}));
        assert_eq!(ok["ok"], true);
        assert!(ok["tokens"]["--page"].as_str().unwrap().starts_with('#'));
        let bad = preview(&json!({"mode": "dark", "colors": []}));
        assert_eq!(bad["ok"], false);
        assert!(!bad["errors"].as_array().unwrap().is_empty());
    }

    #[test]
    fn save_keeps_the_slot_id_and_replaces_in_place() {
        let input = json!({"id": "custom:global", "name": "Mine", "seed": {"mode": "dark", "colors": ["#3366aa"]}});
        let (list, saved, _) = upsert_custom(&[], &input).unwrap();
        assert_eq!(saved["id"], "custom:global");
        assert_eq!(list.len(), 1);
        let again = json!({"id": "custom:global", "name": "Renamed", "seed": {"mode": "light", "colors": ["#3366aa"]}});
        let (list, saved, _) = upsert_custom(&list, &again).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(saved["name"], "Renamed");
        assert!(upsert_custom(&list, &json!({"name": "", "seed": {}})).is_err());
    }

    #[test]
    fn patch_distinguishes_absent_from_null() {
        let p = profile_patch(&json!({"theme": null}));
        assert_eq!(p.theme, Some(None));
        assert!(p.container.is_none() && p.name.is_none());
        let p = profile_patch(&json!({"theme": "fog", "container": "default", "name": "Work"}));
        assert_eq!(p.theme, Some(Some("fog".into())));
        assert_eq!(p.container, Some(Some("default".into())));
        assert_eq!(p.name.as_deref(), Some("Work"));
    }
}
