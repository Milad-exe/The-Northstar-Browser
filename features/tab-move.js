'use strict';
/**
 * Moving a tab between windows, and taking a window to a space.
 *
 *   canMove(from, to)                     may tabs pass between these windows?
 *   moveTab(windowManager, from, index, to, where)   into another window; false = refused
 *   tearOff(windowManager, from, index, bounds)      into a new window; null = refused
 *   enterSpace(windowManager, windowRecord, space, retry)      show `space` in `windowRecord`
 *
 * The rules (CONTEXT.md): a moved tab is the same tab and was never closed; it
 * keeps its space and logins, so a window showing another space goes to the
 * tab's; and a tab is private or normal for life, so private and normal windows
 * never exchange tabs.
 *
 * The page keeps running throughout (features/tabs/live-page.js): a video plays
 * on, and what was typed, scrolled or signed in to is still there.
 */
const log = require('./log');
const tabRecord = require('./tabs/tab-record');
const spaceLock = require('./space-lock');

const privateWindow = (windowRecord) => !!windowRecord?.tabs?.isPrivateWindow;

/** Private and normal windows never exchange tabs. */
function canMove(from, to) {
    return !!from?.tabs && !!to?.tabs && from !== to && privateWindow(from) === privateWindow(to);
}

/**
 * Show `space` in window `windowRecord` before a tab of that space opens there.
 *
 * Returns null when the space is locked: it is asking, and `retry` runs if it
 * opens. Otherwise { switched, done }; call done() once the tab is open — going
 * to a space with no tabs opens a new-tab page, which then has no purpose.
 * A space that has been deleted leaves the window where it is.
 */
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

/* A page in the middle of something its window takes part in stays there: being
   unloaded, asking whether it may close, filling the screen. */
function canMoveNow(from, index) {
    const view = from.tabs.tab(index)?.view;
    return !!view && !view.webContents.isDestroyed() && !view._unloading && !view._askingClose
        && !(from.tabs.isHtmlFullScreen && from.tabs.activeTabIndex === index);
}

/* The window closes with its last tab. */
function moveRecord(from, index, tabs, after = null) {
    const record = tabRecord.capture(from.tabs, index);
    const livePage = from.tabs.releasePage(index);
    return tabRecord.open(tabs, record, { as: 'move', after, livePage });
}

/**
 * Move tab `index` of window `from` into window `to`.
 *   after  the tab it lands after, -1 for the front, null for the end
 *   zone   an edge of the page card: split it there with the page being shown
 * Neither applies when `to` had to change space — they were about tabs that
 * are no longer on screen.
 */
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

/**
 * Move tab `index` into a new window at `bounds`: a private one for a private
 * tab, and in the tab's own space. Returns the new window.
 *
 * The tab stays where it is until the new window can show it, so it is never
 * without a window and nothing is lost if none opens.
 */
function tearOff(windowManager, from, index, bounds) {
    if (!canMoveNow(from, index))
        return null;
    const record = from.tabs.tab(index);
    const windowRecord = windowManager.createWindow(bounds.width, bounds.height, {
        private: record.private,
        space: record.workspace,
        // Called when the window is ready; false if the tab has gone meanwhile.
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
