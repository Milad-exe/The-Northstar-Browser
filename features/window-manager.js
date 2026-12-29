const { BrowserWindow, Menu, screen, app } = require('electron');
const { resolveAppFile } = require('../app-paths');
const path = require('path');
const Tabs = require('./tabs');
const tabRecord = require('./tabs/tab-record');
const spaces = require('./spaces');
const Persistence = require('./persistence');
const History = require('./history');
const Bookmarks = require('./bookmarks');
const Shortcuts = require('./shortcuts');
const contextMenu = require('./window-context-menu');
const zoom = require('./zoom');
const searchEngines = require('./search-engines');
const i18n = require('./i18n');
const log = require('./log');
const { isSafeExternal } = require('./url-security');
const lifecycle = require('./lifecycle');
const { isOverlayOf, overlayViewsOf } = require('./overlay-registry');
const overlayMenu = require('./overlay-menu');
const { setTabsOnTop } = require('./overlay-bounds');
const appIcon = require('./app-icon');
// vertically centred on the row next to them
function trafficLights(side) {
    return side === 'side'
        ? { x: 18, y: Tabs.SHELL_TOP + Math.round(Tabs.UTILITY_BAR_H / 2) - 7 }
        : { x: 18, y: Tabs.SHELL_TOP + Math.round(Tabs.TAB_BAR_H / 2) - 7 };
}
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
    _clampBoundsToDisplays(bounds) {
        try {
            const displays = screen.getAllDisplays();
            const { x, y, width, height } = bounds;
            const visible = displays.some(d => {
                const wa = d.workArea;
                return x < wa.x + wa.width - 50 &&
                    x + width > wa.x + 50 &&
                    y < wa.y + wa.height - 50 &&
                    y + height > wa.y + 50;
            });
            if (!visible) {
                const primary = screen.getPrimaryDisplay().workArea;
                return { x: primary.x, y: primary.y, width, height };
            }
        }
        catch (e) { log.debug('window-manager', '_clampBoundsToDisplays', e); }
        return bounds;
    }
    _persistWindowBounds(window, options = {}) {
        try {
            if (!window || window.isDestroyed())
                return;
            const { forceNormal = false } = options || {};
            const isMinimized = typeof window.isMinimized === 'function' ? window.isMinimized() : false;
            const isMaximized = forceNormal ? false
                : (typeof window.isMaximized === 'function' ? window.isMaximized() : false);
            const windowRecord = this.getWindowByWebContents?.(window.webContents);
            const isHtmlFullScreen = !!windowRecord?.tabs?.isHtmlFullScreen;
            const isFullScreen = forceNormal ? false
                : (!isHtmlFullScreen && (typeof window.isFullScreen === 'function' ? window.isFullScreen() : false));
            const bounds = window.getBounds();
            const normalBounds = (isMinimized || isMaximized || isFullScreen) && typeof window.getNormalBounds === 'function'
                ? window.getNormalBounds()
                : bounds;
            if (normalBounds && normalBounds.width > 0 && normalBounds.height > 0) {
                this.persistence.set('windowBounds', normalBounds);
                this.persistence.set('windowState', {
                    bounds,
                    normalBounds,
                    isMaximized,
                    isFullScreen,
                });
            }
        }
        catch (e) { log.debug('window-manager', 'normalBounds', e); }
    }
    _persistPrimaryWindowBounds() {
        try {
            const focused = BrowserWindow.getFocusedWindow();
            if (focused && !focused.isDestroyed()) {
                this._persistWindowBounds(focused);
                return;
            }
            const primary = this.getPrimaryWindow();
            if (primary?.window)
                this._persistWindowBounds(primary.window);
        }
        catch (e) { log.debug('window-manager', '_persistPrimaryWindowBounds', e); }
    }
    createWindow(width = 800, height = 600, options = {}) {
        setTabsOnTop(this.persistence?.get('tabBarSide') === 'top');
        const windowId = this.nextWindowId++;
        const savedState = this.windows.size === 0
            ? this.persistence.get('windowState')
            : null;
        const window = this._buildWindow(width, height, this._boundsForNewWindow(savedState));
        const windowRecord = { id: windowId, window, tabs: null, shortcuts: null, spaceId: null, menu: null };
        this._listenForWindowInput(window);
        this._listenForWindowState(window);
        this._showWhenPainted(window, savedState, options);
        this._saveBoundsWhenMoved(window);
        // has to run before Tabs adds its own 'close' listener
        this._saveWhenClosing(windowRecord);
        this._listenForWindowFocus(windowRecord);
        // never open into a locked space, start in space 1 and ask when they go there
        const requestedSpace = String(options?.space || '1');
        const spaceId = require('./space-lock').safeSpace(requestedSpace);
        const tabs = new Tabs(window, this.historyFor(spaceId), this.persistence, { private: !!options?.private, space: spaceId, windowKey: windowId });
        const shortcuts = new Shortcuts(window, tabs, this);
        tabs.setShortcuts(shortcuts);
        tabs.setWindowManager(this);
        Object.assign(windowRecord, { tabs, shortcuts, spaceId });
        this._showContextMenus(window);
        this.windows.set(windowId, windowRecord);
        this._openFirstPages(windowRecord, options, requestedSpace);
        this._forgetWhenClosed(windowRecord);
        window.webContents.setWindowOpenHandler(({ url }) => {
            this.createWindow(1000, 700, isSafeExternal(url) ? { url, private: !!options?.private } : {});
            return { action: 'deny' };
        });
        return windowRecord;
    }
    // saved bounds, or next to the last window. null = no idea
    _boundsForNewWindow(savedState) {
        const savedBounds = this.windows.size === 0
            ? (savedState?.normalBounds || savedState?.bounds || this.persistence.get('windowBounds'))
            : null;
        let restoredBounds = (savedBounds && savedBounds.width > 0 && savedBounds.height > 0)
            ? this._clampBoundsToDisplays(savedBounds)
            : null;
        // copy the size of the open window and shift it a bit
        if (!restoredBounds && this.windows.size > 0) {
            try {
                const focused = BrowserWindow.getFocusedWindow();
                const sourceRecord = (focused && this.getWindowByWebContents(focused.webContents))
                    || this.windows.get(this.lastFocusedWindowId);
                const src = sourceRecord?.window;
                if (src && !src.isDestroyed()) {
                    const nb = src.getNormalBounds();
                    const wa = screen.getDisplayMatching(nb).workArea;
                    const width = Math.min(nb.width, wa.width), height = Math.min(nb.height, wa.height);
                    let x = nb.x + 24, y = nb.y + 24;
                    // off screen, so start again in the corner
                    if (x + width > wa.x + wa.width || y + height > wa.y + wa.height) {
                        x = wa.x;
                        y = wa.y;
                    }
                    restoredBounds = { x, y, width, height };
                }
            }
            catch (e) { log.debug('window-manager', 'size from current window', e); }
        }
        return restoredBounds;
    }
    _buildWindow(width, height, restoredBounds) {
        // no applyToWindow needed, `icon` below already sets it
        return new BrowserWindow({
            width: restoredBounds ? restoredBounds.width : width,
            height: restoredBounds ? restoredBounds.height : height,
            ...(restoredBounds ? { x: restoredBounds.x, y: restoredBounds.y } : {}),
            // or you see an empty window before the chrome has painted
            show: false,
            minWidth: 800,
            minHeight: 600,
            icon: path.join(__dirname, process.platform === 'win32' ? '../logo-win.png' : '../logo.png'),
            frame: process.platform === 'linux' ? true : false,
            titleBarStyle: process.platform === 'linux' ? 'default' : (process.platform === 'win32' ? 'hidden' : 'hiddenInset'),
            // real caption buttons, so hovering maximize shows Snap Layouts. painted by
            // paintCaption
            ...(process.platform === 'win32' ? { titleBarOverlay: require('./theme-runtime').captionOverlay(null, this.persistence?.get('tabBarSide')) } : {}),
            // Linux only. on Windows there's no frame to draw it in, and Chromium would still eat
            // the Alt key
            ...(process.platform === 'linux' ? { autoHideMenuBar: true } : {}),
            trafficLightPosition: trafficLights(this.persistence?.get('tabBarSide')),
            // macOS uses the first click just to activate the window, this passes it on
            acceptFirstMouse: true,
            // transparent on macOS for the blur, elsewhere the theme's colour. paintWindowGround
            // updates it
            ...(process.platform === 'darwin'
                ? { vibrancy: 'under-window', visualEffectState: 'active', backgroundColor: '#00000000' }
                : { backgroundColor: require('./theme-runtime').groundOf(null) || '#0e0e10' }),
            webPreferences: {
                preload: path.join(__dirname, "../preload/preload.js"),
                // the preload requires a module from disk, a sandboxed one can't. tabs stay
                // sandboxed
                sandbox: false,
                contextIsolation: true,
            }
        });
    }
    _listenForWindowInput(window) {
        const navigate = (back) => {
            const windowRecord = this.getWindowByWebContents(window.webContents);
            const tabs = windowRecord?.tabs;
            if (!tabs)
                return;
            try { back ? tabs.goBack(tabs.activeTabIndex) : tabs.goForward(tabs.activeTabIndex); }
            catch (e) { log.debug('window-manager', 'navigate', e); }
        };
        // three fingers only, Electron doesn't expose the two finger swipe
        window.on('swipe', (_e, direction) => {
            if (direction === 'left')
                navigate(true);
            else if (direction === 'right')
                navigate(false);
        });
        // only when the mouse is over the chrome. over a page the tab preload sends 'nav:mouse'
        window.on('app-command', (e, cmd) => {
            if (cmd === 'browser-backward') { e.preventDefault?.(); navigate(true); }
            else if (cmd === 'browser-forward') { e.preventDefault?.(); navigate(false); }
        });
        // right-clicking a drag region opens the system menu, so block that and show ours
        // the renderer never sees the click
        window.on('system-context-menu', (event) => {
            event.preventDefault();
            try {
                // the event's point is in physical px, so use the cursor
                const cb = window.getContentBounds(), at = screen.getCursorScreenPoint();
                window.webContents.send('chrome-context-menu', { x: at.x - cb.x, y: at.y - cb.y });
            }
            catch (e) { log.debug('window-manager', 'system-context-menu', e); }
        });
        // clicks on drag regions don't reach the page either, so close popups from here
        if (process.platform === 'win32') {
            try {
                window.hookWindowMessage(0x00A1 /* WM_NCLBUTTONDOWN */, () => {
                    const windowRecord = this.getWindowByWebContents(window.webContents);
                    if (!windowRecord) return;
                    try { require('./popup-dismiss').dismissAll(windowRecord); }
                    catch (e) { log.debug('window-manager', 'caption click: popups', e); }
                    try { require('./overlay-menu').hide(windowRecord); }
                    catch (e) { log.debug('window-manager', 'caption click: overlay menu', e); }
                });
            }
            catch (e) { log.warn('window-manager', 'could not watch caption clicks', e); }
        }
    }
    _listenForWindowState(window) {
        window.on('maximize', () => {
            try {
                window.webContents.send('window-maximize-changed', true);
            }
            catch (e) { log.debug('window-manager', 'tell the chrome: maximized', e); }
            this._persistWindowBounds(window);
        });
        window.on('unmaximize', () => {
            try {
                window.webContents.send('window-maximize-changed', false);
            }
            catch (e) { log.debug('window-manager', 'tell the chrome: restored', e); }
            this._persistWindowBounds(window);
        });
        window.on('enter-full-screen', () => {
            this._persistWindowBounds(window);
        });
        window.on('leave-full-screen', () => {
            this._persistWindowBounds(window);
        });
    }
    // wait for the first paint, or the drag regions don't work yet
    _showWhenPainted(window, savedState, options) {
        const shouldFullScreen = !!savedState?.isFullScreen;
        const shouldMaximize = !!savedState?.isMaximized && !shouldFullScreen;
        window.once('ready-to-show', () => {
            try {
                if (shouldFullScreen)
                    window.setFullScreen(true);
                else if (shouldMaximize)
                    window.maximize();
            }
            catch (e) { log.debug('window-manager', 'first full screen or maximize', e); }
            // focusing it while a tab is being dragged would end the drag
            // deferShow: loads behind the first-launch splash, reveal() shows it
            if (options?.deferShow)
                return;
            try {
                options?.inactive ? window.showInactive() : window.show();
            }
            catch (e) { log.debug('window-manager', 'first show', e); }
            require('./startup-trace').done();
        });
        window.loadFile(resolveAppFile('renderer/Browser/index.html'));
        // ready-to-show never fires if the page fails to load, so show it anyway
        setTimeout(() => {
            try {
                // hidden on purpose, wait for reveal()
                if (!window.isDestroyed() && !window.isVisible() && !options?.deferShow)
                    window.show();
            }
            catch (e) { log.debug('window-manager', 'late show', e); }
        }, 3000);
    }
    _saveBoundsWhenMoved(window) {
        let _saveBoundsTimer = null;
        const _saveBounds = () => {
            clearTimeout(_saveBoundsTimer);
            _saveBoundsTimer = setTimeout(() => {
                if (!window || window.isDestroyed())
                    return;
                // maximize, full screen and minimize fire resize too
                // saving then would overwrite isMaximized with false
                const maxed = typeof window.isMaximized === 'function' && window.isMaximized();
                const full = typeof window.isFullScreen === 'function' && window.isFullScreen();
                const mini = typeof window.isMinimized === 'function' && window.isMinimized();
                if (maxed || full || mini)
                    return;
                this._persistWindowBounds(window, { forceNormal: true });
            }, 400);
        };
        window.on('resize', _saveBounds);
        window.on('move', _saveBounds);
    }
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
                    require('./recently-closed').recordWindow(tabs);
                    tabs.stopSaving();
                    this.persistence.forgetWindowState(windowId);
                    require('./session-recovery').record(windowId, null);
                }
            }
            catch (e) {
                log.warn('window-manager', 'could not save the window session', e);
            }
        });
    }
    // the last focused window is the one we save as primary
    _listenForWindowFocus(windowRecord) {
        const { id: windowId, window } = windowRecord;
        window.on('focus', () => {
            const { tabs } = windowRecord;
            this.lastFocusedWindowId = windowId;
            try { require('./theme-runtime').syncNativeTheme(this); }
            catch (e) { log.debug('window-manager', 'focus theme', e); }
            // coming back to a frameless window can leave the focus on no page at all,
            // then shortcuts and Alt do nothing, so give it to the active tab
            try {
                const { webContents } = require('electron');
                if (!webContents.getFocusedWebContents()) {
                    const t = tabs && tabs.tab(tabs.activeTabIndex)?.view;
                    if (t && t.webContents && !t.webContents.isDestroyed())
                        t.webContents.focus();
                    else if (!window.isDestroyed())
                        window.webContents.focus();
                }
            }
            catch (e) { log.debug('window-manager', 'focus ensure', e); }
        });
    }
    _showContextMenus(window) {
        window.webContents.on("context-menu", async (_event, params) => {
            // what's under the cursor decides which menu to show
            try {
                const contextInfo = await window.webContents.executeJavaScript(`(() => {
                        const el = document.elementFromPoint(${params.x}, ${params.y});
                        const tabEl = el ? el.closest('.tab-button') : null;
                        const tabBarEl = el ? el.closest('#tab-bar') : null;
                        return {
                            targetElementId: el ? (el.id || '') : '',
                            isTabButton: !!tabEl,
                            targetAreaIsTabBar: !!tabBarEl && !tabEl,
                        };
                    })()`);
                params.targetElementId = contextInfo.targetElementId;
                params.isTabButton = contextInfo.isTabButton;
                params.targetAreaIsTabBar = contextInfo.targetAreaIsTabBar;
            }
            catch (_) { log.debug('window-manager', 'context menu target', _); }
            const contextMenuInstance = new contextMenu(window, params, this);
            if (contextMenuInstance.getTemplate().length === 0) {
                return;
            }
            const template = contextMenuInstance.getTemplate();
            // ours, or the native one if it can't be shown
            // params are in chrome coordinates, same as the window's
            if (overlayMenu.popup(this.getWindowByWebContents(window.webContents), template, params.x || 0, params.y || 0))
                return;
            const menu = Menu.buildFromTemplate(template);
            menu.popup({ window });
        });
    }
    _openFirstPages(windowRecord, options, requestedSpace) {
        const { window, tabs, shortcuts, spaceId } = windowRecord;
        window.webContents.once('did-finish-load', () => {
            if (options?.private) {
                window.webContents.send('set-private-window', true);
            }
            // only into the first window. one created for a restore brings its own state
            let state = options?.restoreState || null;
            if (!state && !options?.takeTab && !this.restored && this.persistence.hasState()) {
                const saved = this.persistence.loadAllWindowStates();
                state = saved[0] || null;
                this._pendingWindowStates = saved.slice(1);
            }
            // older state files can have blank tabs in them
            if (state && Array.isArray(state.tabs))
                state.tabs = state.tabs.filter(t => t && t.url && t.url !== 'newtab');
            if (state && state.tabs && state.tabs.length > 0 && String(state.profile || '1') === requestedSpace) {
                try { this._restoreSession(windowRecord, state, spaceId); }
                catch (e) {
                    log.error('window-manager', 'session restore failed', e);
                }
                this.restored = true;
                this._restoreRemainingWindows();
            }
            else if (options?.takeTab?.(tabs)) {
                // a tab torn off from another window, it's here now
            }
            else if (Array.isArray(options?.urls) && options.urls.length) {
                // the first one gets shown
                let first = null;
                for (const u of options.urls) {
                    const idx = tabs.createTab(null, first === null, !!options?.private);
                    tabs.loadUrl(idx, u);
                    if (first === null) first = idx;
                }
                if (first !== null) tabs.showTab(first);
            }
            else if (options?.url) {
                // opened for a link, so no new tab page
                const idx = tabs.createTab(null, true, !!options?.private);
                tabs.loadUrl(idx, options.url);
            }
            else {
                try { tabs.openInternalPage('home'); }
                catch (e) { log.debug('window-manager', 'open home', e); }
            }
            // or a window opened later would restore the same tabs again
            this.restored = true;
            shortcuts.registerAllShortcuts();
            // the space is final now, so repaint everything with its theme
            try { require('./theme-runtime').repaintAll(this); }
            catch (e) { log.debug('window-manager', 'startup theme', e); }
        });
    }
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
        if (!require('./space-lock').isOpen(activeSpace))
            activeSpace = spaceId; // the last session ended in a locked space
        if (activeSpace !== spaceId) {
            tabs.spaceId = activeSpace;
            windowRecord.spaceId = activeSpace;
            tabs.history = this.historyFor(activeSpace);
        }
        // the chrome asked for the folders before they were restored, so send them once it's
        // listening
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
    }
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
    // unloaded, at the end. returns their indexes in order
    _addSavedTabs(tabs, saved) {
        return saved.map(row => tabRecord.open(tabs, row, { as: 'restore' }));
    }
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
    }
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
    }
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
    }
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
    }
}

module.exports = WindowManager;