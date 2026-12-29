// where floating panels go
// they line up with the page card: top edge flush with it, outer edge at the shell gutter
// the constants have to match tabs.js and the METRICS block in ui.css, change one, change all
const SHELL_TOP = 6;   // --shell-top
const BAR_H = 40;      // --bar-h
const SHELL_PAD = 8;   // --shell-pad, gap around the page card

const CARD_TOP = SHELL_TOP + BAR_H + SHELL_PAD;

// with tabs on top everything starts this much lower
// WindowManager sets it from tabBarSide
const TABSTRIP_H = 36; // --tabstrip-h
let tabsOnTop = false;
const setTabsOnTop = (on) => { tabsOnTop = !!on; };
const toolbarBottom = () => SHELL_TOP + BAR_H + (tabsOnTop ? TABSTRIP_H : 0);
const cardTop = () => toolbarBottom() + SHELL_PAD;

// same as --r-lg on .surface-card
const PANEL_RADIUS = 14;

// narrow for lists of short labels, wide for panels with content
const W_SM = 280;
const W_MD = 340;

// a view clips at its bounds, so it has to be bigger than the card or the shadow gets cut off
// has to match html.casts-shadow in surface.css. less room above so it doesn't cover its own button
// the margin still takes clicks, popup-dismiss.js counts those as outside
const SHADOW_GUTTER = { x: 20, top: SHELL_PAD, bottom: 26 };

// card rect -> view rect
function withShadow(r) {
    const g = SHADOW_GUTTER;
    return { x: r.x - g.x, y: r.y - g.top, width: r.width + g.x * 2, height: r.height + g.top + g.bottom };
}

// and back
function cardRect(v) {
    const g = SHADOW_GUTTER;
    return { x: v.x + g.x, y: v.y + g.top, width: v.width - g.x * 2, height: v.height - g.top - g.bottom };
}

// x, y are in the view's own coordinates
function inShadow(v, x, y) {
    const g = SHADOW_GUTTER;
    return x < g.x || y < g.top || x >= v.width - g.x || y >= v.height - g.bottom;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));

// anchor: rect of the button in window coordinates, leave it out for the window's own panels
// height: what you want, gets trimmed to fit
// align: which edge follows the anchor
function panelBounds(win, { anchor = null, width, height, align = 'right' }) {
    const b = win.getContentBounds ? win.getContentBounds() : win.getBounds();
    const top = cardTop();
    const maxX = Math.max(SHELL_PAD, b.width - SHELL_PAD - width);
    const fromToolbar = !anchor || (anchor.bottom ?? 0) <= toolbarBottom();

    let x;
    if (align === 'left' && anchor)
        x = Math.round(anchor.left ?? anchor.x ?? 0);
    else if (fromToolbar)
        // all toolbar panels end at the card's right edge, otherwise they jump
        // 32px depending on the button
        x = maxX;
    else
        x = Math.round((anchor.right ?? b.width) - width);

    // below the button, but never under the toolbar
    let y = clamp(anchor ? Math.round((anchor.bottom ?? 0) + SHELL_PAD) : top,
        top, Math.max(top, b.height - SHELL_PAD));
    let h = Math.min(height, b.height - y - SHELL_PAD);
    // not enough room below, so open upwards
    if (h < height && anchor && Number.isFinite(anchor.top)) {
        const above = Math.round(anchor.top) - SHELL_PAD - height;
        if (above >= top) {
            y = above;
            h = height;
        }
    }
    // still doesn't fit, so slide it up. shrinking hid the controls at 800x600
    if (h < height) {
        const slid = Math.max(top, b.height - SHELL_PAD - height);
        if (b.height - SHELL_PAD - slid >= height) {
            y = slid;
            h = height;
        }
    }

    const rect = { x: clamp(x, SHELL_PAD, maxX), y, width, height: Math.max(80, h) };
    return rect;
}

module.exports = { panelBounds, withShadow, cardRect, inShadow, SHADOW_GUTTER, CARD_TOP, cardTop, setTabsOnTop, TABSTRIP_H, SHELL_TOP, SHELL_PAD, BAR_H, PANEL_RADIUS, W_SM, W_MD };
