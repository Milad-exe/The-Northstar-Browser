'use strict';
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
    // saved for the next session, has to happen while the windows still exist
    require('electron').app.on('before-quit', () => hoverCard.saveThumbs(windowManager));
}

module.exports = { register };
