'use strict';
/**
 * Import from another browser — the IPC behind Settings > Import & export.
 *
 * It used to be a frameless popup window over the browser; it is a Settings
 * page now (renderer/Settings: the browsers found on this computer, what to
 * bring over, and the result, inline). This file is the glue: list the
 * detected browsers and run an import into the sender's profile. Detection and
 * reading live in features/import.js.
 *
 * On first launch the page is opened once in a tab (main.js), the way other
 * browsers offer it — but only if there is another browser to import from.
 */
const log = require('../features/log');
const importer = require('../features/import');
const engines = require('../features/search-engines');

let windowManager = null;
let _webContents = null;

// The profile the sender's window is in (Settings is a tab in a window).
function spaceIdOf(e) {
    try { return windowManager.spaceIdOf(e.sender); } catch (err) { return '1'; }
}
function broadcast(channel, ...args) {
    try {
        for (const wc of _webContents.getAllWebContents()) { try { wc.send(channel, ...args); } catch (e) { /* window gone */ } }
    }
    catch (e) { log.debug('import-wizard', 'broadcast', e); }
}

/** Open Settings > Import & export in `windowRecord` (first run, or a menu entry). */
function open(windowRecord, { background = false } = {}) {
    try { windowRecord?.tabs?.openInternalPage('settings', 'import', false, { background }); }
    catch (e) { log.warn('import-wizard', 'could not open the import page', e); }
}

/** Is the window as it opened — its one tab blank or the new-tab page? */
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

/** First run: the Import page in front only while the window is as it opened
 *  (one blank tab) — the detection takes a moment, and a tab jumping in front
 *  took the keyboard from someone already typing an address (the native
 *  build's looks.rs import_prompt). Otherwise it waits behind. */
function openFirstRun(windowRecord) {
    open(windowRecord, { background: !isUntouched(windowRecord) });
}

function register(ipcMain, deps) {
    windowManager = deps.windowManager;
    _webContents = deps.webContents;

    // The detected browsers, without any on-disk paths.
    ipcMain.handle('import-wizard:sources', () => {
        try { return importer.listSources(); }
        catch (e) { log.debug('import-wizard', 'sources', e); return []; }
    });

    // Import the chosen data types from one source into the sender's profile.
    // `types` ⊆ ['bookmarks','history','engines'].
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
