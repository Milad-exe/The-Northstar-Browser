'use strict';
// makes a window, listens to it and opens its first pages
// mixed into WindowManager, `this` is the WindowManager instance
const { BrowserWindow, Menu, screen } = require('electron');
const { resolveAppFile } = require('../../app-paths');
const path = require('path');
const Tabs = require('../tabs');
const Shortcuts = require('../shortcuts');
const trafficLights = require('./traffic-lights');
const contextMenu = require('../window-context-menu');
const log = require('../log');
const { isSafeExternal } = require('../url-security');
const overlayMenu = require('../overlay-menu');
const { setTabsOnTop } = require('../overlay-bounds');

module.exports = {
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
        const spaceId = require('../space-lock').safeSpace(requestedSpace);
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
    },
    _buildWindow(width, height, restoredBounds) {
        return new BrowserWindow({
            width: restoredBounds ? restoredBounds.width : width,
            height: restoredBounds ? restoredBounds.height : height,
            ...(restoredBounds ? { x: restoredBounds.x, y: restoredBounds.y } : {}),
            // or you see an empty window before the chrome has painted
            show: false,
            minWidth: 800,
            minHeight: 600,
            icon: path.join(__dirname, process.platform === 'win32' ? '../../logo-win.png' : '../../logo.png'),
            frame: process.platform === 'linux' ? true : false,
            titleBarStyle: process.platform === 'linux' ? 'default' : (process.platform === 'win32' ? 'hidden' : 'hiddenInset'),
            // real caption buttons, so hovering maximize shows Snap Layouts. painted by paintCaption
            ...(process.platform === 'win32' ? { titleBarOverlay: require('../theme-runtime').captionOverlay(null, this.persistence?.get('tabBarSide')) } : {}),
            // Linux only. on Windows there's no frame to draw it in, and the engine
            // would still eat the Alt key
            ...(process.platform === 'linux' ? { autoHideMenuBar: true } : {}),
            trafficLightPosition: trafficLights(this.persistence?.get('tabBarSide')),
            // macOS uses the first click just to activate the window, this passes it on
            acceptFirstMouse: true,
            // transparent on macOS for the blur, elsewhere the theme's color.
            // paintWindowGround updates it
            ...(process.platform === 'darwin'
                ? { vibrancy: 'under-window', visualEffectState: 'active', backgroundColor: '#00000000' }
                : { backgroundColor: require('../theme-runtime').groundOf(null) || '#0e0e10' }),
            webPreferences: {
                preload: path.join(__dirname, "../../preload/preload.js"),
                // the preload requires a module from disk, a sandboxed one can't. tabs stay sandboxed
                sandbox: false,
                contextIsolation: true,
            }
        });
    },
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
                    try { require('../popup-dismiss').dismissAll(windowRecord); }
                    catch (e) { log.debug('window-manager', 'caption click: popups', e); }
                    try { require('../overlay-menu').hide(windowRecord); }
                    catch (e) { log.debug('window-manager', 'caption click: overlay menu', e); }
                });
            }
            catch (e) { log.warn('window-manager', 'could not watch caption clicks', e); }
        }
    },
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
    },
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
            require('../startup-trace').done();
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
    },
    // the last focused window is the one we save as primary
    _listenForWindowFocus(windowRecord) {
        const { id: windowId, window } = windowRecord;
        window.on('focus', () => {
            const { tabs } = windowRecord;
            this.lastFocusedWindowId = windowId;
            try { require('../theme-runtime').syncNativeTheme(this); }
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
    },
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
    },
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
            try { require('../theme-runtime').repaintAll(this); }
            catch (e) { log.debug('window-manager', 'startup theme', e); }
        });
    },
};
