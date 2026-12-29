const { W_MD } = require('../features/overlay-bounds');
const { definePanel } = require('../features/panel');
const themeRuntime = require('../features/theme-runtime');

const panel = definePanel({
    name: 'theme-panel',
    field: 'themePanel',
    preload: 'theme-panel-preload.js',
    page: 'renderer/ThemePanel/index.html',
    webPreferences: { transparent: true },
    width: W_MD,
    // the page asks for more when the color wheel opens (theme-panel-resize)
    height: 330,
    align: 'left',
});

function register(ipcMain, { windowManager }) {
    // scope: space id, or null for the global theme
    ipcMain.handle('theme-panel-toggle', (_e, anchor, scope = null) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        // the chrome may send it as a number
        windowRecord.themePanelScope = scope ? String(scope) : null;
        return panel.toggle(windowRecord, { anchor, show: (wc) => wc.send('theme-panel-scope', windowRecord.themePanelScope) });
    });

    // a reused panel can miss the message sent on open, so it asks on load as well
    ipcMain.handle('theme-panel-context', (_e) => ({ scope: windowManager.getWindowByWebContents(_e.sender)?.themePanelScope || null }));

    ipcMain.handle('theme-panel-resize', (_e, h) => {
        panel.resize(windowManager.getWindowByWebContents(_e.sender), {
            height: Math.min(720, Math.max(120, Math.round(Number(h) || 330))), stay: true,
        });
    });

    ipcMain.handle('appearance-get', () => themeRuntime.options());
    // v: hex color or a preset id
    ipcMain.handle('appearance-accent', (_e, v) => themeRuntime.accentTones(v));

    ipcMain.handle('theme-panel-close', (_e) => panel.close(windowManager.getWindowByWebContents(_e.sender)));
}

module.exports = { register };
