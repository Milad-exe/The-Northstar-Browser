/**
 * IPC handlers — the page-actions panel.
 *
 * The utility bar used to carry eight trailing icons, several of them hidden
 * until they applied, so the row changed width as you browsed. They collapse
 * into one button now; this module owns the panel behind it.
 *
 * It deliberately holds NO state. The chrome renderer already tracks which
 * actions apply to the active tab — it is what used to show and hide those
 * icons — so it sends that down on open, and an action press is routed straight
 * back to the chrome, which already has the handler for it. Anything else would
 * be a second copy of "is this page bookmarked?" waiting to disagree with the
 * first.
 */
const log = require('../features/log');
const { clipboard } = require('electron');
const { definePanel } = require('../features/panel');
const { W_SM } = require('../features/overlay-bounds');

const panel = definePanel({
    name: 'page-actions',
    field: 'pageActions',
    preload: 'page-actions-preload.js',
    page: 'renderer/PageActions/index.html',
    webPreferences: { transparent: true },
    width: W_SM,
    // Its content: one action row, three rows, a separator pair, the security line.
    height: 236,
    aboutPage: true,
});

function register(ipcMain, { windowManager }) {
    ipcMain.handle('page-actions-toggle', (_e, anchor, state) => panel.toggle(windowManager.getWindowByWebContents(_e.sender), {
        anchor, show: (wc) => wc.send('page-actions-state', state || {}),
    }));

    /* An action press goes back to the CHROME, which already owns every one of
       these behaviours — the panel only says which was pressed.

       `copy-link` is the exception and is done HERE. navigator.clipboard in a
       renderer needs that renderer to be focused, and the panel has just taken
       focus to be clicked at all — so the copy either threw or hung waiting on
       a permission prompt that never came. Electron's clipboard has no such
       requirement. */
    ipcMain.handle('page-actions-run', (_e, action) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        const name = String(action || '');
        try {
            if (name === 'copy-link') {
                const url = windowRecord.tabs?.tab(windowRecord.tabs.activeTabIndex)?.url;
                if (/^https?:/i.test(url || ''))
                    clipboard.writeText(url);
            }
            else
                windowRecord.window.webContents.send('page-action', name);
        }
        catch (e) { log.debug('page-actions', 'run', e); }
        return true;
    });

    ipcMain.handle('page-actions-close', (_e) => panel.close(windowManager.getWindowByWebContents(_e.sender)));
}

module.exports = { register };
