//! Trust, settings and language channels.

use serde_json::{json, Value};

use crate::{
    app::{App, Target},
    ipc::{Call, Reply},
};

pub(super) fn route(app: &mut App, _target: &Target, call: &Call, w: u32) -> Option<Reply> {
    let ch = call.channel.as_str();
    Some(match ch {
        // ── Trust, settings, language ────────────────────────────────────────
        "ipc-guard:is-internal" => Ok(json!(call.trusted)),
        "settings-get-sync" => Ok(app.state.settings_payload()),
        "settings-get" => {
            let mut s = app.state.settings_payload();
            s["_version"] = json!(env!("CARGO_PKG_VERSION"));
            Ok(s)
        }
        "i18n-sync" => Ok(app.state.i18n()),
        "i18n:locales" => Ok(app.state.locales()),
        "settings-set" => {
            let key = call.str(0).to_string();
            let val = call.arg(1).clone();
            app.state.set(&key, val.clone());
            settings_side_effects(app, &key, &val);
            crate::features::on_setting(app, &key, &val);
            Ok(json!(true))
        }
        "is-private-window-sync" | "isPrivateWindow" => Ok(json!(app.windows.get(&w).map(|x| x.private).unwrap_or(false))),
        // A screen reader is on: the downloads panel must not close by itself.
        "downloads-a11y" => Ok(json!(screen_reader_on())),
        "log:write" => {
            log::debug!("[page] {} {}: {}", call.str(0), call.str(1), call.str(2));
            Ok(Value::Null)
        }
        _ => return None,
    })
}

pub(super) fn settings_side_effects(app: &mut App, key: &str, val: &Value) {
    let ids: Vec<u32> = app.windows.keys().copied().collect();
    for w in ids {
        let Some(win) = app.windows.get_mut(&w) else { continue };
        match key {
            "tabBarSide" => {
                win.layout.top_strip = val.as_str() == Some("top");
                win.relayout();
                win.emit("tabbar-side-changed", &[val.clone()]);
            }
            "utilityBar" => win.emit("utility-bar-changed", &[val.clone()]),
            "searchSuggestions" => win.emit("search-suggestions-changed", &[val.clone()]),
            _ => {}
        }
    }
}

/// Whether a screen reader is running.
fn screen_reader_on() -> bool {
    use windows::{
        core::BOOL,
        Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETSCREENREADER, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS},
    };
    let mut on = BOOL::default();
    let ok = unsafe { SystemParametersInfoW(SPI_GETSCREENREADER, 0, Some(&mut on as *mut BOOL as _), SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0)) };
    ok.is_ok() && on.as_bool()
}
