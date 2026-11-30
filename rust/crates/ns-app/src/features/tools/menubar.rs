//! The Alt menu bar (features/menu-bar.js + the menus of app-menu.js): File,
//! Edit, View, History, Bookmarks, Profiles, Tools and Help, drawn in the
//! chrome, dropping from the top of the frameless window on an Alt tap or F10.
//!
//! The chrome draws the bar from `menubar:labels`; a label opens its menu in
//! the overlay menu (the one right-click menus use), with access keys. While
//! the bar is open and no menu is down, arrows, Enter, Esc and access keys
//! reach it from here whichever view has focus (Shortcuts._routeMenuBarKey).

use std::{cell::RefCell, collections::HashSet};

use serde_json::{json, Value};

use crate::{
    app::{App, TabOpts, Target},
    event::{Chord, UserEvent},
    handlers,
    ipc::{Call, Kind, Reply, ViewKey},
    window::Bounds,
};

/// The top-level labels, in order.
pub const LABELS: &[&str] = &["File", "Edit", "View", "History", "Bookmarks", "Profiles", "Tools", "Help"];

const VK_RETURN: u32 = 0x0D;
const VK_ESCAPE: u32 = 0x1B;
const VK_MENU: u32 = 0x12;
const VK_LEFT: u32 = 0x25;
const VK_UP: u32 = 0x26;
const VK_RIGHT: u32 = 0x27;
const VK_DOWN: u32 = 0x28;
const VK_F10: u32 = 0x79;

#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    Action(&'static str),
    Page(&'static str),
    Edit(&'static str),
    Send(&'static str),
    Space(String),
    NewSpace,
    Exit,
    About,
}

#[derive(Clone, Debug)]
pub struct Item {
    pub label: String,
    pub accel: Option<&'static str>,
    pub checked: Option<bool>,
    /// `None` = a separator.
    pub act: Option<Act>,
}

fn item(label: &str, accel: Option<&'static str>, act: Act) -> Item {
    Item { label: label.into(), accel, checked: None, act: Some(act) }
}

fn sep() -> Item {
    Item { label: String::new(), accel: None, checked: None, act: None }
}

/// The dropdown of top-level menu `index` (app-menu.js template, Windows).
/// `spaces` are (id, name) and `current` the window's space.
pub fn menu(index: usize, spaces: &[(String, String)], current: &str) -> Vec<Item> {
    use Act::*;
    match index {
        0 => vec![
            item("New tab", Some("CmdOrCtrl+T"), Action("new-tab")),
            item("New Window", Some("CmdOrCtrl+N"), Action("new-window")),
            item("New Private Window", Some("CmdOrCtrl+Shift+N"), Action("new-private-window")),
            sep(),
            item("Reopen Closed Tab", Some("CmdOrCtrl+Shift+T"), Action("reopen-closed")),
            item("Close Tab", Some("CmdOrCtrl+W"), Action("close-tab")),
            sep(),
            item("Print…", Some("CmdOrCtrl+P"), Action("print")),
            sep(),
            item("Exit", None, Exit),
        ],
        1 => vec![
            item("Undo", Some("CmdOrCtrl+Z"), Edit("undo")),
            item("Redo", Some("CmdOrCtrl+Y"), Edit("redo")),
            sep(),
            item("Cut", Some("CmdOrCtrl+X"), Edit("cut")),
            item("Copy", Some("CmdOrCtrl+C"), Edit("copy")),
            item("Paste", Some("CmdOrCtrl+V"), Edit("paste")),
            item("Select All", Some("CmdOrCtrl+A"), Edit("selectAll")),
            sep(),
            item("Find in Page…", Some("CmdOrCtrl+F"), Action("find")),
        ],
        2 => vec![
            item("Reload", Some("CmdOrCtrl+R"), Action("reload")),
            sep(),
            item("Zoom In", Some("CmdOrCtrl+Plus"), Action("zoom-in")),
            item("Zoom Out", Some("CmdOrCtrl+-"), Action("zoom-out")),
            item("Actual Size", Some("CmdOrCtrl+0"), Action("zoom-reset")),
            sep(),
            item("Toggle Full Screen", Some("F11"), Action("fullscreen")),
        ],
        3 => vec![
            item("Back", Some("Alt+Left"), Action("back")),
            item("Forward", Some("Alt+Right"), Action("forward")),
            sep(),
            item("Show Full History", Some("CmdOrCtrl+H"), Page("history")),
        ],
        4 => vec![
            item("Show All Bookmarks", Some("CmdOrCtrl+Shift+O"), Page("bookmarks")),
            item("Show Bookmarks Bar", Some("CmdOrCtrl+Shift+B"), Send("toggle-bookmark-bar")),
        ],
        5 => {
            let mut v: Vec<Item> = spaces
                .iter()
                .map(|(id, name)| Item { label: name.clone(), accel: None, checked: Some(id == current), act: Some(Space(id.clone())) })
                .collect();
            v.push(sep());
            v.push(item("New Space", None, NewSpace));
            v
        }
        6 => vec![
            item("Settings", Some("CmdOrCtrl+,"), Page("settings")),
            item("Passwords", None, Page("settings/passwords")),
            item("Extensions", None, Page("settings/extensions")),
            sep(),
            item("Developer Tools", Some("CmdOrCtrl+Shift+I"), Action("devtools")),
        ],
        7 => vec![item("About Northstar", None, About)],
        _ => Vec::new(),
    }
}

/// `{label, keyIndex, key}` per top-level item: each takes its first letter
/// or digit not taken by an item to its left (History → H, Help → l).
pub fn items() -> Vec<Value> {
    let mut used: HashSet<char> = HashSet::new();
    LABELS
        .iter()
        .map(|label| {
            let hit = label.chars().enumerate().find(|(_, c)| {
                let c = c.to_ascii_lowercase();
                c.is_ascii_alphanumeric() && used.insert(c)
            });
            match hit {
                Some((i, c)) => json!({"label": label, "keyIndex": i, "key": c.to_ascii_lowercase().to_string()}),
                None => json!({"label": label, "keyIndex": -1, "key": Value::Null}),
            }
        })
        .collect()
}

fn index_for_key(k: char) -> Option<usize> {
    items().iter().position(|it| it["key"].as_str() == Some(k.to_string().as_str()))
}

/// A dropdown that is down: which window's, which menu, and its items.
pub struct Open {
    pub index: usize,
    pub items: Vec<Item>,
}

#[derive(Default)]
pub struct State {
    pub open: std::collections::HashMap<u32, Open>,
}

// Thread-locals: `key` runs in view.rs `translate`, which decides at once
// whether the engine's key is handled and has no app.
thread_local! {
    /// Windows whose bar is showing (`menubar:state`), read while a key waits.
    static BAR: RefCell<HashSet<u32>> = RefCell::new(HashSet::new());
    /// An Alt press with nothing else pressed yet: (held, still a tap).
    static ALT: RefCell<(bool, bool)> = const { RefCell::new((false, false)) };
}

pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    match call.channel.as_str() {
        "menubar:labels" => Some(Ok(Value::Array(items()))),
        "menubar:open" => {
            let index = call.arg(0).as_u64().unwrap_or(0) as usize;
            Some(Ok(json!(open(app, w, index, call.arg(1)))))
        }
        "menubar:state" => {
            let on = call.arg(0).as_bool().unwrap_or(false);
            BAR.with(|b| if on { b.borrow_mut().insert(w) } else { b.borrow_mut().remove(&w) });
            Some(Ok(Value::Null))
        }
        // Another menu takes the overlay: ours closed with nothing picked.
        "ctxmenu:open" => {
            if app.ext.tools.menubar.open.contains_key(&w) {
                closed(app, w);
            }
            None
        }
        "ctxmenu:pick" | "ctxmenu:dismiss" => {
            let open = app.ext.tools.menubar.open.remove(&w)?;
            hide(app, w);
            let picked = if call.channel == "ctxmenu:pick" { call.arg(0).as_array().and_then(|p| p.first()).and_then(Value::as_u64) } else { None };
            let act = picked.and_then(|ix| open.items.get(ix as usize)).and_then(|it| it.act.clone());
            emit_closed(app, w, open.index, act.is_some());
            if let Some(a) = act {
                run(app, target, w, a);
            }
            Some(Ok(Value::Null))
        }
        _ => None,
    }
}

fn spaces(app: &App) -> Vec<(String, String)> {
    app.state
        .profiles()
        .iter()
        .filter_map(|p| {
            let id = p["id"].as_str()?.to_string();
            let name = p["name"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| format!("Space {id}"));
            Some((id, name))
        })
        .collect()
}

fn rows(items: &[Item]) -> Value {
    Value::Array(
        items
            .iter()
            .map(|it| {
                if it.act.is_none() {
                    return json!({"sep": true});
                }
                let mut o = json!({"label": it.label});
                if let Some(a) = it.accel {
                    o["accelerator"] = json!(a);
                }
                if let Some(c) = it.checked {
                    o["checked"] = json!(c);
                }
                o
            })
            .collect(),
    )
}

/// Drop menu `index` under its label (`anchor`, window coordinates).
fn open(app: &mut App, w: u32, index: usize, anchor: &Value) -> bool {
    let current = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_default();
    let items = menu(index, &spaces(app), &current);
    if items.is_empty() {
        return false;
    }
    let Some((cw, ch)) = app.windows.get(&w).map(|x| x.content_size()) else { return false };
    if app.ext.tools.menubar.open.contains_key(&w) {
        closed(app, w);
    }
    let x = anchor["left"].as_f64().or_else(|| anchor["x"].as_f64()).unwrap_or(0.0).round();
    let y = anchor["bottom"].as_f64().unwrap_or(0.0).round();
    let seq = app.next_seq();
    let data = json!({"rows": rows(&items), "x": x, "y": y, "mnemonics": true, "seq": seq});
    app.dismiss_popups(w, None);
    app.ensure_overlay(w, "ctxmenu");
    if let Some(o) = app.windows.get_mut(&w).and_then(|x| x.overlays.get_mut("ctxmenu")) {
        o.state = data.clone();
    }
    app.show_overlay(w, "ctxmenu", Bounds { x: 0.0, y: 0.0, w: cw, h: ch }, 0);
    if let Some(win) = app.windows.get(&w) {
        win.emit("menu-capture", &[json!(true)]);
    }
    app.overlay_emit(w, "ctxmenu", "ctxmenu:data", vec![data]);
    if let Some(o) = app.windows.get(&w).and_then(|x| x.overlays.get("ctxmenu")) {
        let _ = o.view.focus();
    }
    app.ext.tools.menubar.open.insert(w, Open { index, items });
    true
}

fn hide(app: &mut App, w: u32) {
    app.hide_overlay(w, "ctxmenu");
    if let Some(win) = app.windows.get_mut(&w) {
        if let Some(o) = win.overlays.get_mut("ctxmenu") {
            o.state = Value::Null;
        }
        win.emit("menu-capture", &[json!(false)]);
    }
}

fn emit_closed(app: &App, w: u32, index: usize, picked: bool) {
    if let Some(win) = app.windows.get(&w) {
        win.emit("menubar-closed", &[json!({"index": index, "picked": picked})]);
    }
}

/// Our dropdown went away without a pick.
fn closed(app: &mut App, w: u32) {
    if let Some(o) = app.ext.tools.menubar.open.remove(&w) {
        emit_closed(app, w, o.index, false);
    }
}

/// The overlay was hidden by popup dismissal (a click elsewhere, focus loss).
pub fn on_tick(app: &mut App) {
    let stale: Vec<u32> = app.ext.tools.menubar.open.keys().filter(|w| !app.overlay_visible(**w, "ctxmenu")).copied().collect();
    for w in stale {
        closed(app, w);
    }
}

fn call(app: &mut App, target: &Target, w: u32, channel: &str, args: Vec<Value>, kind: Kind) {
    let c = Call { from: ViewKey::Chrome(w), kind, channel: channel.into(), args, trusted: true };
    if let Err(e) = handlers::route(app, target, &c) {
        log::warn!("menu bar: {channel}: {e}");
    }
}

/// The surface an Edit command acts on: whichever of the window's chrome
/// and tabs last had the focus (the omnibox included), as Electron's menu
/// roles did; else the active tab.
pub fn edit_target(app: &App, w: u32) -> Option<ns_engine::ViewId> {
    let win = app.windows.get(&w)?;
    let mut views = vec![win.chrome.id()];
    views.extend(win.tabs.values().filter_map(|t| t.view.as_ref().map(|v| v.id())));
    ns_engine::last_focused(&views).or_else(|| win.active.and_then(|a| win.tabs.get(&a)).and_then(|t| t.view.as_ref()).map(|v| v.id()))
}

fn run(app: &mut App, target: &Target, w: u32, act: Act) {
    match act {
        Act::Action(a) => handlers::run_action(app, target, w, a),
        Act::Page(token) => {
            app.create_tab(w, token, TabOpts { active: true, ..Default::default() });
        }
        Act::Edit(name) => {
            let view = edit_target(app, w);
            if !view.map(|v| ns_engine::edit_command(v, name)).unwrap_or(false) {
                log::debug!("menu bar: nothing to {name}");
            }
        }
        Act::Send(channel) => call(app, target, w, channel, vec![], Kind::Send),
        Act::Space(id) => call(app, target, w, "workspaces:switch", vec![json!(id)], Kind::Invoke),
        Act::NewSpace => call(app, target, w, "workspaces:create", vec![], Kind::Invoke),
        Act::Exit => {
            let all: Vec<u32> = app.windows.keys().copied().collect();
            for x in all {
                app.close_window(x);
            }
        }
        Act::About => {
            if app.smoke() {
                return;
            }
            let mut d = rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Info)
                .set_title("Northstar")
                .set_description(format!("Northstar\n\nVersion {}", env!("CARGO_PKG_VERSION")));
            if let Some(win) = app.windows.get(&w) {
                d = d.set_parent(&win.window);
            }
            d.show();
        }
    }
}

/// A key in a chrome or tab view, before the page: track Alt taps, and drive
/// the open bar. True = the key is the bar's (keep it from the page).
pub fn key(from: &ViewKey, c: &Chord) -> bool {
    let w = from.window();
    ALT.with(|a| {
        let mut a = a.borrow_mut();
        if c.vk == VK_MENU && !c.ctrl && !c.shift {
            if !a.0 {
                *a = (true, true);
            }
        } else if a.0 {
            a.1 = false;
        }
    });
    if c.vk == VK_F10 && !c.ctrl && !c.alt && !c.shift {
        wake(w, "menubar-toggle", Value::Null);
        return true;
    }
    if c.ctrl || c.alt || !BAR.with(|b| b.borrow().contains(&w)) {
        return false;
    }
    let msg = match c.vk {
        VK_ESCAPE => json!({"action": "hide"}),
        VK_LEFT => json!({"action": "ArrowLeft"}),
        VK_RIGHT => json!({"action": "ArrowRight"}),
        VK_UP => json!({"action": "ArrowUp"}),
        VK_DOWN => json!({"action": "ArrowDown"}),
        VK_RETURN => json!({"action": "Enter"}),
        vk if (0x30..=0x39).contains(&vk) || (0x41..=0x5A).contains(&vk) => {
            let ch = (vk as u8 as char).to_ascii_lowercase();
            match index_for_key(ch) {
                Some(i) => json!({"action": "open", "index": i}),
                None => return false,
            }
        }
        _ => return false,
    };
    wake(w, "menubar-key", msg);
    true
}

/// The window lost the keyboard: an Alt held then is no tap. Alt+Tab is
/// Alt down here, the Tab taken by the OS, and the Alt up back here on the
/// way in, which must not open the bar.
pub fn forget_alt() {
    ALT.with(|a| *a.borrow_mut() = (false, false));
}

/// Alt came up: a tap (nothing pressed with it) toggles the bar.
pub fn alt_released(from: &ViewKey) {
    let tap = ALT.with(|a| std::mem::replace(&mut *a.borrow_mut(), (false, false)));
    if tap == (true, true) {
        wake(from.window(), "menubar-toggle", Value::Null);
    }
}

fn wake(w: u32, channel: &str, msg: Value) {
    ns_engine::wake(Box::new(UserEvent::Feature("tools", "menubar".into(), json!({"w": w, "channel": channel, "msg": msg}))));
}

/// The bar's key and toggle events, delivered to the window's chrome.
pub fn on_feature(app: &App, d: &Value) {
    let w = d["w"].as_u64().unwrap_or(0) as u32;
    let Some(win) = app.windows.get(&w) else { return };
    match d["channel"].as_str().unwrap_or("") {
        "menubar-toggle" => win.emit("menubar-toggle", &[]),
        ch => win.emit(ch, &[d["msg"].clone()]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn access_keys() {
        let keys: Vec<String> = items().iter().map(|i| i["key"].as_str().unwrap_or("").to_string()).collect();
        assert_eq!(keys, ["f", "e", "v", "h", "b", "p", "t", "l"]);
        assert_eq!(items()[7]["keyIndex"], 2);
        assert_eq!(index_for_key('l'), Some(7));
        assert_eq!(index_for_key('z'), None);
    }

    #[test]
    fn menus() {
        let spaces = vec![("1".to_string(), "Home".to_string()), ("2".to_string(), "Work".to_string())];
        let p = menu(5, &spaces, "2");
        assert_eq!(p[1].checked, Some(true));
        assert_eq!(p.last().unwrap().act, Some(Act::NewSpace));
        assert_eq!(menu(0, &[], "1").last().unwrap().act, Some(Act::Exit));
        assert_eq!(rows(&menu(4, &[], "1"))[0], json!({"label": "Show All Bookmarks", "accelerator": "CmdOrCtrl+Shift+O"}));
        assert!(menu(8, &[], "1").is_empty());
    }
}
