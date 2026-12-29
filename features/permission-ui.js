'use strict';
/**
 * standard permission doorhanger.
 *
 * Instead of a native modal dialog (which greys out and blocks the whole tab),
 * permission prompts render as a small panel anchored just below the address-bar
 * lock icon — the page stays visible and interactive. Features/permission-prompt.js
 * calls request() from its session permission handler; this module shows the
 * panel on the window that owns the requesting tab and resolves with the user's
 * choice. Only one panel shows at a time per window; extra requests queue.
 *
 * The panel's opening and closing are features/panel.js's; this module is the
 * queue behind it. Pressing it away parks the request behind its chip.
 */
const log = require('./log');
const { W_MD } = require('./overlay-bounds');
const { definePanel } = require('./panel');
const panel = definePanel({
    name: 'permission-prompt',
    field: 'permView',
    preload: 'permission-prompt-preload.js',
    page: 'renderer/PermissionPrompt/index.html',
    // Hangs from the address field, like the site-info panel it sits beside.
    align: 'left',
    width: W_MD,
    height: 150, // a first guess; its page measures itself (permission-ui-resize)
    unasked: true,
    keys: true,
    onDismiss: (wd) => decide(wd.permShowing, false, false, true),
});
let wmRef = null;
let seq = 0;
const pending = new Map(); // id → { resolve, wd }
function init(wm) { wmRef = wm; }
/* The permission chip in the address field (chrome-ux P2-2). The chrome draws
   it; main says which tab it belongs to and what state it is in:
     pending  — a doorhanger is up for this tab's request
     parked   — the doorhanger was dismissed; the request waits (Chrome's quiet
                path) and clicking the chip reopens it
     decided  — allowed / blocked: the chip confirms, then collapses
     clear    — nothing to show */
function tabIndexOf(wd, wc) {
    try {
        for (const [i, { view: t }] of wd.tabs?.records || [])
            if (t.webContents === wc) return i;
    }
    catch (e) { log.debug('permission-ui', 'tabIndexOf', e); }
    return null;
}
function chip(wd, payload) {
    try { if (wd && !wd.window.isDestroyed()) wd.window.webContents.send('perm-chip', payload); }
    catch (e) { log.debug('permission-ui', 'chip', e); }
}
// Read the on-screen rect of the lock icon from the chrome renderer so the
// panel points at it. Falls back to a sensible top-left position.
const ANCHOR_JS = `(() => {
    const el = document.getElementById('omni-icon')
            || document.querySelector('.omnibox')
            || document.getElementById('searchBar');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.bottom) };
})()`;
/**
 * Show a permission doorhanger for the tab that owns `wc`.
 * data: { origin, action, iconType, checkbox }
 * Resolves { allowed, remember }. Resolves denied if there's no window.
 */
function request(wc, data) {
    const wd = wmRef && wmRef.getWindowByWebContents(wc);
    if (!wd || !wd.window || wd.window.isDestroyed()) {
        return Promise.resolve({ allowed: false, remember: false });
    }
    return new Promise((resolve) => {
        const id = ++seq;
        const item = { id, data, wc, tab: tabIndexOf(wd, wc) };
        pending.set(id, { resolve, wd });
        wd.permQueue = [...(wd.permQueue || []), item];
        watchPage(item);
        showNext(wd);
    });
}
/** Its page leaving (or its tab closing) answers a request: denied, nothing
 *  recorded. `item.unhook` stops watching. */
function watchPage(item) {
    const { wc } = item;
    const onNav = (_e, _url, isInPlace, isMainFrame) => { if (isMainFrame && !isInPlace) withdraw(item); };
    const onGone = () => withdraw(item);
    item.unhook = () => {
        wc.removeListener('did-start-navigation', onNav);
        wc.removeListener('destroyed', onGone);
    };
    wc.on('did-start-navigation', onNav);
    wc.once('destroyed', onGone);
}
async function showNext(wd) {
    if (!wd || wd.window.isDestroyed())
        return;
    if (wd.permShowing)
        return; // one at a time
    const item = (wd.permQueue || [])[0];
    if (!item)
        return;
    wd.permShowing = item.id;
    // A site app's window has no address field: the card hangs from its
    // top-left corner instead.
    let anchor = wd.satellite ? { x: 12, y: 8 } : { x: 12, y: 86 };
    if (!wd.satellite) {
        try {
            const r = await wd.window.webContents.executeJavaScript(ANCHOR_JS, true);
            if (r && Number.isFinite(r.x) && Number.isFinite(r.y))
                anchor = r;
        }
        catch (e) { log.debug('permission-ui', 'item', e); }
    }
    if (wd.window.isDestroyed() || wd.permShowing !== item.id)
        return; // gone meanwhile: the window, or the tab to another one (follow)
    const up = await panel.open(wd, {
        anchor: { left: Math.round(anchor.x), bottom: Math.round(anchor.y) },
        show: (wc) => wc.send('permission-data', { id: item.id, ...item.data }),
    });
    if (up)
        chip(wd, { tab: item.tab, state: 'pending', iconType: item.data.iconType || 'generic' });
    else if (wd.permShowing === item.id)
        withdraw(item); // it could not be shown
}
// dismissed=true → the doorhanger was clicked away / Esc'd: the request is
// denied but nothing is recorded, so the site may ask again.
function decide(id, allowed, remember, dismissed) {
    const entry = pending.get(id);
    if (!entry)
        return;
    const wd = entry.wd;
    const item = wd && (wd.permQueue || []).find(q => q.id === id);
    if (wd) {
        wd.permQueue = (wd.permQueue || []).filter(q => q.id !== id);
        if (wd.permShowing === id) {
            wd.permShowing = null;
            panel.close(wd);
        }
    }
    // Dismissed (Esc / click-away): Chrome's quiet path. The request is NOT
    // answered — it waits, parked behind a chip, until the chip is clicked
    // (doorhanger again), the page navigates, or the tab closes (then denied,
    // nothing recorded).
    if (dismissed && item && item.tab != null && item.wc && !item.wc.isDestroyed()) {
        park(wd, item);
        setTimeout(() => showNext(wd), 0);
        return;
    }
    pending.delete(id);
    item?.unhook();
    entry.resolve({ allowed: !!allowed, remember: !!remember, dismissed: !!dismissed });
    if (item && item.tab != null)
        chip(wd, dismissed ? { tab: item.tab, state: 'clear' }
            : { tab: item.tab, state: 'decided', allowed: !!allowed, iconType: item.data.iconType || 'generic' });
    if (wd)
        setTimeout(() => showNext(wd), 0);
}
function park(wd, item) {
    wd.permParked = wd.permParked || new Map();
    const prev = wd.permParked.get(item.tab);
    if (prev && prev.id !== item.id)
        withdraw(prev); // one parked request per tab; the older one is denied
    wd.permParked.set(item.tab, item);
    chip(wd, { tab: item.tab, state: 'parked', iconType: item.data.iconType || 'generic' });
}
/** A request nobody will answer any more: denied, nothing recorded. */
function withdraw(item) {
    item.unhook();
    const entry = pending.get(item.id);
    if (!entry)
        return;
    const { wd } = entry;
    pending.delete(item.id);
    entry.resolve({ allowed: false, remember: false, dismissed: true });
    if (wd.permParked?.get(item.tab) === item)
        wd.permParked.delete(item.tab);
    wd.permQueue = (wd.permQueue || []).filter(q => q !== item);
    if (item.tab != null)
        chip(wd, { tab: item.tab, state: 'clear' });
    if (wd.permShowing === item.id) {
        wd.permShowing = null;
        panel.close(wd);
        setTimeout(() => showNext(wd), 0);
    }
}
/** The chip was clicked: bring a parked request's doorhanger back. */
function reopen(wd, tab) {
    const item = wd?.permParked?.get(tab);
    if (!item)
        return false;
    wd.permParked.delete(tab);
    wd.permQueue = wd.permQueue || [];
    wd.permQueue.unshift(item);
    showNext(wd);
    return true;
}
function register(ipcMain, { wm }) {
    init(wm);
    ipcMain.handle('permission-chip-click', (e) => {
        const wd = wm.getWindowByWebContents(e.sender);
        return wd ? reopen(wd, wd.tabs?.activeTabIndex) : false;
    });
    ipcMain.handle('permission-decide', (_e, payload) => {
        const { id, allowed, remember, dismissed } = payload || {};
        decide(id, !!allowed, !!remember, !!dismissed);
        return true;
    });
    // Panel reports its content height so we can size the overlay snugly.
    ipcMain.handle('permission-ui-resize', (e, height) => {
        /* The reported height is the CARD's; panelBounds trims it to the
           window, the only ceiling that means anything. */
        panel.resize(wm.getWindowByWebContents(e.sender), { height: Math.max(70, Math.round(height)) });
        return true;
    });
}

/** Tab `tab` of `wd` came from another window with its page still running:
 *  what that page asked for, and nobody has answered, is asked here. */
function follow(wd, tab, wc) {
    const mine = (q) => q.wc === wc;
    for (const from of wmRef?.getAllWindows() || []) {
        if (from === wd)
            continue;
        const asked = (from.permQueue || []).filter(mine);
        const parked = [...(from.permParked?.values() || [])].filter(mine);
        for (const item of parked) {
            from.permParked.delete(item.tab);
        }
        for (const item of [...asked, ...parked]) {
            item.tab = tab;
            pending.get(item.id).wd = wd;
        }
        parked.forEach(item => park(wd, item));
        if (!asked.length)
            continue;
        from.permQueue = from.permQueue.filter(q => !mine(q));
        if (asked.some(q => q.id === from.permShowing)) {
            from.permShowing = null;
            panel.close(from);
            showNext(from);
        }
        wd.permQueue = [...(wd.permQueue || []), ...asked];
        showNext(wd);
    }
}

module.exports = { init, request, register, follow };