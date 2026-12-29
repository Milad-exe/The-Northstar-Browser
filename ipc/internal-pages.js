'use strict';
// preload.js asks this before it exposes the internal bridges, file:// alone isn't enough since
// any local html file has it
const { isTrustedInternalUrl } = require('../features/ipc-guard');

function register(ipcMain) {
    ipcMain.on('ipc-guard:is-internal', (e) => {
        let url = '';
        try { url = e.senderFrame?.url || e.sender.getURL(); }
        catch { url = ''; }
        e.returnValue = isTrustedInternalUrl(url);
    });
}

module.exports = { register };
