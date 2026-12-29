/**
 * IPC handlers — the look's channels and the look popup.
 *
 * - appearance-get / appearance-accent: Halo's options for Settings and the
 *   popup (features/theme-runtime.js); appearance-changed is their broadcast.
 * - theme-panel-*: a space's look, opened from its menu (renderer/ThemePanel,
 *   built on renderer/lib/look-picker.js). The panel itself is
 *   features/panel.js.
 *
 * Mirrors the Rust build's features/looks/editor.rs.
 */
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
    /* The accent row and a note; the page asks for more when its wheel opens or
       its footer shows (theme-panel-resize). */
    height: 330,
    align: 'left',
});

function register(ipcMain, { windowManager }) {
    /* `scope` is which theme the panel edits: a space id, or null for the
       global setting. It is handed to the page rather than inferred there —
       the panel has no idea which space you right-clicked. */
    ipcMain.handle('theme-panel-toggle', (_e, anchor, scope = null) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        // A space id (the chrome may send it as a number), or null.
        windowRecord.themePanelScope = scope ? String(scope) : null;
        return panel.toggle(windowRecord, { anchor, show: (wc) => wc.send('theme-panel-scope', windowRecord.themePanelScope) });
    });

    /* The panel asks what it is editing on load — the scope message is sent when
       the panel opens, and a panel reused from a previous open may already be
       past that point. */
    ipcMain.handle('theme-panel-context', (_e) => ({ scope: windowManager.getWindowByWebContents(_e.sender)?.themePanelScope || null }));

    // The wheel or the footer came or went: fit the card (CSS px) in place.
    ipcMain.handle('theme-panel-resize', (_e, h) => {
        panel.resize(windowManager.getWindowByWebContents(_e.sender), {
            height: Math.min(720, Math.max(120, Math.round(Number(h) || 330))), stay: true,
        });
    });

    // Halo's options, what is chosen, and the mode shown.
    ipcMain.handle('appearance-get', () => themeRuntime.options());
    // A wheel colour (#rrggbb) or curated id as the two modes would wear it.
    ipcMain.handle('appearance-accent', (_e, v) => themeRuntime.accentTones(v));

    ipcMain.handle('theme-panel-close', (_e) => panel.close(windowManager.getWindowByWebContents(_e.sender)));
}

module.exports = { register };
