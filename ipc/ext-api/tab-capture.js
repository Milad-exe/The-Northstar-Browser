'use strict';
/**
 * chrome.tabCapture. Capturing a tab hands its pixels and audio to the
 * extension, so the API's rules apply in full: the extension must declare
 * tabCapture, the target must be a normal (non-private) tab of the caller's
 * window, and the user must have invoked the extension on that tab by clicking
 * its toolbar button (features/ext-permissions.js records that grant).
 */
const { webContents } = require('electron');
const log = require('../../features/log');
const extPerms = require('../../features/ext-permissions');

module.exports = ({ handle, needPerm: requirePermission, focusedWindow, windowManager }) => {
    // electron-chrome-extensions uses the webContents id as the chrome tab id.
    const tabWcById = (id) => {
        if (id == null) return null;
        try { return webContents.fromId(Number(id)) || null; }
        catch { return null; }
    };
    // The window a call acts on: an extension page's own window when it has
    // one, else the one the user last focused (a service worker has none).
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
        // This hands back an id the CONSUMER can pass to getUserMedia with
        // chromeMediaSource:'tab'. Electron's equivalent is target.getMediaSourceId
        // (requestWebContents), so both ends have to resolve to real contents.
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
        // A service-worker IPC event has no .sender, so resolve the consumer
        // ourselves: the extension's own page (its offscreen document is what
        // calls getUserMedia), else the chrome window. A consumer tab id is
        // honoured only for a normal tab of the same window.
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
