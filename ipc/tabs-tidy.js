const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager }) {
    const { forWindow } = senderLookup(windowManager);
    ipcMain.handle('tidy:summary', forWindow((windowRecord) => windowRecord.tabs?.tidier.summary() ?? null));
    ipcMain.handle('tidy:run', forWindow((windowRecord, kind) => windowRecord.tabs?.tidier.run(String(kind)) ?? 0));
    ipcMain.handle('tidy:undo', forWindow((windowRecord) => windowRecord.tabs?.tidier.undo() ?? null));
}

module.exports = { register };
