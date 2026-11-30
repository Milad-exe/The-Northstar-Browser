//! Being the default browser (features/default-browser.js, the
//! `notices:pending` offer in ipc/user-data.js).
//!
//! The installer registers Northstar with Windows (ProgId `NorthstarNativeHTML`,
//! `StartMenuInternet\NorthstarNative`, `RegisteredApplications`); choosing it stays
//! the user's decision, because Windows 10/11 do not let an app set it
//! silently. So "Make default" opens the Default Apps page on Northstar's own
//! entry, and the status reads back what the user chose (the `https`
//! UserChoice ProgId).
//!
//! Only an installed build offers this: a source run (or the smoke run) is
//! not what Windows would launch. `NORTHSTAR_DEFAULT_BROWSER=<ProgId>` stands
//! in for the user's choice (and for the registration) in tests; with it,
//! "Make default" reports the page it would open instead of opening it.

use serde_json::{json, Value};

/// The name every registration uses (ns-setup `PROG_ID`).
pub const PROG_ID: &str = "NorthstarNativeHTML";
/// Windows' default-apps page, opened on this browser's entry.
pub const SETTINGS_URI: &str = "ms-settings:defaultapps?registeredAppUser=Northstar";
const STAND_IN: &str = "NORTHSTAR_DEFAULT_BROWSER";

/// (supported, the https handler's ProgId).
fn probe() -> (bool, Option<String>) {
    if let Ok(v) = std::env::var(STAND_IN) {
        return (true, Some(v));
    }
    let supported = installed() && crate::platform::shell::registered_browser("Northstar");
    (supported, if supported { crate::platform::shell::https_handler() } else { None })
}

/// The UI is the packaged copy beside the exe (not a source checkout).
fn installed() -> bool {
    std::env::current_exe().ok().and_then(|e| e.parent().map(|d| d.join("resources").join("renderer").is_dir())).unwrap_or(false)
}

/// `app:default-browser-status`.
pub fn status() -> Value {
    let (supported, handler) = probe();
    let is_default = handler.as_deref() == Some(PROG_ID);
    json!({"isDefault": is_default, "http": is_default, "https": is_default, "canPrompt": supported, "supported": supported})
}

/// Whether to offer it in the window's notice bar.
pub fn should_offer() -> bool {
    let st = status();
    st["canPrompt"] == json!(true) && st["isDefault"] != json!(true)
}

/// `app:make-default-browser`: open Windows' Default Apps page for Northstar.
pub fn make_default() -> Value {
    let mut st = status();
    if st["supported"] != json!(true) {
        st["openedSettings"] = json!(false);
        return st;
    }
    let opened = if std::env::var_os(STAND_IN).is_some() {
        st["uri"] = json!(SETTINGS_URI);
        true
    } else {
        crate::platform::shell::open_path(std::path::Path::new(SETTINGS_URI))
    };
    st["openedSettings"] = json!(opened);
    st
}
