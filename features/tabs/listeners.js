'use strict';
/**
 * Everything a tab's webContents can tell us.
 *
 * Lifted out of features/tabs.js, where setupTabListeners was a single 521-line
 * method — a fifth of that file — wiring every did-navigate, favicon, title,
 * media, download, permission and crash signal in one place. It is one method
 * still, because the listeners genuinely are one unit of work (they all close
 * over the same tab and index), but it is no longer sitting on top of the tab
 * manager's own logic.
 *
 * Mixed into Tabs.prototype at the bottom of features/tabs.js, so `this` is the
 * Tabs instance and nothing here requires Tabs back — the same seam split.js,
 * glance.js, organize.js and essentials.js use.
 */
const path = require('path');
const hangPrompt = require('../hang-prompt');
const { resolveAppFile, isAppFileUrl } = require('../../app-paths');
const captivePortal = require('../captive-portal');
const containers = require('../containers');
// Northstar's own pages vs the user's files: app-paths.isAppFileUrl.
const isAppFile = isAppFileUrl;
const faviconStore = require('../favicon-store');
const i18n = require('../i18n');
const log = require('../log');
const lifecycle = require('../lifecycle');
const zoom = require('../zoom');
const { internalTokenFor } = require('./internal-page');
const NO_PAGE_DRAG = '*, *::before, *::after { -webkit-app-region: no-drag !important; app-region: no-drag !important; }';

module.exports = {
    setupTabListeners(tabIndex, tab) {
        let isNavigatingProgrammatically = false;
        let lastAddedUrl = null;
        /* The mouse came onto the page: the chrome's hover label goes. The page
           is a view of its own, so the chrome's document may never hear the
           pointer leave and a label stayed up (as the native build's
           "pointer-on-page"). At most once a half-second, only while moving. */
        let pagePointerAt = 0;
        try {
            tab.webContents.on('input-event', (_e, input) => {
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
        /* Chromium's own session history as of the last commit: the addresses
           and which one was showing. Compared on the next commit to tell a
           Back/Forward the PAGE made (history.back(), a site's own Back button,
           a web app closing a dialog) from a fresh navigation. */
        let nativeSnap = null;
        const nativeUrls = () => {
            const nav = tab.webContents.navigationHistory;
            const urls = [];
            for (let k = 0; k < nav.length(); k++)
                urls.push(nav.getEntryAtIndex(k)?.url || '');
            return { at: nav.getActiveIndex(), urls };
        };
        const snapNative = () => {
            try { nativeSnap = nativeUrls(); }
            catch (e) { nativeSnap = null; log.debug('tabs', 'native history snapshot', e); }
        };
        /* If this commit is the page moving through its own history, move the
           tab's tree (the only Back/Forward the app uses, CLAUDE.md invariant 9)
           the same number of steps instead of recording a new visit. Without
           this, history.back() appended the previous page as a fresh entry, so
           the toolbar's Back then went FORWARD to the page just left. Returns
           true when it moved the tree. */
        const followNativeStep = (url) => {
            const before = nativeSnap;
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
            this.tabUrls.set(tabIndex, url);
            lastAddedUrl = url;
            this.sendTabUpdate(tabIndex, tab, url);
            this.sendNavigationUpdate(tabIndex);
            this.saveStateDebounced();
        };
        // Block dangerous protocol navigations (javascript:, data:, vbscript:) initiated
        // by page scripts or injected links.
        const blockDangerousNav = (event, url) => {
            try {
                const proto = new URL(url).protocol;
                if (proto === 'javascript:' || proto === 'data:' || proto === 'vbscript:') {
                    event.preventDefault();
                }
            }
            catch (e) { log.debug('tabs', 'blockDangerousNav', e); }
        };
        // Ctrl+mouse wheel zooms, a step per notch, through the same path as
        // Ctrl+= / Ctrl+- (clamped, remembered per site). Electron reports the
        // gesture but zooms nothing itself, so the wheel did nothing.
        tab.webContents.on('zoom-changed', (_e, direction) => {
            try {
                if (this.activeTabIndex !== tabIndex)
                    return;
                const sc = this.getWindowData?.()?.shortcuts;
                if (direction === 'in') sc?.zoomIn();
                else if (direction === 'out') sc?.zoomOut();
            }
            catch (e) { log.debug('tabs', 'wheel zoom', e); }
        });
        tab.webContents.on('will-navigate', blockDangerousNav);
        tab.webContents.on('will-redirect', blockDangerousNav);
        /* An Essential stays on its site. A link that would take it somewhere
           else opens as a glance OVER it instead — the browsers this design
           follows do the same, precisely so the one tab you keep pointing at
           a site is still pointing at it an hour later. Sign-in hand-offs and a
           tab that has already been sent elsewhere deliberately are left alone
           (features/tabs/essential-rules.js). */
        tab.webContents.on('will-navigate', (event, url) => {
            try {
                if (!this._essentialPeek(tabIndex, url))
                    return;
                event.preventDefault();
                this.openGlance(url);
            }
            catch (e) { log.debug('tabs', 'essential peek', e); }
        });
        tab.webContents.on('did-navigate', (event, url) => {
            // Keep the view backing in sync: frosted (transparent) for internal
            // pages, opaque for web content so vibrancy doesn't bleed through.
            this._applyTabBackground(tab, url);
            this._markColorSchemeRendered(tab);
            // Restore the zoom this site was last read at. Chromium resets the
            // level per navigation, so this has to run on every one.
            zoom.apply(tab.webContents, url);
            // Navigating away invalidates the restored reading position.
            if (tab._restoreScroll === false)
                this.tabScroll.delete(tabIndex);
            // Reader view loaded — keep the address bar showing the real page URL
            // and the article title instead of the internal file:// path.
            if (url.includes('/Reader/index.html')) {
                const orig = this.readerOriginal.get(tabIndex) || '';
                const art = this.readerArticles.get(tabIndex);
                this.tabUrls.set(tabIndex, orig || 'reader');
                lastAddedUrl = orig;
                this.sendTabUpdate(tabIndex, tab, orig, art?.title || 'Reader View');
                this.sendNavigationUpdate(tabIndex);
                try {
                    this.mainWindow.webContents.send('reader-state', { index: tabIndex, active: true, available: true });
                }
                catch (e) { log.debug('tabs', 'blockDangerousNav', e); }
                isNavigatingProgrammatically = false;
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
                    this.tabUrls.set(tabIndex, failed);
                    lastAddedUrl = failed;
                    tab.lazyTitle = title;
                    this.sendTabUpdate(tabIndex, tab, failed, title);
                    this.sendNavigationUpdate(tabIndex);
                    isNavigatingProgrammatically = false;
                    snapNative();
                    return;
                }
            }
            // Any other navigation exits reader mode for this tab.
            if (this.readerMode.has(tabIndex)) {
                this.readerMode.delete(tabIndex);
                this.readerArticles.delete(tabIndex);
                try {
                    this.mainWindow.webContents.send('reader-state', { index: tabIndex, active: false });
                }
                catch (e) { log.debug('tabs', 'blockDangerousNav', e); }
            }
            if (url === 'about:blank') {
                // The blank tab. It carries the 'newtab' token so the omnibox
                // stays empty and the tab still reads as blank.
                this.tabUrls.set(tabIndex, 'newtab');
                lastAddedUrl = 'newtab';
                this.sendTabUpdate(tabIndex, tab, 'newtab');
                this.sendNavigationUpdate(tabIndex);
                return;
            }
            if (!isAppFile(url) && !isNavigatingProgrammatically && followNativeStep(url)) {
                recordStep(url);
            }
            else if (!isAppFile(url) && !isNavigatingProgrammatically) {
                if (lastAddedUrl !== url) {
                    this.tabUrls.set(tabIndex, url);
                    this.navigationHistory.addEntry(tabIndex, url);
                    lastAddedUrl = url;
                    this.sendTabUpdate(tabIndex, tab, url);
                    this.sendNavigationUpdate(tabIndex);
                    if (!this.privateTabs.has(tabIndex)) {
                        this.addToHistory(url, tab.webContents.getTitle(), this.tabContainers.get(tabIndex) || null);
                    }
                    this.saveStateDebounced();
                }
            }
            else if (isAppFile(url)) {
                // Internal page → a northstar:// token (e.g. 'settings/appearance'),
                // else the plain new-tab page.
                const token = internalTokenFor(url) || 'newtab';
                const base = token.split('/')[0];
                this.tabUrls.set(tabIndex, token);
                lastAddedUrl = token;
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
            isNavigatingProgrammatically = false;
            snapNative();
        });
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
        tab.webContents.on('did-create-window', (win, details) => {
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
                try { win.setIcon(require('path').join(__dirname, '..', '..', process.platform === 'win32' ? 'logo-win.png' : 'logo.png')); }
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
            // Block dangerous protocols outright, whatever the disposition.
            try {
                const proto = new URL(url).protocol;
                if (proto === 'javascript:' || proto === 'data:' || proto === 'vbscript:') {
                    return { action: 'deny' };
                }
            }
            catch {
                return { action: 'deny' };
            }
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
            // Shift+click: a new window, as every browser does it.
            if (disposition === 'new-window' && this.windowManager) {
                setImmediate(() => {
                    try { this.windowManager.createWindow(1000, 700, { url, private: this.privateTabs.has(tabIndex) || !!this.isPrivateWindow }); }
                    catch (e) { log.warn('tabs', 'shift-click window failed', e); }
                });
                return { action: 'deny' };
            }
            // A plain click on a target=_blank link, or Ctrl+Shift+click, opens
            // the tab IN FRONT ('foreground-tab'); Ctrl+click and middle-click
            // keep it behind ('background-tab'). Every tab used to open behind,
            // so a target=_blank link looked as if it had done nothing.
            const foreground = disposition === 'foreground-tab';
            setImmediate(async () => {
                const isPriv = this.privateTabs.has(tabIndex);
                const srcContainer = this.tabContainers.get(tabIndex) || null;
                const r = this.resolveIsolation(tabIndex, url, srcContainer);
                if (r.mode === 'isolate') {
                    this.openInContainer(url, containers.instanceForHost(url, this.profileId).id, tabIndex);
                    return;
                }
                if (r.mode === 'ask') {
                    const decision = await this._promptIsolate(this.tabMap.get(tabIndex)?.webContents, url);
                    if (decision === 'isolate') {
                        this.openInContainer(url, containers.instanceForHost(url, this.profileId).id, tabIndex);
                        return;
                    }
                    const ni = this.createTab(tabIndex, foreground, isPriv);
                    this.loadUrl(ni, url);
                    return;
                }
                // 'keep' carries the opener's instance; 'default' → default session.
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
        tab.webContents.on('devtools-open-url', (_event, url) => {
            try {
                const proto = new URL(url).protocol;
                if (proto === 'javascript:' || proto === 'data:' || proto === 'vbscript:')
                    return;
            }
            catch {
                return;
            }
            setImmediate(() => {
                const isPriv = this.privateTabs.has(tabIndex);
                const newIndex = this.createTab(tabIndex, false, isPriv);
                this.loadUrl(newIndex, url);
            });
        });
        tab.webContents.on('did-navigate-in-page', (event, url, isMainFrame) => {
            // An iframe's own hash/pushState change is not this tab moving: it
            // put the embedded frame's address in the tab's history and bar.
            if (isMainFrame === false)
                return;
            if (url === 'about:blank') {
                // The blank tab. It carries the 'newtab' token so the omnibox
                // stays empty and the tab still reads as blank.
                this.tabUrls.set(tabIndex, 'newtab');
                lastAddedUrl = 'newtab';
                this.sendTabUpdate(tabIndex, tab, 'newtab');
                this.sendNavigationUpdate(tabIndex);
                return;
            }
            if (!isAppFile(url) && !isNavigatingProgrammatically && followNativeStep(url)) {
                recordStep(url);
            }
            else if (!isAppFile(url) && !isNavigatingProgrammatically) {
                const currentUrl = this.tabUrls.get(tabIndex);
                if (currentUrl !== url && lastAddedUrl !== url) {
                    this.tabUrls.set(tabIndex, url);
                    // Mirror what the page did: replaceState (same slot) swaps
                    // the current entry, pushState / a #link adds its own step.
                    let now = null;
                    try { now = nativeUrls(); }
                    catch (e) { log.debug('tabs', 'in-page native history', e); }
                    if (now && nativeSnap && now.at === nativeSnap.at && now.urls.length === nativeSnap.urls.length)
                        this.navigationHistory.replaceCurrentEntry(tabIndex, url);
                    else
                        this.navigationHistory.addEntry(tabIndex, url, { exact: !!(now && nativeSnap && now.at > nativeSnap.at) });
                    lastAddedUrl = url;
                    this.sendTabUpdate(tabIndex, tab, url);
                    this.sendNavigationUpdate(tabIndex);
                    if (!this.privateTabs.has(tabIndex)) {
                        this.addToHistory(url, tab.webContents.getTitle(), this.tabContainers.get(tabIndex) || null);
                    }
                    this.saveStateDebounced();
                }
            }
            else if (isAppFile(url)) {
                // Settings section changes drive location.hash → recompute the
                // northstar://settings/<section> token so the omnibox stays live.
                const token = internalTokenFor(url);
                if (token && this.tabUrls.get(tabIndex) !== token) {
                    this.tabUrls.set(tabIndex, token);
                    lastAddedUrl = token;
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
            isNavigatingProgrammatically = false;
            snapNative();
        });
        tab.isNavigatingProgrammatically = () => isNavigatingProgrammatically;
        tab.setNavigatingProgrammatically = (value) => { isNavigatingProgrammatically = value; };
        // HTML5 Fullscreen (e.g. YouTube videos)
        tab.webContents.on('enter-html-full-screen', () => {
            this.isHtmlFullScreen = true;
            this.htmlFullScreenRequested = !this.userFullScreenActive;
            if (this.htmlFullScreenRequested && !this.mainWindow.isFullScreen()) {
                this.mainWindow.setFullScreen(true);
            }
            this.resizeAllTabs();
        });
        tab.webContents.on('leave-html-full-screen', () => {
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
                    catch (e) { log.debug('tabs', 'blockDangerousNav', e); }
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
        // ── Crash + hang recovery ────────────────────────────────────────────
        // Without these a crashed renderer leaves a blank rectangle the user can
        // only fix by closing the tab, and a page stuck in a loop can't be
        // stopped from the UI at all.
        tab.webContents.on('render-process-gone', (_event, details) => {
            // 'clean-exit' is the sleep scan discarding an idle tab on purpose.
            if (details?.reason === 'clean-exit' || tab.slept || tab._unloading)
                return;
            const url = this.tabUrls.get(tabIndex) || '';
            log.error('tabs', `renderer gone for tab ${tabIndex}: ${details?.reason} (exit ${details?.exitCode})`);
            // Mark the row crashed (warning glyph, dimmed title); cleared by the
            // next load the user starts (P1-8). Sent once the crash PAGE has
            // loaded: sent before it, that page's own load cleared the mark at
            // once and the glyph never showed.
            const markCrashed = () => {
                try { this.mainWindow.webContents.send('tab-crashed', { index: tabIndex }); }
                catch (e) { log.debug('tabs', 'tab-crashed', e); }
            };
            try { tab.webContents.once('did-stop-loading', markCrashed); }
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
                try { return new URL(this.tabUrls.get(tabIndex) || '').host; }
                catch { return 'This page'; }
            })();
            // A tab-scoped overlay (P2-3), not a native message box: it matches
            // the chrome, is anchored to this page's card, and auto-dismisses
            // when the page recovers (responsive, below).
            hangPrompt.show(this.getWindowData(), this, tabIndex, host);
        };
        const recovered = () => {
            if (!tab._hangPrompt)
                return;
            tab._hangPrompt = false;
            try { hangPrompt.hide(this.getWindowData()); }
            catch (e) { log.debug('tabs', 'hang prompt hide', e); }
        };
        tab.webContents.on('unresponsive', offerToStop);
        tab.webContents.on('responsive', recovered);
        // Our own watchdog: Electron's 'unresponsive' never fired for a page
        // view pinned in a loop (measured: nothing after 60s of clicks). When
        // you press a key or click in the page you're looking at, the preload
        // is pinged; no answer within 15s means the page is hung.
        const HANG_MS = 15000;
        let watch = null;
        let pingSeq = 0;
        try {
            tab.webContents.ipc.on('ns:pong', (_e, n) => {
                if (watch && n === watch.n) {
                    clearTimeout(watch.timer);
                    watch = null;
                }
                recovered();
            });
        }
        catch (e) { log.warn('tabs', 'hang watchdog pong', e); }
        tab.webContents.on('input-event', (_e, input) => {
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
        // A load that ended without replacing the page — stopped (Esc), turned
        // into a download, blocked — must not leave the bar and the row naming
        // the address that never loaded. Checked once loading has settled: a
        // failure's error page is itself loading by then and owns the bar.
        tab.webContents.on('did-stop-loading', () => {
            setTimeout(() => {
                try {
                    if (tab.slept || tab.webContents.isDestroyed() || tab.webContents.isLoading() || isNavigatingProgrammatically)
                        return;
                    this.revertToCommitted(tabIndex);
                }
                catch (e) { log.debug('tabs', 'revert abandoned load', e); }
            }, 150);
        });
        // Error page — skip aborts (e.g. navigating away mid-load) and sub-frame errors
        tab.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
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
            isNavigatingProgrammatically = true;
            tab.webContents.loadFile(resolveAppFile('renderer/Error/index.html'), { search: '?' + params.toString() });
            // A failed http(s) load may mean a captive portal intercepted us
            // (redirect / TLS block) — probe and, if so, auto-open its sign-in page.
            if ((validatedURL || '').startsWith('http'))
                captivePortal.check((loginUrl) => this.openCaptivePortalSignIn(loginUrl));
        });
        tab.webContents.on('found-in-page', (event, result) => {
            // Only the tab being searched reports into the bar.
            if (this.findDialog && this.findDialog.activeTab === tab) {
                this.findDialog.handleFindResult(result);
            }
        });
        tab.webContents.on('page-title-updated', (event, title) => {
            if (tab._unloading)
                return; // discarding: keep the row's own title
            // The error page's own title is not the failed site's name (the
            // row shows its host), and must not land in that site's history.
            try { if (/\/renderer\/(Error|Crashed)\/index\.html/.test(tab.webContents.getURL())) return; }
            catch (e) { log.debug('tabs', 'title on error page', e); }
            tab.lazyTitle = title;
            this.navigationHistory.setCurrentTitle(tabIndex, title);
            const currentUrl = this.tabUrls.get(tabIndex) || '';
            // The visit was recorded at navigation, before the document had a
            // title. This is where the real one shows up, so this is where
            // history learns it — otherwise every row keeps the URL-shaped
            // placeholder getTitle() returned at commit time.
            if (!this.privateTabs.has(tabIndex))
                this.updateHistoryTitle(currentUrl, title, this.tabContainers.get(tabIndex) || null);
            if (currentUrl !== 'newtab' && currentUrl !== 'history' && !isAppFile(currentUrl)) {
                this.sendTabUpdate(tabIndex, tab, currentUrl, title);
            }
        });
        tab.webContents.on('page-favicon-updated', (event, favicons) => {
            const currentUrl = this.tabUrls.get(tabIndex) || '';
            if (currentUrl !== 'newtab' && currentUrl !== 'history' && !isAppFile(currentUrl)) {
                const favicon = favicons && favicons.length > 0 ? favicons[0] : null;
                this.sendTabUpdate(tabIndex, tab, currentUrl, tab.webContents.getTitle(), favicon);
                // Cache this visited site's favicon by host so suggestions/bookmarks
                // can show it later with no network fetch (features/favicon-store.js).
                if (!this.privateTabs.has(tabIndex))
                    faviconStore.remember(currentUrl, favicon);
            }
        });
        // Local dev pages: count console errors for the address bar's Dev chip.
        try {
            require('../dev-mode').watchConsole(tab.webContents, () => this.tabUrls.get(tabIndex) || '',
                (count) => { if (!this.mainWindow?.isDestroyed()) this.mainWindow.webContents.send('tab-dev-errors', { index: tabIndex, count }); });
        }
        catch (e) { log.debug('tabs', 'dev console watch', e); }
        this.pageTint.attach(tabIndex, tab);
        tab.webContents.on('did-start-loading', () => {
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
        tab.webContents.on('dom-ready', () => {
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
                catch(e){}
            }, 3000);
        });
        tab.webContents.on('did-finish-load', () => {
            this.sendNavigationUpdate(tabIndex);
            this.detectReaderable(tabIndex, tab);
            // A tab restored from the last session opens where it was left. Once
            // only: after this the page owns its own scrolling. Deferred a beat
            // so late-laying-out pages don't snap back to the top.
            const y = this.tabScroll.get(tabIndex);
            if (y > 0 && tab._restoreScroll !== false) {
                tab._restoreScroll = false;
                setTimeout(() => {
                    try {
                        tab.webContents.executeJavaScript(`window.scrollTo(0, ${Number(y) || 0})`, true).catch((e) => log.warn('tabs', 'restore scroll position', e));
                    }
                    catch(e){}
                }, 220);
            }
        });
        tab.webContents.on('did-stop-loading', () => {
            clearTimeout(tab._loadingCapTimer);
            this.sendNavigationUpdate(tabIndex);
            this.sendLoadingState(tabIndex, false);
        });
        // Picture-in-Picture is only offered while media is actually playing.
        // Track a per-tab flag and tell the chrome to show/hide the PiP button.
        tab.webContents.on('media-started-playing', () => {
            // A background-opened tab the user hasn't viewed yet must not play
            // media on its own — muted autoplay, or user-activation inherited from
            // the click that opened the tab, can otherwise start a video in the
            // background. Pause it and don't mark it as playing; showTab clears the
            // hold, so it plays normally once the user actually opens the tab.
            if (tab.bgHoldMedia && tabIndex !== this.activeTabIndex) {
                try {
                    tab.webContents.executeJavaScript("(()=>{try{document.querySelectorAll('video,audio').forEach(m=>{try{m.pause();}catch(e){}});}catch(e){}})()", true).catch((e) => log.warn('tabs', 'pause background media', e));
                }
                catch(e){}
                return;
            }
            tab.hasPlayingMedia = true;
            if (tabIndex === this.activeTabIndex) {
                try {
                    this.mainWindow.webContents.send('media-state', { index: tabIndex, playing: true });
                }
                catch(e){}
            }
            // Mini player: media playing in a background tab shows the overlay.
            lifecycle.emit('media-state', { tabs: this, index: tabIndex, playing: true });
            this.sendMediaIndicators(tabIndex, tab); // muted tabs stay marked while playing
        });
        tab.webContents.on('media-paused', () => {
            tab.hasPlayingMedia = false;
            if (tabIndex === this.activeTabIndex) {
                try {
                    this.mainWindow.webContents.send('media-state', { index: tabIndex, playing: false });
                }
                catch(e){}
            }
            lifecycle.emit('media-state', { tabs: this, index: tabIndex, playing: false });
            this.sendMediaIndicators(tabIndex, tab);
        });
        // ── Tab-strip media indicators ────────────────────────────────────────
        // Speaker on audible tabs; mic/camera (recording) from the permission
        // layer's custom event — a granted getUserMedia is when capture starts.
        // Chromium gives no stream-ended signal, so recording clears on
        // navigation (the temp permission grants clear there too).
        tab.webContents.on('audio-state-changed', (e) => {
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
        tab.webContents.ipc.on('page-dirty', () => { tab.dirty = true; });
        tab.webContents.ipc.on('page-pip', (_e, active) => { tab.inPiP = !!active; });
        tab.webContents.on('media-capture-started', (names) => {
            if (!tab.capturing)
                tab.capturing = new Set();
            (Array.isArray(names) ? names : []).forEach(n => tab.capturing.add(n));
            this.sendMediaIndicators(tabIndex, tab);
        });
        tab.webContents.on('did-navigate', () => {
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
        });
    },
};
