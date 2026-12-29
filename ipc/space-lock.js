'use strict';
// chrome only, web pages can't reach this
const log = require('../features/log');
const spaceLock = require('../features/space-lock');
const { isTrustedInternalSender } = require('../features/ipc-guard');

function register(ipcMain, { windowManager }) {
    spaceLock.bind(windowManager);
    ipcMain.handle('space-lock:available', (e) => {
        if (!isTrustedInternalSender(e.sender))
            return false;
        return spaceLock.isAvailable();
    });
    ipcMain.handle('space-lock:set', async (e, id, on) => {
        if (!isTrustedInternalSender(e.sender)) {
            log.warn('space-lock', 'blocked space-lock:set from untrusted sender');
            return false;
        }
        const ok = await spaceLock.setLocked(String(id), !!on);
        if (ok) {
            for (const w of windowManager.windows.values()) {
                try { w.window?.webContents?.send('profiles:changed'); }
                catch (err) { log.debug('space-lock', 'broadcast', err); }
            }
        }
        return ok;
    });
}

module.exports = { register };
