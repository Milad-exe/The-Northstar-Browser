'use strict';
// saves the open windows when they close, and brings them back
// mixed into WindowManager, `this` is the WindowManager instance
const { BrowserWindow } = require('electron');
const tabRecord = require('../tabs/tab-record');
const log = require('../log');
const { overlayViewsOf } = require('../overlay-registry');

module.exports = {
    // `spaceId` is the space the window was opened in
    _restoreSession(windowRecord, state, spaceId) {
        const { tabs } = windowRecord;
        // every space's tabs, only the active space's show
        // folders first, a tab can only go into one that exists
        if (Array.isArray(state.folders) && state.folders.length) {
            tabs.folders = state.folders.map(f => ({ ...f }));
            let maxSeq = 0;
            for (const f of tabs.folders) { const n = parseInt(String(f.id).replace(/^f/, '')); if (n > maxSeq) maxSeq = n; }
            tabs._folderSeq = maxSeq + 1;
        }
        const tabKeys = this._addSavedTabs(tabs, state.tabs);
        // the chrome may not be listening yet, so send names and icons again later
        const customised = tabKeys.filter(k => tabs.tab(k)?.label || tabs.tab(k)?.icon);
        const resendCustomised = () => {
            for (const k of customised) {
                const tab = tabs.tab(k)?.view;
                if (tab) tabs.sendTabUpdate(k, tab, tabs.tab(k)?.url || '', tab.lazyTitle);
            }
        };
        try {
            const wc = windowRecord.window.webContents;
            if (wc.isLoading())
                wc.once('did-finish-load', () => { try { resendCustomised(); } catch (e) { log.debug('window-manager', 'resendCustomised', e); } });
        }
        catch (e) { log.debug('window-manager', 'resendCustomised', e); }
        let activeSpace = String(state.activeWorkspace || state.profile || '1');
        if (!require('../space-lock').isOpen(activeSpace))
            activeSpace = spaceId; // the last session ended in a locked space
        if (activeSpace !== spaceId) {
            tabs.spaceId = activeSpace;
            windowRecord.spaceId = activeSpace;
            tabs.history = this.historyFor(activeSpace);
        }
        // the chrome asked for the folders before they were restored, so send them once it's listening
        try {
            const wc = windowRecord.window.webContents;
            if (wc.isLoading())
                wc.once('did-finish-load', () => { try { tabs.broadcastFolders(); } catch (e) { log.debug('window-manager', 'restored folders', e); } });
            else
                tabs.broadcastFolders();
        }
        catch (e) { log.debug('window-manager', 'restored folders', e); }
        // or the first tab of the space
        const inWs = tabs.tabsInSpace(tabs.spaceId);
        const savedActive = (typeof state.activeIndex === 'number') ? tabKeys[state.activeIndex] : undefined;
        const focusIdx = (savedActive != null && inWs.includes(savedActive)) ? savedActive : inWs[0];
        if (typeof focusIdx === 'number')
            tabs.showTab(focusIdx);
    },
    // unloaded, at the end. returns their indexes in order
    _addSavedTabs(tabs, saved) {
        return saved.map(row => tabRecord.open(tabs, row, { as: 'restore' }));
    },
    // moved a bit so they don't stack
    _restoreRemainingWindows() {
        const pending = this._pendingWindowStates || [];
        this._pendingWindowStates = [];
        if (!pending.length || this.persistence.get('restoreAllWindows') === false)
            return;
        pending.forEach((state, i) => {
            setTimeout(() => {
                try {
                    this.createWindow(1000, 700, {
                        space: String(state.profile || '1'),
                        restoreState: state,
                    });
                }
                catch (e) {
                    log.warn('window-manager', 'could not restore an extra window', e);
                }
            }, 400 * (i + 1));
        });
    },
    // first one goes into `windowRecord`, the others get a new window
    reopenLostWindows(windowRecord, windows) {
        const [state, ...rest] = windows;
        const tabs = windowRecord.tabs;
        // replace it if it's only an unused new tab page
        const here = tabs.tabsInSpace(tabs.spaceId);
        const blank = here.length === 1 && tabs.tab(here[0])?.url === 'home' ? here[0] : null;
        // folders are saved with the pinned tabs and get new ids, so match them by name
        const folderHere = new Map();
        for (const f of state.folders || []) {
            if (!state.tabs.some(t => t.folder === f.id))
                continue;
            let mine = tabs.folders.find(x => x.name === f.name && String(x.workspace) === String(f.workspace));
            if (!mine) {
                mine = { ...f, id: 'f' + tabs._folderSeq++ };
                delete mine.parent;
                tabs.folders.push(mine);
            }
            folderHere.set(f.id, mine.id);
        }
        const keys = this._addSavedTabs(tabs, state.tabs.map(t => ({ ...t, folder: folderHere.get(t.folder) || null })));
        tabs.broadcastFolders();
        const drawn = keys.filter(k => (tabs.tab(k)?.workspace || '1') === tabs.spaceId);
        const active = keys[state.activeIndex];
        if (drawn.length)
            tabs.showTab(drawn.includes(active) ? active : drawn[0]);
        if (blank !== null && drawn.length) {
            tabs.removeTab(blank, { closed: false });
        }
        tabs.saveStateDebounced();
        this._pendingWindowStates = rest;
        this._restoreRemainingWindows();
    },
    // saves all windows synchronously
    // _quitting tells the close handlers to keep them, a window closed by hand gets dropped
    savePrimaryState() {
        this._quitting = true;
        try {
            const all = this.getAllWindows().filter(w => w?.tabs && !w.tabs.isPrivateWindow && w.tabs.records.size);
            if (!all.length)
                return false;
            const keepAll = this.persistence.get('restoreAllWindows') !== false;
            for (const w of (keepAll ? all : all.slice(0, 1))) {
                try { this.persistence.saveWindowState(w.id, w.tabs.buildSerializableState()); }
                catch (e) { log.warn('window-manager', 'could not record a window for restore', e); }
            }
            this.persistence.flushStateSync();
            this.persistence.freeze(); // windows closing now shouldn't change it
            return true;
        }
        catch (e) {
            log.error('window-manager', 'session save failed', e);
            return false;
        }
    },
    // before-quit comes after the last window is gone on Windows and Linux,
    // so this is the last chance to save
    _saveWhenClosing(windowRecord) {
        const { id: windowId, window } = windowRecord;
        window.on('close', () => {
            const { tabs } = windowRecord;
            this._persistWindowBounds(window);
            // quitting already saved everything. Alt+F4 closes twice, once is enough
            if (this._quitting || tabs.closed)
                return;
            try {
                if (!tabs.records.size || tabs.isPrivateWindow)
                    return;
                if (this.windows.size === 1) {
                    // closing the last window ends the session, so save it
                    this.persistence.saveWindowState(windowId, tabs.buildSerializableState());
                    this.persistence.flushStateSync();
                    this.persistence.freeze();
                }
                else {
                    // closed by hand, so don't restore it next time but keep it in Recently closed
                    require('../recently-closed').recordWindow(tabs);
                    tabs.stopSaving();
                    this.persistence.forgetWindowState(windowId);
                    require('../session-recovery').record(windowId, null);
                }
            }
            catch (e) {
                log.warn('window-manager', 'could not save the window session', e);
            }
        });
    },
    _forgetWhenClosed(windowRecord) {
        const { id: windowId, window, tabs, shortcuts } = windowRecord;
        window.on('closed', () => {
            if (shortcuts) {
                shortcuts.unregisterAllShortcuts();
            }
            this.windows.delete(windowId);
            // macOS apps keep running w/o windows
            if (!this._quitting && (this.windows.size || process.platform === 'darwin')) {
                tabs.windowClosed();
                for (const view of overlayViewsOf(windowRecord)) {
                    try { view.webContents?.close(); }
                    catch (e) { log.debug('window-manager', 'closing a panel', e); }
                }
            }
            this._windowByWebContents = new WeakMap();
            if (this.windows.size > 0) {
                // only if none of our windows has the focus
                const focused = BrowserWindow.getFocusedWindow();
                if (!focused) {
                    const next = this.getMostRecentlyFocusedWindow() || this.getPrimaryWindow() || Array.from(this.windows.values())[0];
                    if (next && next.window && !next.window.isDestroyed()) {
                        try {
                            next.window.show();
                            next.window.focus();
                            setTimeout(() => {
                                try {
                                    const activeIdx = next.tabs.activeTabIndex;
                                    const activeTab = next.tabs.tab(activeIdx)?.view;
                                    if (activeTab && activeTab.webContents) {
                                        activeTab.webContents.focus();
                                    }
                                }
                                catch (e) { log.debug('window-manager', 'focus the next window\'s page', e); }
                            }, 20);
                        }
                        catch (e) { log.debug('window-manager', 'focus the next window', e); }
                    }
                }
                this._persistPrimaryWindowBounds();
            }
        });
    },
    closeAllWindows() {
        for (const [id, windowRecord] of this.windows) {
            if (windowRecord.shortcuts) {
                windowRecord.shortcuts.unregisterAllShortcuts();
            }
            if (!windowRecord.window.isDestroyed()) {
                windowRecord.window.close();
            }
        }
        this.windows.clear();
    },
};
