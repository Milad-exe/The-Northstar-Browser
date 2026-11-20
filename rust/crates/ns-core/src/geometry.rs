//! The chrome's mirrored geometry and the pure layout maths built on it.
//!
//! The constants mirror `renderer/styles/ui.css` (METRICS block),
//! `features/tabs.js` and `features/overlay-bounds.js` — change one, change all.

use crate::web::js_round;

/// Air above the chrome (`--shell-top`).
pub const SHELL_TOP: i32 = 6;
/// Gutter around the page card (`--shell-pad`).
pub const SHELL_PAD: i32 = 8;
/// Toolbar height (`--bar-h`).
pub const UTILITY_BAR_H: i32 = 40;
/// Alias used by the overlay maths.
pub const BAR_H: i32 = UTILITY_BAR_H;
/// Top tab strip height (`--tabstrip-h`).
pub const TAB_BAR_H: i32 = 44;
/// Page card corner radius (`--card-radius`).
pub const PAGE_RADIUS: i32 = 10;
/// Default sidebar width.
pub const SIDEBAR_W: i32 = 256;
/// Sidebar resize ceiling used when the window width is unknown.
pub const SIDEBAR_MAX: i32 = 460;
/// The page card's top edge: where a toolbar-anchored panel starts.
pub const CARD_TOP: i32 = SHELL_TOP + BAR_H + SHELL_PAD;
/// Panel corner radius.
pub const PANEL_RADIUS: i32 = 14;
/// Panel width for a list of short labels.
pub const W_SM: i32 = 280;
/// Panel width for a panel with content.
pub const W_MD: i32 = 340;

/// A rectangle in window content coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Where the tab strip lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TabBarSide {
    /// Left sidebar (the default).
    #[default]
    Side,
    /// Classic top strip.
    Top,
}

impl TabBarSide {
    /// From the persisted `tabBarSide` value: only `"top"` is the strip.
    pub fn from_setting(v: Option<&str>) -> Self {
        if v == Some("top") {
            Self::Top
        } else {
            Self::Side
        }
    }
}

// ── Sidebar width ────────────────────────────────────────────────────────────

/// The sidebar's allowed band for a window width.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SidebarLimits {
    pub min: i32,
    pub max: i32,
}

/// Limits scale with the window (~10.5% … ~29.6%) with absolute floors.
/// A zero/NaN width yields `{180, 460}`.
pub fn sidebar_limits(win_w: f64) -> SidebarLimits {
    if win_w.is_nan() || win_w == 0.0 {
        return SidebarLimits { min: 180, max: SIDEBAR_MAX };
    }
    SidebarLimits {
        min: 178.max(js_round(win_w * 0.105) as i32),
        max: 320.max(js_round(win_w * 0.296) as i32),
    }
}

/// The width the sidebar takes for a pointer at `px` (0/NaN → the minimum).
pub fn clamp_sidebar_width(px: f64, win_w: f64) -> i32 {
    let SidebarLimits { min, max } = sidebar_limits(win_w);
    let w = if px.is_nan() || px == 0.0 { min } else { js_round(px) as i32 };
    w.clamp(min, max.max(min))
}

/// The rendered sidebar width from the persisted raw width (`None` → default).
pub fn compute_sidebar_width(raw: Option<f64>, win_w: f64) -> i32 {
    let raw = raw.filter(|r| !r.is_nan() && *r != 0.0).unwrap_or(SIDEBAR_W as f64);
    clamp_sidebar_width(js_round(raw), win_w)
}

// ── Page view ────────────────────────────────────────────────────────────────

/// Everything [`tab_bounds`] reads from the window.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct TabLayout {
    pub content_width: i32,
    pub content_height: i32,
    pub side: TabBarSide,
    /// The rendered sidebar width (see [`compute_sidebar_width`]).
    pub sidebar_width: i32,
    /// Compact mode hides the sidebar (unless a peek has it out).
    pub compact: bool,
    /// Height of the bookmark bar, 0 when hidden.
    pub bookmark_bar_height: i32,
    /// An open extension side panel's column on the right, 0 when closed.
    pub side_panel_width: i32,
    /// HTML or simple fullscreen: the page fills the window.
    pub fullscreen: bool,
}

/// Bounds of the active page view (port of `Tabs.getTabBounds`).
pub fn tab_bounds(l: &TabLayout) -> Rect {
    if l.fullscreen {
        return Rect { x: 0, y: 0, width: l.content_width, height: l.content_height };
    }
    let pad = SHELL_PAD;
    let right_inset = l.side_panel_width;
    match l.side {
        TabBarSide::Side => {
            let y = UTILITY_BAR_H + SHELL_PAD + SHELL_TOP + l.bookmark_bar_height;
            let left = if l.compact { pad } else { l.sidebar_width };
            let width = (l.content_width - left - pad - right_inset).max(0);
            let height = (l.content_height - y - pad).max(0);
            Rect { x: left, y, width, height }
        }
        TabBarSide::Top => {
            let y = TAB_BAR_H + UTILITY_BAR_H + SHELL_TOP + l.bookmark_bar_height;
            let width = (l.content_width - right_inset).max(0);
            let height = (l.content_height - y).max(0);
            Rect { x: 0, y, width, height }
        }
    }
}

/// The page card's corner radius: square in fullscreen and in the top strip.
pub fn page_radius(fullscreen: bool, side: TabBarSide) -> i32 {
    if fullscreen || side == TabBarSide::Top {
        0
    } else {
        PAGE_RADIUS
    }
}

// ── Floating panels ──────────────────────────────────────────────────────────

/// The trigger's rect in window coordinates; any edge may be unknown.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Anchor {
    pub left: Option<f64>,
    pub right: Option<f64>,
    pub top: Option<f64>,
    pub bottom: Option<f64>,
    /// Fallback for `left`.
    pub x: Option<f64>,
}

impl Anchor {
    /// A fully specified anchor.
    pub fn rect(left: f64, right: f64, top: f64, bottom: f64) -> Self {
        Self { left: Some(left), right: Some(right), top: Some(top), bottom: Some(bottom), x: None }
    }
}

/// Which panel edge tracks the anchor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Align {
    Left,
    #[default]
    Right,
}

/// A panel request.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct PanelRequest {
    pub anchor: Option<Anchor>,
    pub width: i32,
    /// Desired height; trimmed or slid to fit the window.
    pub height: i32,
    pub align: Align,
}

/// Bounds for a panel floating over a window of `win_w` × `win_h` content
/// pixels (port of `panelBounds`).
pub fn panel_bounds(win_w: i32, win_h: i32, req: &PanelRequest) -> Rect {
    let PanelRequest { anchor, width, height, align } = *req;
    let max_x = SHELL_PAD.max(win_w - SHELL_PAD - width);
    let from_toolbar = anchor.is_none_or(|a| a.bottom.unwrap_or(0.0) <= (SHELL_TOP + BAR_H) as f64);

    let x = match anchor {
        Some(a) if align == Align::Left => js_round(a.left.or(a.x).unwrap_or(0.0)) as i32,
        _ if from_toolbar => max_x,
        Some(a) => js_round(a.right.unwrap_or(win_w as f64) - width as f64) as i32,
        None => max_x,
    };

    let want_y = match anchor {
        Some(a) => js_round(a.bottom.unwrap_or(0.0) + SHELL_PAD as f64) as i32,
        None => CARD_TOP,
    };
    let mut y = want_y.clamp(CARD_TOP, CARD_TOP.max(win_h - SHELL_PAD));
    let mut h = height.min(win_h - y - SHELL_PAD);
    if h < height {
        if let Some(top) = anchor.and_then(|a| a.top).filter(|t| t.is_finite()) {
            let above = js_round(top) as i32 - SHELL_PAD - height;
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
    Rect { x: x.clamp(SHELL_PAD, max_x.max(SHELL_PAD)), y, width, height: h.max(80) }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CTRL: i32 = 32;
    fn toolbar_anchor(right: f64, w: f64) -> Anchor {
        let top = (SHELL_TOP as f64) + js_round(((BAR_H - CTRL) / 2) as f64);
        Anchor::rect(right - w, right, top, top + CTRL as f64)
    }
    fn req(anchor: Option<Anchor>, width: i32, height: i32, align: Align) -> PanelRequest {
        PanelRequest { anchor, width, height, align }
    }

    #[test]
    fn toolbar_panel_in_card_top_right() {
        let b = panel_bounds(1440, 900, &req(Some(toolbar_anchor(1304.0, 30.0)), 320, 177, Align::Right));
        assert_eq!(b.y, CARD_TOP);
        assert_eq!(b.x + b.width, 1440 - SHELL_PAD);
    }

    #[test]
    fn toolbar_panels_share_an_edge() {
        let mk = |r| panel_bounds(1440, 900, &req(Some(toolbar_anchor(r, 30.0)), 320, 177, Align::Right)).x;
        assert_eq!(mk(1304.0), mk(1432.0));
    }

    #[test]
    fn theme_panel_beside_sidebar() {
        let b = panel_bounds(1440, 900, &req(Some(Anchor::rect(256.0, 256.0, 300.0, 300.0)), 340, 500, Align::Left));
        assert_eq!(b.x, 256);
        assert_eq!(b.y, 300 + SHELL_PAD);
        let low = panel_bounds(1440, 900, &req(Some(Anchor::rect(256.0, 256.0, 860.0, 880.0)), 340, 500, Align::Left));
        assert_eq!(low.height, 500);
        assert!(low.y + 500 <= 880);
    }

    #[test]
    fn tall_panel_slides() {
        let b = panel_bounds(800, 600, &req(Some(Anchor::rect(256.0, 256.0, 300.0, 300.0)), 340, 500, Align::Left));
        assert_eq!(b.height, 500);
        assert!(b.y >= CARD_TOP);
        assert!(b.y + b.height <= 600 - SHELL_PAD);
    }

    #[test]
    fn low_trigger_opens_upwards() {
        let b = panel_bounds(1440, 900, &req(Some(Anchor::rect(9.0, 39.0, 862.0, 892.0)), 320, 177, Align::Right));
        assert_eq!(b.height, 177);
        assert!(b.y + b.height <= 892);
    }

    #[test]
    fn address_field_panel_hangs_from_it() {
        let mut a = toolbar_anchor(557.0, 22.0);
        a.left = Some(535.0);
        let b = panel_bounds(1440, 900, &req(Some(a), 320, 300, Align::Left));
        assert_eq!(b.x, 535);
        assert_eq!(b.y, CARD_TOP);
    }

    #[test]
    fn taller_than_window_stops_at_gutter() {
        let b = panel_bounds(1440, 900, &req(Some(toolbar_anchor(1304.0, 30.0)), 320, 1200, Align::Right));
        assert_eq!(b.y + b.height, 900 - SHELL_PAD);
    }

    #[test]
    fn anchorless_panel_in_corner() {
        let b = panel_bounds(1440, 900, &req(None, W_SM, 200, Align::Right));
        assert_eq!((b.x, b.y), (1440 - SHELL_PAD - W_SM, CARD_TOP));
    }

    #[test]
    fn sidebar_clamp() {
        assert_eq!(clamp_sidebar_width(40.0, 1440.0), 178);
        assert_eq!(clamp_sidebar_width(-500.0, 1440.0), 178);
        assert_eq!(clamp_sidebar_width(0.0, 1440.0), 178);
        assert_eq!(clamp_sidebar_width(5000.0, 1440.0), 426);
        assert_eq!(clamp_sidebar_width(256.0, 1440.0), 256);
        let wide = sidebar_limits(2560.0);
        assert!(wide.min > 178 && wide.max > 426);
        let tiny = sidebar_limits(600.0);
        assert_eq!((tiny.min, tiny.max), (178, 320));
        assert_eq!(sidebar_limits(0.0), SidebarLimits { min: 180, max: 460 });
        assert_eq!(compute_sidebar_width(None, 1440.0), 256);
    }

    #[test]
    fn page_bounds_side_and_top() {
        let mut l = TabLayout { content_width: 1440, content_height: 900, sidebar_width: 256, ..Default::default() };
        assert_eq!(tab_bounds(&l), Rect { x: 256, y: 54, width: 1440 - 256 - 8, height: 900 - 54 - 8 });
        l.compact = true;
        l.bookmark_bar_height = 28;
        l.side_panel_width = 300;
        assert_eq!(tab_bounds(&l), Rect { x: 8, y: 82, width: 1440 - 8 - 8 - 300, height: 900 - 82 - 8 });
        l.side = TabBarSide::Top;
        assert_eq!(tab_bounds(&l), Rect { x: 0, y: 44 + 40 + 6 + 28, width: 1140, height: 900 - 118 });
        l.fullscreen = true;
        assert_eq!(tab_bounds(&l), Rect { x: 0, y: 0, width: 1440, height: 900 });
        let tiny = TabLayout { content_width: 100, content_height: 20, sidebar_width: 256, ..Default::default() };
        assert_eq!(tab_bounds(&tiny).width, 0);
        assert_eq!(tab_bounds(&tiny).height, 0);
        assert_eq!(page_radius(false, TabBarSide::Side), PAGE_RADIUS);
        assert_eq!(page_radius(false, TabBarSide::Top), 0);
        assert_eq!(TabBarSide::from_setting(None), TabBarSide::Side);
    }
}
