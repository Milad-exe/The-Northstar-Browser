'use strict';
// behind Settings > Import & export, reading the other browsers' data is in features/import.js
const log = require('../features/log');
const importer = require('../features/import');
const engines = require('../features/search-engines');

let windowManager = null;
let _webContents = null;

function spaceIdOf(e) {
    try { return windowManager.spaceIdOf(e.sender); } catch (err) { return '1'; }
}
function broadcast(channel, ...args) {
    try {
        for (const wc of _webContents.getAllWebContents()) { try { wc.send(channel, ...args); } catch (e) { /* window is gone */ } }
    }
    catch (e) { log.debug('import-wizard', 'broadcast', e); }
}

function open(windowRecord, { background = false } = {}) {
    try { windowRecord?.tabs?.openInternalPage('settings', 'import', false, { background }); }
    catch (e) { log.warn('import-wizard', 'could not open the import page', e); }
}

// one tab, and it's blank or the new-tab page
function isUntouched(windowRecord) {
    try {
        const t = windowRecord?.tabs;
        if (!t || t.records.size !== 1)
            return false;
        const url = t.tab([...t.records.keys()][0])?.url || '';
        return !url || url === 'newtab' || url === 'home' || url === 'about:blank' || url.startsWith('northstar://home');
    }
    catch (e) {
        log.debug('import-wizard', 'isUntouched', e);
        return false;
    }
}

// only comes to the front if the window is still untouched
// looking for browsers takes a moment, and a tab popping up would interrupt someone already typing
function openFirstRun(windowRecord) {
    open(windowRecord, { background: !isUntouched(windowRecord) });
}

function register(ipcMain, deps) {
    windowManager = deps.windowManager;
    _webContents = deps.webContents;

    // w/o their paths on disk
    ipcMain.handle('import-wizard:sources', () => {
        try { return importer.listSources(); }
        catch (e) { log.debug('import-wizard', 'sources', e); return []; }
    });

    // types: any of 'bookmarks', 'history', 'engines'
    ipcMain.handle('import-wizard:run', async (e, id, types) => {
        const spaceId = spaceIdOf(e);
        try {
            const src = importer.findSource(id);
            if (!src) return { ok: false, error: 'not-found' };
            const want = Array.isArray(types) && types.length ? types : ['bookmarks', 'history'];
            const result = { ok: true, browser: src.browser };
            if (want.includes('bookmarks')) {
                const tree = importer.getBookmarks(src);
                result.bookmarks = await windowManager.bookmarksFor(spaceId).importTree(`Imported from ${src.browser}`, tree);
                broadcast('bookmarks-changed');
            }
            if (want.includes('history')) {
                const entries = importer.getHistory(src, 10000);
                result.history = await windowManager.historyFor(spaceId).importEntries(entries, null);
            }
            if (want.includes('engines')) {
                let n = 0;
                for (const eng of importer.getEngines(src)) { try { engines.upsert(eng); n++; } catch (err) { log.debug('import-wizard', 'skip engine', err); } }
                result.engines = n;
                if (n) broadcast('engines-changed', engines.all());
            }
            return result;
        }
        catch (err) { log.warn('import-wizard', 'run', err); return { ok: false, error: 'read-failed' }; }
    });
}

module.exports = { register, open, openFirstRun, isUntouched };
