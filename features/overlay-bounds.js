/**
 * Where a floating panel goes, and how big it is.
 *
 * Every overlay used to invent its own answer: the menu sat at a hardcoded
 * y=90 and 10px in from the right, downloads and extensions used
 * anchor.bottom+6, site info used anchor.y+4 and clamped to 8, the password
 * prompt used a hardcoded y=52 and 12px in, and the widths ran 240 / 268 /
 * 300 / 320 / 340 / 360. On their own each looked fine; together the panels
 * read as loose parts sitting on top of a browser rather than as part of it.
 *
 * The rule here is the one the window already follows: the page card's top
 * edge (SHELL_TOP + BAR_H + SHELL_PAD) and the shell's gutter (SHELL_PAD).
 * A panel hung off a toolbar button therefore opens flush with the top of the
 * page, and its outer edge lines up with the page card's outer edge.
 *
 * The three geometry constants mirror features/tabs.js and the METRICS block
 * in renderer/styles/ui.css — change one, change all three.
 */
const SHELL_TOP = 6;   // air above the chrome        (--shell-top)
const BAR_H = 40;      // toolbar                     (--bar-h)
const SHELL_PAD = 8;   // gutter around the page card (--shell-pad)

/** The page card's top edge: where a toolbar-anchored panel starts. */
const CARD_TOP = SHELL_TOP + BAR_H + SHELL_PAD;

/* With tabs on top the strip sits above the toolbar, so everything hung off it
   starts that much lower. One app-wide setting, so one flag: set by
   WindowManager when it reads or changes tabBarSide. */
const TABSTRIP_H = 36; // top-mode tab strip        (--tabstrip-h)
let tabsOnTop = false;
const setTabsOnTop = (on) => { tabsOnTop = !!on; };
const toolbarBottom = () => SHELL_TOP + BAR_H + (tabsOnTop ? TABSTRIP_H : 0);
const cardTop = () => toolbarBottom() + SHELL_PAD;

/** Panel corner radius — the same step as .surface-card's --r-lg. */
const PANEL_RADIUS = 14;

/**
 * Two widths, not six. A panel is either a list of short labels (a menu, a
 * folder) or a panel with content in it (downloads, extensions, site info,
 * the prompts).
 */
const W_SM = 280;
const W_MD = 340;

/* Room around a card for its shadow. A view clips at its bounds, so the view
   is grown past the card by the reach of --shadow-panel (0 6px 16px: 20px to
   the sides, 26px below, measured) and the page pads itself back in by the same
   numbers (html.casts-shadow in renderer/styles/surface.css: change one,
   change both). Above it takes only the shell gutter, so it never lies over
   the button the panel hangs from.
   The margin is see-through but the view still takes the pointer there, so
   features/popup-dismiss.js treats a press in it as a press outside. */
const SHADOW_GUTTER = { x: 20, top: SHELL_PAD, bottom: 26 };

/** The view rect for a card at `r`. */
function withShadow(r) {
    const g = SHADOW_GUTTER;
    return { x: r.x - g.x, y: r.y - g.top, width: r.width + g.x * 2, height: r.height + g.top + g.bottom };
}

/** The card's rect inside a view rect made by withShadow. */
function cardRect(v) {
    const g = SHADOW_GUTTER;
    return { x: v.x + g.x, y: v.y + g.top, width: v.width - g.x * 2, height: v.height - g.top - g.bottom };
}

/** Is a point in the VIEW's own coordinates on its shadow margin? */
function inShadow(v, x, y) {
    const g = SHADOW_GUTTER;
    return x < g.x || y < g.top || x >= v.width - g.x || y >= v.height - g.bottom;
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));

/**
 * Bounds for a panel floating over `win`.
 *
 * @param {BrowserWindow} win
 * @param {object} opts
 * @param {{left?:number,right?:number,bottom?:number}} [opts.anchor]
 *        The trigger's rect in window coordinates. Omit for a panel that
 *        belongs to the window rather than to a control (the app menu).
 * @param {number} opts.width
 * @param {number} opts.height   desired height; trimmed to fit the window
 * @param {'left'|'right'} [opts.align='right']  which edge tracks the anchor
 * @returns {{x:number,y:number,width:number,height:number}}
 */
function panelBounds(win, { anchor = null, width, height, align = 'right' }) {
    const b = win.getContentBounds ? win.getContentBounds() : win.getBounds();
    const top = cardTop();
    const maxX = Math.max(SHELL_PAD, b.width - SHELL_PAD - width);
    // Anything whose trigger sits in the toolbar strip belongs to the toolbar.
    const fromToolbar = !anchor || (anchor.bottom ?? 0) <= toolbarBottom();

    let x;
    if (align === 'left' && anchor)
        x = Math.round(anchor.left ?? anchor.x ?? 0);
    else if (fromToolbar)
        // The toolbar's trailing icons are one cluster ending at the shell's
        // gutter, so panels hung off them share the page card's right edge.
        // Aligning each to its own button instead moved the panel 32px sideways
        // depending on which icon you pressed.
        x = maxX;
    else
        x = Math.round((anchor.right ?? b.width) - width);

    // Below the trigger, but never above the page card's top edge — a panel
    // must not tuck under the toolbar.
    let y = clamp(anchor ? Math.round((anchor.bottom ?? 0) + SHELL_PAD) : top,
        top, Math.max(top, b.height - SHELL_PAD));
    let h = Math.min(height, b.height - y - SHELL_PAD);
    // Triggered from low in the window (the sidebar foot): open upwards rather
    // than being squashed against the bottom edge.
    if (h < height && anchor && Number.isFinite(anchor.top)) {
        const above = Math.round(anchor.top) - SHELL_PAD - height;
        if (above >= top) {
            y = above;
            h = height;
        }
    }
    /* Still short? SLIDE up rather than shrink. A tall panel triggered from the
       middle of the sidebar fits neither below the click nor entirely above it
       on a small window — the default window is 800x600 — and the old code gave
       up and squashed it, which on the theme panel meant every control scrolled
       out of view. Sliding keeps the panel whole and merely stops it tracking
       the click exactly, which is the right thing to give up. */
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
