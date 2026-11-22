//! Making a theme appear on every app surface (features/theme-runtime.js).
//!
//! The CSS-backed themes need only `<html data-theme>`; a derived or user
//! theme has no CSS anywhere, so its rule (`html[data-theme="<id>"]{…}`) is
//! written into a `<style id="ns-theme-css">` on each surface. Two paths keep
//! it there:
//!
//! - a script registered with `Page.addScriptToEvaluateOnNewDocument`, carrying
//!   the current theme, so every new document (a reload, an internal
//!   navigation, a reloaded overlay) comes up wearing it with no flash;
//! - an `evaluate_script` of the same script on a change, for the document
//!   already showing.
//!
//! Both are guarded on the app origin: a tab showing a website is never
//! restyled. Live editing paints inline custom properties instead (no
//! stylesheet swap per drag frame), and clearing removes exactly those.

use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{Arc, Mutex},
};

use ns_theme::{registry, registry::CustomTheme, Mode};
use serde_json::{json, Value};

use crate::view::WebView;

use crate::{
    app::App,
    assets,
    ipc::{emit_script, ViewKey},
};

pub const STYLE_ID: &str = "ns-theme-css";

thread_local! {
    /// Window → the theme its views are being painted with, as the script
    /// that applies it. A new view runs it before its page's own scripts
    /// (`App::build_view`): the document script is registered over DevTools
    /// only after the browser exists, too late for the first page it loads.
    static FIRST: RefCell<HashMap<u32, (Painted, String)>> = RefCell::new(HashMap::new());
}

fn remember(w: u32, lk: &Look) {
    let want = Painted { id: lk.id.clone(), css: lk.css.clone() };
    FIRST.with(|f| {
        let mut f = f.borrow_mut();
        if f.get(&w).map(|(p, _)| p != &want).unwrap_or(true) {
            let script = apply_script(&want.id, &want.css);
            f.insert(w, (want, script));
        }
    });
}

/// The script a new view of window `w` runs first (empty before the
/// window's theme is known).
pub fn first_paint(w: u32) -> String {
    FIRST.with(|f| f.borrow().get(&w).map(|(_, s)| s.clone()).unwrap_or_default())
}

/// Resolve a window's theme before its first view is made.
pub fn prepare_window(app: &mut App, w: u32) {
    let id = theme_for_window(app, w);
    let lk = look(&id, &customs(app));
    remember(w, &lk);
}

/// What one surface was last painted with.
#[derive(Clone, Debug, PartialEq)]
pub struct Painted {
    pub id: String,
    pub css: String,
}

/// A registered document-created script: its id arrives asynchronously, and a
/// newer registration supersedes it (the stale one is removed on arrival).
#[derive(Default)]
pub struct DocSlot {
    pub gen: u64,
    pub id: Option<String>,
}

#[derive(Default)]
pub struct Runtime {
    pub painted: HashMap<ViewKey, Painted>,
    pub doc: HashMap<ViewKey, (Painted, Arc<Mutex<DocSlot>>)>,
    pub mode: HashMap<ViewKey, Mode>,
    /// The default background a view was given (`None`: the engine's own,
    /// white — what a web page shows where it paints nothing).
    pub bg: HashMap<ViewKey, Option<String>>,
    /// window → the space its surfaces were last resolved for.
    pub spaces: HashMap<u32, String>,
    /// Custom properties a live preview wrote (so a clear removes only them).
    pub preview_keys: Vec<String>,
}

// ── Pure pieces ──────────────────────────────────────────────────────────────

/// The theme a window wears: its space's own, else the global setting.
pub fn pick_theme<'a>(space_theme: Option<&'a str>, global: &'a str) -> &'a str {
    match space_theme.map(str::trim) {
        Some(t) if !t.is_empty() => t,
        _ => {
            if global.trim().is_empty() {
                "default"
            } else {
                global
            }
        }
    }
}

/// The stored `customThemes` list; malformed entries are skipped.
pub fn parse_customs(v: &Value) -> Vec<CustomTheme> {
    v.as_array()
        .map(|a| a.iter().filter_map(|t| serde_json::from_value::<CustomTheme>(t.clone()).ok()).collect())
        .unwrap_or_default()
}

/// `#rrggbb` → an opaque RGBA for WebView2's default background.
pub fn hex_rgba(hex: &str) -> Option<(u8, u8, u8, u8)> {
    let h = hex.trim().trim_start_matches('#');
    let h: String = if h.len() == 3 { h.chars().flat_map(|c| [c, c]).collect() } else { h.to_string() };
    if h.len() != 6 || !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let p = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).ok();
    Some((p(0)?, p(2)?, p(4)?, 255))
}

fn js(s: &str) -> String {
    // serde_json escapes quotes and control characters; `</` is escaped too
    // so the text is safe anywhere a script could end up.
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into()).replace("</", "<\\/")
}

/// The script that puts theme `id` (with its injected `css`, `""` for a
/// CSS-backed theme) on an app document. Idempotent: running it twice, or a
/// newer one after an older one, leaves exactly the newest theme applied.
pub fn apply_script(id: &str, css: &str) -> String {
    format!(
        r#"(function(){{
if (location.origin !== {origin}) return;
window.__nsThemeState = {{ id: {id}, css: {css} }};
function paint(late){{
  var S = window.__nsThemeState, d = document.documentElement;
  if (!d) return false;
  if (S.id && S.id !== "default") {{ if (d.getAttribute("data-theme") !== S.id) d.setAttribute("data-theme", S.id); }}
  else if (d.hasAttribute("data-theme")) d.removeAttribute("data-theme");
  var s = document.getElementById({sid});
  if (S.css) {{
    if (!s) {{ s = document.createElement("style"); s.id = {sid}; }}
    var host = document.head || d;
    if (!s.parentNode || (late && document.head && s.parentNode !== document.head)) host.appendChild(s);
    else if (late && document.head && document.head.lastElementChild !== s) document.head.appendChild(s);
    if (s.textContent !== S.css) s.textContent = S.css;
  }} else if (s) s.remove();
  return true;
}}
if (!window.__nsThemePaint) {{
  window.__nsThemePaint = paint;
  document.addEventListener("DOMContentLoaded", function(){{ paint(true); }});
}}
if (!paint(document.readyState !== "loading")) {{
  var mo = new MutationObserver(function(){{ if (paint(false)) mo.disconnect(); }});
  mo.observe(document, {{ childList: true }});
}}
}})();"#,
        origin = js(assets::ORIGIN),
        id = js(id),
        css = js(css),
        sid = js(STYLE_ID),
    )
}

/// Paint tokens inline on `documentElement` (a live drag; nothing saved).
/// Only well-formed custom-property names are written.
pub fn preview_script(tokens: &[(String, String)]) -> String {
    let decls: String = tokens
        .iter()
        .filter(|(k, _)| valid_prop(k))
        .map(|(k, v)| format!("s.setProperty({},{});", js(k), js(v)))
        .collect();
    format!("(function(){{if(location.origin!=={}||!document.documentElement)return;var s=document.documentElement.style;{decls}}})();", js(assets::ORIGIN))
}

/// Remove exactly the properties a preview wrote — never `--sidebar-w` or
/// anything else the chrome sets inline itself.
pub fn clear_preview_script(keys: &[String]) -> String {
    let names = serde_json::to_string(&keys.iter().filter(|k| valid_prop(k)).collect::<Vec<_>>()).unwrap_or_else(|_| "[]".into());
    format!("(function(){{if(!document.documentElement)return;var s=document.documentElement.style;{names}.forEach(function(n){{s.removeProperty(n);}});}})();")
}

pub fn valid_prop(k: &str) -> bool {
    k.len() > 2 && k.starts_with("--") && k[2..].bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

// ── Resolution against the app ───────────────────────────────────────────────

pub fn customs(app: &mut App) -> Vec<CustomTheme> {
    parse_customs(&app.state.get("customThemes"))
}

pub fn global_theme(app: &mut App) -> String {
    app.state.get("theme").as_str().unwrap_or("default").to_string()
}

/// The theme id a window's surfaces wear.
pub fn theme_for_window(app: &mut App, w: u32) -> String {
    let global = global_theme(app);
    let ws = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_else(|| "1".into());
    let space = app.state.store.profiles.meta(&ws).and_then(|p| p.theme);
    pick_theme(space.as_deref(), &global).to_string()
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Surface {
    Chrome,
    Overlay,
    /// A tab; `internal` when its document is one of the app's pages.
    Tab { internal: bool },
}

fn is_internal(view: &WebView) -> bool {
    view.url().map(|u| assets::is_internal(&u)).unwrap_or(false)
}

/// Every view in a window, with what kind of surface it is.
pub fn surfaces(app: &App, w: u32) -> Vec<(ViewKey, Surface)> {
    let Some(win) = app.windows.get(&w) else { return Vec::new() };
    let mut out = vec![(ViewKey::Chrome(w), Surface::Chrome)];
    for (i, t) in &win.tabs {
        if let Some(v) = &t.view {
            out.push((ViewKey::Tab(w, *i), Surface::Tab { internal: is_internal(v) }));
        }
    }
    // The glance preview is a web page, not chrome: it gets no theme CSS.
    for n in win.overlays.keys().filter(|n| n.as_str() != crate::overlays::GLANCE) {
        out.push((ViewKey::Overlay(w, n.clone()), Surface::Overlay));
    }
    out
}

pub fn view_of<'a>(app: &'a App, key: &ViewKey) -> Option<&'a WebView> {
    view_in(&app.windows, key)
}

pub fn view_in<'a>(windows: &'a std::collections::BTreeMap<u32, crate::window::BrowserWindow>, key: &ViewKey) -> Option<&'a WebView> {
    let win = windows.get(&key.window())?;
    match key {
        ViewKey::Chrome(_) => Some(&win.chrome),
        ViewKey::Tab(_, i) => win.tabs.get(i)?.view.as_ref(),
        ViewKey::Overlay(_, n) => win.overlays.get(n).map(|o| &o.view),
    }
}

/// Everything one theme id resolves to that painting needs.
pub struct Look {
    pub id: String,
    pub css: String,
    pub mode: Mode,
    pub shell: String,
    pub page: String,
}

pub fn look(id: &str, customs: &[CustomTheme]) -> Look {
    let r = registry::resolve(id, customs);
    let tok = |k: &str| r.tokens.as_deref().and_then(|t| ns_theme::token(t, k)).map(str::to_string);
    let shell = tok("--shell").or_else(|| r.swatch.as_ref().map(|s| s.shell.clone())).unwrap_or_else(|| "#0a0a0b".into());
    let page = tok("--page").or_else(|| r.swatch.as_ref().map(|s| s.page.clone())).unwrap_or_else(|| "#121213".into());
    Look { css: r.css.clone().unwrap_or_default(), mode: r.mode, shell, page, id: r.id }
}

// ── Painting ─────────────────────────────────────────────────────────────────

/// Paint one surface. `force` re-applies even when nothing changed (a fresh
/// document after a load).
pub fn paint_view(app: &mut App, key: &ViewKey, force: bool) {
    let w = key.window();
    if !app.windows.contains_key(&w) {
        return;
    }
    let id = theme_for_window(app, w);
    let customs = customs(app);
    let lk = look(&id, &customs);
    paint_with(app, key, &lk, force);
}

fn paint_with(app: &mut App, key: &ViewKey, lk: &Look, force: bool) {
    remember(key.window(), lk);
    let kind = match key {
        ViewKey::Chrome(_) => Surface::Chrome,
        ViewKey::Overlay(..) => Surface::Overlay,
        ViewKey::Tab(..) => Surface::Tab { internal: view_of(app, key).map(is_internal).unwrap_or(false) },
    };
    let Some(view) = view_in(&app.windows, key) else { return };
    let rt = &mut app.ext.looks.rt;
    let want = Painted { id: lk.id.clone(), css: lk.css.clone() };

    // The engine's own colour scheme (scrollbars, form controls, a page's
    // prefers-color-scheme): per WebView2 profile, so a space's tabs follow it.
    if rt.mode.get(key) != Some(&lk.mode) {
        set_color_scheme(view, lk.mode);
        rt.mode.insert(key.clone(), lk.mode);
    }
    // What an app surface paints before its document does — no white
    // flash. A web page keeps the engine's white, as in any browser: the
    // theme's page colour would show through a page that sets no background
    // of its own (dark text on the dark theme's ground).
    let ui_tab = matches!(key, ViewKey::Tab(w, i) if app.windows.get(w).and_then(|x| x.tabs.get(i)).is_some_and(|t| t.ui));
    let bg = match kind {
        Surface::Chrome => Some(lk.shell.as_str()),
        Surface::Tab { internal } if internal || ui_tab => Some(lk.page.as_str()),
        Surface::Tab { .. } | Surface::Overlay => None,
    };
    if rt.bg.get(key).map(Option::as_deref) != Some(bg) {
        let had = rt.bg.get(key).is_some_and(Option::is_some);
        match bg.and_then(hex_rgba) {
            Some(c) => {
                if let Err(e) = view.set_background_color(c) {
                    log::warn!("looks: background {key:?}: {e}");
                }
            }
            None if had => view.clear_background_color(),
            None => {}
        }
        rt.bg.insert(key.clone(), bg.map(str::to_string));
    }
    // Every view gets the document-created script; it is origin-guarded, so a
    // tab that later navigates to an app page comes up themed.
    if rt.doc.get(key).map(|(p, _)| p != &want).unwrap_or(true) {
        let slot = rt.doc.get(key).map(|(_, s)| s.clone()).unwrap_or_default();
        register_doc_script(view, &slot, &apply_script(&want.id, &want.css));
        rt.doc.insert(key.clone(), (want.clone(), slot));
    }
    let surface = !matches!(kind, Surface::Tab { internal: false });
    if !surface {
        rt.painted.remove(key);
        return;
    }
    let changed = rt.painted.get(key) != Some(&want);
    if !(changed || force) {
        return;
    }
    if let (ViewKey::Chrome(w), Some((r, g, b, _))) = (key, hex_rgba(&lk.shell)) {
        super::corners::theme_changed(*w, 0xff00_0000 | (r as u32) << 16 | (g as u32) << 8 | b as u32);
    }
    let id_changed = rt.painted.get(key).map(|p| p.id != want.id).unwrap_or(true);
    if let Err(e) = view.evaluate_script(&apply_script(&want.id, &want.css)) {
        log::warn!("looks: paint {key:?}: {e}");
    }
    if id_changed || force {
        // The preloads keep their own attribute in step with this.
        if let Err(e) = view.evaluate_script(&emit_script("theme-changed", &[Value::String(want.id.clone())])) {
            log::warn!("looks: theme-changed {key:?}: {e}");
        }
    }
    rt.painted.insert(key.clone(), want);
}

/// Re-resolve every surface of every window (a theme or a space's theme
/// changed, or a theme's tokens did).
pub fn repaint_all(app: &mut App) {
    let customs = customs(app);
    let ids: Vec<u32> = app.windows.keys().copied().collect();
    for w in ids {
        let id = theme_for_window(app, w);
        let lk = look(&id, &customs);
        for (key, _) in surfaces(app, w) {
            paint_with(app, &key, &lk, false);
        }
        let ws = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_default();
        app.ext.looks.rt.spaces.insert(w, ws);
    }
}

/// A window moved to another space: what it resolves to may have changed.
pub fn sync_spaces(app: &mut App) {
    let moved: Vec<u32> = app
        .windows
        .iter()
        .filter(|(w, win)| app.ext.looks.rt.spaces.get(w).map(|s| s != &win.workspace).unwrap_or(false))
        .map(|(w, _)| *w)
        .collect();
    if moved.is_empty() {
        return;
    }
    let customs = customs(app);
    for w in moved {
        let id = theme_for_window(app, w);
        let lk = look(&id, &customs);
        for (key, _) in surfaces(app, w) {
            paint_with(app, &key, &lk, false);
        }
        let ws = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_default();
        app.ext.looks.rt.spaces.insert(w, ws);
    }
}

/// Forget views that no longer exist.
pub fn prune(app: &mut App) {
    let live: std::collections::HashSet<ViewKey> =
        app.windows.keys().copied().collect::<Vec<_>>().into_iter().flat_map(|w| surfaces(app, w).into_iter().map(|(k, _)| k)).collect();
    let rt = &mut app.ext.looks.rt;
    rt.painted.retain(|k, _| live.contains(k));
    rt.doc.retain(|k, _| live.contains(k));
    rt.mode.retain(|k, _| live.contains(k));
    rt.bg.retain(|k, _| live.contains(k));
    let windows: Vec<u32> = app.windows.keys().copied().collect();
    rt.spaces.retain(|w, _| windows.contains(w));
    FIRST.with(|f| f.borrow_mut().retain(|w, _| windows.contains(w)));
}

/// Paint a seed's tokens inline on one window's app surfaces.
pub fn preview(app: &mut App, w: u32, tokens: &[(String, String)]) {
    for (k, _) in tokens {
        if valid_prop(k) && !app.ext.looks.rt.preview_keys.contains(k) {
            app.ext.looks.rt.preview_keys.push(k.clone());
        }
    }
    let script = preview_script(tokens);
    run_on_surfaces(app, w, &script);
}

/// Drop a window's live overrides so the stylesheet shows again.
pub fn clear_preview(app: &mut App, w: u32) {
    if app.ext.looks.rt.preview_keys.is_empty() {
        return;
    }
    let script = clear_preview_script(&app.ext.looks.rt.preview_keys);
    run_on_surfaces(app, w, &script);
}

fn run_on_surfaces(app: &App, w: u32, script: &str) {
    for (key, kind) in surfaces(app, w) {
        if matches!(kind, Surface::Tab { internal: false }) {
            continue;
        }
        if let Some(v) = view_of(app, &key) {
            if let Err(e) = v.evaluate_script(script) {
                log::warn!("looks: script {key:?}: {e}");
            }
        }
    }
}

/// Send `channel` to every app surface of every window.
pub fn broadcast(app: &App, channel: &str, args: &[Value]) {
    for win in app.windows.values() {
        win.emit_all(channel, args);
    }
}

// ── Engine ───────────────────────────────────────────────────────────────────

fn set_color_scheme(view: &WebView, mode: Mode) {
    let value = if mode.is_light() { "light" } else { "dark" };
    let mut features = vec![json!({"name": "prefers-color-scheme", "value": value})];
    // A panel is cut to its card, so its card must not slide or fade: a
    // sliding card would show past its box for a frame, and a fade would fade
    // from the opaque view colour. Reduced motion turns both off.
    if view.is_panel() {
        features.push(json!({"name": "prefers-reduced-motion", "value": "reduce"}));
    }
    view.cdp("Emulation.setEmulatedMedia", json!({"features": features}), |r| {
        if r.is_none() {
            log::warn!("looks: preferred colour scheme was not set");
        }
    });
}

/// Replace the view's document script with `script` (a newer call wins
/// over one still in flight).
fn register_doc_script(view: &WebView, slot: &Arc<Mutex<DocSlot>>, script: &str) {
    let gen = {
        let mut s = slot.lock().unwrap_or_else(|e| e.into_inner());
        s.gen += 1;
        if let Some(old) = s.id.take() {
            view.cdp("Page.removeScriptToEvaluateOnNewDocument", json!({"identifier": old}), |_| {});
        }
        s.gen
    };
    let slot2 = slot.clone();
    let id = view.id();
    view.cdp("Page.addScriptToEvaluateOnNewDocument", json!({"source": script}), move |r| {
        let Some(new) = r.as_ref().and_then(|v| v["identifier"].as_str()).map(String::from) else {
            log::warn!("looks: document script was not registered");
            return;
        };
        let mut s = slot2.lock().unwrap_or_else(|e| e.into_inner());
        if s.gen == gen {
            s.id = Some(new);
        } else {
            // Superseded while in flight.
            ns_engine::devtools_method(id, "Page.removeScriptToEvaluateOnNewDocument", json!({"identifier": new}), 0);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn space_theme_wins_over_global() {
        assert_eq!(pick_theme(Some("fog"), "dusk"), "fog");
        assert_eq!(pick_theme(None, "dusk"), "dusk");
        assert_eq!(pick_theme(Some(""), "dusk"), "dusk");
        assert_eq!(pick_theme(Some("  "), ""), "default");
    }

    #[test]
    fn customs_skip_bad_rows() {
        let v = json!([{"id": "custom:a", "name": "A", "seed": {"mode": "dark", "colors": ["#336699"]}}, 7, "x"]);
        let c = parse_customs(&v);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].id, "custom:a");
        assert!(parse_customs(&json!(null)).is_empty());
    }

    #[test]
    fn hex_to_background() {
        assert_eq!(hex_rgba("#0a0a0b"), Some((10, 10, 11, 255)));
        assert_eq!(hex_rgba("fff"), Some((255, 255, 255, 255)));
        assert_eq!(hex_rgba("rgba(1,2,3,1)"), None);
    }

    #[test]
    fn apply_script_guards_origin_and_escapes() {
        let s = apply_script("custom:\"x", "html[data-theme=\"custom:\\\"x\"]{--page:#000}</style>");
        assert!(s.contains("location.origin !== \"northstar://app\""));
        assert!(s.contains(r#"id: "custom:\"x""#));
        assert!(!s.contains("</style>"));
        assert!(s.contains(STYLE_ID));
        // A CSS-backed theme carries no sheet.
        assert!(apply_script("default", "").contains(r#"css: """#));
    }

    #[test]
    fn preview_writes_only_custom_properties() {
        let t = vec![("--page".to_string(), "#111".to_string()), ("color".to_string(), "red".to_string()), ("--x;y".to_string(), "1".to_string())];
        let s = preview_script(&t);
        assert!(s.contains(r##"s.setProperty("--page","#111");"##));
        assert!(!s.contains("\"color\""));
        assert!(!s.contains("--x;y"));
        let c = clear_preview_script(&["--page".into(), "bad".into()]);
        assert!(c.contains(r#"["--page"]"#));
    }

    #[test]
    fn look_of_builtins() {
        let d = look("default", &[]);
        assert_eq!((d.css.as_str(), d.shell.as_str(), d.page.as_str()), ("", "#0a0a0b", "#121213"));
        let fog = look("fog", &[]);
        assert!(fog.mode.is_light());
        assert!(fog.css.starts_with("html[data-theme=\"fog\"]{"));
        // Unknown ids fall back to the default.
        assert_eq!(look("nope", &[]).id, "default");
    }
}
