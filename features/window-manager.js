const { app } = require('electron');
const path = require('path');
const spaces = require('./spaces');
const Persistence = require('./persistence');
const History = require('./history');
const Bookmarks = require('./bookmarks');
const zoom = require('./zoom');
const searchEngines = require('./search-engines');
const i18n = require('./i18n');
const log = require('./log');
const lifecycle = require('./lifecycle');
const { isOverlayOf } = require('./overlay-registry');
const { setTabsOnTop } = require('./overlay-bounds');
const trafficLights = require('./windows/traffic-lights');

class WindowManager {
    windows; // windowId -> windowRecord
    nextWindowId;
    lastFocusedWindowId;
    restored; // was the last session restored already?
    cachedHistory;
    cachedBookmarks;
    cachedPersistence;
    constructor() {
        this.windows = new Map();
        // site app windows. not in `windows`, or session restore and tab code would trip over them
        this.satellites = new Set();
        // filled by getWindowByWebContents
        this._windowByWebContents = new WeakMap();
        this.cachedHistory = null;
        this.cachedBookmarks = null;
        this.nextWindowId = 0;
        this.cachedPersistence = null;
        this.restored = false;
        this.lastFocusedWindowId = null;
        // a key press only goes to the view with the focus, so listen on all of them
        try { app.on('web-contents-created', (_e, wc) => this._routeShortcuts(wc)); }
        catch (e) { log.warn('window-manager', 'shortcut routing', e); }
    }
    // once per page. devtools and extension pages have no window, so nothing happens there
    _routeShortcuts(wc) {
        if (!wc || wc.__nsShortcutRouted)
            return;
        wc.__nsShortcutRouted = true;
        wc.on('before-input-event', (event, input) => {
            // Settings is recording a new shortcut, so don't run it
            if (require('./shortcuts').recordingFrom === wc.id)
                return;
            try {
                // the PDF viewer is a page inside the tab, its keys count as the tab's
                const windowRecord = this.getWindowByWebContents(wc)
                    || (wc.hostWebContents && this.getWindowByWebContents(wc.hostWebContents));
                windowRecord?.shortcuts?.handleInput(event, input);
            }
            catch (e) { log.debug('window-manager', 'route input', e); }
        });
        // last page or chrome that had the focus, not a menu
        // Edit > Copy needs it because the menu has the focus by then
        wc.on('focus', () => {
            try {
                const windowRecord = this.getWindowByWebContents(wc);
                if (!windowRecord)
                    return;
                if (this._isTabOf(windowRecord, wc) || wc === windowRecord.window?.webContents)
                    windowRecord.lastEditTarget = wc;
            }
            catch (e) { log.debug('window-manager', 'edit target', e); }
        });
    }
    get history() {
        if (!this.cachedHistory) {
            this.cachedHistory = new History();
        }
        return this.cachedHistory;
    }
    get persistence() {
        if (!this.cachedPersistence) {
            this.cachedPersistence = new Persistence();
            // these need settings but get created before Persistence, so hand them over here
            try {
                History.setRetention({
                    maxDays: this.cachedPersistence.get('historyDays'),
                    maxEntries: this.cachedPersistence.get('historyMaxEntries'),
                });
                zoom.init(this.cachedPersistence);
                searchEngines.init(this.cachedPersistence);
                i18n.init(this.cachedPersistence);
            }
            catch (e) {
                log.warn('window-manager', 'could not apply stored preferences', e);
            }
        }
        return this.cachedPersistence;
    }
    get bookmarks() {
        if (!this.cachedBookmarks) {
            this.cachedBookmarks = new Bookmarks();
        }
        return this.cachedBookmarks;
    }
    historyFor(spaceId) {
        const key = String(spaceId || '1');
        if (key === '1')
            return this.history;
        if (!this.spaceHistories)
            this.spaceHistories = new Map();
        if (!this.spaceHistories.has(key))
            this.spaceHistories.set(key, new History(`-p${key}`));
        return this.spaceHistories.get(key);
    }
    // 0 = everything
    async clearHistoryEverywhere(sinceMs) {
        const spaceIds = spaces.list().map(p => p.id);
        const cleared = await Promise.all(spaceIds.map(id => this._clearHistoryOf(id, sinceMs)));
        // older versions left these files behind when a space was deleted
        if (!sinceMs) {
            const leftover = await History.leftoverSpaces(path.dirname(this.history.file), spaceIds);
            await Promise.all(leftover.map(id => this.deleteSpaceHistory(id)));
        }
        return cleared.every(Boolean);
    }
    async _clearHistoryOf(spaceId, sinceMs) {
        const store = this.historyFor(spaceId);
        const before = sinceMs ? await store.loadHistory() : [];
        if (!await store.clearSince(sinceMs))
            return false;
        const kept = new Set((await store.loadHistory()).map(e => e.url));
        const urls = before.map(e => e.url).filter(url => !kept.has(url));
        if (!sinceMs || urls.length)
            lifecycle.emit('history-removed', { allHistory: !sinceMs, urls, spaceId });
        return true;
    }
    async deleteSpaceHistory(id) {
        try { await this.historyFor(id).destroy(); }
        catch (e) { log.error('window-manager', 'a deleted space’s history could not be removed', e); }
        this.spaceHistories?.delete(String(id));
    }
    bookmarksFor(spaceId) {
        const key = String(spaceId || '1');
        if (key === '1')
            return this.bookmarks;
        if (!this.spaceBookmarks)
            this.spaceBookmarks = new Map();
        if (!this.spaceBookmarks.has(key))
            this.spaceBookmarks.set(key, new Bookmarks(`-p${key}`));
        return this.spaceBookmarks.get(key);
    }
    // `sender` can be the chrome, an overlay or a tab
    spaceIdOf(sender) {
        const windowRecord = this.getWindowByWebContents(sender);
        return windowRecord?.spaceId || '1';
    }
    // swaps the visible tabs, history and bookmarks in the same window
    switchSpace(windowRecord, id) {
        id = String(id);
        if (!windowRecord?.tabs || (windowRecord.spaceId || '1') === id)
            return;
        // stays where it is if the check fails or is cancelled
        const spaceLock = require('./space-lock');
        if (!spaceLock.isOpen(id)) {
            let name = '';
            try { name = require('./spaces').getSpace(id)?.name || ''; }
            catch (e) { log.debug('window-manager', 'locked space name', e); }
            spaceLock.unlock(id, name).then((ok) => {
                if (ok && !windowRecord.window?.isDestroyed?.())
                    this.switchSpace(windowRecord, id);
            }).catch((e) => log.warn('window-manager', 'unlock space', e));
            return;
        }
        windowRecord.spaceId = id;
        windowRecord.tabs.spaceId = id;
        windowRecord.tabs.history = this.historyFor(id);
        try {
            windowRecord.tabs.applySpace();
        }
        catch (e) { log.debug('window-manager', 'switchSpace', e); }
        // the space can have another theme, and nothing else would repaint
        // they show whether this space has a tab for them
        try { windowRecord.tabs.sendEssentialTabs(); }
        catch (e) { log.debug('window-manager', 'switchSpace essentials', e); }
        try { require('./theme-runtime').repaintAll(this); }
        catch (e) { log.debug('window-manager', 'switchSpace theme', e); }
        try {
            windowRecord.window.webContents.send('workspace-switched', id);
            // so the bookmark bar reloads
            windowRecord.window.webContents.send('bookmarks-changed');
            windowRecord.window.webContents.send('essentials-changed');
        }
        catch (e) { log.debug('window-manager', 'switchSpace', e); }
        // folders are per space too, w/o this the old ones stay
        try { windowRecord.tabs.broadcastFolders(); }
        catch (e) { log.debug('window-manager', 'switchSpace', e); }
    }
    // used by Settings, the shortcut and the menu
    setTabBarSide(value) {
        const v = value === 'top' ? 'top' : 'side';
        setTabsOnTop(v === 'top');
        try { this.persistence.set('tabBarSide', v); }
        catch (e) { log.debug('window-manager', 'setTabBarSide', e); }
        for (const w of this.windows.values()) {
            try {
                w.window.webContents.send('tabbar-side-changed', v);
                require('./theme-runtime').paintCaption(w, v);
                if (process.platform === 'darwin')
                    w.window.setWindowButtonPosition(trafficLights(v));
                w.tabs.resizeAllTabs();
            }
            catch (e) { log.debug('window-manager', 'setTabBarSide reflow', e); }
        }
        return v;
    }
    // shows a window made with `deferShow`, does nothing if it's visible already
    reveal(windowRecord) {
        const w = windowRecord?.window;
        if (!w || w.isDestroyed() || w.isVisible())
            return false;
        try { w.show(); w.focus(); return true; }
        catch (e) { log.debug('window-manager', 'reveal', e); return false; }
    }
    // runs on every key press and most IPC calls, so the result is cached
    // still checked every time, a tab may have moved or a view been replaced
    getWindowByWebContents(webContents) {
        const isKey = webContents !== null && typeof webContents === 'object';
        if (isKey) {
            const cached = this._windowByWebContents.get(webContents);
            if (cached && (this.windows.get(cached.id) === cached || this.satellites.has(cached)) && this._ownsWebContents(cached, webContents))
                return cached;
        }
        for (const windowRecord of [...this.windows.values(), ...this.satellites]) {
            if (this._ownsWebContents(windowRecord, webContents)) {
                if (isKey)
                    this._windowByWebContents.set(webContents, windowRecord);
                return windowRecord;
            }
        }
        return null;
    }
    // removed again when its window closes
    addSatellite(windowRecord) {
        if (!windowRecord?.window)
            return;
        this.satellites.add(windowRecord);
        windowRecord.window.once('closed', () => this.satellites.delete(windowRecord));
    }
    _ownsWebContents(windowRecord, webContents) {
        if (windowRecord.window.webContents === webContents)
            return true;
        // the page of a site app
        if (windowRecord.appView && windowRecord.appView.webContents === webContents)
            return true;
        // all overlays come from overlay-registry.js
        if (isOverlayOf(windowRecord, webContents))
            return true;
        // a window.open popup belongs to the window that opened it
        if (windowRecord.popups && [...windowRecord.popups].some(w => !w.isDestroyed?.() && w.webContents === webContents))
            return true;
        // don't drop this one, permissions, menus and downloads need it to find a page's window
        return this._isTabOf(windowRecord, webContents);
    }
    _isTabOf(windowRecord, webContents) {
        if (!windowRecord.tabs)
            return false;
        for (const [, { view: tab }] of windowRecord.tabs.records) {
            if (tab && tab.webContents === webContents)
                return true;
        }
        return false;
    }
    getAllWindows() {
        return Array.from(this.windows.values());
    }
    getWindowById(id) {
        return this.windows.get(id) || null;
    }
    getWindowCount() {
        return this.windows.size;
    }
    getMostRecentlyFocusedWindow() {
        if (this.lastFocusedWindowId !== null) {
            const win = this.windows.get(this.lastFocusedWindowId);
            if (win)
                return win;
        }
        return null;
    }
    // last focused, else the oldest
    getPrimaryWindow() {
        const recent = this.getMostRecentlyFocusedWindow();
        if (recent)
            return recent;
        if (this.windows.size === 0)
            return null;
        const entries = Array.from(this.windows.entries()).sort((a, b) => a[0] - b[0]);
        return entries[0][1] || null;
    }
}

// the rest of WindowManager, `this` is the WindowManager instance in all of them
Object.assign(WindowManager.prototype, require('./windows/new-window'), require('./windows/bounds'),
    require('./windows/session'));

module.exports = WindowManager;