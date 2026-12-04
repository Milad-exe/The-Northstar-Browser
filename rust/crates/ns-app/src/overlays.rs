//! Overlay panels: each one its own view, stacked above the page views
//! (features/overlay-registry.js + overlay-bounds.js). The engine draws views
//! opaque (see ROADMAP, Engine: CEF), so each panel is cut to its card: the
//! page keeps the view's full size and reports where its card is
//! ([`card_selector`], bridge::card_script), and the engine shows only that
//! box — in a popup window of its own, which the OS rounds and shadows. A
//! press outside it reaches the window beneath, and the panel's own blur
//! handling dismisses it.

use serde_json::{json, Value};

use crate::{
    app::{App, ViewOpts},
    assets,
    ipc::ViewKey,
    window::{Bounds, Overlay, BAR_H_PUB as BAR_H, SHELL_PAD, SHELL_TOP},
    surface,
};

pub const CARD_TOP: f64 = SHELL_TOP + BAR_H + SHELL_PAD;
pub const PANEL_RADIUS: i32 = 14;
pub const W_SM: f64 = 280.0;
pub const W_MD: f64 = 340.0;

/// Every overlay the shell knows: (name, page, preload). The single registry
/// that both stacking and window resolution use (invariant 4).
pub const REGISTRY: &[(&str, &str, &str)] = &[
    ("menu", "renderer/Menu/index.html", "menu-preload.js"),
    ("ctxmenu", "renderer/CtxMenu/index.html", "ctxmenu-preload.js"),
    ("suggestions", "renderer/Suggestions/index.html", "suggestions-preload.js"),
    ("downloads", "renderer/Downloads/index.html", "downloads-preload.js"),
    ("find", "renderer/FindDialog/index.html", "find-preload.js"),
    ("siteinfo", "renderer/SiteInfo/index.html", "siteinfo-preload.js"),
    ("themepanel", "renderer/ThemePanel/index.html", "theme-panel-preload.js"),
    ("bookmarkprompt", "renderer/BookmarkPrompt/index.html", "bookmark-prompt-preload.js"),
    ("folderdropdown", "renderer/FolderDropdown/index.html", "folder-dropdown-preload.js"),
    ("pageactions", "renderer/PageActions/index.html", "page-actions-preload.js"),
    ("passwordprompt", "renderer/PasswordPrompt/index.html", "password-prompt-preload.js"),
    ("permission", "renderer/PermissionPrompt/index.html", "permission-prompt-preload.js"),
    ("hangprompt", "renderer/HangPrompt/index.html", "hang-prompt-preload.js"),
    (crate::features::dialogs::OVERLAY, "__ns/js-dialog.html", "__ns/js-dialog-preload.js"),
    ("hovercard", "renderer/TabHoverCard/index.html", "tab-hover-card-preload.js"),
    ("miniplayer", "renderer/MiniPlayer/index.html", "miniplayer-preload.js"),
    ("extensions", "renderer/ExtensionsPanel/index.html", "extensions-panel-preload.js"),
    // Split view and side panel furniture (features/layout); one SplitBar
    // page serves the divider and both pane handles, told apart by its hash.
    ("split-divider", "renderer/SplitBar/index.html#divider", "split-preload.js"),
    ("split-pane0", "renderer/SplitBar/index.html#pane0", "split-preload.js"),
    ("split-pane1", "renderer/SplitBar/index.html#pane1", "split-preload.js"),
    ("splitdrop", "renderer/SplitDrop/index.html", "split-drop-preload.js"),
    ("sidepanel", "renderer/SidePanel/index.html", "side-panel-preload.js"),
    // Glance furniture. The preview page itself (`GLANCE`) is not built from
    // here: it is a web page on the active tab's profile, made by
    // features/reading, but it lives in the same overlay map so stacking and
    // window resolution still see it.
    (GLANCE_BACKDROP, "__ns/glance-backdrop.html", "glance-bar-preload.js"),
    (GLANCE_BAR, "renderer/GlanceBar/index.html", "glance-bar-preload.js"),
];

/// What a screen reader calls an overlay's window (each is a popup window
/// of its own; untitled, it was an unnamed pane).
pub fn accessible_name(name: &str) -> &'static str {
    match name {
        "menu" => "Menu",
        "ctxmenu" => "Context menu",
        "suggestions" => "Address bar suggestions",
        "downloads" => "Downloads",
        "find" => "Find in page",
        "siteinfo" => "Site information",
        "themepanel" => "Theme",
        "bookmarkprompt" => "Bookmark",
        "folderdropdown" => "Bookmark folder",
        "pageactions" => "Page actions",
        "passwordprompt" => "Save password",
        "permission" => "Permission request",
        "hangprompt" => "Page not responding",
        crate::features::dialogs::OVERLAY => "Page dialog",
        "hovercard" => "Tab preview",
        "miniplayer" => "Mini player",
        "extensions" => "Extensions",
        "split-divider" => "Split view divider",
        "split-pane0" | "split-pane1" => "Split view pane",
        "splitdrop" => "Split view",
        "sidepanel" => "Side panel",
        GLANCE => "Glance preview",
        GLANCE_BACKDROP | GLANCE_BAR => "Glance",
        _ => "Panel",
    }
}

/// The element(s) an overlay page draws its card with. The engine draws a
/// view opaque, so only the card's box is shown (bridge::card_script reports
/// it, the engine cuts the view to it); everything around it is the window.
pub fn card_selector(name: &str) -> &'static str {
    match name {
        "ctxmenu" => ".ctx-menu",
        "suggestions" => "#list",
        "find" => ".find-bar",
        "folderdropdown" => "#container",
        GLANCE_BAR => "#bar button",
        "split-divider" => "#divider",
        "split-pane0" | "split-pane1" => "#handle .pill, #handle .pad",
        "splitdrop" => "body",
        "sidepanel" => "#bar",
        _ => ".surface-card, #card, #panel",
    }
}

/// Overlays that never take the keyboard from the window: the omnibox
/// dropdown (typing stays in the field), the hover card, the mini player
/// and the glance's buttons. Every other overlay is a popup window that
/// takes the keyboard when it is focused.
pub fn never_takes_keyboard(name: &str) -> bool {
    matches!(name, "suggestions" | "hovercard" | "miniplayer" | GLANCE_BAR)
}

/// The glance preview, its dim backdrop and its header strip.
pub const GLANCE: &str = "glance";
pub const GLANCE_BACKDROP: &str = "glance-backdrop";
pub const GLANCE_BAR: &str = "glance-bar";
const GLANCE_BAR_H: f64 = 34.0;
const GLANCE_BAR_GAP: f64 = 6.0;

pub fn is_glance(name: &str) -> bool {
    name == GLANCE || name == GLANCE_BACKDROP || name == GLANCE_BAR
}

/// Where the glance header strip and card sit over the page card
/// (features/tabs/glance.js `_layoutGlance`): two thirds of the page wide
/// (at most 900), four fifths high (at most 720), centred.
pub fn glance_layout(page: Bounds) -> (Bounds, Bounds) {
    let w = (page.w * 0.66).floor().min(900.0).max(0.0);
    let total = (page.h * 0.80).floor().min(720.0);
    let x = page.x + ((page.w - w) / 2.0).floor();
    let y = page.y + ((page.h - total) / 2.0).floor();
    let bar = Bounds { x, y, w, h: GLANCE_BAR_H };
    let card = Bounds { x, y: y + GLANCE_BAR_H + GLANCE_BAR_GAP, w, h: (total - GLANCE_BAR_H - GLANCE_BAR_GAP).max(0.0) };
    (bar, card)
}

/// Overlays that are see-through views in the page layer rather than popup
/// windows: with off-screen pages (the engine composites them, with alpha)
/// the split divider and pane handles, the drop sheet and the glance
/// backdrop lie over the live pages as in the Electron build. Windowed
/// pages draw opaque, so there they keep their windowed design.
pub fn see_through(name: &str) -> bool {
    ns_engine::osr_enabled() && (name == GLANCE_BACKDROP || name == crate::features::layout::drag::SHEET || crate::features::layout::split::CONTROLS.contains(&name))
}

/// Overlays that live in the page layer (stacked among the page views, under
/// every popup): the glance backdrop always, the split furniture when it is
/// see-through.
pub fn in_page_layer(name: &str) -> bool {
    name == GLANCE_BACKDROP || see_through(name)
}

/// Stacking rank: the split furniture over its panes, then the glance trio
/// (backdrop, page, header), every popup above them, so a menu opened over a
/// glance is not buried.
pub fn stack_rank(name: &str) -> u8 {
    match name {
        n if crate::features::layout::split::CONTROLS.contains(&n) => 0,
        crate::features::layout::drag::SHEET => 1,
        GLANCE_BACKDROP => 2,
        GLANCE => 3,
        GLANCE_BAR => 4,
        _ => 5,
    }
}

/// Anchors arrive as `{left,right,top,bottom}` (or `{x,y}`) in chrome px.
#[derive(Clone, Copy, Debug, Default)]
pub struct Anchor {
    pub left: f64,
    pub right: f64,
    pub top: f64,
    pub bottom: f64,
}

impl Anchor {
    pub fn from(v: &Value) -> Option<Anchor> {
        let n = |k: &str| v.get(k).and_then(Value::as_f64);
        if let (Some(x), Some(y)) = (n("x"), n("y")) {
            if n("left").is_none() {
                return Some(Anchor { left: x, right: x, top: y, bottom: y });
            }
        }
        Some(Anchor { left: n("left")?, right: n("right").unwrap_or(n("left")?), top: n("top").unwrap_or(0.0), bottom: n("bottom")? })
    }
}

/// Port of panelBounds (features/overlay-bounds.js).
pub fn panel_bounds(win_w: f64, win_h: f64, anchor: Option<Anchor>, width: f64, height: f64, align_left: bool) -> Bounds {
    let clamp = |v: f64, lo: f64, hi: f64| v.min(hi).max(lo);
    let max_x = SHELL_PAD.max(win_w - SHELL_PAD - width);
    let from_toolbar = anchor.map(|a| a.bottom <= SHELL_TOP + BAR_H).unwrap_or(true);
    let x = match anchor {
        Some(a) if align_left => a.left.round(),
        _ if from_toolbar => max_x,
        Some(a) => (a.right - width).round(),
        None => max_x,
    };
    let mut y = match anchor {
        Some(a) => clamp((a.bottom + SHELL_PAD).round(), CARD_TOP, CARD_TOP.max(win_h - SHELL_PAD)),
        None => CARD_TOP,
    };
    let mut h = height.min(win_h - y - SHELL_PAD);
    if h < height {
        if let Some(a) = anchor {
            let above = a.top.round() - SHELL_PAD - height;
            if above >= CARD_TOP {
                y = above;
                h = height;
            }
        }
    }
    if h < height {
        let slid = CARD_TOP.max(win_h - SHELL_PAD - height);
        if win_h - SHELL_PAD - slid >= height {
            y = slid;
            h = height;
        }
    }
    Bounds { x: clamp(x, SHELL_PAD, max_x), y, w: width, h: h.max(80.0) }
}

impl App {
    /// Create (once) and return the overlay view `name` for window `w`.
    pub fn ensure_overlay(&mut self, w: u32, name: &str) -> bool {
        let Some(win) = self.windows.get(&w) else { return false };
        if win.overlays.contains_key(name) {
            return true;
        }
        let Some((_, page, preload)) = REGISTRY.iter().find(|(n, _, _)| *n == name) else {
            log::warn!("overlay: unknown {name}");
            return false;
        };
        let key = ViewKey::Overlay(w, name.to_string());
        let b = Bounds { x: 0.0, y: 0.0, w: 10.0, h: 10.0 };
        // Pages composited by the engine (off-screen) let the backdrop be
        // see-through: the live page shows under its dim layer.
        let url = if name == GLANCE_BACKDROP && see_through(name) { format!("{}#see-through", assets::url(page)) } else { assets::url(page) };
        let built = Self::build_overlay(self, w, &key, &url, b, preload);
        match built {
            Ok(view) => {
                view.set_title(accessible_name(name));
                let win = self.windows.get_mut(&w).unwrap();
                win.overlays.insert(name.to_string(), Overlay { view, visible: false, bounds: b, state: Value::Null, loaded: false, pending: Vec::new() });
                crate::features::on_view_created(self, &key);
                true
            }
            Err(e) => {
                log::error!("overlay {name}: {e}");
                false
            }
        }
    }

    fn build_overlay(&mut self, w: u32, key: &ViewKey, url: &str, b: Bounds, preload: &'static str) -> Result<crate::view::WebView, String> {
        let win = self.windows.get(&w).unwrap();
        let private = win.private;
        App::build_view_pub(
            &win.window,
            &self.proxy,
            key,
            url,
            b,
            &ViewOpts { preload, chrome: false, private, visible: false, page: false, profile: Some(crate::app::UI_PROFILE.into()) },
        )
    }

    pub fn show_overlay(&mut self, w: u32, name: &str, b: Bounds, radius: i32) {
        if !self.ensure_overlay(w, name) {
            return;
        }
        let win = self.windows.get_mut(&w).unwrap();
        let scale = win.scale();
        if let Some(o) = win.overlays.get_mut(name) {
            if name == "ctxmenu" {
                let at = |k: &str| o.state.get(k).and_then(Value::as_f64).unwrap_or(0.0);
                o.view.set_clip(Some(Bounds { x: at("x"), y: at("y"), w: 1.0, h: 1.0 }));
            }
            o.bounds = b;
            let _ = o.view.set_bounds(b.rect());
            if radius > 0 {
                surface::round(&o.view, b.w as i32, b.h as i32, radius, scale);
            }
            let _ = o.view.set_visible(true);
            o.visible = true;
            surface::raise(&o.view);
            // A menu takes the keyboard as it opens: arrows, Enter and
            // Escape are its own (they reached nothing when opened by a click).
            if matches!(name, "menu" | "ctxmenu") {
                if let Err(e) = o.view.focus() {
                    log::debug!("overlays: focusing {name}: {e}");
                }
            }
        }
    }

    pub fn resize_overlay(&mut self, w: u32, name: &str, height: f64) {
        let Some(win) = self.windows.get_mut(&w) else { return };
        let scale = win.scale();
        if let Some(o) = win.overlays.get_mut(name) {
            o.bounds.h = height;
            let _ = o.view.set_bounds(o.bounds.rect());
            surface::round(&o.view, o.bounds.w as i32, o.bounds.h as i32, PANEL_RADIUS, scale);
        }
    }

    pub fn hide_overlay(&mut self, w: u32, name: &str) -> bool {
        let Some(win) = self.windows.get_mut(&w) else { return false };
        let Some(o) = win.overlays.get_mut(name) else { return false };
        if !o.visible {
            return false;
        }
        o.visible = false;
        let _ = o.view.set_visible(false);
        // A panel that still had the keyboard (it was clicked in, or took it
        // to open) hands it back to the page: left in the hidden panel, every
        // key went nowhere (after Save in the password prompt, for one).
        // A press elsewhere that closed it has moved the focus already.
        self.hand_back_keyboard(w, name);
        true
    }

    pub fn overlay_visible(&self, w: u32, name: &str) -> bool {
        self.windows.get(&w).and_then(|win| win.overlays.get(name)).map(|o| o.visible).unwrap_or(false)
    }

    /// Close every popup except `keep` (ipc/popup-dismiss.js).
    pub fn dismiss_popups(&mut self, w: u32, keep: Option<&str>) {
        let names: Vec<String> = self
            .windows
            .get(&w)
            .map(|win| {
                win.overlays
                    .iter()
                    .filter(|(n, o)| o.visible && Some(n.as_str()) != keep && !is_glance(n) && !crate::features::layout::is_furniture(n))
                    .map(|(n, _)| n.clone())
                    .collect()
            })
            .unwrap_or_default();
        // A click anywhere else blurs the glance, which dismisses it.
        if !keep.map(is_glance).unwrap_or(false) {
            crate::features::reading::close_glance(self, w);
        }
        for n in names {
            if n == "find" || n == "miniplayer" {
                continue;
            }
            self.hide_overlay(w, &n);
            if let Some(win) = self.windows.get(&w) {
                match n.as_str() {
                    "menu" => win.emit("menu-closed", &[]),
                    "downloads" => win.emit("downloads-panel-closed", &[]),
                    "extensions" => win.emit("extensions-panel-closed", &[]),
                    "bookmarkprompt" => win.emit("bookmark-prompt-closed", &[]),
                    _ => {}
                }
                win.emit("menu-capture", &[json!(false)]);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn toolbar_panel_hugs_card_right() {
        let a = Anchor { left: 1200.0, right: 1230.0, top: 10.0, bottom: 40.0 };
        let b = panel_bounds(1280.0, 800.0, Some(a), W_MD, 520.0, false);
        assert_eq!((b.x, b.y, b.w, b.h), (1280.0 - 8.0 - 340.0, CARD_TOP, 340.0, 520.0));
    }
    #[test]
    fn glance_is_centred_and_capped() {
        let page = Bounds { x: 260.0, y: 54.0, w: 1012.0, h: 738.0 };
        let (bar, card) = glance_layout(page);
        assert_eq!((bar.w, bar.h), (667.0, 34.0));
        assert_eq!(bar.x, 260.0 + 172.0);
        assert_eq!(card.y, bar.y + 40.0);
        assert_eq!(card.h, 590.0 - 40.0);
        let big = glance_layout(Bounds { x: 0.0, y: 0.0, w: 3000.0, h: 2000.0 });
        assert_eq!((big.0.w, big.1.h), (900.0, 720.0 - 40.0));
    }
    #[test]
    fn flips_above_when_short() {
        let a = Anchor { left: 100.0, right: 140.0, top: 700.0, bottom: 730.0 };
        let b = panel_bounds(1280.0, 800.0, Some(a), W_SM, 300.0, false);
        assert_eq!(b.y, 700.0 - 8.0 - 300.0);
    }
}
