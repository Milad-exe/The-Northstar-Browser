// keeps no state of its own, the chrome sends it on open and handles the action when one is picked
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
    height: 236,
    aboutPage: true,
});

function register(ipcMain, { windowManager }) {
    ipcMain.handle('page-actions-toggle', (_e, anchor, state) => panel.toggle(windowManager.getWindowByWebContents(_e.sender), {
        anchor, show: (wc) => wc.send('page-actions-state', state || {}),
    }));

    // everything goes back to the chrome except copy-link, navigator.clipboard needs a focused page
    // and the panel just took the focus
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
