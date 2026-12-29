'use strict';
// all the listeners on a tab's page. mixed into Tabs
// if two of them listen to the same event the first one added runs first, so the order matters
const path = require('path');
const hangPrompt = require('../hang-prompt');
const { resolveAppFile, isAppFileUrl } = require('../../app-paths');
const captivePortal = require('../captive-portal');
const isAppFile = isAppFileUrl;
const faviconStore = require('../favicon-store');
const i18n = require('../i18n');
const log = require('../log');
const focusReturn = require('../focus-return');
const lifecycle = require('../lifecycle');
const { isBlockedProtocol } = require('../url-security');
const zoom = require('../zoom');
const { internalTokenFor } = require('./internal-page');
const { hooksOf } = require('./live-page');
const NO_PAGE_DRAG = '*, *::before, *::after { -webkit-app-region: no-drag !important; app-region: no-drag !important; }';

module.exports = {
    _sendDevErrors(index, count) {
        if (!this.mainWindow?.isDestroyed())
            this.mainWindow.webContents.send('tab-dev-errors', { index, count });
    },
    setupTabListeners(tabIndex, tab) {
        // goes through hooksOf, so they can be removed when the tab moves to another window
        const page = hooksOf(tab);
        // a page that loads takes the focus, even in the background, so give it back
        const keepKeyboard = () => setImmediate(() => { // not while it's moving
            if (tab.webContents && !tab.webContents.isDestroyed()
                && tabIndex !== this.activeTabIndex && !tab.getVisible())
                focusReturn.handBack(this.getWindowRecord(), tab);
        });
        page.on('focus', keepKeyboard);
        keepKeyboard(); // it may have it already
        const nav = tab._nav ||= {
            programmatic: false, // true = we're navigating, not the page
            lastUrl: null, // last url added to the history
            native: null, // see _nativeHistory
        };
        tab.isNavigatingProgrammatically = () => nav.programmatic;
        tab.setNavigatingProgrammatically = (value) => { nav.programmatic = value; };

        const at = { page, tab, tabIndex, nav };
        this._listenForPointer(at);
        this._listenForNavigation(at);
        this._listenForNewWindows(at);
        this._listenForInPageNavigation(at);
        this._listenForFullScreen(at);
        this._listenForCrashAndHang(at);
        this._listenForFailedLoads(at);
        this._listenForPageDetails(at);
        this._listenForLoading(at);
        this._listenForMedia(at);
    },
    _listenForPointer({ page, tabIndex }) {
        // hides the tab's hover label, the chrome doesn't notice when the mouse goes onto the page
        // at most every 500 ms
        let pagePointerAt = 0;
        try {
            page.on('input-event', (_e, input) => {
                if (input.type !== 'mouseMove' && input.type !== 'mouseEnter')
                    return;
                const now = Date.now();
                if (now - pagePointerAt < 500)
                    return;
                pagePointerAt = now;
                const chrome = this.mainWindow?.webContents;
                if (!chrome || chrome.isDestroyed())
                    return;
                chrome.executeJavaScript('window.Northstar && window.Northstar.hoverLabel && window.Northstar.hoverLabel.hide()')
                    .catch(e => log.debug('listeners', 'hiding the hover label', e));
            });
        }
        catch (e) { log.debug('listeners', 'pointer-on-page', e); }
        // Electron only tells us about Ctrl+wheel, it doesn't zoom
        page.on('zoom-changed', (_e, direction) => {
            try {
                if (this.activeTabIndex !== tabIndex)
                    return;
                const sc = this.getWindowRecord?.()?.shortcuts;
                if (direction === 'in') sc?.zoomIn();
                else if (direction === 'out') sc?.zoomOut();
            }
            catch (e) { log.debug('tabs', 'wheel zoom', e); }
        });
    },
    // the engine's own history after the last navigation, to tell if the page went back itself
    _nativeHistory({ tab, tabIndex, nav }) {
        const nativeUrls = () => {
            const own = tab.webContents.navigationHistory;
            const urls = [];
            for (let k = 0; k < own.length(); k++)
                urls.push(own.getEntryAtIndex(k)?.url || '');
            return { at: own.getActiveIndex(), urls };
        };
        const snapNative = () => {
            try { nav.native = nativeUrls(); }
            catch (e) { nav.native = null; log.debug('tabs', 'native history snapshot', e); }
        };
        // the page called history.back() or similar, so move in our history instead of adding to it
        // or the toolbar's Back would go forward
        const followNativeStep = (url) => {
            const before = nav.native;
            if (!before)
                return false;
            let now;
            try { now = nativeUrls(); }
            catch (e) { log.debug('tabs', 'native history step', e); return false; }
            // same list, other position = it moved. a new navigation drops the forward entries
            const delta = now.at - before.at;
            if (!delta || now.urls.length !== before.urls.length
                || now.urls.some((u, k) => k !== now.at && u !== before.urls[k]))
                return false;
            const h = this.navigationHistory.getHistory(tabIndex);
            if (!h || !Array.isArray(h.entries))
                return false;
            const pos = h.entries.findIndex(e => e.index === h.currentIndex);
            const target = h.entries[pos + delta];
            if (pos < 0 || !target || target.data !== url)
                return false;
            this.navigationHistory.goToIndex(tabIndex, target.index);
            return true;
        };
        const recordStep = (url) => {
            this.updateTab(tabIndex, { url });
            nav.lastUrl = url;
            this.sendTabUpdate(tabIndex, tab, url);
            this.sendNavigationUpdate(tabIndex);
            this.saveStateDebounced();
        };
        return { nativeUrls, snapNative, followNativeStep, recordStep };
    },
    _listenForNavigation(at) {
        const { page, tab, tabIndex, nav } = at;
        const { snapNative, followNativeStep, recordStep } = this._nativeHistory(at);
        const blockDangerousNav = (event, url) => {
            if (isBlockedProtocol(url))
                event.preventDefault();
        };
        page.on('will-navigate', blockDangerousNav);
        page.on('will-redirect', blockDangerousNav);
        // links to another site open as a glance over an Essential, see essential-rules.js
        page.on('will-navigate', (event, url) => {
            try {
                if (!this._essentialPeek(tabIndex, url))
                    return;
                event.preventDefault();
                this.openGlance(url);
            }
            catch (e) { log.debug('tabs', 'essential peek', e); }
        });
        page.on('did-navigate', (event, url) => {
            this._applyTabBackground(tab, url);
            this._markColorSchemeRendered(tab);
            // Chromium resets it on every navigation
            zoom.apply(tab.webContents, url);
            // a new page, so forget the saved scroll position
            if (tab._restoreScroll === false)
                this.updateTab(tabIndex, { scroll: 0 });
            // keep the url and title of the article
            if (url.includes('/Reader/index.html')) {
                const orig = this.tab(tabIndex)?.articleUrl || '';
                const art = this.tab(tabIndex)?.article;
                this.updateTab(tabIndex, { url: orig || 'reader' });
                nav.lastUrl = orig;
                this.sendTabUpdate(tabIndex, tab, orig, art?.title || 'Reader View');
                this.sendNavigationUpdate(tabIndex);
                try {
                    this.mainWindow.webContents.send('reader-state', { index: tabIndex, active: true, available: true });
                }
                catch (e) { log.debug('tabs', 'reader state on', e); }
                nav.programmatic = false;
                snapNative();
                return;
            }
            // keep the failed url so a typo can be fixed, and name the tab after its host
            if (isAppFile(url) && /\/(Error|Crashed)\/index\.html/.test(url)) {
                let failed = '';
                try { failed = new URL(url).searchParams.get('url') || ''; }
                catch (e) { log.debug('tabs', 'error page url', e); }
                if (failed) {
                    let title = failed;
                    try { title = new URL(failed).hostname || failed; }
                    catch (e) { log.debug('tabs', 'error page host', e); }
                    this.updateTab(tabIndex, { url: failed });
                    nav.lastUrl = failed;
                    tab.lazyTitle = title;
                    this.sendTabUpdate(tabIndex, tab, failed, title);
                    this.sendNavigationUpdate(tabIndex);
                    nav.programmatic = false;
                    snapNative();
                    return;
                }
            }
            if (this.tab(tabIndex)?.reading) {
                this.updateTab(tabIndex, { reading: false, article: null });
                try {
                    this.mainWindow.webContents.send('reader-state', { index: tabIndex, active: false });
                }
                catch (e) { log.debug('tabs', 'reader state off', e); }
            }
            if (url === 'about:blank') {
                // 'newtab' keeps the address bar empty
                this.updateTab(tabIndex, { url: 'newtab' });
                nav.lastUrl = 'newtab';
                this.sendTabUpdate(tabIndex, tab, 'newtab');
                this.sendNavigationUpdate(tabIndex);
                return;
            }
            if (!isAppFile(url) && !nav.programmatic && followNativeStep(url)) {
                recordStep(url);
            }
            else if (!isAppFile(url) && !nav.programmatic) {
                if (nav.lastUrl !== url) {
                    this.updateTab(tabIndex, { url });
                    this.navigationHistory.addEntry(tabIndex, url);
                    nav.lastUrl = url;
                    this.sendTabUpdate(tabIndex, tab, url);
                    this.sendNavigationUpdate(tabIndex);
                    if (!this.tab(tabIndex)?.private) {
                        this.addToHistory(url, tab.webContents.getTitle(), this.tab(tabIndex)?.container || null);
                    }
                    this.saveStateDebounced();
                }
            }
            else if (isAppFile(url)) {
                const token = internalTokenFor(url) || 'newtab';
                const base = token.split('/')[0];
                this.updateTab(tabIndex, { url: token });
                nav.lastUrl = token;
                let title = i18n.t('tab.untitled');
                if (base === 'settings')
                    title = 'Settings';
                else if (base === 'bookmarks')
                    title = 'Bookmarks';
                else if (base === 'history')
                    title = 'History';
                else if (base === 'home')
                    title = i18n.t('chrome.newTab');
                this.sendTabUpdate(tabIndex, tab, token, title);
                this.sendNavigationUpdate(tabIndex);
            }
            lifecycle.emit('page-navigated', { tabs: this, webContents: tab.webContents, url });
            this.applyYouTubeSpaceFix(tab, url);
            nav.programmatic = false;
            snapNative();
        });
    },
    _listenForNewWindows({ page, tab, tabIndex }) {
        const mayOpen = (url) => URL.canParse(url) && !isBlockedProtocol(url);
        // links open as a tab, real popups stay popups
        // sign-in and payment popups need window.opener to send back the result and close
        // themselves
        // a popup has no address bar, so put the origin in its title. otherwise it could pretend to
        // be any site
        page.on('did-create-window', (win, details) => {
            try {
                const originOf = (u) => {
                    try { return new URL(u).origin.replace(/^https:\/\//, ''); }
                    catch (e) { return u || ''; }
                };
                // origin first, so a long title can't push it out
                const paint = (u, pageTitle) => {
                    if (win.isDestroyed())
                        return;
                    const origin = originOf(u);
                    const t = String(pageTitle || '').trim().replace(/\s+/g, ' ').slice(0, 80);
                    try { win.setTitle(t && t !== origin && t !== u ? `${origin} — ${t}` : origin); }
                    catch (e) { log.debug('tabs', 'popup title', e); }
                };
                try { win.setIcon(path.join(__dirname, '..', '..', process.platform === 'win32' ? 'logo-win.png' : 'logo.png')); }
                catch (e) { log.debug('tabs', 'popup icon', e); }
                paint(details?.url || win.webContents.getURL());
                win.webContents.on('page-title-updated', (e, title) => {
                    e.preventDefault();
                    paint(win.webContents.getURL(), title);
                });
                win.webContents.on('did-navigate', (_e, u) => paint(u));
                win.webContents.on('did-navigate-in-page', (_e, u) => paint(u, win.webContents.getTitle()));
            }
            catch (e) { log.debug('tabs', 'did-create-window', e); }
        });
        tab.webContents.setWindowOpenHandler(({ url, disposition, features }) => {
            if (!mayOpen(url))
                return { action: 'deny' };
            const isPopup = disposition === 'new-popup' ||
                (typeof features === 'string' && features.trim().length > 0);
            if (isPopup) {
                // has the opener's session, so a private tab's popup is private too
                return {
                    action: 'allow',
                    overrideBrowserWindowOptions: {
                        autoHideMenuBar: true,
                        webPreferences: {
                            contextIsolation: true,
                            nodeIntegration: false,
                            sandbox: true,
                        },
                    },
                };
            }
            // was a javascript: url. the page can't fill the tab we'd open, so it would stay blank
            if (url === 'about:blank')
                return { action: 'deny' };
            // Shift+click
            if (disposition === 'new-window' && this.windowManager) {
                setImmediate(() => {
                    try { this.windowManager.createWindow(1000, 700, { url, private: this.tab(tabIndex)?.private || !!this.isPrivateWindow }); }
                    catch (e) { log.warn('tabs', 'shift-click window failed', e); }
                });
                return { action: 'deny' };
            }
            // 'background-tab' is Ctrl+click or a middle click
            const foreground = disposition === 'foreground-tab';
            setImmediate(() => {
                const isPriv = this.tab(tabIndex)?.private;
                const srcContainer = this.tab(tabIndex)?.container || null; // same container as the opener
                const newIndex = this.createTab(tabIndex, foreground, isPriv, srcContainer);
                this.loadUrl(newIndex, url);
            });
            return { action: 'deny' };
        });
        // links clicked in DevTools, they don't go through the window open handler
        page.on('devtools-open-url', (_event, url) => {
            if (!mayOpen(url))
                return;
            setImmediate(() => {
                const isPriv = this.tab(tabIndex)?.private;
                const newIndex = this.createTab(tabIndex, false, isPriv);
                this.loadUrl(newIndex, url);
            });
        });
    },
    _listenForInPageNavigation(at) {
        const { page, tab, tabIndex, nav } = at;
        const { nativeUrls, snapNative, followNativeStep, recordStep } = this._nativeHistory(at);
        page.on('did-navigate-in-page', (event, url, isMainFrame) => {
            // an iframe changed its own url
            if (isMainFrame === false)
                return;
            if (url === 'about:blank') {
                // 'newtab' keeps the address bar empty
                this.updateTab(tabIndex, { url: 'newtab' });
                nav.lastUrl = 'newtab';
                this.sendTabUpdate(tabIndex, tab, 'newtab');
                this.sendNavigationUpdate(tabIndex);
                return;
            }
            if (!isAppFile(url) && !nav.programmatic && followNativeStep(url)) {
                recordStep(url);
            }
            else if (!isAppFile(url) && !nav.programmatic) {
                const currentUrl = this.tab(tabIndex)?.url;
                if (currentUrl !== url && nav.lastUrl !== url) {
                    this.updateTab(tabIndex, { url });
                    // replaceState changes the current entry, pushState and #links add one
                    let now = null;
                    try { now = nativeUrls(); }
                    catch (e) { log.debug('tabs', 'in-page native history', e); }
                    if (now && nav.native && now.at === nav.native.at && now.urls.length === nav.native.urls.length)
                        this.navigationHistory.replaceCurrentEntry(tabIndex, url);
                    else
                        this.navigationHistory.addEntry(tabIndex, url, { exact: !!(now && nav.native && now.at > nav.native.at) });
                    nav.lastUrl = url;
                    this.sendTabUpdate(tabIndex, tab, url);
                    this.sendNavigationUpdate(tabIndex);
                    if (!this.tab(tabIndex)?.private) {
                        this.addToHistory(url, tab.webContents.getTitle(), this.tab(tabIndex)?.container || null);
                    }
                    this.saveStateDebounced();
                }
            }
            else if (isAppFile(url)) {
                // Settings changes the hash when you switch section
                const token = internalTokenFor(url);
                if (token && this.tab(tabIndex)?.url !== token) {
                    this.updateTab(tabIndex, { url: token });
                    nav.lastUrl = token;
                    this.sendTabUpdate(tabIndex, tab, token);
                    this.sendNavigationUpdate(tabIndex);
                }
            }
            lifecycle.emit('page-navigated', { tabs: this, webContents: tab.webContents, url });
            this.applyYouTubeSpaceFix(tab, url);
            // did-navigate doesn't fire for these, and if it stays set the next entry is skipped
            nav.programmatic = false;
            snapNative();
        });
    },
    _listenForFullScreen({ page }) {
        page.on('enter-html-full-screen', () => {
            this.isHtmlFullScreen = true;
            this.htmlFullScreenRequested = !this.userFullScreenActive;
            if (this.htmlFullScreenRequested && !this.mainWindow.isFullScreen()) {
                this.mainWindow.setFullScreen(true);
            }
            this.resizeAllTabs();
        });
        page.on('leave-html-full-screen', () => {
            if (this.htmlFullScreenRequested && this.mainWindow.isFullScreen()) {
                // keep both flags set until leave-full-screen, or the page has the wrong size
                // during the macOS animation and YouTube goes back into full screen
                setTimeout(() => {
                    try {
                        if (this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.isFullScreen()) {
                            this.mainWindow.setFullScreen(false);
                        }
                    }
                    catch (e) { log.debug('tabs', 'leave full screen', e); }
                }, 0);
            }
            else {
                this.isHtmlFullScreen = false;
                this.htmlFullScreenRequested = false;
                // YouTube cleans up itself, clicking its button here toggles it twice
                this.resizeAllTabs();
            }
        });
    },
    _listenForCrashAndHang({ page, tab, tabIndex }) {
        page.on('render-process-gone', (_event, details) => {
            // 'clean-exit' is us putting the tab to sleep
            if (details?.reason === 'clean-exit' || tab.slept || tab._unloading)
                return;
            const url = this.tab(tabIndex)?.url || '';
            log.error('tabs', `renderer gone for tab ${tabIndex}: ${details?.reason} (exit ${details?.exitCode})`);
            // wait until the crash page has loaded, loading it clears the mark
            const markCrashed = () => {
                try { this.mainWindow.webContents.send('tab-crashed', { index: tabIndex }); }
                catch (e) { log.debug('tabs', 'tab-crashed', e); }
            };
            try { page.once('did-stop-loading', markCrashed); }
            catch (e) { log.debug('tabs', 'tab-crashed wait', e); markCrashed(); }
            const params = new URLSearchParams({
                url: url && url !== 'newtab' ? url : '',
                reason: details?.reason || 'crashed',
                killed: tab._killedForHang ? '1' : '',
            });
            tab._killedForHang = false;
            try {
                tab.webContents.loadFile(resolveAppFile('renderer/Crashed/index.html'), { search: '?' + params.toString() });
            }
            catch (e) {
                log.error('tabs', 'could not show the crash page', e);
            }
        });
        // only for the tab you're looking at
        const offerToStop = () => {
            if (this.activeTabIndex !== tabIndex || tab._hangPrompt)
                return;
            // it's waiting for its alert/confirm/prompt, not hanging
            try {
                if (require('../page-dialogs').isWaiting(tab.webContents))
                    return;
            }
            catch (e) { log.warn('tabs', 'page dialog check', e); }
            tab._hangPrompt = true;
            const host = (() => {
                try { return new URL(this.tab(tabIndex)?.url || '').host; }
                catch { return 'This page'; }
            })();
            // hides itself if the page comes back
            hangPrompt.show(this.getWindowRecord(), this, tabIndex, host);
        };
        const recovered = () => {
            if (!tab._hangPrompt)
                return;
            tab._hangPrompt = false;
            try { hangPrompt.hide(this.getWindowRecord()); }
            catch (e) { log.debug('tabs', 'hang prompt hide', e); }
        };
        page.on('unresponsive', offerToStop);
        page.on('responsive', recovered);
        // Electron's 'unresponsive' never fires for a page stuck in a loop, so check ourselves
        // a key or click pings the preload, no answer in 15 s = it hangs
        const HANG_MS = 15000;
        let watch = null;
        let pingSeq = 0;
        page.onRelease(() => {
            clearTimeout(watch?.timer);
            clearTimeout(tab._loadingCapTimer);
            recovered();
        });
        try {
            page.ipc('ns:pong', (_e, n) => {
                if (watch && n === watch.n) {
                    clearTimeout(watch.timer);
                    watch = null;
                }
                recovered();
            });
        }
        catch (e) { log.warn('tabs', 'hang watchdog pong', e); }
        page.on('input-event', (_e, input) => {
            if (watch || this.activeTabIndex !== tabIndex)
                return;
            const t = input?.type;
            if (t !== 'keyDown' && t !== 'mouseDown')
                return;
            try {
                if (tab.webContents.isDestroyed() || tab.webContents.isLoading())
                    return;
                const n = ++pingSeq;
                watch = {
                    n,
                    timer: setTimeout(() => {
                        if (watch?.n !== n)
                            return;
                        // so it asks again after "Wait"
                        watch = null;
                        if (!tab.webContents.isDestroyed())
                            offerToStop();
                    }, HANG_MS),
                };
                tab.webContents.send('ns:ping', n);
            }
            catch (e) { log.debug('tabs', 'hang watchdog ping', e); watch = null; }
        });
    },
    _listenForFailedLoads({ page, tab, tabIndex, nav }) {
        // stopped, blocked or turned into a download, so show the url of the page that's still
        // there
        // did-fail-load comes first, its error page is loading by now and sets its own
        page.on('did-stop-loading', () => {
            setTimeout(() => {
                try {
                    // unloaded tabs are on about:blank on purpose
                    if (tab.slept || tab.lazyLoaded === false || tab.webContents.isDestroyed() || tab.webContents.isLoading() || nav.programmatic)
                        return;
                    this.revertToCommitted(tabIndex);
                }
                catch (e) { log.debug('tabs', 'revert abandoned load', e); }
            }, 150);
        });
        page.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
            if (!isMainFrame)
                return;
            if (errorCode === -3) {
                // -3 = ERR_ABORTED, the user stopped it or went somewhere else
                // did-stop-loading fixes the address, it's too early here
                return;
            }
            const params = new URLSearchParams({
                url: validatedURL || '',
                code: String(errorCode),
                desc: errorDescription || '',
            });
            // a failed link gets its own entry, so Back returns to the page it was on
            if (!nav.programmatic && validatedURL)
                this.navigationHistory.addEntry(tabIndex, validatedURL);
            nav.programmatic = true;
            tab.webContents.loadFile(resolveAppFile('renderer/Error/index.html'), { search: '?' + params.toString() });
            // could be a captive portal
            if ((validatedURL || '').startsWith('http'))
                captivePortal.check((loginUrl) => this.openCaptivePortalSignIn(loginUrl));
        });
    },
    _listenForPageDetails({ page, tab, tabIndex }) {
        page.on('found-in-page', (event, result) => {
            if (this.findDialog && this.findDialog.activeTab === tab) {
                this.findDialog.handleFindResult(result);
            }
        });
        page.on('page-title-updated', (event, title) => {
            if (tab._unloading)
                return; // it's being unloaded, keep the title
            // don't save the error page's title for that site
            try { if (/\/renderer\/(Error|Crashed)\/index\.html/.test(tab.webContents.getURL())) return; }
            catch (e) { log.debug('tabs', 'title on error page', e); }
            tab.lazyTitle = title;
            this.navigationHistory.setCurrentTitle(tabIndex, title);
            const currentUrl = this.tab(tabIndex)?.url || '';
            // the page has its title now, it didn't yet when the visit was added
            if (!this.tab(tabIndex)?.private)
                this.updateHistoryTitle(currentUrl, title, this.tab(tabIndex)?.container || null);
            if (currentUrl !== 'newtab' && currentUrl !== 'history' && !isAppFile(currentUrl)) {
                this.sendTabUpdate(tabIndex, tab, currentUrl, title);
            }
        });
        page.on('page-favicon-updated', (event, favicons) => {
            const currentUrl = this.tab(tabIndex)?.url || '';
            if (currentUrl !== 'newtab' && currentUrl !== 'history' && !isAppFile(currentUrl)) {
                const favicon = favicons && favicons.length > 0 ? favicons[0] : null;
                tab._favicon = favicon;
                this.sendTabUpdate(tabIndex, tab, currentUrl, tab.webContents.getTitle(), favicon);
                if (!this.tab(tabIndex)?.private)
                    faviconStore.remember(currentUrl, favicon);
            }
        });
        // counts console errors for the Dev chip
        try {
            require('../dev-mode').watchConsole(page, () => this.tab(tabIndex)?.url || '',
                (count) => this._sendDevErrors(tabIndex, count), tab._devErrors ||= { count: 0 });
        }
        catch (e) { log.debug('tabs', 'dev console watch', e); }
        this.pageTint.attach(tabIndex, tab);
    },
    _listenForLoading({ page, tab, tabIndex }) {
        page.on('did-start-loading', () => {
            clearTimeout(tab._loadingCapTimer);
            this.sendLoadingState(tabIndex, true, 'waiting');
        });
        // the page is usable now, ads and trackers can keep it "loading" for 20 s
        // so stop the spinner a moment after this
        page.on('dom-ready', () => {
            // sites can set -webkit-app-region: drag, then their header moves the window and can't
            // be clicked
            // a user stylesheet always wins. again for every page
            try { tab.webContents.insertCSS(NO_PAGE_DRAG, { cssOrigin: 'user' }); }
            catch (e) { log.debug('listeners', 'no-drag css', e); }
            clearTimeout(tab._loadingCapTimer);
            tab._loadingCapTimer = setTimeout(() => {
                try {
                    if (!tab.webContents.isDestroyed() && tab.webContents.isLoading()) {
                        this.sendLoadingState(tabIndex, false);
                    }
                }
                catch (e) { log.debug('tabs', 'loading indicator cap', e); }
            }, 3000);
        });
        page.on('did-finish-load', () => {
            this.sendNavigationUpdate(tabIndex);
            this.detectReaderable(tabIndex, tab);
            // only once, and a bit later because some pages jump back to the top
            const y = this.tab(tabIndex)?.scroll;
            // not for the blank page of an unloaded tab
            if (y > 0 && !tab._unloading && tab._restoreScroll !== false) {
                tab._restoreScroll = false;
                setTimeout(() => {
                    try {
                        tab.webContents.executeJavaScript(`window.scrollTo(0, ${Number(y) || 0})`, true).catch((e) => log.warn('tabs', 'restore scroll position', e));
                    }
                    catch (e) { log.debug('tabs', 'restore scroll position', e); }
                }, 220);
            }
        });
        page.on('did-stop-loading', () => {
            clearTimeout(tab._loadingCapTimer);
            this.sendNavigationUpdate(tabIndex);
            this.sendLoadingState(tabIndex, false);
        });
    },
    _listenForMedia({ page, tab, tabIndex }) {
        // the picture-in-picture button only shows while something plays
        page.on('media-started-playing', () => {
            // don't let it play before you've looked at the tab, showTab lifts this
            if (tab.bgHoldMedia && tabIndex !== this.activeTabIndex) {
                try {
                    tab.webContents.executeJavaScript("(()=>{try{document.querySelectorAll('video,audio').forEach(m=>{try{m.pause();}catch(e){}});}catch(e){}})()", true).catch((e) => log.warn('tabs', 'pause background media', e));
                }
                catch (e) { log.debug('tabs', 'pause background media', e); }
                return;
            }
            tab.hasPlayingMedia = true;
            if (tabIndex === this.activeTabIndex) {
                try {
                    this.mainWindow.webContents.send('media-state', { index: tabIndex, playing: true });
                }
                catch (e) { log.debug('tabs', 'tell the chrome: media playing', e); }
            }
            lifecycle.emit('media-state', { tabs: this, index: tabIndex, playing: true });
            this.sendMediaIndicators(tabIndex, tab);
        });
        page.on('media-paused', () => {
            tab.hasPlayingMedia = false;
            if (tabIndex === this.activeTabIndex) {
                try {
                    this.mainWindow.webContents.send('media-state', { index: tabIndex, playing: false });
                }
                catch (e) { log.debug('tabs', 'tell the chrome: media paused', e); }
            }
            lifecycle.emit('media-state', { tabs: this, index: tabIndex, playing: false });
            this.sendMediaIndicators(tabIndex, tab);
        });
        page.on('audio-state-changed', (e) => {
            tab.isAudible = !!e.audible;
            // when it started or stopped, sleep.js waits 60 s after this
            tab.lastAudibleAt = Date.now();
            this.sendMediaIndicators(tabIndex, tab);
        });
        // sent by the preload, the sleep check can't look into its world
        page.ipc('page-dirty', () => { tab.dirty = true; });
        page.ipc('page-pip', (_e, active) => { tab.inPiP = !!active; });
        page.on('media-capture-started', (names) => {
            if (!tab.capturing)
                tab.capturing = new Set();
            (Array.isArray(names) ? names : []).forEach(n => tab.capturing.add(n));
            this.sendMediaIndicators(tabIndex, tab);
        });
        page.on('did-navigate', () => {
            // only if it's still loading, or a cached page would start the spinner again
            try {
                if (!tab.webContents.isDestroyed() && tab.webContents.isLoading())
                    this.sendLoadingState(tabIndex, true, 'loading');
            }
            catch (e) { log.debug('tabs', 'did-navigate loading phase', e); }
            if (tab.capturing && tab.capturing.size) {
                tab.capturing.clear();
                this.sendMediaIndicators(tabIndex, tab);
            }
            // new page, so start over
            tab.dirty = false;
            tab.inPiP = false;
            tab._favicon = null;
        });
    },
};
