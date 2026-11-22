//! Spell check (features/spellcheck.js + ipc/spellcheck.js): one setting,
//! `spellcheck` = `{ enabled, languages, words }`, for every profile the
//! engine has — each space's, and the private one.
//!
//! The engine takes the languages as Chromium's `spellcheck.dictionaries`
//! preference (empty list = automatic: the interface language and English).
//! The custom dictionary is the stored word list: a word is taught to every
//! live profile when added, and each profile is taught the list on its first
//! page this run. The engine has no way to forget a word, so at startup each
//! profile's dictionary file is rewritten from the list — a removed word is
//! gone after a restart.

use std::{collections::HashSet, path::Path};

use serde_json::{json, Value};

use crate::{
    app::App,
    ipc::{Call, Reply, ViewKey},
};

/// The languages Chromium has dictionaries for (Electron's
/// `availableSpellCheckerLanguages`).
pub const AVAILABLE: &[&str] = &[
    "af", "bg", "ca", "cs", "cy", "da", "de", "de-DE", "el", "en-AU", "en-CA", "en-GB", "en-GB-oxendict", "en-US", "es",
    "es-419", "es-AR", "es-ES", "es-MX", "es-US", "et", "fa", "fo", "fr", "fr-FR", "he", "hi", "hr", "hu", "hy", "id", "it",
    "it-IT", "ko", "lt", "lv", "nb", "nl", "pl", "pt", "pt-BR", "pt-PT", "ro", "ru", "sh", "sk", "sl", "sq", "sr", "sv",
    "ta", "tg", "tr", "uk", "vi",
];

/// The name of a profile's custom dictionary in its engine folder.
const DICTIONARY_FILE: &str = "Custom Dictionary.txt";

#[derive(Default)]
pub struct State {
    /// The settings have been handed to the engine this run.
    applied: bool,
    /// Profiles (space, private) taught the word list this run.
    seeded: HashSet<(String, bool)>,
}

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    Some(match call.channel.as_str() {
        "spellcheck:state" => Ok(state(app)),
        "spellcheck:set" => {
            let mut cur = config(app);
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
            apply(app);
            Ok(state(app))
        }
        "spellcheck:words" => Ok(json!(words(app))),
        "spellcheck:add-word" => Ok(json!(add_word(app, call.str(0)))),
        "spellcheck:remove-word" => {
            let word = call.str(0).trim().to_string();
            if word.is_empty() {
                return Some(Ok(json!(false)));
            }
            let mut list = words(app);
            list.retain(|x| x != &word);
            set_words(app, list);
            Ok(json!(true))
        }
        _ => return None,
    })
}

fn config(app: &mut App) -> Value {
    let v = app.state.get("spellcheck");
    let mut m = v.as_object().cloned().unwrap_or_default();
    m.entry("enabled").or_insert(json!(true));
    m.entry("languages").or_insert(json!([]));
    Value::Object(m)
}

fn words(app: &mut App) -> Vec<String> {
    config(app)["words"].as_array().map(|a| a.iter().filter_map(|w| w.as_str().map(String::from)).collect()).unwrap_or_default()
}

fn set_words(app: &mut App, mut list: Vec<String>) {
    list.sort_by_key(|a| a.to_lowercase());
    list.dedup();
    let mut cur = config(app);
    cur["words"] = json!(list);
    app.state.set("spellcheck", cur);
}

/// The chosen languages, or (none chosen) the automatic ones.
fn languages(app: &mut App) -> (Vec<String>, bool) {
    let chosen: Vec<String> = config(app)["languages"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).filter(|l| AVAILABLE.contains(l)).map(String::from).collect())
        .unwrap_or_default();
    if !chosen.is_empty() {
        return (chosen, false);
    }
    (automatic(app.state.i18n.current_locale()), true)
}

/// The interface language (when there is a dictionary for it) and US English.
pub fn automatic(locale: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if AVAILABLE.contains(&locale) {
        out.push(locale.to_string());
    }
    if !out.iter().any(|l| l == "en-US") {
        out.push("en-US".into());
    }
    out
}

fn state(app: &mut App) -> Value {
    let enabled = config(app)["enabled"].as_bool() != Some(false);
    let (langs, automatic) = languages(app);
    json!({
        "enabled": enabled,
        "automatic": automatic,
        "languages": langs,
        "available": AVAILABLE,
        "systemLanguages": false,
    })
}

/// Hand the settings to the engine (every profile, now and later).
pub fn apply(app: &mut App) {
    let enabled = config(app)["enabled"].as_bool() != Some(false);
    let (langs, _) = languages(app);
    ns_engine::set_spellcheck(enabled, &langs);
    app.ext.tools.spell.applied = true;
}

/// Once the engine is up (the first window).
pub fn on_window_ready(app: &mut App) {
    if !app.ext.tools.spell.applied {
        apply(app);
    }
}

/// Add a word to the list and to every live profile's dictionary.
pub fn add_word(app: &mut App, word: &str) -> bool {
    let w = word.trim().to_string();
    if w.is_empty() || w.contains(char::is_whitespace) {
        return false;
    }
    let mut list = words(app);
    if !list.contains(&w) {
        list.push(w.clone());
        set_words(app, list);
    }
    for view in one_view_per_profile(app) {
        if !ns_engine::add_dictionary_word(view, &w) {
            log::debug!("spell: a profile's view had no page for {w}");
        }
    }
    true
}

/// A tab's page loaded: teach its profile the list, once per run.
pub fn on_tab_loaded(app: &mut App, key: &ViewKey) {
    let ViewKey::Tab(w, i) = key else { return };
    let Some((profile, view)) = app.windows.get(w).and_then(|x| x.tabs.get(i)).and_then(|t| Some(((t.workspace.clone(), t.private), t.view.as_ref()?.id()))) else {
        return;
    };
    if !app.ext.tools.spell.seeded.insert(profile) {
        return;
    }
    for word in words(app) {
        ns_engine::add_dictionary_word(view, &word);
    }
}

fn one_view_per_profile(app: &App) -> Vec<ns_engine::ViewId> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for win in app.windows.values() {
        for t in win.tabs.values() {
            if let Some(v) = &t.view {
                if seen.insert((t.workspace.clone(), t.private)) {
                    out.push(v.id());
                }
            }
        }
    }
    out
}

/// Before the engine starts: rewrite each profile's dictionary file from the
/// stored list, so removed words are forgotten.
pub fn sync_dictionary_files(engine_dir: &Path, settings: &Value) {
    let words: Vec<&str> = settings["words"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let Ok(dirs) = std::fs::read_dir(engine_dir) else { return };
    let body: String = words.iter().map(|w| format!("{w}\n")).collect();
    for d in dirs.flatten().filter(|d| d.path().is_dir()) {
        let file = d.path().join(DICTIONARY_FILE);
        if !file.exists() && words.is_empty() {
            continue;
        }
        if let Err(e) = std::fs::write(&file, &body) {
            log::warn!("spell: could not write {}: {e}", file.display());
        }
        // Chromium falls back to the backup when the file looks damaged.
        let _ = std::fs::remove_file(d.path().join(format!("{DICTIONARY_FILE}.backup")));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_languages() {
        assert_eq!(automatic("de"), ["de", "en-US"]);
        assert_eq!(automatic("en"), ["en-US"]);
        assert_eq!(automatic("en-US"), ["en-US"]);
    }

    #[test]
    fn dictionary_files_follow_the_list() {
        let root = std::env::temp_dir().join(format!("ns-spell-{}", std::process::id()));
        let p = root.join("Default");
        std::fs::create_dir_all(&p).unwrap();
        std::fs::write(p.join(DICTIONARY_FILE), "old\nchecksum_v1 = x").unwrap();
        sync_dictionary_files(&root, &json!({"words": ["northstar", "okay"]}));
        assert_eq!(std::fs::read_to_string(p.join(DICTIONARY_FILE)).unwrap(), "northstar\nokay\n");
        let _ = std::fs::remove_dir_all(&root);
    }
}
