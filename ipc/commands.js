'use strict';
// for menus drawn outside the main process, they only know command names and
// features/commands.js has the rest
const commands = require('../features/commands');

function register(ipcMain, { windowManager }) {
    // null unless it's the window's own chrome or its main menu asking
    const windowOf = (e) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        return windowRecord && (e.sender === windowRecord.window.webContents || e.sender === windowRecord.menu?.webContents) ? windowRecord : null;
    };
    const tabOf = (tab) => (Number.isInteger(tab) ? tab : null);
    const rows = (e, ids, tab, surface) => {
        const windowRecord = windowOf(e);
        if (!windowRecord?.tabs || !Array.isArray(ids))
            return {};
        return Object.fromEntries(ids.map((id) => [id, commands.describe(String(id), { tabs: windowRecord.tabs, tab: tabOf(tab), surface })]));
    };
    // `tab` defaults to the active one
    ipcMain.handle('commands:describe', rows);
    // sync, the main menu needs its rows before it first shows
    ipcMain.on('commands:describe-sync', (e, ids) => { e.returnValue = rows(e, ids); });
    ipcMain.handle('commands:run', (e, id, tab) =>
        commands.run(String(id), { tabs: windowOf(e)?.tabs, tab: tabOf(tab) }));
}

module.exports = { register };
