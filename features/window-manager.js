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
// Centred on the row beside them: the tab strip (top) or the toolbar (side).
function trafficLights(side) {
    return side === 'side'
        ? { x: 18, y: Tabs.SHELL_TOP + Math.round(Tabs.UTILITY_BAR_H / 2) - 7 }
        : { x: 18, y: Tabs.SHELL_TOP + Math.round(Tabs.TAB_BAR_H / 2) - 7 };
}
class WindowManager {
    windows; // windowId → { id, window, tabs, shortcuts, menu, … overlays }
    nextWindowId;
    lastFocusedWindowId; // most recently focused window (persistence primary)
    restored; // saved tab state already restored into a window?
    cachedHistory;
    cachedBookmarks;
    cachedPersistence;
    constructor() {
        this.windows = new Map();
        // Windows that are not browser windows but still host our overlays
        // (an installed site app's window: its menu, its permission prompt).
        // Kept OUT of `windows` so session restore, Ctrl+N focus and every
        // tab walk never see them; only the webContents lookup does.
        this.satellites = new Set();
        // webContents → windowRecord, filled by getWindowByWebContents on a hit.
        this._windowByWebContents = new WeakMap();
        this.cachedHistory = null;
        this.cachedBookmarks = null;
        this.nextWindowId = 0;
        this.cachedPersistence = null;
        this.restored = false;
        // Track most recently focused BrowserWindow
        this.lastFocusedWindowId = null;
        // Keyboard shortcuts, ONE routing point. Every keystroke reaches only the
        // webContents that holds focus, and the chrome, each tab and every overlay
        // (hamburger menu, omnibox, panels, prompts) are all separate
        // WebContentsViews. Forwarding before-input-event for ANY of them to the
        // owning window's Shortcuts is what makes a shortcut fire no matter which
        // surface is focused — previously only tabs and the chrome had a listener,
        // so Ctrl+H / Ctrl+, went dead the moment a menu or the address bar took
        // focus. getWindowByWebContents already resolves chrome, tabs AND overlays
        // to their window, so this one hook covers them all (and any added later).
        try { app.on('web-contents-created', (_e, wc) => this._routeShortcuts(wc)); }
        catch (e) { log.warn('window-manager', 'shortcut routing', e); }
    }
    /** Forward a webContents' keyboard input to its window's Shortcuts. Attached
     *  once per webContents; unknown contents (devtools, extension backgrounds)
     *  resolve to no window and are simply ignored. */
    _routeShortcuts(wc) {
        if (!wc || wc.__nsShortcutRouted)
            return;
        wc.__nsShortcutRouted = true;
        wc.on('before-input-event', (event, input) => {
            // Settings › Shortcuts recording a key from this page: it's the new
            // key, not a command (features/shortcuts.js recordingFrom).
            if (require('./shortcuts').recordingFrom === wc.id)
                return;
            try {
                // A guest inside a tab (the built-in PDF viewer) is no surface
                // of its own: its keys are the tab's, so Alt+Left still goes
                // back from inside a PDF.
                const windowRecord = this.getWindowByWebContents(wc)
                    || (wc.hostWebContents && this.getWindowByWebContents(wc.hostWebContents));
                windowRecord?.shortcuts?.handleInput(event, input);
            }
            catch (e) { log.debug('window-manager', 'route input', e); }
        });
        // The last surface you were EDITING in — the chrome or a tab, never a
        // menu or panel. The menu bar's Edit → Copy/Paste act on it: by the time
        // you click one, the menu itself holds focus (features/app-menu.js).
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
            // Modules that hold user preferences but must not depend on
            // Persistence (construction order) are fed from here, once.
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
    // ── Per-profile stores ────────────────────────────────────────────────────
    // Profile 1 keeps the legacy files (no migration); other spaces get their
    // own '-p<id>'-suffixed history/bookmark files.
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
    /** Clear every Space's history and past searches since `sinceMs` (0 = all). */
    async clearHistoryEverywhere(sinceMs) {
        const spaceIds = spaces.list().map(p => p.id);
        const cleared = await Promise.all(spaceIds.map(id => this._clearHistoryOf(id, sinceMs)));
        // Spaces deleted before their history went with them left files behind.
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
    /** A Space was deleted: its history and past searches go with it. */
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
    // Profile of the window owning `sender` (chrome, overlay, or tab wc).
    spaceIdOf(sender) {
        const windowRecord = this.getWindowByWebContents(sender);
        return windowRecord?.spaceId || '1';
    }
    // Switch a window to another workspace IN PLACE: repoint its
    // profile + history store, reveal that workspace's tabs, and tell the chrome
    // to filter the strip + refresh essentials/bookmarks/profile chip.
    switchSpace(windowRecord, id) {
        id = String(id);
        if (!windowRecord?.tabs || (windowRecord.spaceId || '1') === id)
            return;
        // A locked space opens only after Windows Hello / Touch ID says so
        // (features/space-lock.js); a failed or cancelled check stays put.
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
        /* A space carries its own theme, and this switch repoints the window's
           space in place — so the window now resolves to a different theme
           without anything having moved. Nothing else triggers that repaint,
           which is why a space's colours used to arrive only on the next
           unrelated theme change. */
        // Essential tiles show whether THIS space has a tab for them.
        try { windowRecord.tabs.sendEssentialTabs(); }
        catch (e) { log.debug('window-manager', 'switchSpace essentials', e); }
        try { require('./theme-runtime').repaintAll(this); }
        catch (e) { log.debug('window-manager', 'switchSpace theme', e); }
        try {
            windowRecord.window.webContents.send('workspace-switched', id);
            // These views are per-workspace — re-emit their change events so the
            // bookmark bar + Essentials reload for the new workspace.
            windowRecord.window.webContents.send('bookmarks-changed');
            windowRecord.window.webContents.send('essentials-changed');
        }
        catch (e) { log.debug('window-manager', 'switchSpace', e); }
        // Folders are per-workspace too. Without this the strip keeps the old
        // workspace's folders — and on the startup restore, which switches into
        // the saved workspace, they never appear at all.
        try { windowRecord.tabs.broadcastFolders(); }
        catch (e) { log.debug('window-manager', 'switchSpace', e); }
    }
    // Sidebar ⇄ top-strip, in one place so the Settings toggle, the ⌘⇧S shortcut
    // and the context-menu item all reflow identically: persist the choice, then
    // every window re-lays its chrome (renderer) and re-fits its page views.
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
        // Before Tabs, which listens for 'close' as well.
        this._saveWhenClosing(windowRecord);
        this._listenForWindowFocus(windowRecord);
        // Each window belongs to one profile: its tabs browse on that profile's
        // session and record into that profile's history/bookmarks.
        // A window never opens INTO a locked space (restore, a new window):
        // it starts in space 1 and the space asks when you go to it.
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
    /** Where a new window goes: as saved, or beside the last one. Null: nothing to go by. */
    _boundsForNewWindow(savedState) {
        // Restore saved size/position when there are no open windows
        const savedBounds = this.windows.size === 0
            ? (savedState?.normalBounds || savedState?.bounds || this.persistence.get('windowBounds'))
            : null;
        let restoredBounds = (savedBounds && savedBounds.width > 0 && savedBounds.height > 0)
            ? this._clampBoundsToDisplays(savedBounds)
            : null;
        // Another window is open: the new one takes ITS size, cascaded down and
        // right. The fixed sizes callers pass (800x600, 1000x700) are
        // only for when there is nothing to copy.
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
                    // Off the work area's edge, the cascade starts over at its corner.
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
        // (No appIcon.applyToWindow: there is one icon now, and `icon:` sets
        // it — setting it again decoded it twice per window.)
        return new BrowserWindow({
            width: restoredBounds ? restoredBounds.width : width,
            height: restoredBounds ? restoredBounds.height : height,
            ...(restoredBounds ? { x: restoredBounds.x, y: restoredBounds.y } : {}),
            // Hidden until ready-to-show: with a transparent background the
            // window would otherwise appear as an empty ghost at normal bounds
            // before the chrome paints (and before maximize/fullscreen apply).
            show: false,
            minWidth: 800,
            minHeight: 600,
            icon: path.join(__dirname, process.platform === 'win32' ? '../logo-win.png' : '../logo.png'),
            frame: process.platform === 'linux' ? true : false,
            titleBarStyle: process.platform === 'linux' ? 'default' : (process.platform === 'win32' ? 'hidden' : 'hiddenInset'),
            // Windows: the system's own caption buttons over the chrome's
            // top-right corner, so the maximize button offers Snap Layouts
            // (hand-drawn buttons can't). Coloured to the look and resized
            // with the tab-bar mode by theme-runtime.paintCaption.
            ...(process.platform === 'win32' ? { titleBarOverlay: require('./theme-runtime').captionOverlay(null, this.persistence?.get('tabBarSide')) } : {}),
            // Native auto-hide menu bar (revealed by Alt) only on LINUX, where the
            // window is framed and Electron can actually draw it. NOT on Windows:
            // the window is frameless so there is no bar to draw, and leaving
            // autoHideMenuBar on there makes Chromium hijack the Alt key to toggle
            // that invisible bar — eating the keypress and stealing focus, which is
            // exactly what broke the in-chrome Alt bar (it needs the raw Alt via
            // before-input-event). macOS uses the system menu bar.
            ...(process.platform === 'linux' ? { autoHideMenuBar: true } : {}),
            trafficLightPosition: trafficLights(this.persistence?.get('tabBarSide')),
            // macOS otherwise swallows the first click on a window that is not
            // key: it activates the window and the control never sees it. That
            // is the "I had to click twice" feeling when coming back from
            // another app, or after focus has moved into a page view. Browsers
            // deliver that first click, so this does too.
            acceptFirstMouse: true,
            // macOS: the NSVisualEffectView material shows through the
            // translucent chrome ([data-vibrancy]). Everywhere else the window
            // is grounded in the look's own shell colour, as the native build
            // paints its chrome view: no Mica (it tinted the shell a shade off
            // and showed the desktop through before the chrome painted), and
            // no fixed colour that is wrong for every light look. theme-runtime
            // repaints it when the look changes (paintWindowGround).
            ...(process.platform === 'darwin'
                ? { vibrancy: 'under-window', visualEffectState: 'active', backgroundColor: '#00000000' }
                : { backgroundColor: require('./theme-runtime').groundOf(null) || '#0e0e10' }),
            webPreferences: {
                preload: path.join(__dirname, "../preload/preload.js"),
                // The chrome UI loads only trusted local files, and its preload
                // must require the extension browser-action module from disk
                // (impossible in a sandboxed preload). Tabs stay sandboxed.
                sandbox: false,
                contextIsolation: true,
            }
        });
    }
    /** Input the window gets rather than its pages: gestures, mouse buttons, caption clicks. */
    _listenForWindowInput(window) {
        // Neither of these existed, so two habits that work in every other
        // browser silently did nothing here: the macOS swipe gesture, and the
        // back/forward buttons on a mouse (Windows/Linux).
        const navigate = (back) => {
            const windowRecord = this.getWindowByWebContents(window.webContents);
            const tabs = windowRecord?.tabs;
            if (!tabs)
                return;
            try { back ? tabs.goBack(tabs.activeTabIndex) : tabs.goForward(tabs.activeTabIndex); }
            catch (e) { log.debug('window-manager', 'navigate', e); }
        };
        // macOS three-finger swipe (System Settings → Trackpad → "Swipe between
        // pages"). The two-finger overscroll variant is a Chromium browser-side
        // feature Electron does not expose, so it stays unavailable.
        window.on('swipe', (_e, direction) => {
            if (direction === 'left')
                navigate(true);
            else if (direction === 'right')
                navigate(false);
        });
        // Mouse thumb buttons.
        // Fires when the mouse thumb buttons reach the WINDOW — the case where the
        // cursor is over the chrome. Over a PAGE the page view swallows
        // WM_APPCOMMAND before it gets here, so the tab preload also forwards the
        // buttons (ipc 'nav:mouse'); both routes call the same navigate().
        window.on('app-command', (e, cmd) => {
            if (cmd === 'browser-backward') { e.preventDefault?.(); navigate(true); }
            else if (cmd === 'browser-forward') { e.preventDefault?.(); navigate(false); }
        });
        // Windows: right-clicking a window-drag region (the top strip beside the
        // controls, the utility bar / omnibox) is treated by the OS as a caption
        // right-click and pops the native window system menu (Restore/Move/Size/
        // Close). We provide our own context menus, so suppress the OS one — this
        // event is Windows-only and never fires elsewhere.
        // …and offer ours instead: the same menu the tab bar's background gives,
        // at the point you clicked (the renderer picks it; it never sees the
        // click itself, the OS takes it).
        window.on('system-context-menu', (event) => {
            event.preventDefault();
            try {
                // The event's own point is in physical pixels of the window, not
                // the screen's; the pointer is where the click was.
                const cb = window.getContentBounds(), at = screen.getCursorScreenPoint();
                window.webContents.send('chrome-context-menu', { x: at.x - cb.x, y: at.y - cb.y });
            }
            catch (e) { log.debug('window-manager', 'system-context-menu', e); }
        });
        // A left click on a drag region (the tab strip beside the tabs, the
        // toolbar's empty space) is the OS's too — the page never gets it, so
        // "click outside to close" did nothing there and the app menu stayed
        // open. WM_NCLBUTTONDOWN reaches us before any drag: close the popups.
        if (process.platform === 'win32') {
            try {
                window.hookWindowMessage(0x00A1 /* WM_NCLBUTTONDOWN */, () => {
                    const windowRecord = this.getWindowByWebContents(window.webContents);
                    if (!windowRecord) return;
                    // Every popup (menu, downloads, extensions, …) — features/popup-dismiss.js.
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
    // First reveal happens only after the chrome has painted, at its final
    // state (restored bounds + maximize/fullscreen), so the drag regions in
    // the tab strip / toolbar are grabbable from the very first frame.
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
            // inactive: tab tear-off — focusing a new window mid-drag would
            // break mouse capture.
            /* deferShow: the window is built and loaded but stays hidden until
               someone reveals it — the first-launch splash uses this so the
               browser boots BEHIND the animation rather than after it. */
            if (options?.deferShow)
                return;
            try {
                options?.inactive ? window.showInactive() : window.show();
            }
            catch (e) { log.debug('window-manager', 'first show', e); }
            require('./startup-trace').done(); // first window shown: log the launch time
        });
        window.loadFile(resolveAppFile('renderer/Browser/index.html'));
        // Safety net: if the renderer never signals ready-to-show (load error),
        // don't leave the user with an invisible window.
        setTimeout(() => {
            try {
                // A deferred window is hidden on purpose; reveal() shows it.
                if (!window.isDestroyed() && !window.isVisible() && !options?.deferShow)
                    window.show();
            }
            catch (e) { log.debug('window-manager', 'late show', e); }
        }, 3000);
    }
    /** Debounced. */
    _saveBoundsWhenMoved(window) {
        let _saveBoundsTimer = null;
        const _saveBounds = () => {
            clearTimeout(_saveBoundsTimer);
            _saveBoundsTimer = setTimeout(() => {
                if (!window || window.isDestroyed())
                    return;
                // Maximise (Windows snap), fullscreen and minimise all fire a
                // resize/move too. Those states are recorded by their own handlers
                // (maximize/unmaximize/enter-full-screen/…); running here with
                // forceNormal would stamp isMaximized:false over them, so the
                // window reopened un-maximised. Only record NORMAL-state geometry.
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
    // If this is the last window, persist its bounds and tab state before it
    // closes. On Windows/Linux 'before-quit' fires after this window has
    // already been removed from the map, so savePrimaryState() finds no
    // primary window — this is the last reliable moment to save.
    _saveWhenClosing(windowRecord) {
        const { id: windowId, window } = windowRecord;
        window.on('close', () => {
            const { tabs } = windowRecord;
            this._persistWindowBounds(window);
            // Quitting already took the whole-session snapshot (savePrimaryState)
            // and froze it, so there is nothing to do here.
            // Alt+F4 closes twice (features/tabs.js holds the first): one is enough.
            if (this._quitting || tabs.closed)
                return;
            try {
                if (!tabs.records.size || tabs.isPrivateWindow)
                    return;
                if (this.windows.size === 1) {
                    // Closing the last window IS ending the session — and on
                    // Windows/Linux 'before-quit' arrives too late to see it.
                    this.persistence.saveWindowState(windowId, tabs.buildSerializableState());
                    this.persistence.flushStateSync();
                    this.persistence.freeze();
                }
                else {
                    // One window of several, closed by hand: the user threw it
                    // away, so it should not come back next launch — but it can
                    // come back from "Recently closed" this session.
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
    // Track focus order: most recently focused is considered primary for persistence
    _listenForWindowFocus(windowRecord) {
        const { id: windowId, window } = windowRecord;
        window.on('focus', () => {
            const { tabs } = windowRecord;
            this.lastFocusedWindowId = windowId;
            // Native widgets + the page's default colour scheme follow the focused
            // window's space theme mode.
            try { require('./theme-runtime').syncNativeTheme(this); }
            catch (e) { log.debug('window-manager', 'focus theme', e); }
            // Keyboard shortcuts (and the Alt menu bar) are delivered through
            // before-input-event, which fires only on the webContents that holds
            // keyboard focus. On a frameless window, coming back to it — or
            // clicking the title-bar drag region — can leave focus on the native
            // frame with NO webContents focused, so keys (Alt especially) go
            // nowhere and the user has to press twice. If nothing holds focus,
            // hand it to the active tab. Focusing the webContents (not a specific
            // element) shows no focus ring.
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
            // Determine the element under the cursor to enrich params for context decisions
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
            // The app's own menu; native only if the overlay cannot be shown.
            // At the click: params are in the chrome's coordinates, which are
            // the window's (the chrome fills it).
            if (overlayMenu.popup(this.getWindowByWebContents(window.webContents), template, params.x || 0, params.y || 0))
                return;
            const menu = Menu.buildFromTemplate(template);
            menu.popup({ window });
        });
    }
    /** What the window starts on, once its chrome can show it. */
    _openFirstPages(windowRecord, options, requestedSpace) {
        const { window, tabs, shortcuts, spaceId } = windowRecord;
        window.webContents.once('did-finish-load', () => {
            // Notify renderer if this is a private window
            if (options?.private) {
                window.webContents.send('set-private-window', true);
            }
            // Restore only once into the first opened window (if any state
            // exists), and only into a window of the profile the state was saved
            // under. A window created FOR a restore carries its slice with it.
            let state = options?.restoreState || null;
            if (!state && !options?.takeTab && !this.restored && this.persistence.hasState()) {
                const saved = this.persistence.loadAllWindowStates();
                state = saved[0] || null;
                this._pendingWindowStates = saved.slice(1);
            }
            // Drop any blank new-tab pages an earlier session persisted — an empty
            // "New tab" must never come back on load, even from an existing state file.
            if (state && Array.isArray(state.tabs))
                state.tabs = state.tabs.filter(t => t && t.url && t.url !== 'newtab');
            if (state && state.tabs && state.tabs.length > 0 && String(state.profile || '1') === requestedSpace) {
                try { this._restoreSession(windowRecord, state, spaceId); }
                catch (e) {
                    // A failed restore used to be silent, so a session that came
                    // back empty looked like the state file was simply missing.
                    log.error('window-manager', 'session restore failed', e);
                }
                this.restored = true;
                // The rest of last session's windows, once this one is up.
                this._restoreRemainingWindows();
            }
            else if (options?.takeTab?.(tabs)) {
                // It opened for a tab torn off another window, which is now here
                // (features/tab-move.js).
            }
            else if (Array.isArray(options?.urls) && options.urls.length) {
                // Several links at once ("Open all in new window" on a bookmark
                // folder), in order, the first one showing.
                let first = null;
                for (const u of options.urls) {
                    // A private window's tabs are private too ("Open all in
                    // new private window" on a bookmark folder).
                    const idx = tabs.createTab(null, first === null, !!options?.private);
                    tabs.loadUrl(idx, u);
                    if (first === null) first = idx;
                }
                if (first !== null) tabs.showTab(first);
            }
            else if (options?.url) {
                // Opened FOR a link ("open in new window"): the window starts on
                // that page rather than on the new-tab page.
                const idx = tabs.createTab(null, true, !!options?.private);
                tabs.loadUrl(idx, options.url);
            }
            else {
                // A fresh window opens on the new-tab page (P2 pivot). It used to
                // open with no tabs and raise the Palette, greeting you with a
                // dialog you hadn't asked for; now it lands on northstar://home.
                try { tabs.openInternalPage('home'); }
                catch (e) { log.debug('window-manager', 'open home', e); }
            }
            // The restore slot is now spent either way: a window opened LATER in
            // the session must not re-run the restore and clone another window's
            // tabs.
            this.restored = true;
            shortcuts.registerAllShortcuts();
            // The window has now resolved its final space, so re-assert the theme:
            // syncs nativeTheme to the space's mode, repaints every surface (so an
            // overlay created earlier isn't left in the stock palette) and pushes
            // the colour scheme onto restored tabs.
            try { require('./theme-runtime').repaintAll(this); }
            catch (e) { log.debug('window-manager', 'startup theme', e); }
        });
    }
    /** Rebuild a saved window's folders and tabs. `spaceId`: the space the window was opened in. */
    _restoreSession(windowRecord, state, spaceId) {
        const { tabs } = windowRecord;
        // Rebuild every workspace's tabs (each tagged with its own
        // workspace + container); only the active workspace's show.
        // Folders first: a tab only joins one that exists.
        if (Array.isArray(state.folders) && state.folders.length) {
            tabs.folders = state.folders.map(f => ({ ...f }));
            let maxSeq = 0;
            for (const f of tabs.folders) { const n = parseInt(String(f.id).replace(/^f/, '')); if (n > maxSeq) maxSeq = n; }
            tabs._folderSeq = maxSeq + 1;
        }
        const tabKeys = this._addSavedTabs(tabs, state.tabs);
        // The chrome may not be listening yet; say the user's own
        // names and icons again once it is.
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
            activeSpace = spaceId; // last session ended in a locked space
        if (activeSpace !== spaceId) {
            tabs.spaceId = activeSpace;
            windowRecord.spaceId = activeSpace;
            tabs.history = this.historyFor(activeSpace);
        }
        // Restore assigns folders straight onto the Tabs instance, so
        // nothing tells the chrome about them: its own init fetch runs
        // against the pre-restore workspace and comes back empty, and
        // restored folders never appear. Push them once it can listen.
        try {
            const wc = windowRecord.window.webContents;
            if (wc.isLoading())
                wc.once('did-finish-load', () => { try { tabs.broadcastFolders(); } catch (e) { log.debug('window-manager', 'restored folders', e); } });
            else
                tabs.broadcastFolders();
        }
        catch (e) { log.debug('window-manager', 'restored folders', e); }
        // Focus the saved active tab if it's in the active workspace,
        // else the active workspace's first tab.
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
            // With the last window the app itself goes (except on a Mac), and
            // Electron takes the pages down in its own order.
            if (!this._quitting && (this.windows.size || process.platform === 'darwin')) {
                tabs.windowClosed();
                for (const view of overlayViewsOf(windowRecord)) {
                    try { view.webContents?.close(); }
                    catch (e) { log.debug('window-manager', 'closing a panel', e); }
                }
            }
            // Forget every remembered lookup; the closed window's contents
            // must never resolve again (getWindowByWebContents re-validates
            // anyway, this just drops the stale entries at once).
            this._windowByWebContents = new WeakMap();
            // If other windows remain, move focus to the most recently focused one (or any)
            if (this.windows.size > 0) {
                // Micro-UX tweak: only bring a window forward if one of ours isn't already focused
                const focused = BrowserWindow.getFocusedWindow();
                if (!focused) {
                    const next = this.getMostRecentlyFocusedWindow() || this.getPrimaryWindow() || Array.from(this.windows.values())[0];
                    if (next && next.window && !next.window.isDestroyed()) {
                        try {
                            next.window.show();
                            next.window.focus();
                            // Ensure the active tab's webContents receives focus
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
                // After a window closes, persist bounds from the remaining primary window.
                this._persistPrimaryWindowBounds();
            }
        });
    }
    /* Show a window created with `deferShow` — the first-launch splash builds
       the browser behind its animation and reveals it when the animation ends.
       Idempotent: a window already visible is left alone. */
    reveal(windowRecord) {
        const w = windowRecord?.window;
        if (!w || w.isDestroyed() || w.isVisible())
            return false;
        try { w.show(); w.focus(); return true; }
        catch (e) { log.debug('window-manager', 'reveal', e); return false; }
    }
    /* The window a webContents belongs to: its chrome, an overlay, a popup or
       a tab. This runs on every keystroke (_routeShortcuts) and on most IPC
       calls, so a hit is remembered per webContents. The remembered window is
       not trusted blindly: it must still be open and still own the
       webContents by the same checks the full scan uses (_ownsWebContents), so a tab
       that moved or an overlay that was replaced falls through to the scan.
       The overlay registry stays the single source of truth (invariant 4). */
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
    /** Register a satellite window record ({ satellite: true, window, appView,
     *  spaceId }); it is dropped when its window closes. */
    addSatellite(windowRecord) {
        if (!windowRecord?.window)
            return;
        this.satellites.add(windowRecord);
        windowRecord.window.once('closed', () => this.satellites.delete(windowRecord));
    }
    /** Does `webContents` belong to `windowRecord`? The checks, in scan order. */
    _ownsWebContents(windowRecord, webContents) {
        if (windowRecord.window.webContents === webContents)
            return true;
        // A satellite's one page (an installed site app).
        if (windowRecord.appView && windowRecord.appView.webContents === webContents)
            return true;
        // Any overlay view (menu, panel, prompt, split/glance furniture)
        // resolves to its window through the ONE shared set — see
        // features/overlay-registry.js. Previously every view was named
        // here AND in Tabs.raiseFloatingViews, and the two drifted.
        if (isOverlayOf(windowRecord, webContents))
            return true;
        // A popup opened by a page in this window (window.open) has no
        // chrome of its own; resolve it to its opener.
        if (windowRecord.popups && [...windowRecord.popups].some(w => !w.isDestroyed?.() && w.webContents === webContents))
            return true;
        // And the tabs themselves — a tab's own WebContentsView resolves to
        // its window. (This is the branch the overlay-registry refactor must
        // not drop: without it a page cannot resolve its window for
        // permissions, context menus, downloads.)
        return this._isTabOf(windowRecord, webContents);
    }
    /** Is `webContents` one of `windowRecord`'s tab views? */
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
    // Most recently focused window, if still open
    getMostRecentlyFocusedWindow() {
        if (this.lastFocusedWindowId !== null) {
            const win = this.windows.get(this.lastFocusedWindowId);
            if (win)
                return win;
        }
        return null;
    }
    // Primary window for persistence is the most recently focused; fallback to oldest
    getPrimaryWindow() {
        const recent = this.getMostRecentlyFocusedWindow();
        if (recent)
            return recent;
        if (this.windows.size === 0)
            return null;
        const entries = Array.from(this.windows.entries()).sort((a, b) => a[0] - b[0]);
        return entries[0][1] || null;
    }
    /** Rebuild saved tabs (Tabs.buildSerializableState rows) at the end of the
     *  strip, unloaded. Returns their indexes, in the same order. */
    _addSavedTabs(tabs, saved) {
        return saved.map(row => tabRecord.open(tabs, row, { as: 'restore' }));
    }
    /** The windows an unexpected close lost (features/session-recovery.js): the
     *  first into `windowRecord`, which is already up, the rest as windows of their own. */
    reopenLostWindows(windowRecord, windows) {
        const [state, ...rest] = windows;
        const tabs = windowRecord.tabs;
        // An untouched new-tab page gives way, as it does for a restored session.
        const here = tabs.tabsInSpace(tabs.spaceId);
        const blank = here.length === 1 && tabs.tab(here[0])?.url === 'home' ? here[0] : null;
        // Usually its folders are still there (they are saved with the pinned
        // tabs), under their own numbers: match them by name.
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
    /** Re-open the other windows from last session, offset so they don't stack. */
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
    /**
     * Quit path: record EVERY open window, synchronously, so the whole session
     * comes back. Also flips `_quitting`, which tells each window's 'close'
     * handler to keep its slice instead of dropping it (a window closed by hand
     * during a session is meant to be gone; one closed by quitting is not).
     */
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
            this.persistence.freeze(); // teardown must not rewrite the snapshot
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