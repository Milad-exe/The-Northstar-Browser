//! Import / export (ipc/user-data.js). Every path comes from a native dialog
//! the user drove; nothing here reads or writes a path a page chose.

use ns_store::user_data::{self, PasswordRow};
use serde_json::{json, Value};

use super::{prefs, theme};
use crate::{app::App, ipc::Call, ipc::Reply};

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    Some(Ok(match call.channel.as_str() {
        "data:import-bookmarks" => import_bookmarks(app, w),
        "data:export-bookmarks" => export_bookmarks(app, w),
        "data:import-passwords" => import_passwords(app, w),
        "data:export-passwords" => export_passwords(app, w),
        "data:export-history" => export_history(app, w),
        "data:reveal" => {
            let p = std::path::PathBuf::from(call.str(0));
            if !call.str(0).is_empty() && p.exists() {
                prefs::reveal(&p);
            }
            Value::Null
        }
        _ => return None,
    }))
}

fn today() -> String {
    // yyyy-mm-dd from the system clock (civil-from-days).
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let z = secs.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}

fn dialog(app: &App, w: u32, title: &str) -> rfd::FileDialog {
    let d = rfd::FileDialog::new().set_title(title);
    match app.windows.get(&w) {
        Some(win) => d.set_parent(&win.window),
        None => d,
    }
}

fn space_of(app: &App, w: u32) -> String {
    app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_else(|| "1".into())
}

fn canceled() -> Value {
    json!({"ok": false, "canceled": true})
}

fn read(path: &std::path::Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes).into_owned();
    Ok(text.strip_prefix('\u{feff}').map(String::from).unwrap_or(text))
}

fn write(path: &std::path::Path, text: &str) -> Result<(), String> {
    std::fs::write(path, text).map_err(|e| e.to_string())
}

/// Count bookmark leaves in an exported tree.
pub fn count_bookmarks(items: &[Value]) -> usize {
    items
        .iter()
        .map(|i| {
            let kids = i.get("children").and_then(Value::as_array).map(|c| count_bookmarks(c)).unwrap_or(0);
            kids + usize::from(i.get("type").and_then(Value::as_str) == Some("bookmark"))
        })
        .sum()
}

fn import_bookmarks(app: &mut App, w: u32) -> Value {
    let Some(path) = dialog(app, w, "Import bookmarks").add_filter("Bookmark files", &["html", "htm"]).pick_file() else { return canceled() };
    let text = match read(&path) {
        Ok(t) => t,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    let parsed = user_data::parse_bookmarks_html(&text);
    if parsed.is_empty() {
        return json!({"ok": false, "error": "No bookmarks found in that file."});
    }
    let ws = space_of(app, w);
    let store = app.state.store.bookmarks_for(&ws);
    let (mut added, mut skipped) = (0, 0);
    for item in &parsed {
        let url = ns_core::url_security::sanitize_url(Some(&item.url));
        if url.is_empty() || url == "about:blank" || store.has(&url, None) {
            skipped += 1;
            continue;
        }
        store.add(&url, &item.title, None);
        added += 1;
    }
    theme::broadcast(app, "bookmarks-changed", &[]);
    log::info!("looks: imported {added} bookmarks ({skipped} already present or unusable)");
    json!({"ok": true, "added": added, "skipped": skipped, "total": parsed.len()})
}

fn export_bookmarks(app: &mut App, w: u32) -> Value {
    let Some(path) = dialog(app, w, "Export bookmarks")
        .set_file_name(format!("northstar-bookmarks-{}.html", today()))
        .add_filter("Bookmark file", &["html"])
        .save_file()
    else {
        return canceled();
    };
    let ws = space_of(app, w);
    let items = app.state.store.bookmarks_for(&ws).get_all();
    match write(&path, &user_data::bookmarks_to_html(&items)) {
        Ok(()) => json!({"ok": true, "count": count_bookmarks(&items), "path": path.to_string_lossy()}),
        Err(e) => {
            log::error!("looks: bookmark export failed: {e}");
            json!({"ok": false, "error": e})
        }
    }
}

fn import_passwords(app: &mut App, w: u32) -> Value {
    let Some(path) = dialog(app, w, "Import passwords").add_filter("CSV", &["csv", "txt"]).pick_file() else { return canceled() };
    let text = match read(&path) {
        Ok(t) => t,
        Err(e) => return json!({"ok": false, "error": e}),
    };
    let rows = user_data::parse_password_csv(&text);
    if rows.is_empty() {
        return json!({"ok": false, "error": "No credentials found — the file needs url, username and password columns."});
    }
    for r in &rows {
        app.state.store.passwords.upsert(&r.origin, &r.username, &r.password);
    }
    theme::broadcast(app, "passwords-changed", &[]);
    log::info!("looks: imported {} credentials", rows.len());
    json!({"ok": true, "added": rows.len(), "total": rows.len()})
}

fn export_passwords(app: &mut App, w: u32) -> Value {
    // The file is plain text by definition: say so, and make it a choice.
    let mut confirm = rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Warning)
        .set_title("Export passwords in plain text?")
        .set_description("The file will contain every saved password, readable by anyone who opens it. Store it somewhere safe and delete it when you are done.")
        .set_buttons(rfd::MessageButtons::OkCancelCustom("Export anyway".into(), "Cancel".into()));
    if let Some(win) = app.windows.get(&w) {
        confirm = confirm.set_parent(&win.window);
    }
    match confirm.show() {
        rfd::MessageDialogResult::Custom(s) if s == "Export anyway" => {}
        rfd::MessageDialogResult::Ok => {}
        _ => return canceled(),
    }
    let Some(path) = dialog(app, w, "Export passwords")
        .set_file_name(format!("northstar-passwords-{}.csv", today()))
        .add_filter("CSV", &["csv"])
        .save_file()
    else {
        return canceled();
    };
    let rows: Vec<PasswordRow> = app
        .state
        .store
        .passwords
        .all_records()
        .into_iter()
        .map(|r| PasswordRow { origin: r.origin, username: r.username, password: r.password })
        .collect();
    match write(&path, &user_data::passwords_to_csv(&rows)) {
        Ok(()) => {
            log::warn!("looks: exported {} credentials in plain text", rows.len());
            json!({"ok": true, "count": rows.len(), "path": path.to_string_lossy()})
        }
        Err(e) => {
            log::error!("looks: password export failed: {e}");
            json!({"ok": false, "error": e})
        }
    }
}

fn export_history(app: &mut App, w: u32) -> Value {
    let Some(path) = dialog(app, w, "Export history")
        .set_file_name(format!("northstar-history-{}.csv", today()))
        .add_filter("CSV", &["csv"])
        .save_file()
    else {
        return canceled();
    };
    let ws = space_of(app, w);
    let entries = app.state.store.history_for(&ws).load_history();
    match write(&path, &user_data::history_to_csv(&entries)) {
        Ok(()) => json!({"ok": true, "count": entries.len(), "path": path.to_string_lossy()}),
        Err(e) => {
            log::error!("looks: history export failed: {e}");
            json!({"ok": false, "error": e})
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_nested_bookmarks() {
        let items = vec![
            json!({"type": "bookmark"}),
            json!({"type": "folder", "children": [{"type": "bookmark"}, {"type": "divider"}, {"type": "folder", "children": [{"type": "bookmark"}]}]}),
        ];
        assert_eq!(count_bookmarks(&items), 3);
    }

    #[test]
    fn date_shape() {
        let d = today();
        assert_eq!(d.len(), 10);
        assert_eq!(&d[4..5], "-");
        assert!(d.starts_with("20"));
    }
}
