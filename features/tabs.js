const { WebContentsView, Menu, dialog } = require('electron');
const { resolveAppFile, isAppFileUrl } = require('../app-paths');
const log = require('./log');
const { TabSleeper } = require('./tabs/sleep');
const { PageTint } = require('./tabs/page-tint');
const { overlayViewsOf } = require('./overlay-registry');
const overlayMenu = require('./overlay-menu');
const i18n = require('./i18n');
const preloadForPage = require('./tabs/preload-for-page');
const pageGround = require('./tabs/page-ground');
const { isTrustedInternalUrl } = require('./ipc-guard');
const UserAgent = require('./user-agent');
const containers = require('./containers');
const spaces = require('./spaces');
const permissionUI = require('./permission-ui');
const captivePortal = require('./captive-portal');
const contextMenu = require('./tab-context-menu');
const sessionRecovery = require('./session-recovery');
const faviconStore = require('./favicon-store');
const searchEngines = require('./search-engines');
const NavigationHistory = require('./navigation-history');
const FindDialogManager = require('./find-dialog');
const lifecycle = require('./lifecycle');
const { READERABLE_JS, EXTRACT_JS, PIP_JS } = require('./reader');
const extensions = require('./extensions');
const tabRecord = require('./tabs/tab-record');
const { hooksOf } = require('./tabs/live-page');
// the renderer's own clamp. if the two disagree the page covers the sidebar's resize handle
const { clampSidebarWidth, mergeOrder } = require('../renderer/lib/util');
const privateSessions = require('./private-session');
const YOUTUBE_SPACE_FIX_JS = `
(() => {
    if (window.__inkYouTubeSpaceFix) return;
    window.__inkYouTubeSpaceFix = true;

    let lastSpace = null;

    function isEditable(el) {
        if (!el) return false;
        if (el.isContentEditable) return true;
        const tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        const role = el.getAttribute && el.getAttribute('role');
        return role && role.toLowerCase() === 'textbox';
    }

    function isYouTubeFullscreen() {
        const player = document.querySelector('.html5-video-player');
        return !!(
            document.fullscreenElement ||
            document.documentElement.classList.contains('ytp-fullscreen') ||
            document.body.classList.contains('ytp-fullscreen') ||
            (player && player.classList.contains('ytp-fullscreen'))
        );
    }

    function toggleYouTubeFullscreen() {
        const player = document.querySelector('#movie_player') ||
                       document.querySelector('.html5-video-player');
        if (isYouTubeFullscreen()) {
            // Exit: try HTML5 API first, then player API, then button
            if (document.fullscreenElement) {
                document.exitFullscreen().catch(() => {});
            } else if (player && typeof player.exitFullscreen === 'function') {
                try { player.exitFullscreen(); } catch (e) { log.debug('tabs', 'toggleYouTubeFullscreen', e); }
            } else {
                const btn = document.querySelector('.ytp-fullscreen-button');
                if (btn) btn.click();
            }
        } else {
            // Enter: try player requestFullscreen, then button
            if (player && typeof player.requestFullscreen === 'function') {
                player.requestFullscreen().catch(() => {});
            } else {
                const btn = document.querySelector('.ytp-fullscreen-button');
                if (btn) btn.click();
            }
        }
    }

    document.addEventListener('keydown', (e) => {
        if (e.repeat) return;
        if (e.code !== 'Space' && e.key !== ' ') return;
        if (isEditable(e.target) || isEditable(document.activeElement)) return;
        const video = document.querySelector('video');
        if (!video) return;
        lastSpace = {
            wasPaused: video.paused,
            time: Date.now(),
        };
    }, true);

    document.addEventListener('keyup', (e) => {
        if (e.code !== 'Space' && e.key !== ' ') return;
        if (isEditable(e.target) || isEditable(document.activeElement)) return;
        const video = document.querySelector('video');
        if (!video || !lastSpace) return;
        // If YouTube already handled the spacebar, don't toggle again.
        if (video.paused === lastSpace.wasPaused) {
            if (video.paused) video.play();
            else video.pause();
        }
        lastSpace = null;
    }, true);

    window.__inkYouTubeExitFullscreen = () => {
        if (isYouTubeFullscreen()) toggleYouTubeFullscreen();
    };
})();
`;
const { INTERNAL_PAGES, SETTINGS_SECTIONS, parseNorthstarUrl, parseInternalToken, internalTokenFor } = require('./tabs/internal-page');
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
            // read it before it's reset. true = the page asked for full screen, so it cleans up
            // itself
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
    // its preload is privileged, so it must never load anything else. links open in a new tab
    _keepInternal(tabIndex, tab) {
        const stayInternal = (event, url) => {
            if (isTrustedInternalUrl(url))
                return;
            event.preventDefault();
            try { this.openUrlInNormalTab(tabIndex, url); }
            catch (e) { log.debug('tabs', 'page tab link out', e); }
        };
        hooksOf(tab).on('will-navigate', stayInternal);
        hooksOf(tab).on('will-redirect', stayInternal);
    }
    _watchTitle(tabIndex, tab) {
        hooksOf(tab).on('did-finish-load', () => {
            lifecycle.emit('page-navigated', { tabs: this, webContents: tab.webContents, url: tab.webContents.getURL?.() ?? '' });
            this.applyYouTubeSpaceFix(tab, tab.webContents.getURL?.() ?? '');
            const title = tab.webContents.getTitle();
            if (title) {
                tab.lazyTitle = title;
                this.sendTabUpdate(tabIndex, tab, this.tab(tabIndex)?.url || '', title);
            }
            if (tab.pageType)
                this.saveStateDebounced();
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
    // `afterIndex`: -1 = front, null = end
    // for drops on the strip, so it doesn't count as opened from another tab
    openUrlAt(url, afterIndex, folder, activate = true) {
        this._openerChain = null;
        const idx = this.createTab(afterIndex, activate, false);
        this._openerChain = null;
        this.setTabFolder(idx, folder);
        this.loadUrl(idx, url);
        return idx;
    }
    // after the opener, or after the last tab you opened from it, so they stay in order
    _relatedAnchor(opener) {
        const c = this._openerChain;
        if (c && c.opener === opener && c.last !== opener && this.tabOrder.includes(c.last)
            && this.tabOrder.indexOf(c.last) > this.tabOrder.indexOf(opener))
            return c.last;
        return opener;
    }
    // also puts it in the opener's folder
    _noteChild(opener, child) {
        this._openerChain = { opener, last: child };
        const folder = this.tab(opener)?.folder;
        if (folder && !this.tab(child)?.pinned) {
            this.updateTab(child, { folder });
            // wait until the chrome has made its row
            setImmediate(() => this.broadcastFolders());
        }
    }
    createLazyTab(url, title, isPinned, isPrivate = false, insertAfterActive = false, eager = false, containerId = null, spaceId = null) {
        const tabIndex = this.nextTabIndex;
        this.nextTabIndex++;
        const makePrivate = isPrivate || this.isPrivateWindow;
        // a restore passes the space the tab was in
        const space = spaceId ? String(spaceId) : this.spaceId;
        // fixed when the tab is made, private tabs don't have one
        const container = (!makePrivate && containerId != null && String(containerId) !== '') ? String(containerId) : null;
        const tab = this._buildPageView(url, { makePrivate, container, workspace: space });
        tabRecord.add(this, tabIndex, tab, {
            url: url || 'newtab', workspace: space, container,
            private: makePrivate, pinned: !!isPinned, lastActive: Date.now(),
        });
        // next to the current tab if the user opened it, else at the end so a restore keeps its
        // order
        const opener = (insertAfterActive && this.tabOrder.includes(this.activeTabIndex))
            ? this.activeTabIndex : null;
        const afterIdx = opener !== null ? this._relatedAnchor(opener) : null;
        const afterPos = afterIdx !== null ? this.tabOrder.indexOf(afterIdx) : -1;
        if (afterPos !== -1)
            this.tabOrder.splice(afterPos + 1, 0, tabIndex);
        else
            this.tabOrder.push(tabIndex);
        tab.isPrivate = makePrivate;
        tab.containerId = container;
        if (opener !== null)
            this._noteChild(opener, tabIndex);
        tab.lazyLoaded = false;
        let tempTitle = title || url || i18n.t('tab.untitled');
        if ((!title || title === i18n.t('tab.untitled') || title === 'New Tab' || title === '') && url && url.startsWith('http')) {
            try {
                tempTitle = new URL(url).hostname;
            }
            catch (e) { log.debug('tabs', 'afterIdx', e); }
        }
        tab.lazyTitle = tempTitle;
        // only a session restore gets here, reconnect it with its Essential
        // or the tile would open the page a second time
        if (!eager)
            this._scheduleEssentialRebind();
        this.navigationHistory.initializeTab(tabIndex, url || 'newtab');
        this.setupTabListeners(tabIndex, tab);
        this._watchTitle(tabIndex, tab);
        this.mainWindow.webContents.send('tab-created', {
            index: tabIndex,
            title: tab.lazyTitle,
            // it isn't loaded, so there won't be a url update. send it now
            url: this.tab(tabIndex)?.url || '',
            totalTabs: this.records.size,
            afterIndex: afterPos !== -1 ? afterIdx : null,
            active: false,
            private: makePrivate,
            container: container,
            containerColor: container ? containers.colorFor(container) : null,
            containerMeta: container ? containers.getContainer(container) : null,
            workspace: space,
        });
        this.sendTabUpdate(tabIndex, tab, url || 'newtab', tab.lazyTitle);
        // load it now but muted, sites like YouTube wait with playing until you look
        // a restore doesn't do this, 20 tabs at startup is too much
        if (eager && /^(view-source:)?https?:/i.test(url || '')) {
            tab.lazyLoaded = true;
            tab.mutedUntilShown = true;
            tab.bgHoldMedia = true; // no autoplay until you look at it
            try {
                tab.webContents.audioMuted = true;
            }
            catch (e) { log.debug('tabs', 'afterIdx', e); }
            try {
                tab.webContents.loadURL(url);
            }
            catch (e) { log.debug('tabs', 'afterIdx', e); }
        }
        return tabIndex;
    }
    computeDisplayTitleFor(index, fallbackTitle) {
        try {
            const tab = this.tab(index)?.view;
            if (tab && tab.lazyLoaded === false && tab.lazyTitle) {
                return tab.lazyTitle;
            }
            if (tab && tab.lazyTitle && tab.webContents && !tab.webContents.isDestroyed() && !tab.webContents.getTitle()) {
                return tab.lazyTitle;
            }
            const urlType = this.tab(index)?.url || '';
            if (urlType === 'newtab' || isAppFileUrl(urlType)) {
                return i18n.t('tab.untitled');
            }
            if (urlType === 'history') {
                return 'History';
            }
            if (urlType === 'settings') {
                return 'Settings';
            }
            if (fallbackTitle)
                return fallbackTitle;
            const t = tab && tab.webContents ? tab.webContents.getTitle() : '';
            return t || i18n.t('tab.untitled');
        }
        catch {
            return i18n.t('tab.untitled');
        }
    }
    updateWindowTitle(index, explicitTitle) {
        try {
            const title = explicitTitle || this.computeDisplayTitleFor(index);
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
                // shown in Alt+Tab and the taskbar
                const app = this.isPrivateWindow ? 'Northstar (Private)' : 'Northstar';
                this.mainWindow.setTitle(title ? `${title} — ${app}` : app);
            }
        }
        catch (e) { log.debug('tabs', 'updateWindowTitle', e); }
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
        // skip it if the order is right already, adding a view again is slow and this runs all the
        // time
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
    createTab(insertAfterIndex = null, shouldActivate = true, isPrivate = false, containerId = null) {
        const tabIndex = this.nextTabIndex;
        this.nextTabIndex++;
        const makePrivate = isPrivate || this.isPrivateWindow;
        const container = (!makePrivate && containerId != null) ? String(containerId) : null;
        const tab = this._buildPageView('newtab', { makePrivate, container, blank: true });
        tabRecord.add(this, tabIndex, tab, {
            workspace: this.spaceId, container, private: makePrivate, lastActive: Date.now(),
        });
        tab.isPrivate = makePrivate;
        tab.containerId = container;
        // -1 = front, null = end, else after that tab and the ones opened from it
        const related = (insertAfterIndex !== null && insertAfterIndex !== undefined && insertAfterIndex !== -1
            && this.tabOrder.includes(insertAfterIndex)) ? insertAfterIndex : null;
        if (related !== null)
            insertAfterIndex = this._relatedAnchor(related);
        const afterPos = (insertAfterIndex !== null && insertAfterIndex !== undefined && insertAfterIndex !== -1)
            ? this.tabOrder.indexOf(insertAfterIndex)
            : -1;
        if (insertAfterIndex === -1) {
            this.tabOrder.unshift(tabIndex);
        }
        else if (afterPos !== -1) {
            this.tabOrder.splice(afterPos + 1, 0, tabIndex);
        }
        else {
            this.tabOrder.push(tabIndex);
        }
        const previousActiveTabIndex = this.activeTabIndex;
        if (shouldActivate) {
            this.activeTabIndex = tabIndex;
            // activeTabIndex is set before showTab runs, so remember where we came from
            this._pendingPrevActive = previousActiveTabIndex;
        }
        this.navigationHistory.initializeTab(tabIndex, 'newtab');
        this.setupTabListeners(tabIndex, tab);
        if (related !== null)
            this._noteChild(related, tabIndex);
        this.mainWindow.webContents.send('tab-created', {
            index: tabIndex,
            title: i18n.t('tab.untitled'),
            totalTabs: this.records.size,
            afterIndex: insertAfterIndex === -1 ? -1 : (afterPos !== -1 ? insertAfterIndex : null),
            active: shouldActivate,
            private: makePrivate,
            container: container,
            containerColor: container ? containers.colorFor(container) : null,
            containerMeta: container ? containers.getContainer(container) : null,
            workspace: this.spaceId,
            // its tile shows it, so there's never a row for it
            essential: !!this._creatingEssential,
        });
        if (shouldActivate) {
            this.showTab(tabIndex);
        }
        else {
            const activeTab = this.tab(previousActiveTabIndex)?.view;
            if (activeTab) {
                activeTab.setVisible(true);
            }
            // muted and paused until you look at it, showTab clears both
            tab.mutedUntilShown = true;
            tab.bgHoldMedia = true;
            try { tab.webContents.audioMuted = true; } catch (e) { log.debug('tabs', 'mute a tab opened behind', e); }
        }
        this.saveStateDebounced();
        this.sendTabUpdate(tabIndex, tab, '', i18n.t('tab.untitled'));
        this._watchTitle(tabIndex, tab);
        return tabIndex;
    }
    // a new container named after the site, so its logins are separate
    openIsolatedInstance(url, insertAfterIndex = null) {
        const c = containers.createForUrl(url, this.spaceId);
        return this.openInContainer(url, c.id, insertAfterIndex);
    }
    openInContainer(url, containerId, insertAfterIndex = null) {
        const idx = this.createTab(insertAfterIndex, true, false, containerId);
        if (url)
            this.loadUrl(idx, url);
        return idx;
    }
    // a tab can't change container, its session is fixed when it's made. open a new one instead
    // has to be the default session, or the network's sign-in cookie doesn't apply to other tabs
    openCaptivePortalSignIn(url) {
        try {
            if (!this.mainWindow || this.mainWindow.isDestroyed())
                return;
            const idx = this.createTab(this.activeTabIndex, true, false);
            this.loadUrl(idx, url || 'http://neverssl.com/');
            // say why this tab appeared. no id, so it isn't remembered for the next network
            try {
                this.mainWindow.webContents.send('notice', {
                    text: i18n.t('notice.captivePortal'),
                });
            }
            catch (e) { log.debug('tabs', 'openCaptivePortalSignIn', e); }
        }
        catch (e) { log.debug('tabs', 'openCaptivePortalSignIn', e); }
    }
    // needs its own tab, Settings has a privileged preload that's picked when the tab is made
    // `replaceActive` is only for a northstar:// url typed in the address bar
    openInternalPage(type, section = null, replaceActive = false, { background = false } = {}) {
        const page = INTERNAL_PAGES[type];
        if (!page)
            return null;
        // a normal tab because you browse from it, so it needs the space's session and extensions
        if (type === 'home') {
            if (replaceActive && this.records.has(this.activeTabIndex)) {
                this.navigationHistory.addEntry(this.activeTabIndex, 'home');
                this._loadNewTabPage(this.activeTabIndex);
                return this.activeTabIndex;
            }
            return this.openNewTabPage();
        }
        const activeIdx = this.activeTabIndex;
        const canReplace = replaceActive && this.records.has(activeIdx);
        const newIdx = this.createTabWithPage(page.file, type, page.title, {
            section,
            insertAfter: canReplace ? activeIdx : null,
            background: background && !canReplace,
        });
        if (canReplace && newIdx !== activeIdx)
            this.removeTab(activeIdx);
        return newIdx;
    }
    createTabWithPage(pagePath, pageType, pageTitle, opts = {}) {
        const section = opts.section || null;
        const tabIndex = this.nextTabIndex;
        this.nextTabIndex++;
        const tab = new WebContentsView({
            webPreferences: {
                autoplayPolicy: 'user-gesture-required',
                preload: preloadForPage(pageType),
                contextIsolation: true,
                nodeIntegration: false
            }
        });
        try { tab.setBorderRadius(this._pageRadius()); } catch (e) { log.debug('tabs', 'createTabWithPage', e); }
        this.mainWindow.contentView.addChildView(tab);
        tab.webContents.loadFile(resolveAppFile(pagePath), section ? { hash: section } : undefined);
        tab.pageType = pageType;
        this._keepInternal(tabIndex, tab);
        this.raiseFloatingViews();
        UserAgent.setupTab(tab);
        this._applyTabBackground(tab, pageType);
        // not registered with extensions, content scripts can't run on file://
        // and 1Password logged an error for each of these tabs over and over
        const bounds = this.getTabBounds();
        tab.setBounds(bounds);
        tab.lazyTitle = pageTitle || pageType;
        const token = section ? `${pageType}/${section}` : pageType;
        // w/o the space it would show up in space 1
        tabRecord.add(this, tabIndex, tab, { url: token, workspace: this.spaceId });
        // `insertAfter`: a tab index, -1 = front, missing = end
        const afterPos = (opts.insertAfter != null) ? this.tabOrder.indexOf(opts.insertAfter) : -1;
        if (opts.insertAfter === -1)
            this.tabOrder.unshift(tabIndex);
        else if (afterPos !== -1)
            this.tabOrder.splice(afterPos + 1, 0, tabIndex);
        else
            this.tabOrder.push(tabIndex);
        // `background`: don't switch to it
        const background = !!opts.background && this.records.has(this.activeTabIndex);
        if (background)
            tab.setVisible(false);
        else
            this.activeTabIndex = tabIndex;
        this.navigationHistory.initializeTab(tabIndex, token);
        this.setupTabListeners(tabIndex, tab);
        this.mainWindow.webContents.send('tab-created', {
            index: tabIndex,
            title: pageTitle || pageType,
            totalTabs: this.records.size,
            afterIndex: opts.insertAfter === -1 || afterPos !== -1 ? opts.insertAfter : null,
            workspace: this.spaceId,
            active: !background,
        });
        this.sendTabUpdate(tabIndex, tab, token, pageTitle);
        if (!background)
            this.showTab(tabIndex);
        this._watchTitle(tabIndex, tab);
        return tabIndex;
    }
    // for a tab that's about to get a url, a new tab you asked for uses openNewTabPage
    // the 'newtab' url is about:blank. the view is see-through, so you see the chrome behind it
    _loadBlank(tab) {
        try { tab.webContents.loadURL('about:blank'); }
        catch (e) { log.debug('tabs', '_loadBlank', e); }
    }
    openNewTabPage(isPrivate = false, mode = null) {
        const idx = this.createTab(null, true, !!isPrivate);
        this.navigationHistory.initializeTab(idx, 'home'); // so Back returns here
        this._loadNewTabPage(idx, mode);
        return idx;
    }
    // the new tab page in its #tabs mode. closes itself on Enter or Esc
    // and doesn't go into recently closed
    openTabSearch() {
        const from = this.activeTabIndex;
        // already open
        if (this.tab(from)?.searchFrom != null)
            return from;
        const idx = this.openNewTabPage(false, 'tabs');
        this.updateTab(idx, { searchFrom: from });
        return idx;
    }
    // `target` = tab to switch to, null = back to where the search was opened from
    finishTabSearch(searchIdx, target = null) {
        const from = this.tab(searchIdx)?.searchFrom;
        if (from == null)
            return false;
        const dest = (target != null && this.records.has(target)) ? target : from;
        this.removeTabWithTargetFocus(searchIdx, this.records.has(dest) ? dest : null);
        if (this.records.has(dest) && this.activeTabIndex !== dest)
            this.showTab(dest);
        return true;
    }
    // the hash tells the page what to do: `private` = show no history, `tabs` = tab search
    _loadNewTabPage(index, mode = null) {
        const tab = this.tab(index)?.view;
        if (!tab)
            return;
        const priv = this.tab(index)?.private || this.isPrivateWindow;
        const hash = [priv ? 'private' : '', mode === 'tabs' ? 'tabs' : ''].filter(Boolean).join(',');
        try {
            tab.setNavigatingProgrammatically?.(true);
            tab.webContents.loadFile(resolveAppFile(INTERNAL_PAGES.home.file), hash ? { hash } : undefined);
        }
        catch (e) { log.warn('tabs', '_loadNewTabPage', e); }
        this.updateTab(index, { url: 'home' });
        this.sendTabUpdate(index, tab, 'home', INTERNAL_PAGES.home.title);
    }
    _applyTabBackground(tab, urlOrType) {
        // websites get a white background, ones w/o their own expect it
        // our pages stay see-through, and so do websites until the first paint so nothing flashes
        const t = urlOrType || 'newtab';
        pageGround.apply(tab, t === 'newtab' || !!parseInternalToken(t) || isAppFileUrl(t));
    }

    repaintTabBackgrounds() {
        for (const [idx, { view: tab }] of this.records)
            this._applyTabBackground(tab, this.tab(idx)?.url);
    }

    _colorSchemeMode() {
        try {
            return require('./theme-runtime').lookForWc(this.mainWindow.webContents).mode === 'light' ? 'light' : 'dark';
        }
        catch (e) { log.debug('tabs', '_colorSchemeMode', e); return 'dark'; }
    }

    _emulateColorScheme(tab, mode) {
        const wc = tab && tab.webContents;
        if (!wc || wc.isDestroyed())
            return;
        try {
            if (!wc.debugger.isAttached())
                wc.debugger.attach('1.3');
        }
        catch (e) { log.debug('tabs', 'colour scheme attach', e); return; }
        wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
            features: [{ name: 'prefers-color-scheme', value: mode }],
        }).catch((e) => log.debug('tabs', 'colour scheme send', e));
    }

    _markColorSchemeRendered(tab) {
        const mode = this._colorSchemeMode();
        if (tab) tab._renderedMode = mode;
        this._emulateColorScheme(tab, mode);
    }

    // CSS dark mode changes live, but some sites (YouTube, Google) only check it on load
    // so reload the active tab if it was rendered in the other mode
    applyColorSchemeAll() {
        const mode = this._colorSchemeMode();
        for (const [idx, { view: tab }] of this.records) {
            this._emulateColorScheme(tab, mode);
            if (idx !== this.activeTabIndex)
                continue;
            const wc = tab.webContents;
            const url = (wc && !wc.isDestroyed() && wc.getURL()) || '';
            if (/^https?:/i.test(url) && tab._renderedMode !== undefined && tab._renderedMode !== mode) {
                tab._renderedMode = mode;   // set it first, or did-navigate does this again
                try { wc.reload(); }
                catch (e) { log.debug('tabs', 'colour scheme reload', e); }
            }
        }
    }
    static SHELL_PAD = 8;
    static SIDEBAR_W = 256;
    static SIDEBAR_MAX = 460;
    // same as the padding in Browser/styles.css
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
        // has to match html[data-tabbar="top"] #content-area in Browser/styles.css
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
    isYouTubeUrl(url) {
        try {
            const host = new URL(url).hostname || '';
            return host.includes('youtube.com') || host === 'youtu.be';
        }
        catch {
            return false;
        }
    }
    applyYouTubeSpaceFix(tab, url) {
        if (!tab || !tab.webContents || tab.webContents.isDestroyed())
            return;
        const currentUrl = url || (tab.webContents.getURL ? tab.webContents.getURL() : '');
        if (!this.isYouTubeUrl(currentUrl))
            return;
        try {
            tab.webContents.executeJavaScript(YOUTUBE_SPACE_FIX_JS, true);
        }
        catch (e) { log.debug('tabs', 'applyYouTubeSpaceFix', e); }
    }
    applyYouTubeExitFullscreen(tab) {
        if (!tab || !tab.webContents || tab.webContents.isDestroyed())
            return;
        const currentUrl = tab.webContents.getURL ? tab.webContents.getURL() : '';
        if (!this.isYouTubeUrl(currentUrl))
            return;
        try {
            tab.webContents.executeJavaScript('window.__inkYouTubeExitFullscreen && window.__inkYouTubeExitFullscreen();', true);
        }
        catch (e) { log.debug('tabs', 'applyYouTubeExitFullscreen', e); }
    }
    sendMediaIndicators(index, tab) {
        const cap = tab.capturing || new Set();
        const capture = cap.has('camera') ? 'camera' : (cap.has('microphone') ? 'mic' : null);
        try {
            this.mainWindow.webContents.send('tab-media-indicator', {
                index, audible: !!tab.isAudible, capture,
                muted: !!tab.webContents.isAudioMuted(),
                playing: !!tab.hasPlayingMedia,
            });
        }
        catch (e) { log.debug('tabs', 'sendMediaIndicators', e); }
    }
    sendTabUpdate(tabIndex, tab, url, title, favicon) {
        let displayUrl = url;
        // the user's own name for the tab
        const custom = this.tab(tabIndex)?.label;
        let displayTitle = custom || title || this.computeDisplayTitleFor(tabIndex) || "New Tab";
        // name it after the site, not "This site can't be found"
        const standIn = custom ? null : this._standInFor(tab);
        if (standIn) {
            try { displayTitle = new URL(standIn).hostname || standIn; }
            catch (e) { log.debug('tabs', 'stand-in title', e); }
        }
        // our own pages keep their token, so the address bar can show northstar://settings etc.
        // it's empty for the new tab page and file:// urls
        const base = (typeof url === 'string' ? url.split('/')[0] : '');
        const isInternalToken = ['settings', 'bookmarks', 'history'].includes(base);
        const isBlankInternal = url === 'newtab' || (isAppFileUrl(url) && !isInternalToken);
        if (isBlankInternal) {
            displayUrl = '';
            if (custom) { /* a renamed internal tab keeps its name */ }
            else if (url && url.includes('/Settings/index.html'))
                displayTitle = 'Settings';
            else if (url && url.includes('/Bookmarks/index.html'))
                displayTitle = 'Bookmarks';
            else if (url && url.includes('/History/index.html'))
                displayTitle = 'History';
            else
                displayTitle = i18n.t('tab.untitled');
        }
        else if (isInternalToken) {
            displayUrl = url; // 'settings', 'settings/appearance', 'history', 'bookmarks'
            if (custom) { /* a renamed internal tab keeps its name */ }
            else if (base === 'settings')
                displayTitle = 'Settings';
            else if (base === 'bookmarks')
                displayTitle = 'Bookmarks';
            else if (base === 'history')
                displayTitle = 'History';
        }
        let resolvedFavicon = favicon;
        if (this.tab(tabIndex)?.private) {
            // the chrome uses the default session, so loading the icon would leak the host
            resolvedFavicon = null;
        }
        else if (!resolvedFavicon && url && url.startsWith('http')) {
            // use the icon we have, many sites don't have a /favicon.ico so guessing lost it
            // a restored tab that hasn't loaded doesn't guess
            try {
                const origin = new URL(url).origin;
                const unloaded = tab && tab.lazyLoaded === false;
                resolvedFavicon = faviconStore.getForHost(new URL(url).hostname) || (unloaded ? null : `${origin}/favicon.ico`);
            }
            catch (e) { log.debug('tabs', 'base', e); }
        }
        const ctrId = this.tab(tabIndex)?.container || null;
        this.mainWindow.webContents.send('url-updated', {
            index: tabIndex,
            url: displayUrl,
            title: displayTitle,
            favicon: resolvedFavicon,
            private: !!this.tab(tabIndex)?.private,
            container: ctrId,
            containerMeta: ctrId ? containers.getContainer(ctrId) : null,
            // so the menu knows if there's a name to reset
            hasCustomLabel: !!this.tab(tabIndex)?.label,
            // send it every time, or the page's own favicon replaces it
            icon: this.tab(tabIndex)?.icon || null,
        });
        if (tabIndex === this.activeTabIndex) {
            this.updateWindowTitle(tabIndex, displayTitle);
        }
    }
    sendLoadingState(tabIndex, loading, phase = 'loading') {
        try {
            this.mainWindow.webContents.send('tab-loading', { index: tabIndex, loading: !!loading, phase });
        }
        catch (e) { log.debug('tabs', 'sendLoadingState', e); }
    }
    sendNavigationUpdate(tabIndex) {
        if (this.records.has(tabIndex) && tabIndex === this.activeTabIndex) {
            try {
                this.mainWindow.webContents.send('navigation-updated', {
                    index: tabIndex,
                    canGoBack: this.canGoBack(tabIndex),
                    canGoForward: this.canGoForward(tabIndex)
                });
            }
            catch (error) { log.debug('tabs', 'sendNavigationUpdate', error); }
        }
    }
    updateHistoryTitle(url, title, profile = null) {
        if (!this.history || !url || isAppFileUrl(url) || url === 'newtab')
            return;
        this.history.updateTitle(url, title, profile || null)
            .catch(error => log.debug('tabs', 'updateHistoryTitle', error));
    }
    addToHistory(url, title, profile = null) {
        if (this.history && url && !isAppFileUrl(url)) {
            const searched = searchEngines.queryOf(url);
            if (searched)
                this.history.noteSearch(searched);
            const profileName = profile ? (containers.getContainer(profile)?.name || null) : null;
            this.history.addToHistory(url, title || url, profile || null, profileName).catch((e) => log.warn('tabs', 'add to history', e));
            lifecycle.emit('history-visited', { url, title, spaceId: this.spaceId || '1' });
        }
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
    // the last tab of all spaces closed, so close the window
    // wait a tick, closing tabs quickly can look empty for a moment
    _refreshPageDialog() {
        lifecycle.emit('page-card-changed', { tabs: this });
    }
    _onEmptied() {
        setImmediate(() => {
            if (this.mainWindow.isDestroyed() || this.records.size !== 0)
                return;
            this.allowClose = true;
            try { this.mainWindow.close(); }
            catch (e) { log.error('tabs', 'closing the window after its last tab', e); }
        });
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
    // `afterIndex` is the tab it goes after
    openUrlInNormalTab(afterIndex, url) {
        const idx = this.createTab(afterIndex);
        this.loadUrl(idx, url);
        return idx;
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
    destroyTab(tab) {
        if (this.findDialog?.activeTab === tab)
            this.findDialog.close(false);
        try {
            tab.webContents.audioMuted = true;
        }
        catch (e) { log.debug('tabs', 'destroyTab', e); }
        try {
            this.mainWindow.contentView.removeChildView(tab);
        }
        catch (e) { log.debug('tabs', 'destroyTab', e); }
        try {
            tab.webContents.destroy();
        }
        catch (e) { log.debug('tabs', 'destroyTab', e); }
        // wait a tick, the page has to be gone first
        if (tab.privateSession) {
            const sess = tab.privateSession;
            tab.privateSession = null;
            setImmediate(() => { try {
                privateSessions.destroyTabSession(sess);
            }
            catch (e) { log.debug('tabs', 'destroyTab', e); } });
        }
    }
    // views survive their window, so they'd keep playing
    windowClosed() {
        this.stopSaving();
        for (const [, { view }] of this.records)
            this.destroyTab(view);
    }
    recordClosed(index) {
        if (this.tab(index)?.private)
            return;
        if (this.tab(index)?.searchFrom != null)
            return;
        const url = this.tab(index)?.url;
        if (url && url !== 'newtab' && !isAppFileUrl(url)) {
            // -1 = first tab of its space. tabOrder has every space's tabs
            let after = null;
            try {
                const own = this.tabsInSpace(String(this.tab(index)?.workspace || this.spaceId || '1'));
                const ordered = this.tabOrder.filter(i => own.includes(i));
                const at = ordered.indexOf(index);
                if (at === 0) after = -1;
                else if (at > 0) after = ordered[at - 1];
            }
            catch (e) { log.debug('tabs', 'recordClosed anchor', e); }
            this.closedTabHistory.push({ ...tabRecord.capture(this, index), closedAt: Date.now(), after });
            if (this.closedTabHistory.length > 20)
                this.closedTabHistory.shift();
        }
    }
    // next one in the strip, or the one before. call it before removing `index`
    _neighborInOrder(index) {
        const order = this.tabOrder;
        const pos = order.indexOf(index);
        if (pos === -1)
            return null;
        for (let i = pos + 1; i < order.length; i++)
            if (this.records.has(order[i]))
                return order[i];
        for (let i = pos - 1; i >= 0; i--)
            if (this.records.has(order[i]))
                return order[i];
        return null;
    }
    // last used tab in the same space, a new background tab counts from when it was made
    _lastUsedTabInSpace(index) {
        const space = String(this.tab(index)?.workspace || this.spaceId || '1');
        let best = null, bestAt = -Infinity;
        for (const i of this.records.keys()) {
            if (i === index || String(this.tab(i)?.workspace || '1') !== space)
                continue;
            const at = this.tab(i)?.lastActive || 0;
            if (at > bestAt) { best = i; bestAt = at; }
        }
        return best;
    }
    // `closed` = the user closed it, so it can be reopened
    // `keepPage` = it's moving to another window with its page running
    _dropTab(index, closed, keepPage = false) {
        this._forgetEssentialTab(index);
        if (closed)
            this.recordClosed(index);
        if (keepPage)
            this._letGoOfPage(this.tab(index).view);
        else
            this.destroyTab(this.tab(index)?.view); // also deletes a private tab's session
        tabRecord.forget(this, index);
        if (this.splitPair && this.splitPair.includes(index))
            this._clearSplit();
        lifecycle.emit('tab-closed', { tabs: this, index });
        this.navigationHistory.removeTab(index);
        this.mainWindow.webContents.send('tab-removed', {
            index: index,
            totalTabs: this.records.size
        });
    }
    removeTab(index, { closed = true, keepPage = false } = {}) {
        if (this.records.has(index)) {
            const wasActive = this.activeTabIndex === index;
            const nextActive = wasActive ? this._lastUsedTabInSpace(index) : null;
            this._dropTab(index, closed, keepPage);
            if (wasActive) {
                if (nextActive !== null && this.records.has(nextActive)) {
                    this.showTab(nextActive);
                }
                else {
                    // stay in this space, even if it's empty
                    this.activeTabIndex = -1;
                    try { this.mainWindow.webContents.send('tab-switched', { index: -1 }); }
                    catch (e) { log.debug('tabs', 'removeTab', e); }
                    this._focusChromeWhenEmpty();
                }
            }
            if (this.records.size === 0)
                this._onEmptied();
            this.saveStateDebounced();
        }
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
    // lets the page ask "Leave site?" before the tab closes
    // calls `proceed` once it's gone. a page that hangs is closed anyway
    askToClose(index, proceed) {
        const tab = this.tab(index)?.view;
        const wc = tab?.webContents;
        let pageDialogs = null;
        try { pageDialogs = require('./page-dialogs'); }
        catch (e) { log.debug('tabs', 'askToClose dialogs', e); }
        if (!tab || !wc || wc.isDestroyed() || tab.slept || tab.pageType || wc.isCrashed?.() || !pageDialogs) {
            proceed();
            return;
        }
        if (tab._askingClose)
            return; // already asking
        tab._askingClose = true;
        try { tab._closeTitle = wc.getTitle(); }
        catch (e) { log.debug('tabs', 'askToClose title', e); }
        const started = Date.now();
        let sawQuestion = false, answeredAt = 0, done = false;
        const finish = (close) => {
            if (done) return;
            done = true;
            clearInterval(poll);
            tab._askingClose = false;
            if (close && this.tab(index)?.view === tab)
                proceed();
        };
        wc.once('destroyed', () => finish(true));
        const poll = setInterval(() => {
            if (wc.isDestroyed()) return finish(true);
            const asking = pageDialogs.isWaiting(wc);
            if (asking) { sawQuestion = true; answeredAt = 0; return; }
            if (sawQuestion) {
                // they picked Stay, the page is still here
                if (!answeredAt) answeredAt = Date.now();
                else if (Date.now() - answeredAt > 400) finish(false);
                return;
            }
            if (Date.now() - started > 2500)
                finish(true); // it hangs
        }, 100);
        try { wc.close({ waitForBeforeUnload: true }); }
        catch (e) {
            log.warn('tabs', 'askToClose', e);
            finish(true);
        }
    }
    removeTabWithTargetFocus(index, targetTabIndex = null) {
        if (this.records.has(index)) {
            const wasActive = this.activeTabIndex === index;
            // don't use the neighbour in the strip, it can be from another space
            const nextActive = (targetTabIndex !== null && this.records.has(targetTabIndex))
                ? targetTabIndex : this._lastUsedTabInSpace(index);
            this._dropTab(index, true);
            if (this.records.size === 0)
                this._onEmptied();
            else {
                if (wasActive) {
                    if (nextActive !== null && this.records.has(nextActive))
                        this.showTab(nextActive);
                    else {
                        // stay here, but keep the keyboard working
                        this.activeTabIndex = -1;
                        try { this.mainWindow.webContents.send('tab-switched', { index: -1 }); }
                        catch (e) { log.debug('tabs', 'removeTabWithTargetFocus', e); }
                        this._focusChromeWhenEmpty();
                    }
                }
                setTimeout(() => {
                    if (!this.mainWindow.isDestroyed()) {
                        this.mainWindow.focus();
                    }
                }, 20);
            }
            this.saveStateDebounced();
        }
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
    // only pinned tabs, unless "Restore previous session" is on. `all` ignores the setting
    buildSerializableState({ all = false } = {}) {
        const includeAll = all || !!(this.persistence && this.persistence.getPersistMode());
        const order = this.tabOrder.length ? this.tabOrder : Array.from(this.records.keys());
        // don't save blank tabs, or an empty one is there on every launch
        const isBlankNewTab = (idx) =>
            !this._essentialHomeOfTab(idx) && (this.tab(idx)?.url || 'newtab') === 'newtab';
        const selected = (includeAll
            ? order.filter(idx => !this.tab(idx)?.private)
            : order.filter(idx => this.tab(idx)?.pinned && !this.tab(idx)?.private))
            .filter(idx => !isBlankNewTab(idx));
        const keepHistory = this.persistence?.get('restoreTabHistory') !== false;
        const tabs = selected.map((idx) => tabRecord.sessionRow(this, idx, { keepHistory }));
        // position in the saved list, some tabs were left out
        const activeOrdinal = Math.max(0, selected.indexOf(this.activeTabIndex));
        return { tabs, activeIndex: activeOrdinal, persistAllTabs: includeAll, profile: this.spaceId, activeWorkspace: this.spaceId, folders: this.folders.map(f => ({ ...f })) };
    }
    // closed by hand, so a save that's still waiting shouldn't bring it back
    stopSaving() {
        this.closed = true;
        clearTimeout(this.saveTimer);
    }
    saveStateDebounced() {
        if (!this.persistence || this.closed)
            return;
        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            try {
                this.persistence.saveWindowState(this.windowKey, this.buildSerializableState());
                // kept in case of a crash
                const lost = !this.isPrivateWindow && !this.persistence.getPersistMode();
                sessionRecovery.record(this.windowKey, lost ? this.buildSerializableState({ all: true }) : null);
            }
            catch (e) { log.debug('tabs', 'saveStateDebounced', e); }
        }, 200);
    }
}

// the rest of Tabs, `this` is the Tabs instance in all of them
Object.assign(Tabs.prototype, tabRecord.onTabs, require('./tabs/live-page').onTabs,
    require('./tabs/split'), require('./tabs/glance'), require('./tabs/organize'),
    require('./tabs/essentials'), require('./tabs/listeners'),
    require('./tabs/navigation'), require('./tabs/reader'),
    require('./tabs/sidebar-peek'));

Tabs.parseNorthstarUrl = parseNorthstarUrl;
module.exports = Tabs;