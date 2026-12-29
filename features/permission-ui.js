'use strict';
// the permission prompt under the address bar, one at a time per window, the rest wait
// pressing it away parks the request behind a chip in the address field
const log = require('./log');
const { W_MD } = require('./overlay-bounds');
const { definePanel } = require('./panel');
const panel = definePanel({
    name: 'permission-prompt',
    field: 'permView',
    preload: 'permission-prompt-preload.js',
    page: 'renderer/PermissionPrompt/index.html',
    // lines up with the site info panel
    align: 'left',
    width: W_MD,
    height: 150, // first guess, the page measures itself
    unasked: true,
    keys: true,
    onDismiss: (windowRecord) => answerRequest(windowRecord.permShowing, false, false, true),
});
let windowManager = null;
let seq = 0;
const pending = new Map(); // id -> { resolve, windowRecord }
function init(manager) { windowManager = manager; }
// chip states: pending = prompt is open, parked = it was closed and the chip reopens it,
// decided = shows the answer and collapses, clear = nothing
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
// where the lock icon is, else top left
const ANCHOR_JS = `(() => {
    const el = document.getElementById('omni-icon')
            || document.querySelector('.omnibox')
            || document.getElementById('searchBar');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.bottom) };
})()`;
// data: { origin, action, iconType, checkbox }, resolves to { allowed, remember }
// denied if there's no window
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
// navigating or closing the tab denies it, nothing gets stored
// `item.unhook` stops watching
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
        return;
    const item = (windowRecord.permQueue || [])[0];
    if (!item)
        return;
    windowRecord.permShowing = item.id;
    // no address field in a site app window, so use the top left corner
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
        return; // the window closed, or the tab moved to another one
    const up = await panel.open(windowRecord, {
        anchor: { left: Math.round(anchor.x), bottom: Math.round(anchor.y) },
        show: (wc) => wc.send('permission-data', { id: item.id, ...item.data }),
    });
    if (up)
        sendPermissionChip(windowRecord, { tab: item.tab, state: 'pending', iconType: item.data.iconType || 'generic' });
    else if (windowRecord.permShowing === item.id)
        withdraw(item); // couldn't be shown
}
// dismissed = closed w/o an answer, nothing gets stored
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
    // not answered yet, it waits behind the chip until that's clicked, the page navigates
    // or the tab closes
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
        withdraw(prev); // one per tab, so deny the older one
    windowRecord.permParked.set(item.tab, item);
    sendPermissionChip(windowRecord, { tab: item.tab, state: 'parked', iconType: item.data.iconType || 'generic' });
}
// denied, nothing gets stored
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
    ipcMain.handle('permission-ui-resize', (e, height) => {
        // height of the card, not the view
        panel.resize(windowManager.getWindowByWebContents(e.sender), { height: Math.max(70, Math.round(height)) });
        return true;
    });
}

// the tab came from another window with its page running, so ask its open requests here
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