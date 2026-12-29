/**
 * Shared helpers used across multiple IPC modules.
 * Import only what you need — keep deps lightweight.
 */
const log = require('../features/log');
/** Send 'bookmarks-changed' to every open WebContents. */
function broadcastBookmarksChanged(webContents) {
    webContents.getAllWebContents().forEach(wc => { try {
        wc.send('bookmarks-changed');
    }
    catch (e) { log.debug('utils', 'broadcastBookmarksChanged', e); } });
    // Extensions get the precise chrome.bookmarks events, worked out by diffing
    // against the previous tree — this is the one place every mutation in the
    // app passes through, whoever made it.
    try { require('../features/ext-events').bookmarksChanged(); }
    catch (e) { log.debug('utils', 'broadcastBookmarksChanged', e); }
}

module.exports = { broadcastBookmarksChanged };