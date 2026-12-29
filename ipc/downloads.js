/**
 * IPC handlers — download manager panel + item actions.
 *
 * The panel (features/panel.js) hangs from the downloads button. Item updates are pushed both to the chrome renderer
 * (toolbar button state) and to the open panel (list rows).
 */
const log = require('../features/log');
const { shell, app } = require('electron');
const { definePanel } = require('../features/panel');
const downloadManager = require('../features/download-manager');
const { W_MD } = require('../features/overlay-bounds');
// Mirrors renderer/Downloads/styles.css + the shared panel anatomy: a
// --bar-h head, a --row-h foot over its divider, and rows that are two lines
// tall. The empty state needs more than one row's worth of room to read as a
// sentence rather than as a clipped label.
const HEAD_H = 48;   // --bar-h
const FOOT_H = 41;   // --row-h + its divider
const ITEM_H = 58;   // two lines at the new type scale
const EMPTY_H = 108;
const MAX_PANEL_H = 500;
const heightFor = (count) => Math.min(MAX_PANEL_H, HEAD_H + FOOT_H + (count > 0 ? count * ITEM_H + 8 : EMPTY_H));
const panel = definePanel({
    name: 'downloads',
    field: 'downloadsPanel',
    preload: 'downloads-preload.js',
    page: 'renderer/Downloads/index.html',
    width: W_MD,
    height: heightFor(0),
    onClose: (windowRecord) => windowRecord.window.webContents.send('downloads-panel-closed'),
});
// Private means silent: a window lists private downloads only if it has
// something private open (a private window, or a private tab).
const hasPrivateTabs = (windowRecord) => !!(windowRecord && windowRecord.tabs && (windowRecord.tabs.isPrivateWindow || [...windowRecord.tabs.records?.values() || []].some(r => r.private)));
const listFor = (windowRecord) => downloadManager.getAll({ includePrivate: hasPrivateTabs(windowRecord) });
function register(ipcMain, { windowManager }) {
    // Push every item change to all windows: chrome button + open panels.
    downloadManager.onChanged((record) => {
        for (const windowRecord of windowManager.getAllWindows()) {
            if (record.private && !hasPrivateTabs(windowRecord))
                continue; // a normal window never hears about a private download
            try {
                windowRecord.window.webContents.send('downloads-changed', record);
            }
            catch (e) { log.debug('downloads', 'register', e); }
            panel.send(windowRecord, 'downloads-data', listFor(windowRecord));
        }
    });
    // P1-4: the chrome asks once whether a screen reader is active, so the
    // partial panel never auto-closes under one. sendSync keeps the chrome's
    // decision synchronous at startup.
    ipcMain.on('downloads-a11y', (e) => {
        try { e.returnValue = app.isAccessibilitySupportEnabled(); }
        catch { e.returnValue = false; }
    });
    // The panel view reports its own hover; forward it to that window's chrome so
    // the auto-close countdown pauses while the pointer is over the panel.
    ipcMain.on('downloads-panel-hover-report', (e, hovered) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        try { windowRecord?.window.webContents.send('downloads-panel-hover', !!hovered); }
        catch (err) { log.debug('downloads', 'panel-hover', err); }
    });
    ipcMain.handle('downloads-get', (e) => listFor(windowManager.getWindowByWebContents(e.sender)));
    // A finished file dragged out of the panel: the OS drag carries the file
    // itself, so a folder copies it and an app opens it (Chrome's behaviour).
    ipcMain.on('downloads-drag-out', (e, id) => {
        try {
            const record = listFor(windowManager.getWindowByWebContents(e.sender)).find(r => r.id === id);
            if (!record || record.state !== 'completed' || record.dangerous || !require('fs').existsSync(record.savePath))
                return;
            const { nativeImage } = require('electron');
            const iconPath = require('path').join(__dirname, '..', process.platform === 'win32' ? 'logo-win.png' : 'logo.png');
            const icon = nativeImage.createFromPath(iconPath).resize({ width: 32, height: 32 });
            e.sender.startDrag({ file: record.savePath, icon });
        }
        catch (err) { log.warn('downloads', 'drag out', err); }
    });
    // When the last private window closes, its downloads are forgotten.
    const forgetIfNoPrivate = () => setImmediate(() => {
        try {
            if (!windowManager.getAllWindows().some(hasPrivateTabs))
                downloadManager.forgetPrivate();
        }
        catch (e) { log.debug('downloads', 'forget private', e); }
    });
    app.on('browser-window-created', (_e, win) => win.once('closed', forgetIfNoPrivate));
    ipcMain.handle('downloads-action', (_e, action, id, confirmed) => {
        switch (action) {
            case 'cancel':
                downloadManager.cancel(id);
                break;
            case 'pause':
                downloadManager.pause(id);
                break;
            case 'resume':
                downloadManager.resume(id);
                break;
            case 'open-file':
                // confirmed (P1-5): the panel sends true only on a dangerous
                // file's deliberate second click.
                downloadManager.openFile(id, confirmed === true);
                break;
            case 'show-in-folder':
                downloadManager.showInFolder(id);
                break;
            case 'remove':
                downloadManager.remove(id);
                break;
            case 'clear-finished':
                downloadManager.clearFinished();
                break;
            case 'show-all':
                // No downloads library page exists — reveal the folder instead.
                try { shell.openPath(app.getPath('downloads')); }
                catch (e) { log.debug('downloads', 'downloads-action', e); }
                break;
        }
        return true;
    });
    // Toggle the panel under the toolbar button. Returns the new open state.
    // `auto`: a download started and opened it, so it leaves the keyboard where
    // you are typing. `stay`: open it, or keep it open (Ctrl+J).
    ipcMain.handle('downloads-panel-toggle', (_e, anchor, { auto = false, stay = false } = {}) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        const items = listFor(windowRecord);
        return (stay ? panel.open : panel.toggle)(windowRecord, {
            anchor, height: heightFor(items.length), keys: !auto,
            show: (wc) => wc.send('downloads-data', items),
        });
    });
    // Called from the chrome renderer OR from inside the panel itself.
    ipcMain.handle('downloads-panel-close', (_e) => panel.close(windowManager.getWindowByWebContents(_e.sender)));
}

module.exports = { register };