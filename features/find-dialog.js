const { ipcMain } = require('electron');
const { cardTop, SHELL_PAD, W_MD } = require('./overlay-bounds');
const FIND_W = W_MD;
const FIND_H = 64; // one row, keep in sync with .find-bar in FindDialog/styles.css
const log = require('./log');
const { createOverlayView } = require('./overlay-view');
class FindDialogManager {
    dialogs; // window's webContents id -> dialog
    static instance;
    constructor() {
        this.dialogs = new Map();
        this.setupGlobalIPC();
    }
    static getInstance() {
        if (!FindDialogManager.instance) {
            FindDialogManager.instance = new FindDialogManager();
        }
        return FindDialogManager.instance;
    }
    createDialog(parentWindow) {
        const windowId = parentWindow.webContents.id;
        if (!this.dialogs.has(windowId)) {
            this.dialogs.set(windowId, new FindDialog(parentWindow, this));
        }
        return this.dialogs.get(windowId);
    }
    removeDialog(windowId) {
        this.dialogs.delete(windowId);
    }
    setupGlobalIPC() {
        ipcMain.handle('find-search', (event, searchTerm) => {
            const dialog = this.getDialogForEvent(event);
            if (dialog) {
                dialog.handleSearch(searchTerm);
            }
        });
        ipcMain.handle('find-next', (event) => {
            const dialog = this.getDialogForEvent(event);
            if (dialog) {
                dialog.handleNext();
            }
        });
        ipcMain.handle('find-previous', (event) => {
            const dialog = this.getDialogForEvent(event);
            if (dialog) {
                dialog.handlePrevious();
            }
        });
        ipcMain.handle('find-clear', (event) => {
            const dialog = this.getDialogForEvent(event);
            if (dialog) {
                dialog.handleClear();
            }
        });
        ipcMain.handle('find-close', (event) => {
            const dialog = this.getDialogForEvent(event);
            if (dialog) {
                dialog.close();
            }
        });
    }
    getDialogForEvent(event) {
        for (const [windowId, dialog] of this.dialogs) {
            if (dialog.view && dialog.view.webContents === event.sender) {
                return dialog;
            }
        }
        return null;
    }
}
class FindDialog {
    manager;
    parentWindow;
    parentWindowId;
    view;
    activeTab; // tab being searched
    currentSearchTerm;
    isDestroyed;
    constructor(parentWindow, manager) {
        this.parentWindow = parentWindow;
        this.manager = manager;
        this.view = null;
        this.activeTab = null;
        this.currentSearchTerm = '';
        this.parentWindowId = parentWindow.webContents.id;
        this.isDestroyed = false;
        this.parentWindow.on('closed', () => {
            this.isDestroyed = true;
            this.cleanup();
            this.manager.removeDialog(this.parentWindowId);
        });
    }
    cleanup() {
        this.close(false);
        this.activeTab = null;
        this.parentWindow = null;
    }
    // top right of the page. it's a view and not a window, a window floated over other apps
    bounds() {
        let area = null;
        try {
            const r = this.activeTab?.getBounds?.();
            if (r && r.width > 0 && r.x >= 0)
                area = r;
        }
        catch (e) { log.debug('find', 'bounds', e); }
        if (!area) {
            const b = this.parentWindow.getContentBounds();
            area = { x: SHELL_PAD, y: cardTop(), width: b.width - 2 * SHELL_PAD, height: b.height - cardTop() - SHELL_PAD };
        }
        const width = Math.min(FIND_W, Math.max(200, area.width));
        return { x: Math.round(area.x + area.width - width), y: Math.round(area.y), width, height: FIND_H };
    }
    layout() {
        if (!this.view || !this.parentWindow || this.parentWindow.isDestroyed())
            return;
        try { this.view.setBounds(this.bounds()); }
        catch (e) { log.debug('find', 'layout', e); }
    }
    show(activeTab) {
        if (this.isDestroyed || !this.parentWindow || this.parentWindow.isDestroyed())
            return;
        // opened for another tab, so end that search
        if (this.view && this.activeTab !== activeTab)
            this.close();
        this.activeTab = activeTab;
        if (this.view) {
            this.layout();
            this.view.webContents.focus();
            return;
        }
        const view = createOverlayView(this.parentWindow, {
            preload: 'find-preload.js',
            page: 'renderer/FindDialog/index.html',
            logTag: 'find-dialog',
        });
        this.view = view;
        this.layout();
        view.webContents.once('did-finish-load', () => {
            if (this.view !== view)
                return;
            view.webContents.focus();
            // start with the last search, memory only
            if (this.lastTerm)
                view.webContents.send('find-prefill', this.lastTerm);
        });
        view.webContents.on('before-input-event', (event, input) => {
            if (input.key === 'Escape' && input.type === 'keyDown') {
                this.close();
                event.preventDefault();
            }
        });
    }
    // `refocus` = give the keyboard back to the page
    // false if the page is going away or another tab takes over
    close(refocus = true) {
        const view = this.view;
        if (!view)
            return;
        this.view = null;
        this.currentSearchTerm = '';
        if (this.activeTab && !this.activeTab.webContents.isDestroyed())
            this.activeTab.webContents.stopFindInPage('clearSelection');
        const win = this.parentWindow;
        try {
            if (win && !win.isDestroyed()) {
                win.contentView.removeChildView(view);
                if (refocus && this.activeTab && !this.activeTab.webContents.isDestroyed())
                    this.activeTab.webContents.focus();
            }
        }
        catch (e) { log.debug('find', 'close', e); }
        try { if (!view.webContents.isDestroyed()) view.webContents.close(); }
        catch (e) { log.debug('find', 'close', e); }
    }
    handleSearch(searchTerm) {
        if (this.isDestroyed)
            return;
        this.currentSearchTerm = searchTerm;
        if (searchTerm)
            this.lastTerm = searchTerm;
        if (this.activeTab && searchTerm && !this.activeTab.webContents.isDestroyed()) {
            // findNext: true starts a NEW search, false continues it. yes, really
            this.activeTab.webContents.findInPage(searchTerm, { findNext: true });
        }
    }
    handleNext() {
        if (this.isDestroyed)
            return;
        if (this.activeTab && this.currentSearchTerm && !this.activeTab.webContents.isDestroyed()) {
            this.activeTab.webContents.findInPage(this.currentSearchTerm, { findNext: false, forward: true });
        }
    }
    handlePrevious() {
        if (this.isDestroyed)
            return;
        if (this.activeTab && this.currentSearchTerm && !this.activeTab.webContents.isDestroyed()) {
            this.activeTab.webContents.findInPage(this.currentSearchTerm, { findNext: false, forward: false });
        }
    }
    handleClear() {
        if (this.isDestroyed)
            return;
        if (this.activeTab && !this.activeTab.webContents.isDestroyed()) {
            this.activeTab.webContents.stopFindInPage('clearSelection');
        }
    }
    handleFindResult(result) {
        if (this.isDestroyed)
            return;
        if (this.view && !this.view.webContents.isDestroyed()) {
            this.view.webContents.send('find-matches-updated', result.activeMatchOrdinal, result.matches);
        }
    }
}

module.exports = FindDialogManager;