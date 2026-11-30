//! Feature area: extensions (features/extensions.js, ipc/extensions.js).
//!
//! The engine runs Chrome extensions — content scripts, request blocking,
//! background workers — loaded at startup from the registry (com.rs), so an
//! install applies on the next launch; a switch goes at once through our
//! helper extension (helper.rs), and a removal too (live.rs `uninstall`). The toolbar (toolbar.rs, live.rs) hosts
//! their actions and popups, side panels sit beside the page
//! (layout/side_panel.rs), and Settings › Extensions or the store's own
//! button (store.rs) add, remove and switch them. Content scripts cannot match `northstar://`, so no
//! extension script runs beside trusted IPC.
//!
//! The registry (`extensions.json` in the profile folder) is the truth.
//!
//! Installs:
//! - an unpacked folder, loaded in place;
//! - a .crx/.zip file, signature-checked (crx.rs) and unpacked into the
//!   profile folder, the installed id bound to the signing key;
//! - a store id or URL, downloaded in the background and checked the same way
//!   (its signed id must be the one asked for).

pub mod crx;
mod com;
mod flows;
pub mod helper;
pub mod live;
mod store;
mod toolbar;

pub use toolbar::{after_event, POPUP};
pub use store::PAGE_SCRIPT as STORE_SCRIPT;

pub use com::startup_switches;
pub use helper::install as install_helper;
pub use com::unpacked_id as unpacked_id_pub;

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    app::{post, App, TabOpts, Target},
    event::UserEvent,
    ipc::{Call, Reply, ViewKey},
};

const STORE_URL: &str = "https://chromewebstore.google.com/category/extensions";

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Ext {
    /// The engine's id (known up front for signed packages and manifests with
    /// a key; otherwise filled in when the engine first loads it).
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub description: String,
    /// The unpacked extension folder.
    pub path: String,
    pub enabled: bool,
    /// Options page, relative to the extension root.
    #[serde(default)]
    pub options: Option<String>,
    /// A data: URL of its icon.
    #[serde(default)]
    pub icon: Option<String>,
    /// The folder is ours (unpacked from a package): delete it on removal.
    #[serde(default)]
    pub owned: bool,
}

#[derive(Default)]
pub struct State {
    reg: Option<Vec<Ext>>,
    /// Ids this browser installed and then removed: taken out of every
    /// profile that still has them (nothing else is ever removed).
    removed: Option<Vec<String>>,
    /// Web profiles brought in line with the registry this run.
    synced: HashSet<String>,
    cleaned: bool,
    /// Folders the engine loaded at startup (the registry's entries then;
    /// only the enabled ones without the helper).
    loaded: HashSet<String>,
    /// Our helper extension's hidden pages (helper.rs).
    pub helper: helper::Helper,
    /// A chrome has asked for the toolbar: keep the live views running.
    toolbar_seen: bool,
    live: live::Views,
    /// Sign-in flows and action clicks done over DevTools (flows.rs).
    flows: flows::Flows,
    /// Hidden views removing an extension from the running engine, and
    /// when each was made.
    gone: Vec<(ViewKey, crate::view::WebView, std::time::Instant)>,
}

fn reg_file(app: &App) -> PathBuf {
    app.state.data_dir.join("extensions.json")
}

fn owned_dir(app: &App) -> PathBuf {
    app.state.data_dir.join("extensions")
}

fn reg(app: &mut App) -> &mut Vec<Ext> {
    if app.ext.extensions.reg.is_none() {
        let list: Vec<Ext> = fs::read_to_string(reg_file(app)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        let helper = helper::dir(&app.state.data_dir).join("manifest.json").is_file();
        app.ext.extensions.helper.loaded = helper;
        app.ext.extensions.loaded = list.iter().filter(|e| e.enabled || helper).map(|e| e.path.clone()).collect();
        app.ext.extensions.reg = Some(list);
    }
    app.ext.extensions.reg.as_mut().unwrap()
}

fn removed_file(app: &App) -> PathBuf {
    app.state.data_dir.join("extensions-removed.json")
}

fn removed(app: &mut App) -> &mut Vec<String> {
    if app.ext.extensions.removed.is_none() {
        let list = fs::read_to_string(removed_file(app)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        app.ext.extensions.removed = Some(list);
    }
    app.ext.extensions.removed.as_mut().unwrap()
}

fn save(app: &mut App) {
    let gone = removed(app).clone();
    if let Err(e) = fs::write(removed_file(app), serde_json::to_vec(&gone).unwrap_or_default()) {
        log::error!("extensions: save removals: {e}");
    }
    let list = reg(app).clone();
    helper::write_state(&app.state.data_dir, &list);
    let file = reg_file(app);
    match serde_json::to_vec_pretty(&list) {
        Ok(b) => {
            if let Err(e) = fs::write(&file, b) {
                log::error!("extensions: save {}: {e}", file.display());
            }
        }
        Err(e) => log::error!("extensions: save: {e}"),
    }
}

// ── Manifest ─────────────────────────────────────────────────────────────────

/// `__MSG_name__` → the extension's default-locale message.
fn localize(root: &Path, manifest: &Value, s: &str) -> String {
    let Some(key) = s.strip_prefix("__MSG_").and_then(|x| x.strip_suffix("__")) else { return s.to_string() };
    let locale = manifest["default_locale"].as_str().unwrap_or("en");
    let msgs: Value = fs::read_to_string(root.join("_locales").join(locale).join("messages.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(Value::Null);
    msgs.as_object()
        .and_then(|m| m.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)))
        .and_then(|(_, v)| v["message"].as_str())
        .map(String::from)
        .unwrap_or_else(|| key.to_string())
}

fn icon_of(root: &Path, manifest: &Value) -> Option<String> {
    let icons = manifest["icons"].as_object()?;
    let mut sizes: Vec<(u32, &str)> = icons.iter().filter_map(|(k, v)| Some((k.parse().ok()?, v.as_str()?))).collect();
    // The smallest that is at least 32, else the largest.
    sizes.sort_by_key(|(s, _)| *s);
    let (_, rel) = sizes.iter().find(|(s, _)| *s >= 32).or_else(|| sizes.last())?;
    let file = root.join(rel.trim_start_matches('/'));
    let bytes = fs::read(&file).ok()?;
    let mime = match file.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "svg" => "image/svg+xml",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        _ => "image/png",
    };
    Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// A registry entry for the extension folder `root` (its manifest read).
pub fn describe(root: &Path, owned: bool) -> Result<Ext, String> {
    let text = fs::read_to_string(root.join("manifest.json")).map_err(|_| "Folder has no manifest.json".to_string())?;
    let m: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("manifest.json is not valid: {e}"))?;
    let name = localize(root, &m, m["name"].as_str().unwrap_or(""));
    if name.trim().is_empty() {
        return Err("manifest.json has no name".into());
    }
    let id = m["key"].as_str().and_then(|k| base64::engine::general_purpose::STANDARD.decode(k).ok()).map(|der| crx::id_from_public_key(&der));
    Ok(Ext {
        id,
        name,
        version: m["version"].as_str().unwrap_or("").to_string(),
        description: localize(root, &m, m["description"].as_str().unwrap_or("")).chars().take(300).collect(),
        path: root.to_string_lossy().into_owned(),
        enabled: true,
        options: m["options_page"].as_str().or_else(|| m["options_ui"]["page"].as_str()).map(|p| p.trim_start_matches('/').to_string()),
        icon: icon_of(root, &m),
        owned,
    })
}

// ── Packages ─────────────────────────────────────────────────────────────────

/// The folder holding manifest.json: `dir` itself or its one subfolder.
fn manifest_root(dir: &Path) -> Option<PathBuf> {
    if dir.join("manifest.json").is_file() {
        return Some(dir.to_path_buf());
    }
    let subs: Vec<PathBuf> = fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    match subs.as_slice() {
        [one] if one.join("manifest.json").is_file() => Some(one.clone()),
        _ => None,
    }
}

/// Check a .crx/.zip, unpack it under `into`, bind its manifest key to the
/// signer. `expect_id`: a store install must be the extension asked for.
pub fn unpack_package(bytes: &[u8], into: &Path, expect_id: Option<&str>) -> Result<PathBuf, String> {
    let verdict = crx::verify(bytes).map_err(|e| format!("Refused the package: {e}"))?;
    if let Some(want) = expect_id {
        match &verdict {
            crx::Verdict::Signed { id, .. } if id == want => {}
            crx::Verdict::Signed { id, .. } => return Err(format!("The store sent extension {id}, not {want}")),
            crx::Verdict::Unsigned { .. } => return Err("The store sent an unsigned package".into()),
        }
    }
    let dest = into.join(format!("{}-{:08x}", expect_id.unwrap_or("ext"), rand_u32()));
    fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    let fail = |e: String| {
        let _ = fs::remove_dir_all(&dest);
        e
    };
    let mut z = zip::ZipArchive::new(std::io::Cursor::new(&bytes[verdict.zip_offset()..])).map_err(|e| fail(format!("Could not unpack: {e}")))?;
    for n in 0..z.len() {
        let mut f = z.by_index(n).map_err(|e| fail(e.to_string()))?;
        let Some(rel) = f.enclosed_name() else { return Err(fail(format!("unsafe path in package: {}", f.name()))) };
        let out = dest.join(rel);
        if f.is_dir() {
            fs::create_dir_all(&out).map_err(|e| fail(e.to_string()))?;
            continue;
        }
        if let Some(p) = out.parent() {
            fs::create_dir_all(p).map_err(|e| fail(e.to_string()))?;
        }
        let mut buf = Vec::new();
        std::io::Read::read_to_end(&mut f, &mut buf).map_err(|e| fail(e.to_string()))?;
        fs::write(&out, buf).map_err(|e| fail(e.to_string()))?;
    }
    let root = manifest_root(&dest).ok_or_else(|| fail("No manifest.json in the package".into()))?;
    let file = root.join("manifest.json");
    let text = fs::read_to_string(&file).map_err(|e| fail(e.to_string()))?;
    let mut m: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| fail(format!("manifest.json is not valid: {e}")))?;
    if crx::reconcile_key(&mut m, &verdict).map_err(|e| fail(format!("Refused the package: {e}")))? {
        fs::write(&file, serde_json::to_vec_pretty(&m).unwrap_or_default()).map_err(|e| fail(e.to_string()))?;
    }
    Ok(root)
}

fn rand_u32() -> u32 {
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
    t ^ std::process::id().rotate_left(16)
}

/// A store id from an id or a store URL.
pub fn store_id(input: &str) -> Option<String> {
    let s = input.trim().to_ascii_lowercase();
    let bytes = s.as_bytes();
    (0..bytes.len().saturating_sub(31))
        .map(|i| &s[i..i + 32])
        .find(|w| w.bytes().all(|b| (b'a'..=b'p').contains(&b)))
        .map(String::from)
}

fn store_download_url(id: &str) -> String {
    let ver = ns_engine::chromium_version();
    format!("https://clients2.google.com/service/update2/crx?response=redirect&prodversion={ver}&acceptformat=crx2,crx3&x=id%3D{id}%26installsource%3Dondemand%26uc")
}

// ── Registry changes ─────────────────────────────────────────────────────────

/// `later`: the change waits for the next start (the engine loads
/// extensions at startup, see the module doc) — say so where it was made.
fn changed(app: &mut App, later: bool) {
    save(app);
    sync(app, true);
    for win in app.windows.values() {
        win.emit_all("extensions-changed", &[]);
        if later {
            win.emit("notice", &[json!({"text": "Extension changes take effect the next time Northstar starts."})]);
        }
    }
    toolbar::changed(app);
}

fn register(app: &mut App, e: Ext) -> Value {
    if let Some(id) = &e.id {
        removed(app).retain(|x| x != id);
    }
    let list = reg(app);
    // Re-adding the same folder or id replaces the old entry.
    list.retain(|x| x.path != e.path && (e.id.is_none() || x.id != e.id));
    let out = json!({"ok": true, "id": e.id, "name": e.name});
    list.push(e);
    list.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    changed(app, true);
    out
}

/// Bring every web profile in use in line with the registry (`force`), or
/// only those not yet seen this run.
pub fn sync(app: &mut App, force: bool) {
    let wanted: Vec<com::Wanted> = reg(app).iter().map(|e| com::Wanted { id: e.id.clone(), path: e.path.clone() }).collect();
    let gone = removed(app).clone();
    let mut seen: HashSet<String> = HashSet::new();
    let mut targets: Vec<(u32, u32, String)> = Vec::new();
    for (w, win) in &app.windows {
        if win.private {
            continue;
        }
        for (i, t) in &win.tabs {
            if t.view.is_none() || t.ui || t.private {
                continue;
            }
            let key = t.profile.clone().or_else(|| app.space_profile.as_ref().and_then(|f| f(&t.workspace))).unwrap_or_else(|| "default".into());
            if seen.insert(key.clone()) {
                targets.push((*w, *i, key));
            }
        }
    }
    for (w, i, key) in targets {
        if !force && app.ext.extensions.synced.contains(&key) {
            continue;
        }
        if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()) {
            com::apply(v, wanted.clone(), gone.clone(), app.proxy.clone());
            app.ext.extensions.synced.insert(key);
        }
    }
}

fn list_rows(app: &mut App) -> Value {
    let pins = app.state.get("extPinned").clone();
    let rows: Vec<Value> = reg(app)
        .iter()
        .map(|e| {
            let id = e.id.clone().unwrap_or_else(|| e.path.clone());
            json!({
                "pinned": pins[&id].as_bool() != Some(false),
                "id": id,
                "name": e.name, "version": e.version, "description": e.description,
                "icon": e.icon, "enabled": e.enabled,
                "optionsUrl": e.options.as_ref().zip(e.id.as_ref()).map(|(p, id)| format!("chrome-extension://{id}/{p}")),
            })
        })
        .collect();
    json!(rows)
}

/// An installed extension's name (empty when it is not in the registry).
pub fn name_of(app: &App, id: &str) -> String {
    app.ext.extensions.reg.iter().flatten().find(|e| e.id.as_deref() == Some(id)).map(|e| e.name.clone()).unwrap_or_default()
}

fn find_idx(app: &mut App, id: &str) -> Option<usize> {
    reg(app).iter().position(|e| e.id.as_deref() == Some(id) || e.path == id)
}

fn remove(app: &mut App, id: &str) -> bool {
    let Some(n) = find_idx(app, id) else { return false };
    let e = reg(app).remove(n);
    if let Some(id) = &e.id {
        let gone = removed(app);
        if !gone.contains(id) {
            gone.push(id.clone());
        }
    }
    // One the engine is running goes now; one switched off stays off until
    // it is no longer loaded, at the next start; one added this run was
    // never loaded.
    let running = app.ext.extensions.loaded.contains(&e.path);
    if let (true, Some(id)) = (running && e.enabled, &e.id) {
        live::uninstall(app, id);
    }
    changed(app, !running);
    if e.owned {
        // The engine may still hold files a moment; leftovers go at next start.
        let _ = fs::remove_dir_all(&e.path);
    }
    true
}

/// Switch an extension: at once when the engine loaded it (the helper's
/// `chrome.management.setEnabled`), else from the next start.
fn set_enabled(app: &mut App, id: &str, on: bool) -> bool {
    let Some(n) = find_idx(app, id) else { return false };
    reg(app)[n].enabled = on;
    let e = reg(app)[n].clone();
    let ext_id = e.id.clone().unwrap_or_else(|| com::unpacked_id(&e.path));
    let now = app.ext.extensions.loaded.contains(&e.path) && helper::set_enabled(app, &ext_id, on);
    changed(app, !now);
    true
}

fn open_in_tab(app: &mut App, w: u32, url: &str) {
    // A blank web tab (on the space's profile, where extensions live).
    let Some(idx) = app.create_tab(w, "newtab", TabOpts { active: true, ..Default::default() }) else { return };
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&idx)).and_then(|t| t.view.as_ref()) {
        if let Err(e) = v.load_url(url) {
            log::warn!("extensions: open {url}: {e}");
        }
    }
}

/// The window a call acts in: the sender's, else the first.
fn window_of(app: &App, call: &Call) -> Option<u32> {
    let w = call.from.window();
    if app.windows.contains_key(&w) {
        Some(w)
    } else {
        app.windows.keys().next().copied()
    }
}

/// Orphaned package folders (a removal the engine still held) go at start.
fn cleanup(app: &mut App) {
    let dir = owned_dir(app);
    let keep: HashSet<String> = reg(app).iter().filter(|e| e.owned).map(|e| e.path.clone()).collect();
    let Ok(rd) = fs::read_dir(&dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let used = keep.iter().any(|k| Path::new(k).starts_with(&p));
        if !used {
            if let Err(err) = fs::remove_dir_all(&p) {
                log::debug!("extensions: cleanup {}: {err}", p.display());
            }
        }
    }
}

// ── Hooks ────────────────────────────────────────────────────────────────────

pub fn route(app: &mut App, _target: &Target, call: &Call) -> Option<Reply> {
    if let Some(r) = toolbar::route(app, call) {
        return Some(r);
    }
    if let Some(r) = store::route(app, call) {
        return Some(r);
    }
    if !call.channel.starts_with("extensions-") {
        return None;
    }
    let w = window_of(app, call)?;
    Some(Ok(match call.channel.as_str() {
        "extensions-list" => list_rows(app),
        "extensions-remove" => json!(remove(app, call.str(0))),
        "extensions-set-enabled" => json!(set_enabled(app, call.str(0), call.arg(1).as_bool().unwrap_or(true))),
        "extensions-open-options" => {
            let url = find_idx(app, call.str(0)).and_then(|n| {
                let e = &reg(app)[n];
                e.options.as_ref().zip(e.id.as_ref()).map(|(p, id)| format!("chrome-extension://{id}/{p}"))
            });
            match url {
                Some(u) => {
                    open_in_tab(app, w, &u);
                    json!(true)
                }
                None => json!(false),
            }
        }
        "extensions-open-store" => {
            app.create_tab(w, STORE_URL, TabOpts { active: true, ..Default::default() });
            json!(true)
        }
        "extensions-add" => {
            let mut dlg = rfd::FileDialog::new();
            if let Some(win) = app.windows.get(&w) {
                dlg = dlg.set_parent(&win.window);
            }
            if call.str(0) == "crx" {
                let Some(file) = dlg.set_title("Select extension (.crx)").add_filter("Chrome extension", &["crx", "zip"]).pick_file() else {
                    return Some(Ok(json!({"canceled": true})));
                };
                let into = owned_dir(app);
                match fs::read(&file).map_err(|e| e.to_string()).and_then(|b| unpack_package(&b, &into, None)).and_then(|root| describe(&root, true)) {
                    Ok(e) => register(app, e),
                    Err(err) => json!({"ok": false, "error": err}),
                }
            } else {
                // The smoke run cannot click a folder picker: it "chooses" the
                // test extension it wrote into its own data folder.
                let picked = if app.smoke { Some(app.state.data_dir.join("smoke-ext")) } else { dlg.set_title("Select unpacked extension folder").pick_folder() };
                let Some(dir) = picked else {
                    return Some(Ok(json!({"canceled": true})));
                };
                match describe(&dir, false) {
                    Ok(e) => register(app, e),
                    Err(err) => json!({"ok": false, "error": err}),
                }
            }
        }
        "extensions-install-id" => {
            let Some(id) = store_id(call.str(0)) else {
                return Some(Ok(json!({"ok": false, "error": "That is not an extension id or store link."})));
            };
            return Some(crate::ipc::deferred(start_store_install(app, id)));
        }
        _ => return None,
    }))
}

/// Download and install store extension `id` in the background; the
/// returned op is answered (`{ok, id, name}` or `{ok: false, error}`) when
/// it lands.
fn start_store_install(app: &mut App, id: String) -> u64 {
    let op = app.next_seq();
    let (proxy, into, url) = (app.proxy.clone(), owned_dir(app), store_download_url(&id));
    std::thread::spawn(move || {
        let r = install_from_store(&url, &id, &into);
        post(&proxy, UserEvent::Feature("extensions", "store".into(), json!({"op": op, "result": r.map(|p| p.to_string_lossy().into_owned())})));
    });
    op
}

fn install_from_store(url: &str, id: &str, into: &Path) -> Result<PathBuf, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(std::time::Duration::from_secs(120))).build().into();
    let mut res = agent.get(url).call().map_err(|e| format!("Could not reach the store: {e}"))?;
    let bytes = res.body_mut().with_config().limit(256 * 1024 * 1024).read_to_vec().map_err(|e| format!("Download failed: {e}"))?;
    if bytes.len() < 16 {
        return Err("The store has no package for that id.".into());
    }
    unpack_package(&bytes, into, Some(id))
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    toolbar::on_event(app, ev);
    let UserEvent::Feature("extensions", kind, d) = ev else { return };
    match kind.as_str() {
        "store" => {
            let op = d["op"].as_u64().unwrap_or(0);
            let reply = match d["result"]["Ok"].as_str().map(PathBuf::from) {
                Some(root) => match describe(&root, true) {
                    Ok(e) => register(app, e),
                    Err(err) => json!({"ok": false, "error": err}),
                },
                None => json!({"ok": false, "error": d["result"]["Err"].as_str().unwrap_or("The install failed.")}),
            };
            app.answer(op, reply);
        }
        // The engine loaded an extension: remember its id.
        "added" => {
            let (path, id) = (d["path"].as_str().unwrap_or(""), d["id"].as_str().unwrap_or(""));
            if id.is_empty() {
                return;
            }
            removed(app).retain(|x| x != id);
            let list = reg(app);
            let mut dirty = false;
            for e in list.iter_mut().filter(|e| e.path == path && e.id.as_deref() != Some(id)) {
                e.id = Some(id.to_string());
                dirty = true;
            }
            if dirty {
                save(app);
                for win in app.windows.values() {
                    win.emit_all("extensions-changed", &[]);
                }
                toolbar::changed(app);
            }
        }
        "targets" => flows::targets(app, d),
        "own-target" => flows::own_target(app, d),
        "click-calls" => flows::click_calls(app, d),
        "auth-redirect" => flows::redirected(app, d),
        "add-failed" => log::warn!("extensions: the engine refused {}: {}", d["path"], d["error"]),
        other => log::debug!("extensions: unknown event {other}"),
    }
}

pub fn on_tick(app: &mut App) {
    reg(app);
    helper::on_tick(app);
    live::on_tick(app);
    flows::on_tick(app);
}

pub fn on_quit(app: &mut App) {
    flows::on_quit(app);
}

pub fn on_window_closing(app: &mut App, w: u32) {
    flows::window_closing(app, w);
}

/// A web view appeared: its profile gets the installed set (once per run).
pub fn on_view_created(app: &mut App, key: &ViewKey) {
    if !app.ext.extensions.cleaned {
        app.ext.extensions.cleaned = true;
        cleanup(app);
    }
    if matches!(key, ViewKey::Tab(..)) {
        sync(app, false);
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

    fn on_view_created(&self, app: &mut App, key: &ViewKey) {
        on_view_created(app, key)
    }

    fn on_tick(&self, app: &mut App, _target: &Target) {
        on_tick(app)
    }

    fn on_quit(&self, app: &mut App) {
        on_quit(app)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ns-ext-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut out);
            for (n, d) in files {
                z.start_file(*n, zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut z, d).unwrap();
            }
            z.finish().unwrap();
        }
        out.into_inner()
    }

    /// Network: a real store package (RSA-signed CRX3), downloaded, verified
    /// and unpacked. Run with `cargo test -- --ignored store_download`.
    #[test]
    #[ignore]
    fn store_download_verifies() {
        let d = tmp("store");
        let id = "ddkjiahejlhfcafbddmgiahcphecmpfh";
        let url = format!("https://clients2.google.com/service/update2/crx?response=redirect&prodversion=140.0.0.0&acceptformat=crx2,crx3&x=id%3D{id}%26installsource%3Dondemand%26uc");
        let root = install_from_store(&url, id, &d).unwrap();
        let e = describe(&root, true).unwrap();
        assert_eq!(e.id.as_deref(), Some(id));
        println!("installed {} {}", e.name, e.version);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn store_ids_from_ids_and_links() {
        let id = "cjpalhdlnbpafiamejdnhcphjbkeiagm";
        assert_eq!(store_id(id).as_deref(), Some(id));
        assert_eq!(store_id(&format!("https://chromewebstore.google.com/detail/ublock-origin/{id}?hl=en")).as_deref(), Some(id));
        assert_eq!(store_id("not an id"), None);
    }

    #[test]
    fn describes_a_folder_with_localized_name_and_icon() {
        let d = tmp("describe");
        fs::create_dir_all(d.join("_locales").join("en")).unwrap();
        fs::write(d.join("_locales/en/messages.json"), r#"{"appName": {"message": "Tidy Tabs"}}"#).unwrap();
        fs::write(d.join("icon48.png"), b"\x89PNG").unwrap();
        fs::write(
            d.join("manifest.json"),
            r#"{"manifest_version": 3, "name": "__MSG_appName__", "version": "1.2", "default_locale": "en", "icons": {"16": "x.png", "48": "icon48.png"}, "options_ui": {"page": "opts.html"}}"#,
        )
        .unwrap();
        let e = describe(&d, false).unwrap();
        assert_eq!((e.name.as_str(), e.version.as_str(), e.options.as_deref()), ("Tidy Tabs", "1.2", Some("opts.html")));
        assert!(e.icon.unwrap().starts_with("data:image/png;base64,"));
        assert!(e.id.is_none(), "no key: the engine names it");
        assert!(describe(&d.join("nope"), false).is_err());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_signed_package_unpacks_with_its_key_bound() {
        let d = tmp("package");
        let zip = zip_of(&[("manifest.json", br#"{"manifest_version": 3, "name": "Signed", "version": "1"}"#)]);
        let (crx_bytes, id) = crx::tests::make_crx(&zip, false);
        let root = unpack_package(&crx_bytes, &d, Some(&id)).unwrap();
        let e = describe(&root, true).unwrap();
        assert_eq!(e.id.as_deref(), Some(id.as_str()), "the installed id is the signed id");
        assert!(unpack_package(&crx_bytes, &d, Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).is_err(), "the store must send what was asked for");
        let (bad, _) = crx::tests::make_crx(&zip, true);
        assert!(unpack_package(&bad, &d, None).is_err(), "a tampered package is refused");
        assert!(unpack_package(&zip, &d, None).is_ok(), "a bare zip installs unsigned");
        let _ = fs::remove_dir_all(&d);
    }
}
