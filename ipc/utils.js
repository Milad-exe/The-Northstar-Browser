const log = require('../features/log');
function broadcastBookmarksChanged(webContents) {
    webContents.getAllWebContents().forEach(wc => { try {
        wc.send('bookmarks-changed');
    }
    catch (e) { log.debug('utils', 'broadcastBookmarksChanged', e); } });
    // every bookmark change goes through here, so extensions get their events from here too
    try { require('../features/ext-events').bookmarksChanged(); }
    catch (e) { log.debug('utils', 'broadcastBookmarksChanged', e); }
}

module.exports = { broadcastBookmarksChanged };