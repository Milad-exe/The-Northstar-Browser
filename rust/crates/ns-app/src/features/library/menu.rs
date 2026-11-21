//! Context menus this area shows in the shared ctxmenu overlay (the native
//! side of features/overlay-menu.js). The overlay gets row labels; a pick
//! comes back as a path of row indices, which is mapped to the [`Act`] stored
//! for that row. While one of ours is open, `ctxmenu:pick` is answered here
//! and the shell only sees the dismissal.

use serde_json::{json, Value};

use super::{broadcast_bookmarks, dropdown, space_of};
use crate::{
    app::{App, TabOpts, Target},
    ipc::{Call, Kind, Reply, ViewKey},
};

/// What a menu row does.
#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    /// Load in the active tab.
    Open(String),
    /// A new tab next to the active one (foreground or background).
    NewTab(String, bool),
    /// A new window (private or not) showing these URLs.
    Window(Vec<String>, bool),
    /// A folder's bookmarks in a new window.
    FolderWindow(String, bool),
    /// A folder's bookmarks as background tabs.
    FolderTabs(String),
    /// Tell the chrome (it shows its own prompt).
    Chrome(&'static str, Value),
    Copy(String),
    /// Delete a node; refresh that dropdown panel, or close the dropdown.
    Remove { id: String, refresh: Option<String>, close: bool },
    RemoveUrl(String),
    AddDivider,
    AddFolderInto(String),
    AddDividerInto(String),
    StartRename(String, String),
    Manager,
    /// Close the folder dropdown first, then do the rest.
    CloseDropdown(Box<Act>),
}

/// A menu being built: overlay rows plus the action behind each.
#[derive(Default)]
pub struct Menu {
    pub rows: Vec<Value>,
    pub acts: Vec<Option<Act>>,
}

impl Menu {
    pub fn item(&mut self, label: &str, act: Act) -> &mut Self {
        self.rows.push(json!({"label": label}));
        self.acts.push(Some(act));
        self
    }
    pub fn accel(&mut self, label: &str, accel: &str, act: Act) -> &mut Self {
        self.rows.push(json!({"label": label, "accelerator": accel}));
        self.acts.push(Some(act));
        self
    }
    pub fn check(&mut self, label: &str, checked: bool, accel: &str, act: Act) -> &mut Self {
        let mut r = json!({"label": label, "accelerator": accel});
        if checked {
            r["checked"] = json!(true);
        }
        self.rows.push(r);
        self.acts.push(Some(act));
        self
    }
    pub fn sep(&mut self) -> &mut Self {
        self.rows.push(json!({"sep": true}));
        self.acts.push(None);
        self
    }
    /// The action a picked index path names (top-level rows only).
    pub fn pick(acts: &[Option<Act>], path: &Value) -> Option<Act> {
        let p = path.as_array()?;
        if p.len() != 1 {
            return None;
        }
        acts.get(p[0].as_u64()? as usize)?.clone()
    }
}

/// Intercept the ctxmenu channels while one of our menus is up.
pub fn route(app: &mut App, target: &Target, call: &Call) -> Option<Reply> {
    let w = call.from.window();
    match call.channel.as_str() {
        // Somebody else's menu replaces ours.
        "ctxmenu:open" | "ctxmenu:dismiss" => {
            app.ext.library.menus.remove(&w);
            None
        }
        "ctxmenu:pick" => {
            let acts = app.ext.library.menus.remove(&w)?;
            // Let the shell put the overlay away (it tells the chrome nothing was picked).
            let dismiss =
                Call { from: call.from.clone(), kind: call.kind, channel: "ctxmenu:dismiss".into(), args: vec![], trusted: call.trusted };
            let _ = crate::handlers::route(app, target, &dismiss);
            if let Some(act) = Menu::pick(&acts, call.arg(0)) {
                run(app, target, w, act);
            }
            Some(Ok(Value::Null))
        }
        _ => None,
    }
}

/// Show `menu` at the pointer in window `w`.
pub fn popup(app: &mut App, target: &Target, w: u32, menu: Menu) {
    if menu.rows.is_empty() {
        return;
    }
    let (x, y) = cursor_in(app, w);
    let open = Call {
        from: ViewKey::Chrome(w),
        kind: Kind::Invoke,
        channel: "ctxmenu:open".into(),
        args: vec![json!({"kind": "menu", "x": x.round(), "y": y.round(), "rows": menu.rows})],
        trusted: true,
    };
    match crate::handlers::route(app, target, &open) {
        Ok(_) => {
            app.ext.library.menus.insert(w, menu.acts);
        }
        Err(e) => log::warn!("library: context menu: {e}"),
    }
}

/// The pointer in window content coordinates (logical px).
fn cursor_in(app: &App, w: u32) -> (f64, f64) {
    let Some(win) = app.windows.get(&w) else { return (0.0, 0.0) };
    let mut p = windows::Win32::Foundation::POINT::default();
    // SAFETY: GetCursorPos only writes the POINT we pass.
    if let Err(e) = unsafe { windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut p) } {
        log::debug!("library: cursor position: {e}");
        return (0.0, 0.0);
    }
    let origin = win.window.inner_position().map(|o| (o.x as f64, o.y as f64)).unwrap_or((0.0, 0.0));
    let s = win.scale();
    (((p.x as f64) - origin.0) / s, ((p.y as f64) - origin.1) / s)
}

/// The tab a menu's "new tab" lands after: the active one.
fn active(app: &App, w: u32) -> Option<u32> {
    app.windows.get(&w).and_then(|x| x.active)
}

fn open_windows(app: &mut App, target: &Target, urls: Vec<String>, private: bool) {
    let urls: Vec<String> = urls.into_iter().filter(|u| !u.is_empty()).collect();
    if urls.is_empty() {
        return;
    }
    if let Some(nw) = app.open_window(target, private) {
        for u in urls {
            app.pending_url(nw, &u);
        }
    }
}

/// Run a picked action in window `w`.
pub fn run(app: &mut App, target: &Target, w: u32, act: Act) {
    let space = space_of(app, &ViewKey::Chrome(w));
    match act {
        Act::Open(url) => match active(app, w) {
            Some(a) => app.load_in_tab(w, a, &url),
            None => {
                app.create_tab(w, &url, TabOpts { active: true, ..Default::default() });
            }
        },
        Act::NewTab(url, fg) => {
            app.create_tab(w, &url, TabOpts { active: fg, opener: active(app, w), ..Default::default() });
        }
        Act::Window(urls, private) => open_windows(app, target, urls, private),
        Act::FolderWindow(id, private) => {
            let urls = super::bookmarks::folder_urls(app, &space, &id);
            open_windows(app, target, urls, private);
        }
        Act::FolderTabs(id) => {
            let opener = active(app, w);
            for u in super::bookmarks::folder_urls(app, &space, &id) {
                app.create_tab(w, &u, TabOpts { active: false, opener, ..Default::default() });
            }
        }
        Act::Chrome(ch, v) => {
            if let Some(win) = app.windows.get(&w) {
                let _ = win.chrome.focus();
                if v.is_null() {
                    win.emit(ch, &[]);
                } else {
                    win.emit(ch, &[v]);
                }
            }
        }
        Act::Copy(text) => {
            if let Err(e) = clipboard_win::set_clipboard_string(&text) {
                log::warn!("library: copy link: {e}");
            }
        }
        Act::Remove { id, refresh, close } => {
            app.state.store.bookmarks_for(&space).remove_by_id(&id);
            broadcast_bookmarks(app);
            match refresh {
                Some(f) => dropdown::refresh_panel(app, w, &f, None),
                None if close => dropdown::close(app, w),
                None => {}
            }
        }
        Act::RemoveUrl(url) => {
            app.state.store.bookmarks_for(&space).remove(&url, None);
            broadcast_bookmarks(app);
        }
        Act::AddDivider => {
            app.state.store.bookmarks_for(&space).add_divider();
            broadcast_bookmarks(app);
        }
        Act::AddFolderInto(parent) => {
            let id = app.state.store.bookmarks_for(&space).add_folder_into("New Folder", &parent);
            if let Some(id) = id {
                broadcast_bookmarks(app);
                dropdown::refresh_panel(app, w, &parent, Some(&id));
            }
        }
        Act::AddDividerInto(parent) => {
            app.state.store.bookmarks_for(&space).add_divider_into(&parent);
            broadcast_bookmarks(app);
            dropdown::refresh_panel(app, w, &parent, None);
        }
        Act::StartRename(id, title) => {
            app.overlay_emit(w, "folderdropdown", "folder-dropdown-start-rename", vec![json!({"id": id, "title": title})]);
        }
        Act::Manager => {
            app.create_tab(w, "bookmarks", TabOpts { active: true, ..Default::default() });
        }
        Act::CloseDropdown(rest) => {
            dropdown::close(app, w);
            run(app, target, w, *rest);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_map_back_to_rows() {
        let mut m = Menu::default();
        m.item("Open", Act::Open("https://a/".into())).sep().item("Delete", Act::RemoveUrl("https://a/".into()));
        assert_eq!(m.rows.len(), 3);
        assert_eq!(m.rows[1], json!({"sep": true}));
        assert_eq!(Menu::pick(&m.acts, &json!([0])), Some(Act::Open("https://a/".into())));
        assert_eq!(Menu::pick(&m.acts, &json!([1])), None, "separator");
        assert_eq!(Menu::pick(&m.acts, &json!([2])), Some(Act::RemoveUrl("https://a/".into())));
        assert_eq!(Menu::pick(&m.acts, &json!([9])), None);
        assert_eq!(Menu::pick(&m.acts, &json!({"emoji": "x"})), None);
        assert_eq!(Menu::pick(&m.acts, &json!([0, 1])), None);
    }
}
