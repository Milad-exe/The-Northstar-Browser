//! Process-wide browser state shared by every window: the stores (ns-store),
//! language and search engines (ns-core) and the privacy shield (ns-shield).

use std::{path::PathBuf, sync::Arc};

use ns_core::{i18n::I18n, omnibox, search::SearchEngines};
use ns_shield::{Shield, ShieldConfig};
use ns_store::Store;
use serde_json::{json, Value};

pub struct State {
    pub data_dir: PathBuf,
    pub store: Store,
    pub i18n: I18n,
    pub engines: SearchEngines,
    pub shield: Arc<Shield>,
}

fn shield_config(store: &mut Store, data_dir: &std::path::Path) -> ShieldConfig {
    let s = &mut store.settings;
    ShieldConfig {
        data_dir: data_dir.join("northstar"),
        adblock_enabled: s.get_bool("adBlockEnabled"),
        https_upgrade: s.get_bool("httpsUpgrade"),
        strip_tracking_params: s.get_bool("stripTrackingParams"),
        privacy_signals: s.get_bool("privacySignals"),
        trim_referrer: s.get_bool("trimReferrer"),
        block_third_party_cookies: s.get_bool("blockThirdPartyCookies"),
        chromium_version: ns_engine::chromium_version(),
        ..ShieldConfig::default()
    }
}

impl State {
    pub fn open(data_dir: PathBuf) -> State {
        let _ = std::fs::create_dir_all(&data_dir);
        let mut store = match Store::open(&data_dir) {
            Ok(s) => s,
            Err(e) => {
                log::error!("store: {e}; running on a throwaway profile");
                let tmp = std::env::temp_dir().join(format!("northstar-fallback-{}", std::process::id()));
                Store::open(&tmp).expect("temporary profile")
            }
        };
        let (mut i18n, warnings) = I18n::load_dir(&crate::assets::root().join("locales"));
        for w in warnings {
            log::warn!("i18n: {w}");
        }
        let lang = store.settings.get("language").as_str().unwrap_or("system").to_string();
        i18n.set_language(&lang, &system_locale());
        let engines = SearchEngines::from_stored(&store.settings.get("customEngines"));
        let shield = Shield::new(shield_config(&mut store, &data_dir));
        // The per-site shield, as saved (site-info's "protections off").
        shield.set_sites_off(store.site_permissions.sites_off());
        let shield = Arc::new(shield);
        {
            // The cached filter lists are read and compiled off the startup
            // path (a few hundred milliseconds on a cold disk): the built-in
            // rules block until the engine is swapped in. Then stale lists
            // are refreshed; failures are fine.
            let s = shield.clone();
            std::thread::spawn(move || {
                let t0 = std::time::Instant::now();
                let n = s.load_lists();
                log::info!("shield: {n} filter lists loaded in {} ms", t0.elapsed().as_millis());
                let r = s.refresh_lists_blocking();
                log::info!("shield: lists refreshed {r:?}");
            });
        }
        State { data_dir, store, i18n, engines, shield }
    }

    pub fn get(&mut self, key: &str) -> Value {
        self.store.settings.get(key)
    }

    /// Persisted settings must be declared in the DEFAULTS (invariant 1):
    /// an unknown key is refused.
    pub fn set(&mut self, key: &str, value: Value) -> bool {
        let ok = self.store.settings.set(key, value.clone());
        if !ok {
            log::warn!("settings: refused unknown key {key}");
            return false;
        }
        match key {
            "customEngines" => self.engines = SearchEngines::from_stored(&value),
            "language" => {
                let l = value.as_str().unwrap_or("system").to_string();
                self.i18n.set_language(&l, &system_locale());
            }
            "adBlockEnabled" | "httpsUpgrade" | "stripTrackingParams" | "privacySignals" | "trimReferrer"
            | "blockThirdPartyCookies" => {
                let cfg = shield_config(&mut self.store, &self.data_dir.clone());
                self.shield.set_config(cfg);
            }
            _ => {}
        }
        true
    }

    pub fn engines(&self) -> Value {
        serde_json::to_value(self.engines.all()).unwrap_or_else(|_| json!([]))
    }

    pub fn i18n(&self) -> Value {
        json!({"locale": self.i18n.current_locale(), "catalogue": self.i18n.catalogue()})
    }

    pub fn locales(&self) -> Value {
        Value::Array(
            self.i18n
                .locales()
                .into_iter()
                .map(|l| json!({"id": l.id, "name": l.name, "coverage": l.coverage}))
                .collect(),
        )
    }

    /// settings-get-sync: settings + engines + the language catalogue.
    pub fn settings_payload(&mut self) -> Value {
        let mut s = self.store.settings.get_all();
        s.insert("engines".into(), self.engines());
        s.insert("i18n".into(), self.i18n());
        Value::Object(s)
    }

    pub fn profiles(&self) -> Vec<Value> {
        self.store.profiles.list().into_iter().filter_map(|p| serde_json::to_value(p).ok()).collect()
    }

    pub fn profile(&self, id: &str) -> Value {
        self.store.profiles.meta(id).and_then(|p| serde_json::to_value(p).ok()).unwrap_or(Value::Null)
    }

    /// Typed text → URL to load (omnibox rules from renderer.js / tabs.js).
    pub fn resolve_input(&mut self, input: &str) -> String {
        let default = self.get("searchEngine").as_str().unwrap_or("google").to_string();
        let url = omnibox::to_navigable_url(input, &self.engines.all(), &default);
        ns_core::url_security::sanitize_url(Some(&url))
    }

    /// Store write-behind; called from the event loop's idle tick.
    pub fn tick(&mut self) {
        self.store.tick();
    }

    pub fn flush(&mut self) {
        self.store.flush();
    }
}

fn system_locale() -> String {
    std::env::var("LANG").ok().and_then(|l| l.split(['.', '_']).next().map(String::from)).unwrap_or_else(|| "en".into())
}
