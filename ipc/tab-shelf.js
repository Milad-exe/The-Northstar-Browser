'use strict';
/**
 * IPC for the tab shelf (features/tab-shelf.js): archived tabs and saved
 * sessions, as tab search (Ctrl+Shift+A) lists and opens them. A private
 * window sees an empty shelf and can't add to it.
 */
const log = require('../features/log');
const shelf = require('../features/tab-shelf');
const { senderLookup } = require('./sender');

function register(ipcMain, { wm }) {
    const { windowOf } = senderLookup(wm);
    const isPrivate = (wd) => !!wd?.tabs?.isPrivateWindow;
    /** The tab-search page that sent this, so it can close first. */
    const searchIndexOf = (wd, sender) => {
        for (const [i, { view: tab }] of wd?.tabs?.records || [])
            if (tab.webContents === sender)
                return i;
        return null;
    };

    ipcMain.handle('shelf:list', (e) => {
        const wd = windowOf(e);
        if (!wd || isPrivate(wd))
            return { archive: [], sessions: [] };
        return shelf.list();
    });
    // "Save tabs as session" from tab search: saved, and the page stays up to
    // show it.
    ipcMain.handle('shelf:save-session', (e) => {
        const wd = windowOf(e);
        if (!wd || isPrivate(wd))
            return null;
        try { return shelf.saveSpace(wd); }
        catch (err) { log.error('tab-shelf', 'save session', err); return null; }
    });
    ipcMain.handle('shelf:open', (e, id) => {
        const wd = windowOf(e);
        if (!wd || isPrivate(wd) || typeof id !== 'string')
            return false;
        const searchIdx = searchIndexOf(wd, e.sender);
        if (searchIdx != null)
            wd.tabs.finishTabSearch(searchIdx, null);
        try { return shelf.openEntry(wd, id); }
        catch (err) { log.error('tab-shelf', 'open', err); return false; }
    });
    ipcMain.handle('shelf:remove', (e, id) => {
        const wd = windowOf(e);
        if (!wd || isPrivate(wd) || typeof id !== 'string')
            return false;
        return !!shelf.take(id);
    });
}

module.exports = { register };
