//! The Settings page's own channels: search engines, language, spell check,
//! per-site zoom, saved passwords, sign-in profiles (containers), About and
//! diagnostics, and the settings whose change has a side effect here.

use ns_core::search::EngineInput;
use serde_json::{json, Value};
use webview2_com::{ClearBrowsingDataCompletedHandler, Microsoft::Web::WebView2::Win32::*};
use windows::core::Interface;
use wry::WebViewExtWindows;

use super::theme;
use crate::{
    app::{App, TabOpts},
    ipc::Call,
    ipc::Reply,
};

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    Some(match call.channel.as_str() {
        // ── Search engines ───────────────────────────────────────────────────
        "engines:list" => Ok(app.state.engines()),
        "engines:save" => Ok(save_engine(app, call.arg(0))),
        "engines:remove" => {
            let removed = app.state.engines.remove(call.str(0));
            if removed {
                persist_engines(app);
            }
            Ok(json!(removed))
        }

        // ── Language ─────────────────────────────────────────────────────────
        "i18n:set" => {
            let id = call.arg(0).as_str().unwrap_or("system").to_string();
            app.state.set("language", json!(id));
            let payload = json!({"locale": app.state.i18n.current_locale(), "catalogue": app.state.i18n.catalogue()});
            theme::broadcast(app, "language-changed", &[payload]);
            Ok(json!(app.state.i18n.current_locale()))
        }

        // ── Spell check (WebView2 uses the operating system's checker) ───────
        "spellcheck:state" => Ok(spell_state(app)),
        "spellcheck:set" => {
            let mut cur = spell_config(app);
            if let Some(p) = call.arg(0).as_object() {
                if let Some(e) = p.get("enabled") {
                    cur["enabled"] = json!(ns_store::settings::truthy(e));
                }
                if let Some(l) = p.get("languages").and_then(Value::as_array) {
                    let mut langs: Vec<String> = Vec::new();
                    for s in l.iter().filter_map(Value::as_str) {
                        if !langs.iter().any(|x| x == s) {
                            langs.push(s.to_string());
                        }
                    }
                    cur["languages"] = json!(langs);
                }
            }
            app.state.set("spellcheck", cur);
            Ok(spell_state(app))
        }
        "spellcheck:words" => Ok(json!(spell_words(app))),
        "spellcheck:add-word" | "spellcheck:remove-word" => {
            let word = call.str(0).trim().to_string();
            if word.is_empty() || word.contains(char::is_whitespace) {
                return Some(Ok(json!(false)));
            }
            let mut words = spell_words(app);
            words.retain(|x| x != &word);
            if call.channel == "spellcheck:add-word" {
                words.push(word);
                words.sort_by_key(|a| a.to_lowercase());
            }
            let mut cur = spell_config(app);
            cur["words"] = json!(words);
            app.state.set("spellcheck", cur);
            Ok(json!(true))
        }

        // ── Per-site zoom ────────────────────────────────────────────────────
        "zoom:list" => Ok(zoom_rows(&app.state.get("siteZoom"))),
        "zoom:clear" => {
            let origin = call.arg(0).as_str().filter(|s| !s.is_empty()).map(String::from);
            let mut map = app.state.get("siteZoom").as_object().cloned().unwrap_or_default();
            match &origin {
                Some(o) => {
                    map.remove(o);
                }
                None => map.clear(),
            }
            app.state.set("siteZoom", Value::Object(map));
            reset_open_zoom(app, origin.as_deref());
            Ok(json!(true))
        }

        // ── Saved passwords (Settings is a trusted page) ─────────────────────
        "passwords-list" => {
            let rows: Vec<Value> = app
                .state
                .store
                .passwords
                .list()
                .into_iter()
                .map(|p| json!({"id": p.id, "origin": p.origin, "username": p.username, "updatedAt": p.updated_at}))
                .collect();
            Ok(Value::Array(rows))
        }
        "passwords-reveal" => Ok(json!(app.state.store.passwords.get_password(call.str(0)))),
        "passwords-delete" => {
            let ok = app.state.store.passwords.delete(call.str(0));
            if ok {
                theme::broadcast(app, "passwords-changed", &[]);
            }
            Ok(json!(ok))
        }

        // ── Sign-in profiles (containers) ────────────────────────────────────
        "containers:listNamed" => Ok(json!(app.state.store.containers.list_named())),
        "containers:profiles" => Ok(login_profiles(app)),
        "containers:createNamed" => {
            let c = app.state.store.containers.create_named(call.str(0));
            theme::broadcast(app, "login-profiles:changed", &[]);
            Ok(json!(c))
        }
        "containers:update" => {
            let p = call.arg(1);
            let r = app.state.store.containers.update(call.str(0), p["name"].as_str(), p["color"].as_str());
            theme::broadcast(app, "login-profiles:changed", &[]);
            theme::broadcast(app, "profiles:changed", &[]);
            Ok(json!(r))
        }
        "containers:remove" => Ok(json!(remove_container(app, call.str(0)))),

        // ── About, updates, diagnostics ──────────────────────────────────────
        "app:version" => Ok(json!({
            "app": env!("CARGO_PKG_VERSION"),
            "mode": "native",
            "chrome": wry::webview_version().map(|v| format!("WebView2 {v}")).unwrap_or_default(),
            "platform": format!("win32 {}", if cfg!(target_arch = "x86_64") { "x64" } else { std::env::consts::ARCH }),
        })),
        "app:check-update" | "app:update-state" => Ok(json!({
            "status": "current", "current": env!("CARGO_PKG_VERSION"),
            "canInstall": false, "auto": app.state.get("autoUpdate").as_bool() != Some(false),
        })),
        "app:install-update" => Ok(json!(false)),
        "app:default-browser-status" => Ok(json!({"isDefault": false, "canPrompt": false, "supported": false})),
        "app:make-default-browser" => Ok(json!({"ok": false, "openedSettings": false})),
        "app:key-protection" => Ok(json!(app.state.store.crypto().protection().as_str())),
        "app:log-tail" => Ok(json!(log_tail(app))),
        "app:open-log" => {
            let p = log_path(app);
            let target = if p.exists() { p.clone() } else { app.state.store.log_dir() };
            reveal(&target);
            Ok(json!(p.to_string_lossy()))
        }
        "app:open-notices" => {
            let f = crate::assets::root().join("THIRD_PARTY_NOTICES.txt");
            if !f.exists() {
                log::warn!("looks: no notices file at {}", f.display());
                return Some(Ok(json!(false)));
            }
            Ok(json!(open_path(&f)))
        }
        "app:open-release" => {
            // A browser opens a web page as a tab.
            let url = call.str(0).trim().to_string();
            if !ns_core::url_security::is_safe_external(&url) {
                return Some(Ok(json!(false)));
            }
            app.create_tab(w, &url, TabOpts { active: true, ..Default::default() });
            Ok(json!(true))
        }
        "app:relaunch" => Ok(json!(relaunch(app))),
        "gpu:launched-with" => Ok(json!(app.state.get("hardwareAcceleration").as_bool() != Some(false))),
        "cert:clear-exceptions" => Ok(json!(true)),
        "privacy-get-stats" => {
            let s = app.state.shield.stats();
            Ok(json!({"blocked": s.blocked, "rules": s.rules, "listsLoaded": s.lists_loaded, "enabled": s.enabled}))
        }

        // ── Browsing data ────────────────────────────────────────────────────
        "settings-clear-history" => {
            for id in space_ids(app) {
                app.state.store.history_for(&id).clear();
            }
            theme::broadcast(app, "browsing-data-cleared", &[]);
            Ok(json!(true))
        }
        "clear-browsing-data" => Ok(clear_browsing_data(app, call.arg(0))),

        // ── Extensions (not supported by this engine host) ───────────────────
        "extensions-list" => Ok(json!([])),
        "extensions-add" | "extensions-install-id" => Ok(json!({"ok": false, "error": "Extensions are not available in this build."})),
        "extensions-open-store" | "extensions-remove" | "extensions-set-enabled" | "extensions-open-options" => Ok(json!(false)),

        // ── Import from another browser ──────────────────────────────────────
        "import-wizard:sources" => Ok(import_sources()),
        "import-wizard:run" => Ok(import_run(app, w, call.str(0), call.arg(1))),

        // ── Settings with side effects here ──────────────────────────────────
        "settings-set" => {
            let key = call.str(0);
            match key {
                "historyDays" | "historyMaxEntries" => {
                    app.state.set(key, call.arg(1).clone());
                    apply_retention(app);
                    Ok(json!(true))
                }
                "adBlockEnabled" => {
                    let v = call.arg(1).clone();
                    app.state.set(key, v.clone());
                    for win in app.windows.values() {
                        win.emit_all("adblock-set-enabled", &[json!(ns_store::settings::truthy(&v))]);
                    }
                    Ok(json!(true))
                }
                _ => return None,
            }
        }
        _ => return None,
    })
}

// ── Engines ──────────────────────────────────────────────────────────────────

pub fn engine_input(v: &Value) -> EngineInput {
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(String::from);
    EngineInput {
        id: s("id").filter(|x| !x.is_empty()),
        name: s("name").unwrap_or_default(),
        keyword: s("keyword"),
        url: s("url").unwrap_or_default(),
        suggest: s("suggest"),
    }
}

fn save_engine(app: &mut App, v: &Value) -> Value {
    match app.state.engines.upsert(engine_input(v)) {
        Ok(e) => {
            persist_engines(app);
            json!({"ok": true, "engine": e})
        }
        Err(e) => json!({"ok": false, "error": e}),
    }
}

fn persist_engines(app: &mut App) {
    let custom = json!(app.state.engines.custom());
    app.state.set("customEngines", custom);
    let list = app.state.engines();
    theme::broadcast(app, "engines-changed", &[list]);
}

// ── Import from another browser (ipc/import-wizard.js) ───────────────────

/// Each detected browser profile, without on-disk paths, with the browser's
/// own icon where its program can be found.
fn import_sources() -> Value {
    use std::{collections::HashMap, sync::Mutex};
    static ICONS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);
    let list = ns_store::browser_import::sources();
    let mut icons = ICONS.lock().unwrap_or_else(|e| e.into_inner());
    let icons = icons.get_or_insert_with(HashMap::new);
    let out: Vec<Value> = list
        .iter()
        .map(|s| {
            let icon = icons
                .entry(s.browser.clone())
                .or_insert_with(|| ns_store::browser_import::browser_exe(&s.browser).map(|p| crate::capture::exe_icon_data_url(&p)).unwrap_or_default())
                .clone();
            let mut v = s.public();
            v["icon"] = json!(icon);
            v
        })
        .collect();
    json!(out)
}

/// Import the chosen types (⊆ bookmarks, history, engines) from one source
/// into the sender's space.
fn import_run(app: &mut App, w: u32, id: &str, types: &Value) -> Value {
    use ns_store::browser_import as imp;
    let Some(src) = imp::find(id) else { return json!({"ok": false, "error": "not-found"}) };
    let mut want: Vec<&str> = types.as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    if want.is_empty() {
        want = vec!["bookmarks", "history"];
    }
    let space = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_else(|| "1".into());
    let mut result = json!({"ok": true, "browser": src.browser});
    let fail = |what: &str, e: String| {
        log::warn!("import: {what} from {}: {e}", src.browser);
        json!({"ok": false, "error": "read-failed"})
    };
    if want.contains(&"bookmarks") {
        let tree = match imp::bookmarks_of(&src) {
            Ok(t) => t,
            Err(e) => return fail("bookmarks", e),
        };
        let n = app.state.store.bookmarks_for(&space).import_tree(&format!("Imported from {}", src.browser), &tree);
        result["bookmarks"] = json!(n);
        theme::broadcast(app, "bookmarks-changed", &[]);
    }
    if want.contains(&"history") {
        let entries = match imp::history_of(&src, 10_000) {
            Ok(e) => e,
            Err(e) => return fail("history", e),
        };
        let n = app.state.store.history_for(&space).import_entries(&entries, None);
        result["history"] = json!(n);
    }
    if want.contains(&"engines") {
        let mut n = 0;
        for e in imp::engines_of(&src) {
            let input = EngineInput { id: None, name: e.name, keyword: Some(e.keyword).filter(|k| !k.is_empty()), url: e.url, suggest: None };
            match app.state.engines.upsert(input) {
                Ok(_) => n += 1,
                Err(err) => log::debug!("import: skip engine: {err}"),
            }
        }
        result["engines"] = json!(n);
        if n > 0 {
            persist_engines(app);
        }
    }
    log::info!("import: from {} → {result}", src.browser);
    result
}

// ── Spell check ──────────────────────────────────────────────────────────────

fn spell_config(app: &mut App) -> Value {
    let v = app.state.get("spellcheck");
    let mut m = v.as_object().cloned().unwrap_or_default();
    m.entry("enabled").or_insert(json!(true));
    m.entry("languages").or_insert(json!([]));
    Value::Object(m)
}

fn spell_words(app: &mut App) -> Vec<String> {
    spell_config(app)["words"].as_array().map(|a| a.iter().filter_map(|w| w.as_str().map(String::from)).collect()).unwrap_or_default()
}

fn spell_state(app: &mut App) -> Value {
    let c = spell_config(app);
    let langs = c["languages"].as_array().cloned().unwrap_or_default();
    // The system checker follows the OS language list, like macOS in the
    // original: there is no list to choose from here.
    json!({
        "enabled": c["enabled"].as_bool() != Some(false),
        "automatic": langs.is_empty(),
        "languages": langs,
        "available": [],
        "systemLanguages": true,
    })
}

// ── Zoom ─────────────────────────────────────────────────────────────────────

/// `scheme://host[:port]` of a web URL, or None.
pub fn origin_of(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.rsplit('@').next().unwrap_or(host);
    (!host.is_empty()).then(|| format!("{scheme}://{}", host.to_lowercase()))
}

/// settings.siteZoom (origin → Chromium zoom level) as the Settings rows.
pub fn zoom_rows(map: &Value) -> Value {
    let mut rows: Vec<(String, f64)> = map
        .as_object()
        .map(|m| m.iter().filter_map(|(k, v)| v.as_f64().map(|l| (k.clone(), l))).collect())
        .unwrap_or_default();
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    Value::Array(
        rows.into_iter()
            .map(|(origin, level)| json!({"origin": origin, "level": level, "percent": (1.2f64.powf(level) * 100.0).round() as i64}))
            .collect(),
    )
}

fn reset_open_zoom(app: &mut App, origin: Option<&str>) {
    for win in app.windows.values_mut() {
        let hits: Vec<u32> = win
            .tabs
            .iter()
            .filter(|(_, t)| t.view.is_some() && origin.is_none_or(|o| origin_of(&t.url).as_deref() == Some(o)))
            .map(|(i, _)| *i)
            .collect();
        for i in hits {
            win.zoom.remove(&i);
            if let Some(v) = win.tabs.get(&i).and_then(|t| t.view.as_ref()) {
                if let Err(e) = v.zoom(1.0) {
                    log::warn!("looks: reset zoom: {e}");
                }
            }
        }
    }
}

// ── Profiles (containers) ────────────────────────────────────────────────────

fn login_profiles(app: &App) -> Value {
    let spaces = app.state.store.profiles.list();
    let used_by = |id: &str| -> Vec<Value> {
        spaces
            .iter()
            .enumerate()
            .filter(|(_, s)| s.container.as_deref().unwrap_or("default") == id)
            .map(|(i, s)| json!({"id": s.id, "name": s.name, "emoji": s.emoji, "order": i}))
            .collect()
    };
    let mut out = vec![json!({"id": "default", "name": "Default", "color": null, "builtin": true, "spaces": used_by("default")})];
    for c in app.state.store.containers.list_named() {
        out.push(json!({"id": c.id, "name": c.name, "color": c.color, "builtin": false, "spaces": used_by(&c.id)}));
    }
    Value::Array(out)
}

fn remove_container(app: &mut App, id: &str) -> bool {
    if id.is_empty() || id == "default" {
        return false;
    }
    // Spaces on this profile go back to Default first.
    let moved: Vec<String> = app.state.store.profiles.list().into_iter().filter(|p| p.container.as_deref() == Some(id)).map(|p| p.id).collect();
    for s in &moved {
        let patch = ns_store::profiles::ProfilePatch { container: Some(Some("default".into())), ..Default::default() };
        app.state.store.profiles.update(s, &patch);
    }
    let ok = match app.state.store.containers.remove(id) {
        Some(partition) => {
            log::info!("looks: removed profile {id}; its jar ({partition}) is left on disk");
            true
        }
        None => false,
    };
    theme::broadcast(app, "profiles:changed", &[]);
    theme::broadcast(app, "login-profiles:changed", &[]);
    ok
}

// ── Diagnostics ──────────────────────────────────────────────────────────────

fn log_path(app: &App) -> std::path::PathBuf {
    app.state.store.log_dir().join("northstar.log")
}

fn log_tail(app: &App) -> String {
    let p = log_path(app);
    if p.exists() {
        ns_store::logfile::tail_file(&p, 300)
    } else {
        String::new()
    }
}

/// Show a file selected in Explorer (or open a folder).
pub fn reveal(p: &std::path::Path) {
    let r = if p.is_file() {
        std::process::Command::new("explorer").arg(format!("/select,{}", p.display())).spawn()
    } else {
        std::process::Command::new("explorer").arg(p).spawn()
    };
    if let Err(e) = r {
        log::warn!("looks: reveal {}: {e}", p.display());
    }
}

fn open_path(p: &std::path::Path) -> bool {
    match std::process::Command::new("explorer").arg(p).spawn() {
        Ok(_) => true,
        Err(e) => {
            log::warn!("looks: open {}: {e}", p.display());
            false
        }
    }
}

/// Start a fresh copy with the same arguments and leave. Every tab comes
/// back, whatever the startup setting.
fn relaunch(app: &mut App) -> bool {
    if app.smoke {
        return false;
    }
    app.state.set("restoreAfterUpdate", json!(true));
    let exe = match std::env::current_exe() {
        Ok(e) => e,
        Err(e) => {
            log::error!("looks: relaunch: {e}");
            return false;
        }
    };
    let args: Vec<String> = std::env::args().skip(1).collect();
    crate::features::on_quit(app);
    app.state.flush();
    match std::process::Command::new(exe).args(args).spawn() {
        Ok(_) => {
            app.windows.clear();
            std::process::exit(0);
        }
        Err(e) => {
            log::error!("looks: relaunch: {e}");
            false
        }
    }
}

// ── History retention and clearing ───────────────────────────────────────────

fn space_ids(app: &App) -> Vec<String> {
    let mut ids: Vec<String> = app.state.store.profiles.list().into_iter().map(|p| p.id).collect();
    if !ids.iter().any(|i| i == "1") {
        ids.push("1".into());
    }
    ids
}

fn apply_retention(app: &mut App) {
    let days = app.state.get("historyDays").as_f64();
    let max = app.state.get("historyMaxEntries").as_f64();
    for id in space_ids(app) {
        app.state.store.history_for(&id).set_retention(max, days);
    }
}

/// The span a range name covers, in ms (`None` = everything).
pub fn range_ms(range: &str) -> Option<i64> {
    match range {
        "hour" => Some(3_600_000),
        "day" => Some(86_400_000),
        "week" => Some(604_800_000),
        "month" => Some(2_419_200_000),
        _ => None,
    }
}

fn clear_browsing_data(app: &mut App, payload: &Value) -> Value {
    let range = payload["range"].as_str().unwrap_or("all");
    let types = &payload["types"];
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let since = range_ms(range).map(|s| now - s).unwrap_or(0);
    if types["history"].as_bool() == Some(true) {
        for id in space_ids(app) {
            app.state.store.history_for(&id).clear_since(since);
        }
    }
    let mut kinds = COREWEBVIEW2_BROWSING_DATA_KINDS(0);
    if types["cache"].as_bool() == Some(true) {
        kinds = COREWEBVIEW2_BROWSING_DATA_KINDS(kinds.0 | COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE.0 | COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE.0);
    }
    if types["cookies"].as_bool() == Some(true) {
        kinds = COREWEBVIEW2_BROWSING_DATA_KINDS(kinds.0 | COREWEBVIEW2_BROWSING_DATA_KINDS_ALL_SITE.0);
    }
    if kinds.0 != 0 {
        // One view per WebView2 profile: the chrome (default profile) and the
        // first live tab of each space.
        let mut seen = std::collections::HashSet::new();
        for win in app.windows.values() {
            let mut views = vec![("".to_string(), &win.chrome)];
            for t in win.tabs.values() {
                if let Some(v) = &t.view {
                    views.push((format!("{}:{}", t.workspace, t.private), v));
                }
            }
            for (k, v) in views {
                if !seen.insert(k) {
                    continue;
                }
                let r = v.webview().cast::<ICoreWebView2_13>().and_then(|wv| unsafe { wv.Profile() }).and_then(|p| p.cast::<ICoreWebView2Profile2>());
                match r {
                    Ok(p) => {
                        let done = ClearBrowsingDataCompletedHandler::create(Box::new(|hr| {
                            if let Err(e) = hr {
                                log::warn!("looks: clear browsing data: {e}");
                            }
                            Ok(())
                        }));
                        let res = if since == 0 {
                            unsafe { p.ClearBrowsingData(kinds, &done) }
                        } else {
                            unsafe { p.ClearBrowsingDataInTimeRange(kinds, since as f64 / 1000.0, now as f64 / 1000.0, &done) }
                        };
                        if let Err(e) = res {
                            log::warn!("looks: clear browsing data: {e}");
                        }
                    }
                    Err(e) => log::warn!("looks: clear browsing data profile: {e}"),
                }
            }
        }
    }
    theme::broadcast(app, "browsing-data-cleared", &[]);
    json!({"ok": true})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origins() {
        assert_eq!(origin_of("https://Example.com/a?b").as_deref(), Some("https://example.com"));
        assert_eq!(origin_of("http://u:p@host:8080/x").as_deref(), Some("http://host:8080"));
        assert_eq!(origin_of("northstar://settings"), None);
        assert_eq!(origin_of("about:blank"), None);
    }

    #[test]
    fn zoom_rows_sorted_with_percent() {
        let rows = zoom_rows(&json!({"https://b.com": 1.0, "https://a.com": 0.0, "bad": "x"}));
        assert_eq!(rows[0]["origin"], "https://a.com");
        assert_eq!(rows[0]["percent"], 100);
        assert_eq!(rows[1]["percent"], 120);
        assert_eq!(rows.as_array().unwrap().len(), 2);
    }

    #[test]
    fn engine_input_from_json() {
        let e = engine_input(&json!({"id": "", "name": "Kagi", "url": "https://kagi.com/search?q=%s", "keyword": "k"}));
        assert!(e.id.is_none());
        assert_eq!(e.name, "Kagi");
        assert_eq!(e.keyword.as_deref(), Some("k"));
    }

    #[test]
    fn ranges() {
        assert_eq!(range_ms("hour"), Some(3_600_000));
        assert_eq!(range_ms("all"), None);
    }
}
