'use strict';
/**
 * Commands for the menus drawn outside the main process: the chrome's own
 * (tabs, the tab list) and the main menu panel. They name commands and draw
 * what features/commands.js says each one is; picking a row runs it here.
 */
const commands = require('../features/commands');

function register(ipcMain, { wm }) {
    /** The window whose chrome or main menu is asking; null for anything else. */
    const windowOf = (e) => {
        const wd = wm.getWindowByWebContents(e.sender);
        return wd && (e.sender === wd.window.webContents || e.sender === wd.menu?.webContents) ? wd : null;
    };
    const tabOf = (tab) => (Number.isInteger(tab) ? tab : null);
    const rows = (e, ids, tab, surface) => {
        const wd = windowOf(e);
        if (!wd?.tabs || !Array.isArray(ids))
            return {};
        return Object.fromEntries(ids.map((id) => [id, commands.describe(String(id), { tabs: wd.tabs, tab: tabOf(tab), surface })]));
    };
    // { id: { label, accelerator, enabled, checked, glyph } }, for tab `tab` or the active one.
    ipcMain.handle('commands:describe', rows);
    // The main menu draws its rows before it is first shown.
    ipcMain.on('commands:describe-sync', (e, ids) => { e.returnValue = rows(e, ids); });
    ipcMain.handle('commands:run', (e, id, tab) =>
        commands.run(String(id), { tabs: windowOf(e)?.tabs, tab: tabOf(tab) }));
}

module.exports = { register };
