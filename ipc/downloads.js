/**
 * IPC handlers — download manager panel + item actions.
 *
 * The panel is a WebContentsView overlay anchored under the downloads toolbar
 * button (same pattern as the suggestions overlay: created once per window,
 * then shown/hidden). Item updates are pushed both to the chrome renderer
 * (toolbar button state) and to the open panel (list rows).
 */
const log = require('../features/log');
const { shell, app } = require('electron');
const { createOverlayView } = require('../features/overlay-view');
const popupDismiss = require('../features/popup-dismiss');
const downloadManager = require('../features/download-manager');
const { signalEnter, playOutThenHide } = require('../features/overlay-anim');
const { panelBounds, withShadow, W_MD } = require('../features/overlay-bounds');
const PANEL_WIDTH = W_MD;
// Mirrors renderer/Downloads/styles.css + the shared panel anatomy: a
// --bar-h head, a --row-h foot over its divider, and rows that are two lines
// tall. The empty state needs more than one row's worth of room to read as a
// sentence rather than as a clipped label.
const HEAD_H = 48;   // --bar-h
const FOOT_H = 41;   // --row-h + its divider
const ITEM_H = 58;   // two lines at the new type scale
const EMPTY_H = 108;
const MAX_PANEL_H = 500;
function boundsFor(win, anchor, count) {
    const body = count > 0 ? count * ITEM_H + 8 : EMPTY_H;
    return withShadow(panelBounds(win, {
        anchor,
        width: PANEL_WIDTH,
        height: Math.min(MAX_PANEL_H, HEAD_H + FOOT_H + body),
    }));
}
async function ensurePanel(wd) {
    if (wd.downloadsPanel) {
        if (wd.downloadsPanelReady)
            await wd.downloadsPanelReady;
        return wd.downloadsPanel;
    }
    const view = createOverlayView(wd.window, {
        preload: 'downloads-preload.js',
        page: 'renderer/Downloads/index.html',
        shadow: true,
        hidden: true,
        logTag: 'downloads',
    });
    wd.downloadsPanel = view;
    wd.downloadsPanelReady = new Promise(res => view.webContents.once('did-finish-load', () => res()));
    await wd.downloadsPanelReady;
    return view;
}
function hidePanel(wd) {
    if (!wd?.downloadsPanel)
        return false;
    // Play the close fade inside the page, then hide the view (P1-6). The flag
    // flips now so a re-click reopens cleanly; the chrome is told once hidden.
    wd.downloadsPanelOpen = false;
    const view = wd.downloadsPanel;
    playOutThenHide(view, () => {
        try { wd.window.webContents.send('downloads-panel-closed'); }
        catch (e) { log.debug('downloads', 'hidePanel', e); }
        // A hidden view keeps the keyboard (Esc closed it, and every key
        // after went nowhere): hand it back, as the native build does.
        require('../features/focus-return').handBack(wd, view);
    });
    return true;
}
// Private means silent: a window lists private downloads only if it has
// something private open (a private window, or a private tab).
const seesPrivate = (wd) => !!(wd && wd.tabs && (wd.tabs.isPrivateWindow || wd.tabs.privateTabs?.size > 0));
const listFor = (wd) => downloadManager.getAll({ includePrivate: seesPrivate(wd) });
function register(ipcMain, { wm }) {
    // Push every item change to all windows: chrome button + open panels.
    downloadManager.onChanged((record) => {
        for (const wd of wm.getAllWindows()) {
            if (record.private && !seesPrivate(wd))
                continue; // a normal window never hears about a private download
            try {
                wd.window.webContents.send('downloads-changed', record);
            }
            catch (e) { log.debug('downloads', 'register', e); }
            if (wd.downloadsPanel) {
                try {
                    wd.downloadsPanel.webContents.send('downloads-data', listFor(wd));
                }
                catch (e) { log.debug('downloads', 'register', e); }
            }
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
        for (const wd of wm.getAllWindows()) {
            if (wd.downloadsPanel?.webContents === e.sender) {
                try { wd.window.webContents.send('downloads-panel-hover', !!hovered); }
                catch (err) { log.debug('downloads', 'panel-hover', err); }
                break;
            }
        }
    });
    ipcMain.handle('downloads-get', (e) => listFor(wm.getWindowByWebContents(e.sender)));
    // A finished file dragged out of the panel: the OS drag carries the file
    // itself, so a folder copies it and an app opens it (Chrome's behaviour).
    ipcMain.on('downloads-drag-out', (e, id) => {
        try {
            const rec = listFor(wm.getWindowByWebContents(e.sender)).find(r => r.id === id);
            if (!rec || rec.state !== 'completed' || rec.dangerous || !require('fs').existsSync(rec.savePath))
                return;
            const { nativeImage } = require('electron');
            const iconPath = require('path').join(__dirname, '..', process.platform === 'win32' ? 'logo-win.png' : 'logo.png');
            const icon = nativeImage.createFromPath(iconPath).resize({ width: 32, height: 32 });
            e.sender.startDrag({ file: rec.savePath, icon });
        }
        catch (err) { log.warn('downloads', 'drag out', err); }
    });
    // When the last private window closes, its downloads are forgotten.
    const forgetIfNoPrivate = () => setImmediate(() => {
        try {
            if (!wm.getAllWindows().some(seesPrivate))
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
    ipcMain.handle('downloads-panel-toggle', async (_e, anchor) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return false;
        if (wd.downloadsPanelOpen) {
            hidePanel(wd);
            return false;
        }
        try {
            const view = await ensurePanel(wd);
            const items = listFor(wd);
            view.setBounds(boundsFor(wd.window, anchor, items.length));
            wd.downloadsPanelAnchor = anchor || null; // its toggle button (features/popup-dismiss.js)
            view.webContents.send('downloads-data', items);
            view.setVisible(true);
            wd.downloadsPanelOpen = true;
            popupDismiss.arm(wd); // watch for a press outside it
            signalEnter(view); // P1-6 fade-in
            return true;
        }
        catch (err) {
            console.error('downloads-panel-toggle:', err);
            return false;
        }
    });
    ipcMain.handle('downloads-panel-close', (_e) => {
        // Called from the chrome renderer OR from inside the panel itself.
        let wd = wm.getWindowByWebContents(_e.sender);
        if (!wd) {
            for (const w of wm.getAllWindows()) {
                if (w.downloadsPanel?.webContents === _e.sender) {
                    wd = w;
                    break;
                }
            }
        }
        return hidePanel(wd);
    });
}

module.exports = { register, hidePanel };