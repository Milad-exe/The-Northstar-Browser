// updates go to the chrome (toolbar button) and to the open panel (list rows)
const log = require('../features/log');
const { shell, app } = require('electron');
const { definePanel } = require('../features/panel');
const downloadManager = require('../features/download-manager');
const { W_MD } = require('../features/overlay-bounds');
// keep in sync with renderer/Downloads/styles.css
const HEAD_H = 48;
const FOOT_H = 41;
const ITEM_H = 58;   // two lines of text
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
// only list private downloads if this window has something private open
const hasPrivateTabs = (windowRecord) => !!(windowRecord && windowRecord.tabs && (windowRecord.tabs.isPrivateWindow || [...windowRecord.tabs.records?.values() || []].some(r => r.private)));
const listFor = (windowRecord) => downloadManager.getAll({ includePrivate: hasPrivateTabs(windowRecord) });
function register(ipcMain, { windowManager }) {
    downloadManager.onChanged((record) => {
        for (const windowRecord of windowManager.getAllWindows()) {
            if (record.private && !hasPrivateTabs(windowRecord))
                continue; // normal windows shouldn't hear about private downloads
            try {
                windowRecord.window.webContents.send('downloads-changed', record);
            }
            catch (e) { log.debug('downloads', 'register', e); }
            panel.send(windowRecord, 'downloads-data', listFor(windowRecord));
        }
    });
    // sync, the chrome needs it at startup. the panel never auto-closes with a screen reader on
    ipcMain.on('downloads-a11y', (e) => {
        try { e.returnValue = app.isAccessibilitySupportEnabled(); }
        catch { e.returnValue = false; }
    });
    // pauses the auto-close timer while the pointer is over the panel
    ipcMain.on('downloads-panel-hover-report', (e, hovered) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        try { windowRecord?.window.webContents.send('downloads-panel-hover', !!hovered); }
        catch (err) { log.debug('downloads', 'panel-hover', err); }
    });
    ipcMain.handle('downloads-get', (e) => listFor(windowManager.getWindowByWebContents(e.sender)));
    // drags the actual file, so dropping it on a folder copies it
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
    // forget private downloads once the last private window closes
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
                // only true after a second click on a dangerous file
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
                // there's no downloads page, so open the folder
                try { shell.openPath(app.getPath('downloads')); }
                catch (e) { log.debug('downloads', 'downloads-action', e); }
                break;
        }
        return true;
    });
    // auto: opened by a download starting, so don't take the focus
    // stay: open it or leave it open (Ctrl+J)
    ipcMain.handle('downloads-panel-toggle', (_e, anchor, { auto = false, stay = false } = {}) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        const items = listFor(windowRecord);
        return (stay ? panel.open : panel.toggle)(windowRecord, {
            anchor, height: heightFor(items.length), keys: !auto,
            show: (wc) => wc.send('downloads-data', items),
        });
    });
    ipcMain.handle('downloads-panel-close', (_e) => panel.close(windowManager.getWindowByWebContents(_e.sender)));
}

module.exports = { register };