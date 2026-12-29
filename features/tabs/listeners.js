'use strict';
/**
 * Everything a tab's webContents can tell us.
 *
 * setupTabListeners lists the parts, each a method below. They share one tab:
 * { page, tab, tabIndex, nav }. Where two parts listen for the same event the
 * earlier one runs first, so their order matters.
 *
 * Mixed into Tabs.prototype at the bottom of features/tabs.js, so `this` is the
 * Tabs instance and nothing here requires Tabs back — the same seam split.js,
 * glance.js, organize.js and essentials.js use.
 */
const path = require('path');
const hangPrompt = require('../hang-prompt');
const { resolveAppFile, isAppFileUrl } = require('../../app-paths');
const captivePortal = require('../captive-portal');
// Northstar's own pages vs the user's files: app-paths.isAppFileUrl.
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
        // This window's listeners go through `page`, so the tab can move to
        // another window with its page running (features/tabs/live-page.js);
        // where its navigation stands is on the view, and goes along.
        const page = hooksOf(tab);
        // A page starting to load takes the keyboard, one opened behind too: keys
        // then scrolled and typed into a tab out of sight. Whoever had it keeps it.
        const keepKeyboard = () => setImmediate(() => { // not while it is moving
            if (tab.webContents && !tab.webContents.isDestroyed()
                && tabIndex !== this.activeTabIndex && !tab.getVisible())
                focusReturn.handBack(this.getWindowRecord(), tab);
        });
        page.on('focus', keepKeyboard);
        keepKeyboard(); // it took it while being made, before this listened
        const nav = tab._nav ||= {
            programmatic: false, // the app is navigating it, not the page
            lastUrl: null, // the last address put in its history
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
        /* The mouse came onto the page: the chrome's hover label goes. The page
           is a view of its own, so the chrome's document may never hear the
           pointer leave and a label stayed up (as the native build's
           "pointer-on-page"). At most once a half-second, only while moving. */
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
        // Ctrl+mouse wheel zooms, a step per notch, through the same path as
        // Ctrl+= / Ctrl+- (clamped, remembered per site). Electron reports the
        // gesture but zooms nothing itself, so the wheel did nothing.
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
    /* The engine's own session history as of the last commit: the addresses
       and which one was showing. Compared on the next commit to tell a
       Back/Forward the PAGE made (history.back(), a site's own Back button,
       a web app closing a dialog) from a fresh navigation. */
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
        /* If this commit is the page moving through its own history, move the
           tab's tree (the only Back/Forward the app uses, invariant 9)
           the same number of steps instead of recording a new visit. Without
           this, history.back() appended the previous page as a fresh entry, so
           the toolbar's Back then went FORWARD to the page just left. Returns
           true when it moved the tree. */
        const followNativeStep = (url) => {
            const before = nav.native;
            if (!before)
                return false;
            let now;
            try { now = nativeUrls(); }
            catch (e) { log.debug('tabs', 'native history step', e); return false; }
            // A traversal keeps the list as it was and only moves the cursor; a
            // new navigation drops the forward entries and adds itself.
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
        // Block dangerous protocol navigations (javascript:, data:, vbscript:) initiated
        // by page scripts or injected links.
        const blockDangerousNav = (event, url) => {
            if (isBlockedProtocol(url))
                event.preventDefault();
        };
        page.on('will-navigate', blockDangerousNav);
        page.on('will-redirect', blockDangerousNav);
        /* An Essential stays on its site. A link that would take it somewhere
           else opens as a glance OVER it instead — the browsers this design
           follows do the same, precisely so the one tab you keep pointing at
           a site is still pointing at it an hour later. Sign-in hand-offs and a
           tab that has already been sent elsewhere deliberately are left alone
           (features/tabs/essential-rules.js). */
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
            // Keep the view backing in sync: frosted (transparent) for internal
            // pages, opaque for web content so vibrancy doesn't bleed through.
            this._applyTabBackground(tab, url);
            this._markColorSchemeRendered(tab);
            // Restore the zoom this site was last read at. Chromium resets the
            // level per navigation, so this has to run on every one.
            zoom.apply(tab.webContents, url);
            // Navigating away invalidates the restored reading position.
            if (tab._restoreScroll === false)
                this.updateTab(tabIndex, { scroll: 0 });
            // Reader view loaded — keep the address bar showing the real page URL
            // and the article title instead of the internal file:// path.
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
            // The error page stands in for the address that failed: the bar
            // keeps that address (so a typo can be fixed in place) and the
            // tab is named for its host, never "New tab".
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
            // Any other navigation exits reader mode for this tab.
            if (this.tab(tabIndex)?.reading) {
                this.updateTab(tabIndex, { reading: false, article: null });
                try {
                    this.mainWindow.webContents.send('reader-state', { index: tabIndex, active: false });
                }
                catch (e) { log.debug('tabs', 'reader state off', e); }
            }
            if (url === 'about:blank') {
                // The blank tab. It carries the 'newtab' token so the omnibox
                // stays empty and the tab still reads as blank.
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
                // Internal page → a northstar:// token (e.g. 'settings/appearance'),
                // else the plain new-tab page.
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
        // What a page may open elsewhere: a real address that runs no code.
        const mayOpen = (url) => URL.canParse(url) && !isBlockedProtocol(url);
        // window.open / target="_blank" handling.
        //
        // target="_blank" links and plain window.open() calls open as a new tab in
        // the same window — never a stray BrowserWindow.
        //
        // BUT genuine popups (a window.open() with a features string, or a popup
        // disposition) MUST be allowed to open as a real popup window with the
        // window.opener link intact. OAuth sign-in flows ("Sign in with Google",
        // Facebook/Discord/Twitch login), payment sheets, and pop-out web games
        // depend on that opener relationship — the popup posts its result back to
        // the opener (postMessage) and closes itself (window.close()). Forcing
        // those into a tab silently breaks login and leaves an orphaned tab that
        // the page can never close.
        /* A popup has no chrome — no address bar, no lock — so the ONLY thing
           identifying it is its title bar, and by default that shows whatever
           title the page gives itself. A window that can name itself
           "Sign in — Google" while being served from somewhere else is a
           phishing surface, which is why real browsers show the ORIGIN in a
           popup and refuse to let the page override it. So do we: the title is
           the origin, it follows navigation, and page-title-updated is
           suppressed. */
        page.on('did-create-window', (win, details) => {
            try {
                const originOf = (u) => {
                    try { return new URL(u).origin.replace(/^https:\/\//, ''); }
                    catch (e) { return u || ''; }
                };
                // Origin FIRST, then the page's own title: the origin can't be
                // pushed out of sight or faked by a long title, and the window
                // still says what it is (it used to read only "127.0.0.1:8765").
                const paint = (u, pageTitle) => {
                    if (win.isDestroyed())
                        return;
                    const origin = originOf(u);
                    const t = String(pageTitle || '').trim().replace(/\s+/g, ' ').slice(0, 80);
                    try { win.setTitle(t && t !== origin && t !== u ? `${origin} — ${t}` : origin); }
                    catch (e) { log.debug('tabs', 'popup title', e); }
                };
                // Northstar's own icon, not Electron's default atom.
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
            // Whatever the disposition.
            if (!mayOpen(url))
                return { action: 'deny' };
            const isPopup = disposition === 'new-popup' ||
                (typeof features === 'string' && features.trim().length > 0);
            if (isPopup) {
                // Let Chromium open a real popup. It inherits the opener's session
                // (so a private tab's popup stays in the private session), and the
                // session-level permission/privacy handlers still apply.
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
            // A script address arrives here as about:blank. The page gets no
            // handle on what we open (this is denied), so it could never fill
            // it in: a blank tab, for nothing.
            if (url === 'about:blank')
                return { action: 'deny' };
            // Shift+click: a new window, as every browser does it.
            if (disposition === 'new-window' && this.windowManager) {
                setImmediate(() => {
                    try { this.windowManager.createWindow(1000, 700, { url, private: this.tab(tabIndex)?.private || !!this.isPrivateWindow }); }
                    catch (e) { log.warn('tabs', 'shift-click window failed', e); }
                });
                return { action: 'deny' };
            }
            // A plain click on a target=_blank link, or Ctrl+Shift+click, opens
            // the tab IN FRONT ('foreground-tab'); Ctrl+click and middle-click
            // keep it behind ('background-tab'). Every tab used to open behind,
            // so a target=_blank link looked as if it had done nothing.
            const foreground = disposition === 'foreground-tab';
            setImmediate(() => {
                const isPriv = this.tab(tabIndex)?.private;
                const srcContainer = this.tab(tabIndex)?.container || null; // the opener's instance
                const newIndex = this.createTab(tabIndex, foreground, isPriv, srcContainer);
                this.loadUrl(newIndex, url);
            });
            return { action: 'deny' };
        });
        // Links opened from DevTools — middle-click / Ctrl-click a URL, or pick
        // "Open in new tab" on one in the Console / Network / Elements / Sources
        // panels. Electron surfaces these through 'devtools-open-url' (the
        // DevTools frontend is a separate webContents, so they never reach the
        // window-open handler above). Route them into a new tab like any link.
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
            // An iframe's own hash/pushState change is not this tab moving: it
            // put the embedded frame's address in the tab's history and bar.
            if (isMainFrame === false)
                return;
            if (url === 'about:blank') {
                // The blank tab. It carries the 'newtab' token so the omnibox
                // stays empty and the tab still reads as blank.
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
                    // Mirror what the page did: replaceState (same slot) swaps
                    // the current entry, pushState / a #link adds its own step.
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
                // Settings section changes drive location.hash → recompute the
                // northstar://settings/<section> token so the omnibox stays live.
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
            // Clear the programmatic-nav guard here too (did-navigate already
            // does): a native back/forward that resolves as a same-document
            // history navigation (SPA hash/pushState routes) fires only this
            // event, and a stuck flag would suppress the NEXT real entry.
            nav.programmatic = false;
            snapNative();
        });
    },
    // HTML5 Fullscreen (e.g. YouTube videos)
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
                // OS fullscreen will exit next. Keep isHtmlFullScreen = true so
                // getTabBounds() returns full-window bounds during the macOS exit
                // animation — avoids a corrupted intermediate state (full-window size
                // minus the 88px toolbar offset) that visually sticks until a mouse
                // event triggers a repaint. leave-full-screen clears the flag and does
                // the final resize once the animation is done.
                // Also keep htmlFullScreenRequested = true so leave-full-screen knows
                // NOT to call applyYouTubeExitFullscreen (which would race the animation
                // and double-toggle back into fullscreen on macOS).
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
                // No OS fullscreen exit pending — clean up immediately.
                this.isHtmlFullScreen = false;
                this.htmlFullScreenRequested = false;
                // Do NOT call applyYouTubeExitFullscreen here — YouTube cleans up its own
                // CSS state (.ytp-fullscreen) when HTML5 fullscreen exits. Clicking the button
                // here causes a double-toggle and also fires spuriously when DevTools opens.
                this.resizeAllTabs();
            }
        });
    },
    // Without these a crashed renderer leaves a blank rectangle the user can
    // only fix by closing the tab, and a page stuck in a loop can't be
    // stopped from the UI at all.
    _listenForCrashAndHang({ page, tab, tabIndex }) {
        page.on('render-process-gone', (_event, details) => {
            // 'clean-exit' is the sleep scan discarding an idle tab on purpose.
            if (details?.reason === 'clean-exit' || tab.slept || tab._unloading)
                return;
            const url = this.tab(tabIndex)?.url || '';
            log.error('tabs', `renderer gone for tab ${tabIndex}: ${details?.reason} (exit ${details?.exitCode})`);
            // Mark the row crashed (warning glyph, dimmed title); cleared by the
            // next load the user starts (P1-8). Sent once the crash PAGE has
            // loaded: sent before it, that page's own load cleared the mark at
            // once and the glyph never showed.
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
        // A page pinning its main thread: offer to wait or stop it, the way
        // every other browser does. Only for the tab the user is looking at —
        // a background tab churning is not worth a modal.
        const offerToStop = () => {
            if (this.activeTabIndex !== tabIndex || tab._hangPrompt)
                return;
            // A page waiting on its alert/confirm/prompt card is blocked on
            // purpose, not hung (features/page-dialogs.js).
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
            // A tab-scoped overlay (P2-3), not a native message box: it matches
            // the chrome, is anchored to this page's card, and auto-dismisses
            // when the page recovers (responsive, below).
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
        // Our own watchdog: Electron's 'unresponsive' never fired for a page
        // view pinned in a loop (measured: nothing after 60s of clicks). When
        // you press a key or click in the page you're looking at, the preload
        // is pinged; no answer within 15s means the page is hung.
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
                        // The next press re-arms, so "Wait" on a page that
                        // stays hung is asked again; a late pong still hides it.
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
        // A load that ended without replacing the page — stopped (Esc), turned
        // into a download, blocked — must not leave the bar and the row naming
        // the address that never loaded. Checked once loading has settled: a
        // failure's error page is itself loading by then and owns the bar.
        page.on('did-stop-loading', () => {
            setTimeout(() => {
                try {
                    // An unloaded tab shows about:blank on purpose; reverting to
                    // that made it forget its address.
                    if (tab.slept || tab.lazyLoaded === false || tab.webContents.isDestroyed() || tab.webContents.isLoading() || nav.programmatic)
                        return;
                    this.revertToCommitted(tabIndex);
                }
                catch (e) { log.debug('tabs', 'revert abandoned load', e); }
            }, 150);
        });
        // Error page — skip aborts (e.g. navigating away mid-load) and sub-frame errors
        page.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
            if (!isMainFrame)
                return;
            if (errorCode === -3) {
                // ERR_ABORTED: the user hit stop (Esc), or another navigation
                // replaced this one. On a stop the old page stays on screen, so
                // the bar must go back to ITS address — it kept naming the site
                // that never loaded, over the page that did. Checked a tick
                // later: a replacing navigation is still loading then, and owns
                // the bar itself.
                // Handled when loading stops (below), not here: on a stop
                // the tab is often still 'loading' at this moment.
                return;
            }
            const params = new URLSearchParams({
                url: validatedURL || '',
                code: String(errorCode),
                desc: errorDescription || '',
            });
            // A link that failed is a step away from the page it was on, as a
            // typed address is (loadUrl adds that one): Back returns to it.
            if (!nav.programmatic && validatedURL)
                this.navigationHistory.addEntry(tabIndex, validatedURL);
            nav.programmatic = true;
            tab.webContents.loadFile(resolveAppFile('renderer/Error/index.html'), { search: '?' + params.toString() });
            // A failed http(s) load may mean a captive portal intercepted us
            // (redirect / TLS block) — probe and, if so, auto-open its sign-in page.
            if ((validatedURL || '').startsWith('http'))
                captivePortal.check((loginUrl) => this.openCaptivePortalSignIn(loginUrl));
        });
    },
    _listenForPageDetails({ page, tab, tabIndex }) {
        page.on('found-in-page', (event, result) => {
            // Only the tab being searched reports into the bar.
            if (this.findDialog && this.findDialog.activeTab === tab) {
                this.findDialog.handleFindResult(result);
            }
        });
        page.on('page-title-updated', (event, title) => {
            if (tab._unloading)
                return; // discarding: keep the row's own title
            // The error page's own title is not the failed site's name (the
            // row shows its host), and must not land in that site's history.
            try { if (/\/renderer\/(Error|Crashed)\/index\.html/.test(tab.webContents.getURL())) return; }
            catch (e) { log.debug('tabs', 'title on error page', e); }
            tab.lazyTitle = title;
            this.navigationHistory.setCurrentTitle(tabIndex, title);
            const currentUrl = this.tab(tabIndex)?.url || '';
            // The visit was recorded at navigation, before the document had a
            // title. This is where the real one shows up, so this is where
            // history learns it — otherwise every row keeps the URL-shaped
            // placeholder getTitle() returned at commit time.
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
                // Cache this visited site's favicon by host so suggestions/bookmarks
                // can show it later with no network fetch (features/favicon-store.js).
                if (!this.tab(tabIndex)?.private)
                    faviconStore.remember(currentUrl, favicon);
            }
        });
        // Local dev pages: count console errors for the address bar's Dev chip.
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
        // DOMContentLoaded: the page is parsed and usable. Many sites then keep
        // the network "loading" for 10-20s+ on non-essential third-party junk —
        // "Sign in with Google" (accounts.google.com/gsi/client), reCAPTCHA, ad
        // exchanges, error-tracker beacons — none of which affect the visible
        // page. Don't leave the tab spinning that whole time: clear the loading
        // indicator a short grace after dom-ready (unless did-stop-loading beat
        // us to it). Matches when the page actually feels loaded.
        page.on('dom-ready', () => {
            /* A web page must never be able to move the window. Electron honours
               a page's own -webkit-app-region: drag (sites set it for their
               installed-app title bar — YouTube's top bar does, signed in), and
               on Windows that turns the page's header into the window's caption:
               its logo and menu stopped taking clicks. A user-origin !important
               rule outranks anything the page says. Re-applied per document. */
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
            // A tab restored from the last session opens where it was left. Once
            // only: after this the page owns its own scrolling. Deferred a beat
            // so late-laying-out pages don't snap back to the top.
            const y = this.tab(tabIndex)?.scroll;
            // (The blank page of a tab being unloaded is not that page.)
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
        // Picture-in-Picture is only offered while media is actually playing.
        // Track a per-tab flag and tell the chrome to show/hide the PiP button.
        page.on('media-started-playing', () => {
            // A background-opened tab the user hasn't viewed yet must not play
            // media on its own — muted autoplay, or user-activation inherited from
            // the click that opened the tab, can otherwise start a video in the
            // background. Pause it and don't mark it as playing; showTab clears the
            // hold, so it plays normally once the user actually opens the tab.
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
            // Mini player: media playing in a background tab shows the overlay.
            lifecycle.emit('media-state', { tabs: this, index: tabIndex, playing: true });
            this.sendMediaIndicators(tabIndex, tab); // muted tabs stay marked while playing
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
        // ── Tab-strip media indicators ────────────────────────────────────────
        // Speaker on audible tabs; mic/camera (recording) from the permission
        // layer's custom event — a granted getUserMedia is when capture starts.
        // Chromium gives no stream-ended signal, so recording clears on
        // navigation (the temp permission grants clear there too).
        page.on('audio-state-changed', (e) => {
            tab.isAudible = !!e.audible;
            // Recently-audible sleep protection (P0-5): stamp the moment of any
            // transition — on start it just became audible, and on stop it was
            // audible up to this instant — so the 60 s grace is measured from
            // when sound actually ended, not from when it began.
            tab.lastAudibleAt = Date.now();
            this.sendMediaIndicators(tabIndex, tab);
        });
        // Page lifecycle signals for sleep eligibility (P0-5). These come from
        // the page's own preload over IPC (not a `window.` flag — with
        // contextIsolation the preload's world is invisible to executeJavaScript),
        // and are read synchronously by the sleeper. Both clear on navigation.
        page.ipc('page-dirty', () => { tab.dirty = true; });
        page.ipc('page-pip', (_e, active) => { tab.inPiP = !!active; });
        page.on('media-capture-started', (names) => {
            if (!tab.capturing)
                tab.capturing = new Set();
            (Array.isArray(names) ? names : []).forEach(n => tab.capturing.add(n));
            this.sendMediaIndicators(tabIndex, tab);
        });
        page.on('did-navigate', () => {
            // The response committed — move the throbber from waiting (grey) to
            // loading (accent + favicon), but only while the page is still
            // fetching, so a cached/instant load doesn't re-arm a finished tab.
            try {
                if (!tab.webContents.isDestroyed() && tab.webContents.isLoading())
                    this.sendLoadingState(tabIndex, true, 'loading');
            }
            catch (e) { log.debug('tabs', 'did-navigate loading phase', e); }
            if (tab.capturing && tab.capturing.size) {
                tab.capturing.clear();
                this.sendMediaIndicators(tabIndex, tab);
            }
            // A new document starts clean: drop the form-dirty and PiP flags so a
            // page left dirty before navigating away becomes sleep-eligible again
            // (the preload re-runs and re-reports if the new page earns them).
            tab.dirty = false;
            tab.inPiP = false;
            tab._favicon = null;
        });
    },
};
