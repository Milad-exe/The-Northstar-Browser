'use strict';
/**
 * Commands for the menus drawn outside the main process: the chrome's own
 * (tabs, the tab list) and the main menu panel. They name commands and draw
 * what features/commands.js says each one is; picking a row runs it here.
 */
const commands = require('../features/commands');

function register(ipcMain, { windowManager }) {
    /** The window whose chrome or main menu is asking; null for anything else. */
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
    // { id: { label, accelerator, enabled, checked, glyph } }, for tab `tab` or the active one.
    ipcMain.handle('commands:describe', rows);
    // The main menu draws its rows before it is first shown.
    ipcMain.on('commands:describe-sync', (e, ids) => { e.returnValue = rows(e, ids); });
    ipcMain.handle('commands:run', (e, id, tab) =>
        commands.run(String(id), { tabs: windowOf(e)?.tabs, tab: tabOf(tab) }));
}

module.exports = { register };
