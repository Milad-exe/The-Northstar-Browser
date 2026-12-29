'use strict';
// moves tabs between windows, and windows between spaces
// the page keeps running, see tabs/live-page.js
// a tab keeps its space and logins, so the window it goes to switches to that space
// private and normal windows never swap tabs
const log = require('./log');
const tabRecord = require('./tabs/tab-record');
const spaceLock = require('./space-lock');

const privateWindow = (windowRecord) => !!windowRecord?.tabs?.isPrivateWindow;

function canMove(from, to) {
    return !!from?.tabs && !!to?.tabs && from !== to && privateWindow(from) === privateWindow(to);
}

// switches the window to `space` before a tab opens there
// null = it's locked and asking, `retry` runs if it opens
// call done() once the tab is open, it removes the new tab page we may have opened
function enterSpace(windowManager, windowRecord, space, retry = null) {
    const id = String(space || '1');
    if (String(windowRecord.spaceId || '1') === id)
        return { switched: false, done() {} };
    const meta = require('./spaces').getSpace(id);
    if (!meta)
        return { switched: false, done() {} };
    if (!spaceLock.isOpen(id)) {
        spaceLock.unlock(id, meta.name || '')
            .then((ok) => { if (ok && retry && !windowRecord.window.isDestroyed()) retry(); })
            .catch((e) => log.warn('tab-move', 'unlock space', e));
        return null;
    }
    const before = new Set(windowRecord.tabs.records.keys());
    windowManager.switchSpace(windowRecord, id);
    const blank = [...windowRecord.tabs.records.keys()].find(i => !before.has(i) && windowRecord.tabs.tab(i)?.url === 'home');
    return {
        switched: true,
        done() {
            if (blank !== undefined && windowRecord.tabs.records.has(blank))
                windowRecord.tabs.removeTab(blank, { closed: false });
        },
    };
}

// not while it's unloading, asking to close, or full screen
function canMoveNow(from, index) {
    const view = from.tabs.tab(index)?.view;
    return !!view && !view.webContents.isDestroyed() && !view._unloading && !view._askingClose
        && !(from.tabs.isHtmlFullScreen && from.tabs.activeTabIndex === index);
}

// the window closes with its last tab
function moveRecord(from, index, tabs, after = null) {
    const record = tabRecord.capture(from.tabs, index);
    const livePage = from.tabs.releasePage(index);
    return tabRecord.open(tabs, record, { as: 'move', after, livePage });
}

// after: tab it goes after, -1 = front, null = end
// zone: edge of the page to split with
// both are ignored if `to` had to switch space
function moveTab(windowManager, from, index, to, { after = null, zone = null } = {}) {
    if (!canMove(from, to) || !canMoveNow(from, index))
        return false;
    const beside = to.tabs.activeTabIndex;
    const visit = enterSpace(windowManager, to, from.tabs.tab(index)?.workspace);
    if (!visit)
        return false;
    moveRecord(from, index, to.tabs, visit.switched ? null : after);
    visit.done();
    if (zone && !visit.switched && to.tabs.records.has(beside))
        to.tabs.splitWithActive(beside, zone);
    try {
        to.window.focus();
        to.window.moveTop();
    }
    catch (e) { log.debug('tab-move', 'focus', e); }
    return true;
}

// returns the new window, private if the tab is
// the tab stays put until that window is ready, so it can't get lost
function tearOff(windowManager, from, index, bounds) {
    if (!canMoveNow(from, index))
        return null;
    const record = from.tabs.tab(index);
    const windowRecord = windowManager.createWindow(bounds.width, bounds.height, {
        private: record.private,
        space: record.workspace,
        // false if the tab is gone by then
        takeTab(tabs) {
            if (from.tabs.tab(index) !== record || !canMoveNow(from, index))
                return false;
            try { moveRecord(from, index, tabs); }
            catch (e) { log.error('tab-move', 'open the torn-off tab', e); }
            return tabs.records.size > 0;
        },
    });
    windowRecord.window.setBounds(bounds);
    try { windowRecord.window.focus(); }
    catch (e) { log.debug('tab-move', 'focus new window', e); }
    return windowRecord;
}

module.exports = { canMove, moveTab, tearOff, enterSpace };
