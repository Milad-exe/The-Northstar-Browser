'use strict';
/**
 * Sender → window lookup for IPC handlers.
 *
 * Almost every tab handler starts by asking which window the calling
 * webContents (the chrome, a tab, an overlay) belongs to. These two helpers
 * say that once:
 *
 *   const { windowOf, forWindow } = senderLookup(windowManager);
 *   ipcMain.handle('x', (e, a) => windowOf(e)?.tabs?.doX(a));
 *   ipcMain.handle('y', forWindow((windowRecord, a) => { windowRecord.tabs.doY(a); }));
 *
 * `forWindow(fn)` wraps a handler that does nothing when the sender has no
 * window: it resolves the window and calls fn(windowRecord, ...args) without the event,
 * or returns undefined when there is none. Use `windowOf` when the handler
 * needs the event itself or answers something other than undefined.
 *
 * Not an ipc module: it exports no `register`, so ipc/index.js skips it.
 */
function senderLookup(windowManager) {
    const windowOf = (e) => windowManager.getWindowByWebContents(e.sender);
    const forWindow = (fn) => (e, ...args) => {
        const windowRecord = windowOf(e);
        return windowRecord ? fn(windowRecord, ...args) : undefined;
    };
    return { windowOf, forWindow };
}

module.exports = { senderLookup };
