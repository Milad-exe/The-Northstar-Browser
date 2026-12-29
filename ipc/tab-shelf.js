'use strict';
// private windows get an empty shelf and can't add to it
const log = require('../features/log');
const shelf = require('../features/tab-shelf');
const { senderLookup } = require('./sender');

function register(ipcMain, { windowManager }) {
    const { windowOf } = senderLookup(windowManager);
    const isPrivate = (windowRecord) => !!windowRecord?.tabs?.isPrivateWindow;
    // the search page that sent this, so it can be closed first
    const searchIndexOf = (windowRecord, sender) => {
        for (const [i, { view: tab }] of windowRecord?.tabs?.records || [])
            if (tab.webContents === sender)
                return i;
        return null;
    };

    ipcMain.handle('shelf:list', (e) => {
        const windowRecord = windowOf(e);
        if (!windowRecord || isPrivate(windowRecord))
            return { archive: [], sessions: [] };
        return shelf.list();
    });
    // the search page stays open to show it
    ipcMain.handle('shelf:save-session', (e) => {
        const windowRecord = windowOf(e);
        if (!windowRecord || isPrivate(windowRecord))
            return null;
        try { return shelf.saveSpace(windowRecord); }
        catch (err) { log.error('tab-shelf', 'save session', err); return null; }
    });
    ipcMain.handle('shelf:open', (e, id) => {
        const windowRecord = windowOf(e);
        if (!windowRecord || isPrivate(windowRecord) || typeof id !== 'string')
            return false;
        const searchIdx = searchIndexOf(windowRecord, e.sender);
        if (searchIdx != null)
            windowRecord.tabs.finishTabSearch(searchIdx, null);
        try { return shelf.openEntry(windowRecord, id); }
        catch (err) { log.error('tab-shelf', 'open', err); return false; }
    });
    ipcMain.handle('shelf:remove', (e, id) => {
        const windowRecord = windowOf(e);
        if (!windowRecord || isPrivate(windowRecord) || typeof id !== 'string')
            return false;
        return !!shelf.take(id);
    });
}

module.exports = { register };
