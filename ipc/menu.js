/**
 * IPC handlers — hamburger menu overlay and click-outside dismissal.
 *
 * The menu is a panel (features/panel.js) under the hamburger button.
 */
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
    // W_MD (340): at W_SM "New private window" + its Ctrl+Shift+N hint
    // truncated, and a menu label never truncates (U1-3).
    width: W_MD,
    // A first guess: 12 rows + the zoom row + separators, at --row-h. The page
    // measures its card and calls back (menu-report-height).
    height: 520,
    onClose: (windowRecord) => windowRecord.window.webContents.send('menu-capture', false),
});

// Win32: the frameless window's resize borders are hit-tested by Windows. A
// press there reaches no page and moves no focus, so neither the click-outside
// path nor the menu's blur sees it — the menu just stayed open. The press lands
// on Chromium's child HWND, not this window, so its WM_NC*BUTTONDOWN never
// reaches a hook here; what does is the size/move loop Windows enters on that
// press (even with no movement after it). The NC button messages still cover
// a caption press that does land on the top-level window.
const WM_NCLBUTTONDOWN = 0x00A1;
const WM_NCRBUTTONDOWN = 0x00A4;
const WM_ENTERSIZEMOVE = 0x0231;
// Window changes that leave a popup menu stranded (Win+Up, Aero Snap, a drag
// on the border): a native menu closes on all of them.
const DISMISS_EVENTS = ['will-move', 'will-resize', 'maximize', 'unmaximize', 'minimize', 'enter-full-screen', 'leave-full-screen'];

/** Close the window's drop-down menus (app menu, bookmark folder). */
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
            // Every popup, not just the menus (features/popup-dismiss.js).
            popupDismiss.dismissAll(windowManager.getWindowByWebContents(win.webContents));
        }
        catch (e) { log.debug('menu', 'window dismiss', e); }
    };
    for (const ev of DISMISS_EVENTS)
        win.on(ev, dismiss);
    if (process.platform === 'win32') {
        // Deferred: the hook runs inside the window procedure.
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
    // Every window, present and future (devtools and other non-browser windows
    // resolve to no window data and are left alone).
    for (const w of BrowserWindow.getAllWindows())
        watchWindow(w, windowManager);
    app.on('browser-window-created', (_e, w) => watchWindow(w, windowManager));
    // ── Open ─────────────────────────────────────────────────────────────────
    ipcMain.handle('open', async (_e, anchor) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        const opening = panel.toggle(windowRecord, {
            // Its space's theme directly (the same id the runtime injects the
            // sheet for): a page made just now would wear the default palette.
            anchor, show: (wc) => wc.send('theme-changed', require('../features/theme-runtime').themeFor(wc)),
        });
        // While it is open, the strip's drag regions stand down (as for the
        // right-click menus, ctxmenu.js): a click there is then a click the
        // chrome sees, and closes the menu.
        if (panel.isOpen(windowRecord))
            windowRecord.window.webContents.send('menu-capture', true);
        return opening;
    });
    // Size the overlay to the menu card's real height so nothing is clipped into
    // a scroll. panelBounds still trims it to the window, so a short window falls
    // back to scrolling — but a normal one shows every row.
    ipcMain.on('menu-report-height', (_e, h) => {
        const height = Math.max(0, Math.ceil(h || 0)); // up, never down: a lost pixel clips the last row
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (height && windowRecord?.menu?.webContents === _e.sender)
            panel.resize(windowRecord, { height });
    });
    // ── Recently closed ───────────────────────────────────────────────────────
    // The app menu's "Recently closed" row: close the app menu and open the
    // list (features/recently-closed.js) as a menu at that row.
    ipcMain.handle('recently-closed-menu', (_e, row) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        // Beside the row, as a submenu sits: level with it, against the app
        // menu's right edge (the overlay clamps the list into the window, so
        // near the right edge it lines up under the menu instead).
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
    // ── Close ─────────────────────────────────────────────────────────────────
    ipcMain.handle('close-menu', (_e) => panel.close(windowManager.getWindowByWebContents(_e.sender)));
    // ── Click-outside detection ───────────────────────────────────────────────
    // Any mousedown in the chrome or a tab sends this.
    ipcMain.on('content-view-click', (_e, x, y) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return;
        // The page was clicked, so the page is what the keyboard should be
        // aimed at — otherwise the chrome keeps focus and the NEXT press in
        // the page pays for the handover.
        try {
            if (!_e.sender.isDestroyed())
                _e.sender.focus();
        }
        catch (e) { log.debug('menu', 'content-view-click focus', e); }
        popupDismiss.pressed(windowRecord, _e.sender, { x, y });
        // Forward click to chrome renderer only when it came from a child view
        // (e.g. a tab), not from the chrome renderer itself.
        if (_e.sender !== windowRecord.window.webContents) {
            windowRecord.window.webContents.send('content-clicked');
        }
    });
    // ── In-chrome menu bar (the Firefox-style Alt bar on frameless Windows) ─────
    // The bar's labels and every dropdown come from features/menu-bar.js, which
    // is the same eight menus the native bar uses on mac/Linux — see there.
    ipcMain.handle('menubar:labels', (_e) => {
        try { return require('../features/menu-bar').items(); }
        catch { return []; }
    });
    ipcMain.handle('menubar:open', (_e, index, anchor) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        try { return require('../features/menu-bar').openDropdown(windowRecord, Number(index) || 0, anchor); }
        catch { return false; }
    });
    // The chrome reports when the bar opens/closes, so Shortcuts (which sees every
    // keystroke via before-input-event, regardless of which surface holds focus)
    // can drive the bar's mnemonics and arrows even while a page holds OS focus.
    ipcMain.on('menubar:state', (_e, open) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord) windowRecord.menuBarOpen = !!open;
    });
}

module.exports = { register, dismissMenus };