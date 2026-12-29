const { WebContentsView, Menu } = require('electron');
const { resolveAppFile, isAppFileUrl } = require('../app-paths');
const log = require('./log');
const { TabSleeper } = require('./tabs/sleep');
const { PageTint } = require('./tabs/page-tint');
const { overlayViewsOf } = require('./overlay-registry');
const overlayMenu = require('./overlay-menu');
const i18n = require('./i18n');
const preloadForPage = require('./tabs/preload-for-page');
const pageGround = require('./tabs/page-ground');
const UserAgent = require('./user-agent');
const containers = require('./containers');
const spaces = require('./spaces');
const contextMenu = require('./tab-context-menu');
const NavigationHistory = require('./navigation-history');
const FindDialogManager = require('./find-dialog');
const lifecycle = require('./lifecycle');
const extensions = require('./extensions');
const tabRecord = require('./tabs/tab-record');
const { hooksOf } = require('./tabs/live-page');
// the renderer's own clamp. if the two disagree the page covers the sidebar's resize handle
const { clampSidebarWidth, mergeOrder } = require('../renderer/lib/util');
const privateSessions = require('./private-session');
const { INTERNAL_PAGES, parseNorthstarUrl, parseInternalToken } = require('./tabs/internal-page');

class Tabs {
    mainWindow;
    history;
    persistence;
    navigationHistory;
    findDialog;
    shortcuts;
    windowManager;
    records; // tab index -> tab record
    tabOrder; // indexes, in strip order
    activeTabIndex;
    nextTabIndex;
    isPrivateWindow;
    closedTabHistory; // for "Reopen closed tab"
    allowClose;
    closePreventionActive;
    isHtmlFullScreen; // the page asked for it
    htmlFullScreenRequested;
    userFullScreenActive; // F11 or the green button
    bookmarkBarHeight;
    saveTimer;
    _pendingPrevActive; // tab to go back to when a background tab closes
    constructor(mainWindow, History, Persistence, options = {}) {
        this.mainWindow = mainWindow;
        // id of this window in the session file, only has to be unique per run
        this.windowKey = options.windowKey ?? 0;
        this.history = History;
        this.persistence = Persistence || null;
        this.navigationHistory = new NavigationHistory();
        this.findDialog = FindDialogManager.getInstance().createDialog(mainWindow);
        this.shortcuts = null;
        this.records = new Map();
        // frees tabs you haven't used for a while
        this.sleeper = new TabSleeper(this);
        this.pageTint = new PageTint(this);
        this.sleeper.start();
        this.autoReload = new (require('./tabs/auto-reload').AutoReloader)(this);
        // off by default
        this.archiver = new (require('./tabs/archive').TabArchiver)(this);
        this.archiver.start();
        this.tidier = new (require('./tabs/tidy').TabTidier)(this);
        // sleep.js checks this, tabs that can show notifications don't sleep
        this.sitePermissions = require('./site-permissions');
        // -1 = no tab yet
        this.activeTabIndex = -1;
        this.nextTabIndex = 0;
        this.allowClose = false;
        this.closePreventionActive = false;
        this.isHtmlFullScreen = false;
        this.htmlFullScreenRequested = false;
        this.userFullScreenActive = false;
        this.nextContainerId = 1;
        this.isPrivateWindow = options?.private ?? false;
        // px, clamped to the window size, so it's worked out again on resize
        this.sidebarWidth = this._computeSidebarWidth();
        this.sidePanelWidth = 0; // set while an extension's side panel is open
        // space this window shows, tabs from other spaces stay loaded but hidden
        this.spaceId = options?.space ? String(options.space) : '1';
        this.folders = []; // [{ id, name, collapsed, space }]
        this._folderSeq = 1;
        this.splitPair = null; // [first, second] while split
        this.splitOrient = 'row'; // 'row' = side by side, 'col' = stacked
        this.splitRatio = 0.5; // share of the first pane
        this.splitDivider = null;
        this.splitHandles = [null, null]; // to move a pane, one each
        this.splitDrop = null; // shown while a tab is dragged
        this.glanceView = null;
        this.glanceBackdrop = null;
        this.glanceBar = null;
        this.glanceUrl = null;
        this.sidebarCompact = false; // sidebar hidden, page uses the full width
        this.tabOrder = [];
        this.closedTabHistory = [];
        this.mainWindow.on('resize', () => {
            // the limit depends on the window size, so send the new width if it changed
            // or the page ends up over the resize handle
            const w = this._computeSidebarWidth();
            if (w !== this.sidebarWidth) {
                this.sidebarWidth = w;
                try { this.mainWindow.webContents.send('sidebar-width-changed', w); }
                catch (e) { log.debug('tabs', 'resize sidebar-width', e); }
            }
            this.resizeAllTabs();
        });
        this.mainWindow.on('enter-full-screen', () => {
            if (!this.isHtmlFullScreen)
                this.userFullScreenActive = true;
        });
        this.mainWindow.on('leave-full-screen', () => {
            // read it before it's reset. true = the page asked for full screen, so it cleans up itself
            // clicking YouTube's button here too would put it back into full screen on macOS
            const wasHtmlRequested = this.htmlFullScreenRequested;
            this.userFullScreenActive = false;
            this.isHtmlFullScreen = false;
            this.pageFullScreen = false;
            this.htmlFullScreenRequested = false;
            this.resizeAllTabs();
            if (!wasHtmlRequested) {
                // the user left full screen, so YouTube doesn't know yet
                this.records.forEach(({ view: tab }) => {
                    if (tab && tab.webContents) {
                        tab.webContents.executeJavaScript('if (document.fullscreenElement) document.exitFullscreen();').catch((e) => log.warn('tabs', 'exit page fullscreen', e));
                        this.applyYouTubeExitFullscreen(tab);
                    }
                });
            }
        });
        this.mainWindow.on('close', (event) => {
            if (this.records.size > 0 && !this.allowClose) {
                // closed by the OS (Alt+F4, taskbar etc.), the state is already saved, so allow it
                event.preventDefault();
                this.allowClose = true;
                setImmediate(() => {
                    try {
                        if (!this.mainWindow.isDestroyed())
                            this.mainWindow.close();
                    }
                    catch (e) { log.debug('tabs', 'constructor', e); }
                });
            }
        });
        const originalClose = this.mainWindow.close.bind(this.mainWindow);
        const originalDestroy = this.mainWindow.destroy.bind(this.mainWindow);
        this.mainWindow.close = () => {
            if (this.records.size > 0 && !this.allowClose) {
                return;
            }
            const result = originalClose();
            this.allowClose = false;
            return result;
        };
        this.mainWindow.destroy = () => {
            if (this.records.size > 0 && !this.allowClose) {
                return;
            }
            return originalDestroy();
        };
    }
    _getPrivateSession() {
        return privateSessions.createTabSession();
    }
    // `blank` loads an empty page before anything listens
    _buildPageView(url, { makePrivate = false, container = null, workspace: space = this.spaceId, blank = false } = {}) {
        const webPrefs = {
            autoplayPolicy: 'user-gesture-required',
            preload: preloadForPage(url),
            contextIsolation: true,
            nodeIntegration: false,
            // macOS rubber band scrolling, off by default in Electron
            scrollBounce: true,
            // open a file dropped on the page, off by default in Electron
            navigateOnDragDrop: true,
        };
        if (makePrivate) {
            webPrefs.session = this._getPrivateSession();
            webPrefs.v8CacheOptions = 'none'; // no bytecode cache on disk for private tabs
        }
        else if (container) {
            webPrefs.session = containers.getSession(container);
        }
        else {
            // the tab's own space, a restore also creates tabs for other spaces
            webPrefs.session = spaces.sessionFor(space);
        }
        const tab = new WebContentsView({ webPreferences: webPrefs });
        try { tab.setBorderRadius(this._pageRadius()); } catch (e) { log.debug('tabs', 'page corners', e); }
        if (makePrivate) {
            tab.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
            tab.privateSession = webPrefs.session; // deleted when the tab closes
        }
        this.mainWindow.contentView.addChildView(tab);
        if (blank)
            this._loadBlank(tab);
        this.raiseFloatingViews();
        tab.setVisible(false);
        UserAgent.setupTab(tab);
        this._applyTabBackground(tab, url || 'newtab');
        // private tabs are hidden from extensions
        if (!makePrivate)
            extensions.addTab(tab.webContents, this.mainWindow);
        this._watchPageMenu(tab);
        tab.setBounds(this.getTabBounds());
        return tab;
    }
    _watchPageMenu(tab) {
        hooksOf(tab).on('context-menu', async (_event, params) => {
            let menuParams = params;
            if (params?.linkURL) {
                try {
                    await tab.webContents.executeJavaScript('try { const s = window.getSelection && window.getSelection(); if (s) s.removeAllRanges(); } catch {}', true);
                }
                catch (e) { log.debug('tabs', 'page menu selection', e); }
                menuParams = { ...params, selectionText: '' };
            }
            const contextMenuInstance = new contextMenu(tab, menuParams, this);
            const template = contextMenuInstance.getTemplate();
            // ours, or the native one if it can't be shown
            // it's only half the page in a split, and a glance floats in the middle
            const bounds = tab.getBounds();
            if (overlayMenu.popup(this.getWindowRecord(), template,
                bounds.x + (params.x || 0), bounds.y + (params.y || 0)))
                return;
            const menu = Menu.buildFromTemplate(template);
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
                menu.popup({ window: this.mainWindow });
            }
        });
    }
    // a view can't change session, so make new views for the space's tabs
    // same index, so position, folder, pin and history stay. private and container tabs are skipped
    rebindSpaceSession(spaceId) {
        const space = String(spaceId || this.spaceId);
        const sess = spaces.sessionFor(space);
        let n = 0;
        for (const idx of this.tabsInSpace(space)) {
            const old = this.tab(idx)?.view;
            const url = this.tab(idx)?.url || '';
            if (!old || old.isPrivate || this.tab(idx)?.container || !/^https?:/i.test(url))
                continue;
            try { if (old.webContents.session === sess) continue; }
            catch (e) { log.debug('tabs', 'rebind: session', e); }
            const title = this.computeDisplayTitleFor(idx) || old.lazyTitle || url;
            const wasActive = idx === this.activeTabIndex;
            const tab = this._buildPageView(url, { workspace: space });
            tab.isPrivate = false;
            tab.containerId = null;
            tab.lazyLoaded = false;
            tab.lazyTitle = title;
            this.updateTab(idx, { view: tab });
            this.setupTabListeners(idx, tab);
            this._watchTitle(idx, tab);
            try { this.mainWindow.contentView.removeChildView(old); }
            catch (e) { log.debug('tabs', 'rebind: detach', e); }
            try { old.webContents.close(); }
            catch (e) { log.debug('tabs', 'rebind: close', e); }
            if (wasActive) {
                tab.lazyLoaded = true;
                try { tab.webContents.loadURL(url); }
                catch (e) { log.warn('tabs', 'rebind: reload', e); }
                tab.setVisible(true);
            }
            n++;
        }
        if (n) this.raiseFloatingViews();
        log.info('tabs', `space ${space}: ${n} tab(s) moved to its new profile`);
        return n;
    }
    setWindowManager(windowManager) {
        this.windowManager = windowManager;
    }
    getWindowRecord() {
        if (!this.windowManager)
            return null;
        return this.windowManager.getWindowByWebContents(this.mainWindow.webContents);
    }
    raiseFloatingViews() {
        const windowRecord = this.getWindowRecord();
        if (!windowRecord?.window?.contentView)
            return;
        const content = windowRecord.window.contentView;
        const overlays = [...overlayViewsOf(windowRecord)];
        // skip it if the order is right already, adding a view again is slow and this runs all the time
        try {
            const kids = content.children;
            const tail = kids.slice(kids.length - overlays.length);
            if (overlays.length && tail.length === overlays.length && tail.every((v, i) => v === overlays[i]))
                return;
        }
        catch (e) { log.debug('tabs', 'raiseFloatingViews check', e); }
        for (const view of overlays) {
            try {
                content.removeChildView(view);
                content.addChildView(view);
            }
            catch (e) { log.debug('tabs', 'raiseFloatingViews', e); }
        }
    }
    setShortcuts(shortcuts) {
        this.shortcuts = shortcuts;
    }

    static SHELL_PAD = 8;
    static SIDEBAR_W = 256;
    static SIDEBAR_MAX = 460;
    // same as the padding in Browser/window.css
    static SHELL_TOP = 6;
    // has to match --bar-h, --tabstrip-h and --frame-* in themes.css and ui.css

    static UTILITY_BAR_H = 40;
    static TAB_BAR_H = 36;
    // --frame-pad and --frame-radius
    static FRAME_PAD = 6;
    static FRAME_RADIUS = 10;

    // 0 in full screen
    _pageRadius() {
        const fs = this.isHtmlFullScreen || this.pageFullScreen || (this.mainWindow && this.mainWindow.isSimpleFullScreen && this.mainWindow.isSimpleFullScreen());
        return fs ? 0 : Tabs.FRAME_RADIUS;
    }

    // depends on the window size, so read the saved width again every time
    _computeSidebarWidth() {
        const raw = Math.round(Number(this.persistence?.get('sidebarWidth')) || Tabs.SIDEBAR_W);
        let winW = 0;
        try { winW = this.mainWindow.getContentBounds().width; }
        catch (e) { log.debug('tabs', '_computeSidebarWidth', e); }
        return clampSidebarWidth(raw, winW);
    }

    getTabBounds() {
        const contentBounds = this.mainWindow.getContentBounds();
        // F11 hides the sidebar and toolbar too
        if (this.mainWindow && (this.isHtmlFullScreen || this.pageFullScreen || this.mainWindow.isSimpleFullScreen())) {
            return { x: 0, y: 0, width: contentBounds.width, height: contentBounds.height };
        }
        const frame = Tabs.FRAME_PAD;
        // the page gets narrower, the panel doesn't cover it
        const rightInset = this.sidePanelWidth || 0;
        // sidebar on the left, the toolbar and page next to it
        if ((this.persistence?.get('tabBarSide') ?? 'side') !== 'top') {
            const yOffset = Tabs.UTILITY_BAR_H + Tabs.SHELL_TOP + (this.bookmarkBarHeight || 0);
            const leftInset = this.isCompactLayout() ? frame : this.sidebarWidth;
            let width = contentBounds.width - leftInset - frame - rightInset;
            let height = contentBounds.height - yOffset - frame;
            if (width < 0)
                width = 0;
            if (height < 0)
                height = 0;
            return { x: leftInset, y: yOffset, width: Math.floor(width), height: Math.floor(height) };
        }
        // strip + toolbar + bookmark bar (if shown), then the page
        // has to match html[data-tabbar="top"] #content-area in Browser/window.css
        const yOffset = Tabs.TAB_BAR_H + Tabs.UTILITY_BAR_H
            + Tabs.SHELL_TOP + (this.bookmarkBarHeight || 0);
        let width = contentBounds.width - frame * 2 - rightInset;
        let height = contentBounds.height - yOffset - frame;
        if (width < 0)
            width = 0;
        if (height < 0)
            height = 0;
        return { x: frame, y: yOffset, width: Math.floor(width), height: Math.floor(height) };
    }
    // when the focused tab goes away nothing has the focus, and shortcuts stop working
    _focusChromeWhenEmpty() {
        this._refreshPageDialog();
        try {
            if (!this.mainWindow.isDestroyed() && this.activeTabIndex === -1)
                this.mainWindow.webContents.focus();
        }
        catch (e) { log.debug('tabs', 'focus chrome when empty', e); }
    }
    _refreshPageDialog() {
        lifecycle.emit('page-card-changed', { tabs: this });
    }
    showTab(index) {
        // the next tab opened from it goes right after it again
        if (this._openerChain && index !== this._openerChain.opener)
            this._openerChain = null;
        this.closeGlance();
        // it belongs to the tab it was opened on
        if (this.findDialog?.view && this.findDialog.activeTab !== this.tab(index)?.view)
            this.findDialog.close(false);
        setImmediate(() => this.sendEssentialTabs());
        if (this.splitPair && !this.splitPair.includes(index))
            this._clearSplit();
        // only hide the visible ones, hiding every tab on each switch adds up
        this.records.forEach(({ view: tab }, i) => {
            if (i === index)
                return;
            try { if (tab.getVisible && !tab.getVisible()) return; }
            catch (e) { log.debug('tabs', 'showTab visible', e); }
            tab.setVisible(false);
        });
        if (this.records.has(index)) {
            const tab = this.tab(index)?.view;
            // it wasn't resized while hidden
            tab.setBounds(this.getTabBounds());
            try { tab.setBorderRadius(this._pageRadius()); } catch (e) { log.debug('tabs', 'showTab', e); }
            tab.setVisible(true);
            pageGround.turnWhiteSoon(tab); // it couldn't paint while it was hidden
            this._emulateColorScheme(tab, this._colorSchemeMode());
            this.updateTab(this.activeTabIndex, { lastActive: Date.now() });
            this.updateTab(index, { lastActive: Date.now() });
            this.tidier.seen.delete(index);
            if (tab.slept)
                this.sleeper.wake(tab);
            if (tab.mutedUntilShown) {
                tab.mutedUntilShown = false;
                try {
                    tab.webContents.audioMuted = false;
                }
                catch (e) { log.debug('tabs', 'showTab', e); }
            }
            tab.bgHoldMedia = false;
            // createTab has already changed activeTabIndex, so use the one it remembered
            const prevActiveIndex = (this._pendingPrevActive !== undefined)
                ? this._pendingPrevActive : this.activeTabIndex;
            this._pendingPrevActive = undefined;
            this.activeTabIndex = index;
            lifecycle.emit('tab-shown', { tabs: this, prevIndex: prevActiveIndex, index });
            if (tab.lazyLoaded === false) {
                tab.lazyLoaded = true;
                const lazyUrl = this.tab(index)?.url;
                const internal = parseInternalToken(lazyUrl);
                if (internal) {
                    // load the file, 'history' or 'settings/x' isn't a url
                    const page = INTERNAL_PAGES[internal.type];
                    tab.webContents.loadFile(resolveAppFile(page.file), internal.section ? { hash: internal.section } : undefined);
                }
                else if (lazyUrl && lazyUrl !== 'newtab' && !isAppFileUrl(lazyUrl)) {
                    tab.webContents.loadURL(lazyUrl);
                }
                else {
                    const isPrivTab = this.tab(index)?.private;
                    this._loadBlank(tab);
                }
            }
            else if (tab.needsReloadForFocusMode) {
                tab.needsReloadForFocusMode = false;
                tab.needsReloadForShortform = false;
                tab.webContents.reload();
            }
            else if (tab.needsReloadForShortform) {
                tab.needsReloadForShortform = false;
                tab.webContents.reload();
            }
            const currentUrl = this.tab(index)?.url || '';
            this.mainWindow.webContents.send('tab-switched', {
                index: index,
                url: currentUrl === 'newtab' ? '' : currentUrl,
                totalTabs: this.records.size
            });
            this.sendNavigationUpdate(index);
            this._refreshPageDialog();
            try {
                this.sendLoadingState(index, tab.webContents.isLoading());
            }
            catch (e) { log.debug('tabs', 'prevActiveIndex', e); }
            try {
                this.mainWindow.webContents.send('media-state', { index, playing: !!tab.hasPlayingMedia });
                if (this.tab(index)?.reading) {
                    this.mainWindow.webContents.send('reader-state', { index, active: true, available: true });
                }
                else {
                    this.detectReaderable(index, tab);
                }
            }
            catch (e) { log.debug('tabs', 'prevActiveIndex', e); }
            this.updateWindowTitle(index);
            extensions.tabShown(this);
            tab.webContents.focus();
            this.raiseFloatingViews();
        }
        if (this.splitPair && this.splitPair.includes(index))
            this._layoutSplit();
    }
    loadUrl(index, url) {
        // our pages open in a new tab, except if this one is blank
        // handles northstar:// urls and the tokens a restore returns ('history', 'settings/...')
        const internal = parseNorthstarUrl(url) || parseInternalToken(url);
        // this one can load in any tab
        if (internal?.type === 'home' && this.records.has(index)) {
            this.navigationHistory.addEntry(index, 'home');
            this._loadNewTabPage(index);
            return;
        }
        if (internal) {
            this.activeTabIndex = index;
            const blank = this.tab(index)?.url === 'newtab';
            this.openInternalPage(internal.type, internal.section, blank);
            return;
        }
        // or the website would get this tab's privileged preload
        if (this.tab(index)?.view?.pageType) {
            this.openUrlInNormalTab(index, url);
            return;
        }
        if (this.records.has(index)) {
            const tab = this.tab(index)?.view;
            tab.slept = false; // loading wakes it up
            // a page that loads takes the focus even when hidden, so give it back
            if (index !== this.activeTabIndex)
                this._keepFocusFrom(tab.webContents);
            tab.webContents.loadURL(url);
            this.updateTab(index, { url });
            let tempTitle = url;
            try {
                tempTitle = new URL(url).hostname;
            }
            catch (e) { log.debug('tabs', 'loadUrl', e); }
            tab.lazyTitle = tempTitle;
            this.sendTabUpdate(index, tab, url, tempTitle);
            this.navigationHistory.addEntry(index, url);
            this.saveStateDebounced();
            setTimeout(() => {
                this.sendNavigationUpdate(index);
            }, 200);
        }
    }
    // the url a crash or error page is shown for, else null
    _standInFor(tab) {
        try {
            const cur = tab?.webContents?.getURL?.() || '';
            if (!isAppFileUrl(cur) || !/\/renderer\/(Error|Crashed)\/index\.html/i.test(cur))
                return null;
            const failed = new URL(cur).searchParams.get('url') || '';
            return /^(https?|file):/i.test(failed) ? failed : null;
        }
        catch (e) { log.debug('tabs', 'standInFor', e); return null; }
    }
    // unless the user switched to it in the meantime
    _keepFocusFrom(wc) {
        let holder = null;
        try { holder = require('electron').webContents.getFocusedWebContents(); }
        catch (e) { log.debug('tabs', 'keepFocus: holder', e); }
        if (!holder || holder === wc)
            return;
        // the event fires before the focus has really moved, so doing it right away gets undone
        const giveBack = () => setTimeout(() => {
            try {
                const active = this.tab(this.activeTabIndex)?.view;
                if (active?.webContents === wc || holder.isDestroyed() || wc.isDestroyed() || !wc.isFocused())
                    return;
                holder.focus();
            }
            catch (e) { log.debug('tabs', 'keepFocus: give back', e); }
        }, 0);
        wc.on('focus', giveBack);
        setTimeout(() => {
            try { if (!wc.isDestroyed()) wc.removeListener('focus', giveBack); }
            catch (e) { log.debug('tabs', 'keepFocus: stop', e); }
        }, 3000);
    }
    // the user picked "Stay", so show the page's own url, title and history again
    revertToCommitted(index) {
        const tab = this.tab(index)?.view;
        const wc = tab?.webContents;
        if (!wc || wc.isDestroyed())
            return;
        const committed = wc.getURL();
        const shown = this.tab(index)?.url;
        // our pages and error pages have their own entry
        if (!/^(https?|file):/i.test(shown || '') || shown === committed)
            return;
        if (!committed || committed === 'about:blank' || /\/renderer\/NewTab\/index\.html/.test(committed)) {
            // it was still blank
            const token = committed && committed !== 'about:blank' ? 'home' : 'newtab';
            this.navigationHistory.abandonCurrent(index, shown);
            this.updateTab(index, { url: token });
            tab.lazyTitle = null;
            this.sendTabUpdate(index, tab, token, i18n.t('chrome.newTab'));
            this.sendNavigationUpdate(index);
            this.saveStateDebounced();
            return;
        }
        if (isAppFileUrl(committed) || !/^(https?|file):/i.test(committed))
            return;
        this.navigationHistory.abandonCurrent(index, shown);
        this.updateTab(index, { url: committed });
        tab.lazyTitle = null;
        this.sendTabUpdate(index, tab, committed, wc.getTitle());
        this.sendNavigationUpdate(index);
        this.saveStateDebounced();
    }
    getTotalTabs() {
        return this.records.size;
    }
    // resizing every background tab while dragging the window edge is slow,
    // but doing it on switch makes them jump. so do it once the drag is over
    _scheduleBackgroundResize() {
        clearTimeout(this._bgResizeTimer);
        this._bgResizeTimer = setTimeout(() => {
            this._bgResizeTimer = null;
            if (!this.mainWindow || this.mainWindow.isDestroyed())
                return;
            const bounds = this.getTabBounds();
            const radius = this._pageRadius();
            this.records.forEach(({ view: tab }, index) => {
                if (index === this.activeTabIndex || tab.lazyLoaded === false || tab.slept)
                    return;
                try {
                    tab.setBounds(bounds);
                    tab.setBorderRadius(radius);
                }
                catch (e) { log.debug('tabs', '_scheduleBackgroundResize', e); }
            });
        }, 200);
    }

    resizeAllTabs() {
        // the side panel updates its width here, so it has to come before measuring
        lifecycle.emit('layout-start', { tabs: this });
        const bounds = this.getTabBounds();
        // hidden tabs are done later, see _scheduleBackgroundResize
        const radius = this._pageRadius();
        this.records.forEach(({ view: tab }, index) => {
            if (index === this.activeTabIndex) {
                tab.setBounds(bounds);
                try { tab.setBorderRadius(radius); } catch (e) { log.debug('tabs', 'resizeAllTabs', e); }
            }
        });
        if (this.splitPair)
            this._layoutSplit();
        if (this.splitDrop)
            try {
                if (this.splitDrop.getVisible())
                    this.splitDrop.setBounds(bounds);
            }
            catch (e) { log.debug('tabs', 'resizeAllTabs', e); }
        if (this.glanceView)
            this._layoutGlance();
        this._refreshPageDialog();
        this.findDialog?.layout();
        // the mini player follows the page
        lifecycle.emit('page-placed', { tabs: this });
        // every size change ends up here
        this._scheduleBackgroundResize();
        lifecycle.emit('layout-end', { tabs: this });
    }
    collapseAllTabs() {
        // so they don't cover the chrome
        this.records.forEach(({ view: tab }) => {
            tab.setBounds({ x: -9999, y: -9999, width: 1, height: 1 });
        });
    }
    restoreAllTabs() {
        this.resizeAllTabs();
    }
    muteTab(index) {
        if (this.records.has(index)) {
            const tab = this.tab(index)?.view;
            const isMuted = tab.webContents.isAudioMuted();
            tab.webContents.setAudioMuted(!isMuted);
            this.sendMediaIndicators(index, tab);
        }
    }
    pinTab(index) {
        const isPinned = this.tab(index)?.pinned;
        if (!isPinned) {
            this.updateTab(index, { pinned: true });
            // "Reset" goes back to this url
            const here = this.tab(index)?.url;
            if (here && here !== 'newtab' && !this.tab(index)?.home)
                this.updateTab(index, { home: here });
        }
        else {
            this.updateTab(index, { pinned: false, home: null });
        }
        this.mainWindow.webContents.send('pin-tab', { index });
        this.saveStateDebounced();
    }
    reorderTabs(newOrder) {
        if (!Array.isArray(newOrder))
            return;
        // the chrome only sends the tabs it shows, so merge that into the full order
        const full = this.tabOrder.filter(i => this.records.has(i));
        for (const i of this.records.keys())
            if (!full.includes(i))
                full.push(i);
        this.tabOrder = mergeOrder(full, newOrder.map(Number));
        this.saveStateDebounced();
    }
}

// the rest of Tabs, `this` is the Tabs instance in all of them
Object.assign(Tabs.prototype, tabRecord.onTabs, require('./tabs/live-page').onTabs,
    require('./tabs/split'), require('./tabs/glance'), require('./tabs/organize'),
    require('./tabs/essentials'), require('./tabs/listeners'),
    require('./tabs/navigation'), require('./tabs/reader'),
    require('./tabs/sidebar-peek'), require('./tabs/opening'),
    require('./tabs/own-pages'), require('./tabs/closing'),
    require('./tabs/chrome-updates'), require('./tabs/color-scheme'),
    require('./tabs/youtube'), require('./tabs/saving'));

Tabs.parseNorthstarUrl = parseNorthstarUrl;
module.exports = Tabs;