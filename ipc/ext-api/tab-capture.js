'use strict';
// gives an extension the tab's picture and sound, so it needs the permission, a non-private tab in
// the same window, and a click on its button on that tab (see ext-permissions.js)
const { webContents } = require('electron');
const log = require('../../features/log');
const extPerms = require('../../features/ext-permissions');

module.exports = ({ handle, needPerm: requirePermission, focusedWindow, windowManager }) => {
    // the library uses the webContents id as the tab id
    const tabWcById = (id) => {
        if (id == null) return null;
        try { return webContents.fromId(Number(id)) || null; }
        catch { return null; }
    };
    // a service worker has no window, so use the last focused one
    const callerWindow = (e) => {
        let windowRecord = null;
        try { windowRecord = e?.sender ? windowManager.getWindowByWebContents?.(e.sender) : null; }
        catch (err) { log.debug('extensions', 'callerWindow', err); }
        return windowRecord || focusedWindow();
    };
    const tabIndexOf = (windowRecord, wc) => {
        for (const [idx, { view: tab }] of windowRecord?.tabs?.records || [])
            if (tab?.webContents === wc)
                return idx;
        return null;
    };
    const isPrivateTab = (windowRecord, idx) => !!(windowRecord?.tabs?.isPrivateWindow || windowRecord?.private || windowRecord?.tabs?.tab(idx)?.private);
    handle('ext:getMediaStreamId', (_e, { targetTabId, consumerTabId } = {}) => {
        const id = requirePermission(_e, 'tabCapture');
        // the id is for getUserMedia with chromeMediaSource: 'tab', getMediaSourceId needs
        // the webContents on both ends
        const windowRecord = callerWindow(_e);
        let target = null;
        if (targetTabId != null) {
            const wc = tabWcById(targetTabId);
            if (wc && tabIndexOf(windowRecord, wc) != null)
                target = wc;
        }
        else {
            target = windowRecord?.tabs?.tab(windowRecord?.tabs?.activeTabIndex)?.view?.webContents || null;
        }
        if (!target)
            throw new Error('tabCapture: no target tab');
        if (isPrivateTab(windowRecord, tabIndexOf(windowRecord, target)))
            throw new Error('tabCapture: cannot capture a private tab');
        if (!extPerms.hasActionGrant(id, target.id))
            throw new Error('tabCapture: the extension has not been invoked on this tab');
        // worker events have no .sender, so find the extension's own page (its offscreen document
        // calls getUserMedia), else use the chrome
        // a consumer tab id only counts for a normal tab in the same window
        const origin = `chrome-extension://${id}/`;
        let consumer = null;
        if (consumerTabId != null) {
            const wc = tabWcById(consumerTabId);
            const idx = wc ? tabIndexOf(windowRecord, wc) : null;
            if (idx != null && !isPrivateTab(windowRecord, idx))
                consumer = wc;
        }
        consumer = consumer
            || webContents.getAllWebContents().find(w => {
                try { return w.getURL().startsWith(origin); }
                catch { return false; }
            })
            || windowRecord?.window?.webContents;
        if (!consumer)
            throw new Error('tabCapture: no consumer context');
        try { return target.getMediaSourceId(consumer); }
        catch (err) { throw new Error('tabCapture: ' + err.message); }
    });
};
