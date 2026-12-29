const log = require('../features/log');
const { app, BrowserWindow } = require('electron');
const { cardRect, W_MD } = require('../features/overlay-bounds');
const { definePanel } = require('../features/panel');
const folderDropdown = require('./folder-dropdown');
const popupDismiss = require('../features/popup-dismiss');

const panel = definePanel({
    name: 'menu',
    field: 'menu',
    fresh: true,
    preload: 'menu-preload.js',
    page: 'renderer/Menu/index.html',
    // at W_SM "New private window" and its shortcut got cut off
    width: W_MD,
    // a first guess, the page measures itself (menu-report-height)
    height: 520,
    onClose: (windowRecord) => windowRecord.window.webContents.send('menu-capture', false),
});

// Windows handles clicks on the resize borders itself, so nothing here sees them and the menu stays open
// what we do get is the size/move loop it starts on that click, even w/o any movement
const WM_NCLBUTTONDOWN = 0x00A1;
const WM_NCRBUTTONDOWN = 0x00A4;
const WM_ENTERSIZEMOVE = 0x0231;
// native menus close on all of these too
const DISMISS_EVENTS = ['will-move', 'will-resize', 'maximize', 'unmaximize', 'minimize', 'enter-full-screen', 'leave-full-screen'];

function dismissMenus(windowRecord) {
    if (!windowRecord)
        return;
    panel.close(windowRecord);
    folderDropdown.close(windowRecord);
}

function watchWindow(win, windowManager) {
    if (!win || win.isDestroyed() || win.__northstarMenuWatch)
        return;
    win.__northstarMenuWatch = true;
    const dismiss = () => {
        try {
            if (win.isDestroyed())
                return;
            popupDismiss.dismissAll(windowManager.getWindowByWebContents(win.webContents));
        }
        catch (e) { log.debug('menu', 'window dismiss', e); }
    };
    for (const ev of DISMISS_EVENTS)
        win.on(ev, dismiss);
    if (process.platform === 'win32') {
        // the hook runs inside the window procedure, so wait a tick
        const dismissSoon = () => setImmediate(dismiss);
        try {
            win.hookWindowMessage(WM_NCLBUTTONDOWN, dismissSoon);
            win.hookWindowMessage(WM_NCRBUTTONDOWN, dismissSoon);
            win.hookWindowMessage(WM_ENTERSIZEMOVE, dismissSoon);
        }
        catch (e) { log.debug('menu', 'hookWindowMessage', e); }
    }
}

function register(ipcMain, { windowManager }) {
    // devtools windows etc. have no record and are skipped
    for (const w of BrowserWindow.getAllWindows())
        watchWindow(w, windowManager);
    app.on('browser-window-created', (_e, w) => watchWindow(w, windowManager));
    ipcMain.handle('open', async (_e, anchor) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        const opening = panel.toggle(windowRecord, {
            // a page that was just created would still have the default theme
            anchor, show: (wc) => wc.send('theme-changed', require('../features/theme-runtime').themeFor(wc)),
        });
        // a click on a drag region never reaches the chrome, so turn those off while the menu is open
        if (panel.isOpen(windowRecord))
            windowRecord.window.webContents.send('menu-capture', true);
        return opening;
    });
    // a short window falls back to scrolling
    ipcMain.on('menu-report-height', (_e, h) => {
        const height = Math.max(0, Math.ceil(h || 0)); // round up, losing a pixel clips the last row
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (height && windowRecord?.menu?.webContents === _e.sender)
            panel.resize(windowRecord, { height });
    });
    ipcMain.handle('recently-closed-menu', (_e, row) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        // to the right of the app menu, level with the row. the overlay clamps it if there's no room
        let x = 0, y = 0;
        try {
            const b = windowRecord.menu.getBounds();
            x = cardRect(b).x + cardRect(b).width;
            const top = Number(row && row.top);
            y = b.y + (Number.isFinite(top) ? Math.max(0, Math.round(top)) : 0);
        }
        catch (e) { log.debug('menu', 'recently-closed anchor', e); }
        panel.close(windowRecord);
        const tpl = require('../features/recently-closed').template(windowRecord, windowManager);
        return require('../features/overlay-menu').popup(windowRecord, tpl, x, y);
    });
    ipcMain.handle('close-menu', (_e) => panel.close(windowManager.getWindowByWebContents(_e.sender)));
    ipcMain.on('content-view-click', (_e, x, y) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return;
        // the page was clicked so give it the focus, otherwise the next key press goes to the chrome
        try {
            if (!_e.sender.isDestroyed())
                _e.sender.focus();
        }
        catch (e) { log.debug('menu', 'content-view-click focus', e); }
        popupDismiss.pressed(windowRecord, _e.sender, { x, y });
        // the chrome already handles its own clicks
        if (_e.sender !== windowRecord.window.webContents) {
            windowRecord.window.webContents.send('content-clicked');
        }
    });
    ipcMain.handle('menubar:labels', (_e) => {
        try { return require('../features/menu-bar').items(); }
        catch { return []; }
    });
    ipcMain.handle('menubar:open', (_e, index, anchor) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        try { return require('../features/menu-bar').openDropdown(windowRecord, Number(index) || 0, anchor); }
        catch { return false; }
    });
    // Shortcuts sees every key press, so it can drive the menu bar even while a page has focus
    ipcMain.on('menubar:state', (_e, open) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord) windowRecord.menuBarOpen = !!open;
    });
}

module.exports = { register, dismissMenus };