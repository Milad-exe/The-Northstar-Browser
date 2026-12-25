/**
 * IPC handlers — Tidy (features/tabs/tidy.js): what could be cleared up in the
 * window's tabs, doing one part of it, and undoing that.
 */
const { senderLookup } = require('./sender');
function register(ipcMain, { wm }) {
    const { forWindow } = senderLookup(wm);
    ipcMain.handle('tidy:summary', forWindow((wd) => wd.tabs?.tidier.summary() ?? null));
    ipcMain.handle('tidy:run', forWindow((wd, kind) => wd.tabs?.tidier.run(String(kind)) ?? 0));
    ipcMain.handle('tidy:undo', forWindow((wd) => wd.tabs?.tidier.undo() ?? null));
}

module.exports = { register };
