//! Smoke steps 100–119: the tools area.

use serde_json::{json, Value};

use super::{call, fixture, probe, probe_tab, probe_value, safety, schedule, shot, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    handlers,
    ipc::{Call, Kind, ViewKey},
};

/// The tools area: cosmetic hiding, Save page as, spell check, the Alt menu
/// bar, clearing site data, and the channels answered as unavailable.
pub(super) fn step(app: &mut App, target: &Target, smoke: &mut Smoke, w: u32, n: usize) -> Option<i32> {
    let tab = smoke.media_tab;
    let page_call = |app: &mut App, channel: &str, args: Vec<Value>| {
        let from = ViewKey::Tab(w, tab.unwrap_or(0));
        handlers::route(app, target, &Call { from, kind: Kind::Invoke, channel: channel.into(), args, trusted: false }).unwrap_or(Value::Null)
    };
    let tab_eval = |app: &App, js: &str| {
        if let Some(v) = tab.and_then(|t| app.windows.get(&w)?.tabs.get(&t)?.view.as_ref()) {
            let _ = v.evaluate_script(js);
        }
    };
    let site = ns_shield::privacy::site_of(&fixture()).unwrap_or_default();
    const HIDING: &str = "!!document.getElementById('__northstar-adblock')";
    const BAR: &str = "!document.getElementById('menu-bar').classList.contains('hidden')";
    match n {
        100 => {
            smoke.media_tab = app.create_tab(w, &fixture(), TabOpts { active: true, ..Default::default() });
            schedule(app, 101, 2500);
        }
        101 => {
            probe_tab(app, w, tab?, "cos-on", HIDING);
            tab_eval(app, "document.cookie = 'nsclear=1; max-age=3600'");
            let host = url::Url::parse(&fixture()).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_default();
            let on = page_call(app, "cosmetic-filter-state", vec![json!(host)]);
            app.state.shield.set_protection_off(&site, true);
            let shielded = page_call(app, "cosmetic-filter-state", vec![json!(host)]);
            app.state.shield.set_protection_off(&site, false);
            app.state.set("adBlockEnabled", json!(false));
            let blocking_off = page_call(app, "cosmetic-filter-state", vec![json!(host)]);
            app.state.set("adBlockEnabled", json!(true));
            smoke.check(
                "a web page asks for its cosmetic state: on, off on a shielded site, off with blocking off",
                on == json!(true) && shielded == json!(false) && blocking_off == json!(false),
                format!("{on} {shielded} {blocking_off}"),
            );
            // A shielded site's page drops the hiding when it loads.
            app.state.shield.set_protection_off(&site, true);
            tab_eval(app, "location.reload()");
            schedule(app, 102, 2500);
        }
        102 => {
            probe_tab(app, w, tab?, "cos-off", HIDING);
            schedule(app, 103, 500);
        }
        103 => {
            app.state.shield.set_protection_off(&site, false);
            let on = probe_value(smoke, "cos-on").cloned().unwrap_or_default();
            let off = probe_value(smoke, "cos-off").cloned().unwrap_or_default();
            smoke.check("web tabs hide ads (the cosmetic preload runs)", on == json!(true), &on);
            smoke.check("and a shielded site's page shows them", off == json!(false), &off);
            let _ = std::fs::remove_file(app.state.data_dir.join(crate::features::tools::save_page::file_name(&fixture())));
            call(app, target, w, "menu-save-page", vec![]);
            schedule(app, 104, 2500);
        }
        104 => {
            let saved = app.state.data_dir.join(crate::features::tools::save_page::file_name(&fixture()));
            let text = std::fs::read_to_string(&saved).unwrap_or_default();
            smoke.check("Save page as writes the page as HTML (web page, complete)", text.contains("<!-- saved from url=") && text.contains("Field Notes"), saved.display());
            // Spell check: the chosen languages reach the engine.
            let st = call(app, target, w, "spellcheck:set", vec![json!({"languages": ["de", "en-GB"]})]);
            let langs = ns_engine::spellcheck_languages();
            smoke.check("spell check languages reach the engine", st["automatic"] == false && langs == ["de", "en-GB"], format!("{st} {langs:?}"));
            let st = call(app, target, w, "spellcheck:set", vec![json!({"languages": []})]);
            let langs = ns_engine::spellcheck_languages();
            smoke.check("no languages chosen checks the automatic ones", st["automatic"] == true && langs.contains(&"en-US".to_string()), format!("{langs:?}"));
            call(app, target, w, "spellcheck:add-word", vec![json!("northstarish")]);
            let had = call(app, target, w, "spellcheck:words", vec![]);
            call(app, target, w, "spellcheck:remove-word", vec![json!("northstarish")]);
            let gone = call(app, target, w, "spellcheck:words", vec![]);
            smoke.check("dictionary words are added and removed", had == json!(["northstarish"]) && gone == json!([]), format!("{had} {gone}"));
            // The menu bar: its labels, a menu that drops and closes, a pick.
            let labels = call(app, target, w, "menubar:labels", vec![]);
            smoke.check("the menu bar has its eight menus", labels.as_array().map(|a| a.len()) == Some(8) && labels[7]["key"] == "l", &labels);
            let anchor = json!({"left": 10, "right": 40, "top": 0, "bottom": 30});
            let opened = call(app, target, w, "menubar:open", vec![json!(2), anchor.clone()]);
            let shown = app.overlay_visible(w, "ctxmenu");
            let ov = ViewKey::Overlay(w, "ctxmenu".into());
            let _ = handlers::route(app, target, &Call { from: ov.clone(), kind: Kind::Invoke, channel: "ctxmenu:dismiss".into(), args: vec![], trusted: true });
            smoke.check("a menu bar menu drops and closes", opened == json!(true) && shown && !app.overlay_visible(w, "ctxmenu"), opened);
            let before = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            call(app, target, w, "menubar:open", vec![json!(4), anchor]);
            let _ = handlers::route(app, target, &Call { from: ov, kind: Kind::Invoke, channel: "ctxmenu:pick".into(), args: vec![json!([0])], trusted: true });
            let after = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            smoke.check("picking Bookmarks > Show All Bookmarks opens them", after == before + 1, format!("{before} -> {after}"));
            // F10 shows the bar.
            let f10 = crate::event::Chord { ctrl: false, shift: false, alt: false, vk: 0x79 };
            crate::features::tools::menubar::key(&ViewKey::Chrome(w), &f10);
            schedule(app, 105, 800);
        }
        105 => {
            probe(app, w, "bar", BAR);
            schedule(app, 106, 400);
        }
        106 => {
            let open = probe_value(smoke, "bar").cloned().unwrap_or_default();
            smoke.check("F10 shows the menu bar", open == json!(true), &open);
            shot(app, w, "16-menu-bar");
            // A bare Alt tap hides it again.
            let alt = crate::event::Chord { ctrl: false, shift: false, alt: true, vk: 0x12 };
            crate::features::tools::menubar::key(&ViewKey::Chrome(w), &alt);
            crate::features::tools::menubar::alt_released(&ViewKey::Chrome(w));
            schedule(app, 107, 800);
        }
        107 => {
            probe(app, w, "bar", BAR);
            schedule(app, 108, 400);
        }
        108 => {
            let open = probe_value(smoke, "bar").cloned().unwrap_or_default();
            smoke.check("an Alt tap toggles the menu bar", open == json!(false), &open);
            // Alt+Tab: Alt down here, the window loses the keyboard (the OS
            // takes the Tab), and the Alt up comes back with it.
            let alt = crate::event::Chord { ctrl: false, shift: false, alt: true, vk: 0x12 };
            crate::features::tools::menubar::key(&ViewKey::Chrome(w), &alt);
            crate::features::tools::menubar::forget_alt();
            crate::features::tools::menubar::alt_released(&ViewKey::Chrome(w));
            // Clearing the last hour's cookies clears them for the sites
            // visited in it.
            let r = call(app, target, w, "clear-browsing-data", vec![json!({"range": "hour", "types": {"cookies": true, "downloads": true}})]);
            smoke.check("clear-browsing-data by range answers", r["ok"] == true, &r);
            schedule(app, 109, 1500);
        }
        109 => {
            probe_tab(app, w, tab?, "cookie", "document.cookie");
            probe(app, w, "bar", BAR);
            schedule(app, 110, 500);
        }
        110 => {
            let c = probe_value(smoke, "cookie").cloned().unwrap_or_default();
            let open = probe_value(smoke, "bar").cloned().unwrap_or_default();
            smoke.check("switching windows with Alt+Tab leaves the menu bar shut", open == json!(false), &open);
            smoke.check("a site visited in the range loses its cookies", c.as_str().map(|s| !s.contains("nsclear")).unwrap_or(false), &c);
            let g = call(app, target, w, "google-login", vec![json!("id"), json!("secret")]);
            let d = call(app, target, w, "devtools-panel-open", vec![json!("x")]);
            smoke.check("dropped channels answer as unavailable", g["success"] == false && d["ok"] == false, format!("{g} {d}"));
            schedule(app, safety::FIRST, 300);
        }
        _ => return Some(1),
    }
    None
}
