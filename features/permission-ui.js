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
    onDismiss: (windowRecord) => answerRequest(windowRecord.permShowing, false, false, true),
});
let windowManager = null;
let seq = 0;
const pending = new Map(); // id → { resolve, windowRecord }
function init(manager) { windowManager = manager; }
/* The permission chip in the address field (chrome-ux P2-2). The chrome draws
   it; main says which tab it belongs to and what state it is in:
     pending  — a doorhanger is up for this tab's request
     parked   — the doorhanger was dismissed; the request waits (Chrome's quiet
                path) and clicking the chip reopens it
     decided  — allowed / blocked: the chip confirms, then collapses
     clear    — nothing to show */
function tabIndexOf(windowRecord, wc) {
    try {
        for (const [i, { view: t }] of windowRecord.tabs?.records || [])
            if (t.webContents === wc) return i;
    }
    catch (e) { log.debug('permission-ui', 'tabIndexOf', e); }
    return null;
}
function sendPermissionChip(windowRecord, payload) {
    try { if (windowRecord && !windowRecord.window.isDestroyed()) windowRecord.window.webContents.send('perm-chip', payload); }
    catch (e) { log.debug('permission-ui', 'sendPermissionChip', e); }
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
    const windowRecord = windowManager && windowManager.getWindowByWebContents(wc);
    if (!windowRecord || !windowRecord.window || windowRecord.window.isDestroyed()) {
        return Promise.resolve({ allowed: false, remember: false });
    }
    return new Promise((resolve) => {
        const id = ++seq;
        const item = { id, data, wc, tab: tabIndexOf(windowRecord, wc) };
        pending.set(id, { resolve, windowRecord });
        windowRecord.permQueue = [...(windowRecord.permQueue || []), item];
        watchPage(item);
        showNext(windowRecord);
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
async function showNext(windowRecord) {
    if (!windowRecord || windowRecord.window.isDestroyed())
        return;
    if (windowRecord.permShowing)
        return; // one at a time
    const item = (windowRecord.permQueue || [])[0];
    if (!item)
        return;
    windowRecord.permShowing = item.id;
    // A site app's window has no address field: the card hangs from its
    // top-left corner instead.
    let anchor = windowRecord.satellite ? { x: 12, y: 8 } : { x: 12, y: 86 };
    if (!windowRecord.satellite) {
        try {
            const r = await windowRecord.window.webContents.executeJavaScript(ANCHOR_JS, true);
            if (r && Number.isFinite(r.x) && Number.isFinite(r.y))
                anchor = r;
        }
        catch (e) { log.debug('permission-ui', 'item', e); }
    }
    if (windowRecord.window.isDestroyed() || windowRecord.permShowing !== item.id)
        return; // gone meanwhile: the window, or the tab to another one (follow)
    const up = await panel.open(windowRecord, {
        anchor: { left: Math.round(anchor.x), bottom: Math.round(anchor.y) },
        show: (wc) => wc.send('permission-data', { id: item.id, ...item.data }),
    });
    if (up)
        sendPermissionChip(windowRecord, { tab: item.tab, state: 'pending', iconType: item.data.iconType || 'generic' });
    else if (windowRecord.permShowing === item.id)
        withdraw(item); // it could not be shown
}
// dismissed=true → the doorhanger was clicked away / Esc'd: the request is
// denied but nothing is recorded, so the site may ask again.
function answerRequest(id, allowed, remember, dismissed) {
    const entry = pending.get(id);
    if (!entry)
        return;
    const windowRecord = entry.windowRecord;
    const item = windowRecord && (windowRecord.permQueue || []).find(q => q.id === id);
    if (windowRecord) {
        windowRecord.permQueue = (windowRecord.permQueue || []).filter(q => q.id !== id);
        if (windowRecord.permShowing === id) {
            windowRecord.permShowing = null;
            panel.close(windowRecord);
        }
    }
    // Dismissed (Esc / click-away): Chrome's quiet path. The request is NOT
    // answered — it waits, parked behind a chip, until the chip is clicked
    // (doorhanger again), the page navigates, or the tab closes (then denied,
    // nothing recorded).
    if (dismissed && item && item.tab != null && item.wc && !item.wc.isDestroyed()) {
        parkRequest(windowRecord, item);
        setTimeout(() => showNext(windowRecord), 0);
        return;
    }
    pending.delete(id);
    item?.unhook();
    entry.resolve({ allowed: !!allowed, remember: !!remember, dismissed: !!dismissed });
    if (item && item.tab != null)
        sendPermissionChip(windowRecord, dismissed ? { tab: item.tab, state: 'clear' }
            : { tab: item.tab, state: 'decided', allowed: !!allowed, iconType: item.data.iconType || 'generic' });
    if (windowRecord)
        setTimeout(() => showNext(windowRecord), 0);
}
function parkRequest(windowRecord, item) {
    windowRecord.permParked = windowRecord.permParked || new Map();
    const prev = windowRecord.permParked.get(item.tab);
    if (prev && prev.id !== item.id)
        withdraw(prev); // one parked request per tab; the older one is denied
    windowRecord.permParked.set(item.tab, item);
    sendPermissionChip(windowRecord, { tab: item.tab, state: 'parked', iconType: item.data.iconType || 'generic' });
}
/** A request nobody will answer any more: denied, nothing recorded. */
function withdraw(item) {
    item.unhook();
    const entry = pending.get(item.id);
    if (!entry)
        return;
    const { windowRecord } = entry;
    pending.delete(item.id);
    entry.resolve({ allowed: false, remember: false, dismissed: true });
    if (windowRecord.permParked?.get(item.tab) === item)
        windowRecord.permParked.delete(item.tab);
    windowRecord.permQueue = (windowRecord.permQueue || []).filter(q => q !== item);
    if (item.tab != null)
        sendPermissionChip(windowRecord, { tab: item.tab, state: 'clear' });
    if (windowRecord.permShowing === item.id) {
        windowRecord.permShowing = null;
        panel.close(windowRecord);
        setTimeout(() => showNext(windowRecord), 0);
    }
}
/** The chip was clicked: bring a parked request's doorhanger back. */
function reopen(windowRecord, tab) {
    const item = windowRecord?.permParked?.get(tab);
    if (!item)
        return false;
    windowRecord.permParked.delete(tab);
    windowRecord.permQueue = windowRecord.permQueue || [];
    windowRecord.permQueue.unshift(item);
    showNext(windowRecord);
    return true;
}
function register(ipcMain, { windowManager }) {
    init(windowManager);
    ipcMain.handle('permission-chip-click', (e) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        return windowRecord ? reopen(windowRecord, windowRecord.tabs?.activeTabIndex) : false;
    });
    ipcMain.handle('permission-decide', (_e, payload) => {
        const { id, allowed, remember, dismissed } = payload || {};
        answerRequest(id, !!allowed, !!remember, !!dismissed);
        return true;
    });
    // Panel reports its content height so we can size the overlay snugly.
    ipcMain.handle('permission-ui-resize', (e, height) => {
        /* The reported height is the CARD's; panelBounds trims it to the
           window, the only ceiling that means anything. */
        panel.resize(windowManager.getWindowByWebContents(e.sender), { height: Math.max(70, Math.round(height)) });
        return true;
    });
}

/** Tab `tab` of `windowRecord` came from another window with its page still running:
 *  what that page asked for, and nobody has answered, is asked here. */
function takeOverRequests(windowRecord, tab, wc) {
    const isFromThisPage = (q) => q.wc === wc;
    for (const from of windowManager?.getAllWindows() || []) {
        if (from === windowRecord)
            continue;
        const asked = (from.permQueue || []).filter(isFromThisPage);
        const parked = [...(from.permParked?.values() || [])].filter(isFromThisPage);
        for (const item of parked) {
            from.permParked.delete(item.tab);
        }
        for (const item of [...asked, ...parked]) {
            item.tab = tab;
            pending.get(item.id).windowRecord = windowRecord;
        }
        parked.forEach(item => parkRequest(windowRecord, item));
        if (!asked.length)
            continue;
        from.permQueue = from.permQueue.filter(q => !isFromThisPage(q));
        if (asked.some(q => q.id === from.permShowing)) {
            from.permShowing = null;
            panel.close(from);
            showNext(from);
        }
        windowRecord.permQueue = [...(windowRecord.permQueue || []), ...asked];
        showNext(windowRecord);
    }
}

module.exports = { init, request, register, takeOverRequests };