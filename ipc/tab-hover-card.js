'use strict';
/**
 * Tab hover card IPC: the chrome asks for the card over a tab, or for it to
 * go. The card itself lives in features/tab-hover-card.js.
 */
const hoverCard = require('../features/tab-hover-card');

function register(ipcMain, { windowManager }) {
    ipcMain.on('hovercard:show', (e, data) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        if (windowRecord)
            hoverCard.show(windowRecord, data);
    });
    ipcMain.on('hovercard:hide', (e) => {
        hoverCard.hide(windowManager.getWindowByWebContents(e.sender));
    });
    // Keep the tab pictures a restored session will show (while windows exist).
    require('electron').app.on('before-quit', () => hoverCard.saveThumbs(windowManager));
}

module.exports = { register };
