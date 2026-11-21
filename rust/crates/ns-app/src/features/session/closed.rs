//! Recently closed tabs and windows (ns_core::recently_closed) and the menus
//! this area shows in the shared "ctxmenu" overlay: the "Recently closed" list
//! from the app menu and the space switcher (`profiles:menu`). While one of
//! them is up this area owns the overlay's pick.

use ns_core::recently_closed::{ClosedTab, MenuAction, MenuRow, OpenTab};
use serde_json::{json, Value};

use super::{now_ms, opt_str, spaces};
use crate::{
    app::{App, TabOpts, Target},
    ipc::{Call, Kind, Reply, ViewKey},
};

pub enum SpaceAct {
    Nothing,
    Switch(String),
    New,
    OpenIn(Vec<String>),
    Rename(String),
}

pub enum MenuKind {
    /// One action per row (None = separator / disabled row).
    Closed(Vec<Option<MenuAction>>),
    Spaces(Vec<SpaceAct>),
}

pub struct OwnedMenu {
    pub window: u32,
    pub kind: MenuKind,
}

/// Keep each window's closed-tab timestamps aligned with its stack: new
/// entries are stamped now, popped ones dropped, a capped stack's dropped
/// front trimmed.
pub fn sync_stamps(app: &mut App) {
    let now = now_ms();
    for (w, win) in app.windows.iter() {
        let st = app.ext.session.closed_stamps.entry(*w).or_default();
        let cur: Vec<&str> = win.closed.iter().map(|c| c.url.as_str()).collect();
        st.truncate(cur.len());
        while !st.iter().map(|(u, _)| u.as_str()).eq(cur[..st.len()].iter().copied()) {
            st.remove(0);
        }
        for u in &cur[st.len()..] {
            st.push((u.to_string(), now));
        }
    }
    app.ext.session.closed_stamps.retain(|w, _| app.windows.contains_key(w));
}

fn closed_tabs(app: &App, w: u32) -> Vec<ClosedTab> {
    let Some(win) = app.windows.get(&w) else { return Vec::new() };
    let stamps = app.ext.session.closed_stamps.get(&w);
    win.closed
        .iter()
        .enumerate()
        .map(|(i, c)| ClosedTab {
            url: c.url.clone(),
            title: c.title.clone(),
            closed_at: stamps.and_then(|s| s.get(i)).map(|(_, t)| *t).unwrap_or(0),
        })
        .collect()
}

/// Remember a window closed by hand (call while its tabs still exist).
pub fn record_window(app: &mut App, w: u32) {
    let Some(win) = app.windows.get(&w) else { return };
    let tabs: Vec<OpenTab> = win
        .order
        .iter()
        .filter_map(|i| {
            let t = win.tabs.get(i)?;
            let title = if t.title.is_empty() { t.url.clone() } else { t.title.clone() };
            Some(OpenTab { url: t.url.clone(), title, private: t.private })
        })
        .collect();
    let private = win.private;
    app.ext.session.recently.record_window(&tabs, private, now_ms());
}

/// Bring back entry `index` of the window's closed-tab stack.
pub fn reopen_tab(app: &mut App, w: u32, index: usize) -> Option<u32> {
    let known: Vec<String> = app.state.store.profiles.list().into_iter().map(|p| p.id).collect();
    let win = app.windows.get_mut(&w)?;
    if index >= win.closed.len() {
        return None;
    }
    let c = win.closed.remove(index);
    if let Some(s) = app.ext.session.closed_stamps.get_mut(&w) {
        if index < s.len() {
            s.remove(index);
        }
    }
    let ws = if known.contains(&c.workspace) { c.workspace } else { win.workspace.clone() };
    app.create_tab(w, &c.url, TabOpts { active: true, workspace: Some(ws), ..Default::default() })
}

/// Show `rows` in the ctxmenu overlay of window `w` and take its pick.
fn show(app: &mut App, target: &Target, w: u32, x: f64, y: f64, rows: Vec<Value>, kind: MenuKind) -> bool {
    let call = Call {
        from: ViewKey::Chrome(w),
        kind: Kind::Invoke,
        channel: "ctxmenu:open".into(),
        args: vec![json!({"kind": "menu", "x": x.round(), "y": y.round(), "rows": rows})],
        trusted: true,
    };
    let ok = crate::handlers::route(app, target, &call).map(|v| v.as_bool().unwrap_or(false)).unwrap_or(false);
    if ok {
        app.ext.session.menu = Some(OwnedMenu { window: w, kind });
    }
    ok
}

fn closed_menu(app: &mut App, w: u32) -> (Vec<Value>, Vec<Option<MenuAction>>) {
    let tabs = closed_tabs(app, w);
    let private = app.windows.get(&w).map(|x| x.private).unwrap_or(false);
    let template = app.ext.session.recently.template(&tabs, private, Some(&app.state.i18n));
    let mut rows = Vec::new();
    let mut acts = Vec::new();
    for r in template {
        match r {
            MenuRow::Separator => {
                rows.push(json!({"sep": true}));
                acts.push(None);
            }
            MenuRow::Item { label, accelerator, enabled, icon_host, action } => {
                let mut row = json!({"label": label});
                if !enabled {
                    row["disabled"] = json!(true);
                }
                if let Some(a) = accelerator {
                    row["accelerator"] = json!(a);
                }
                if let Some(h) = icon_host {
                    let icon = app.state.store.favicons.get_for_host(&h);
                    if icon.starts_with("data:image/") {
                        row["iconUrl"] = json!(icon);
                    }
                }
                rows.push(row);
                acts.push(action.filter(|_| enabled));
            }
        }
    }
    (rows, acts)
}

fn spaces_menu(app: &App, w: u32, target_id: Option<String>) -> (Vec<Value>, Vec<SpaceAct>) {
    let current = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_else(|| "1".into());
    let rename = target_id.unwrap_or_else(|| current.clone());
    let list = app.state.store.profiles.list();
    let mut rows = vec![json!({"label": "Spaces", "disabled": true}), json!({"sep": true})];
    let mut acts = vec![SpaceAct::Nothing, SpaceAct::Nothing];
    for p in &list {
        rows.push(json!({"label": p.name, "checked": p.id == current}));
        acts.push(if p.id == current { SpaceAct::Nothing } else { SpaceAct::Switch(p.id.clone()) });
    }
    rows.push(json!({"sep": true}));
    acts.push(SpaceAct::Nothing);
    rows.push(json!({"label": "New space…"}));
    acts.push(SpaceAct::New);
    rows.push(json!({"label": "Open in new window", "sub": list.iter().map(|p| json!({"label": p.name})).collect::<Vec<_>>()}));
    acts.push(SpaceAct::OpenIn(list.iter().map(|p| p.id.clone()).collect()));
    rows.push(json!({"label": "Rename space…"}));
    acts.push(SpaceAct::Rename(rename));
    (rows, acts)
}

fn picked(app: &mut App, target: &Target, w: u32, kind: MenuKind, path: &[usize]) {
    let Some(&first) = path.first() else { return };
    match kind {
        MenuKind::Closed(acts) => match acts.into_iter().nth(first).flatten() {
            Some(MenuAction::ReopenTab(i)) => {
                reopen_tab(app, w, i);
            }
            Some(MenuAction::ReopenWindow(id)) => {
                if let Some(cw) = app.ext.session.recently.take_window(id) {
                    if let Some(nw) = app.open_window(target, false) {
                        app.ext.session.reopen_for.insert(nw, cw.tabs.into_iter().map(|t| t.url).collect());
                    }
                }
            }
            None => {}
        },
        MenuKind::Spaces(acts) => match acts.into_iter().nth(first) {
            Some(SpaceAct::Switch(id)) => spaces::switch(app, w, &id),
            Some(SpaceAct::New) => {
                let p = app.state.store.profiles.create(None);
                spaces::install_profiles(app);
                spaces::broadcast_profiles(app);
                spaces::switch(app, w, &p.id);
                if let Some(win) = app.windows.get(&w) {
                    win.emit("rename-profile", &[json!(p.id)]);
                }
            }
            Some(SpaceAct::OpenIn(ids)) => {
                if let Some(id) = path.get(1).and_then(|j| ids.get(*j)).cloned() {
                    if let Some(nw) = app.open_window(target, false) {
                        app.ext.session.space_for.insert(nw, id);
                    }
                }
            }
            Some(SpaceAct::Rename(id)) => {
                if let Some(win) = app.windows.get(&w) {
                    win.emit("rename-profile", &[json!(id)]);
                }
            }
            Some(SpaceAct::Nothing) | None => {}
        },
    }
}

pub fn route(app: &mut App, target: &Target, call: &Call, w: u32) -> Option<Reply> {
    match call.channel.as_str() {
        // Somebody else's menu replaces ours.
        "ctxmenu:open" => {
            app.ext.session.menu = None;
            None
        }
        "ctxmenu:dismiss" => {
            if matches!(&app.ext.session.menu, Some(m) if m.window == w) {
                app.ext.session.menu = None;
            }
            None
        }
        "ctxmenu:pick" => {
            let menu = app.ext.session.menu.take_if(|m| m.window == w)?;
            app.hide_overlay(w, "ctxmenu");
            if let Some(win) = app.windows.get_mut(&w) {
                if let Some(o) = win.overlays.get_mut("ctxmenu") {
                    o.state = Value::Null;
                }
                win.emit("menu-capture", &[json!(false)]);
            }
            let path: Vec<usize> = call.arg(0).as_array().map(|a| a.iter().filter_map(|v| v.as_u64().map(|n| n as usize)).collect()).unwrap_or_default();
            picked(app, target, w, menu.kind, &path);
            Some(Ok(Value::Null))
        }
        "recently-closed-menu" => {
            // Open where the app menu was: its top, against its right edge.
            let (x, y) = app
                .windows
                .get(&w)
                .and_then(|x| x.overlays.get("menu"))
                .map(|o| (o.bounds.x + o.bounds.w, o.bounds.y))
                .unwrap_or((0.0, 0.0));
            app.hide_overlay(w, "menu");
            if let Some(win) = app.windows.get(&w) {
                win.emit("menu-closed", &[]);
            }
            let (rows, acts) = closed_menu(app, w);
            Some(Ok(json!(show(app, target, w, x, y, rows, MenuKind::Closed(acts)))))
        }
        "profiles:menu" => {
            let (x, y) = (call.arg(0).as_f64().unwrap_or(0.0), call.arg(1).as_f64().unwrap_or(0.0));
            let (rows, acts) = spaces_menu(app, w, opt_str(call.arg(2)));
            show(app, target, w, x, y, rows, MenuKind::Spaces(acts));
            Some(Ok(Value::Null))
        }
        "tab:reopenClosed" => {
            let n = app.windows.get(&w).map(|x| x.closed.len()).unwrap_or(0);
            Some(Ok(match n {
                0 => Value::Null,
                n => json!(reopen_tab(app, w, n - 1)),
            }))
        }
        _ => None,
    }
}
