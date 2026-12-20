/**
 * IPC handlers — navigating a tab and acting on the page it shows.
 *
 * Covers: back, forward, reload, stop, the back/forward history menu, reader
 * mode, picture-in-picture, find, print, save page, zoom, and the navigation
 * helpers the history and bookmarks pages use.
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const log = require('../features/log');
const overlayMenu = require('../features/overlay-menu');
const { Menu } = require('electron');
const { sanitizeUrl } = require('../features/url-security');
const zoom = require('../features/zoom');
const focusReturn = require('../features/focus-return');
const faviconStore = require('../features/favicon-store');
const { senderLookup } = require('./sender');
// Compact label for a per-tab history entry ("host/path…")
function navEntryLabel(url) {
    if (!url || url === 'newtab')
        return 'New Tab';
    if (url === 'settings')
        return 'Settings';
    if (url === 'history')
        return 'History';
    if (url === 'bookmarks')
        return 'Bookmarks';
    try {
        const u = new URL(url);
        let label = u.hostname.replace(/^www\./, '') + (u.pathname !== '/' ? u.pathname : '');
        if (u.search)
            label += u.search;
        return label.length > 60 ? label.slice(0, 57) + '…' : label;
    }
    catch {
        return url.length > 60 ? url.slice(0, 57) + '…' : url;
    }
}
function register(ipcMain, { wm }) {
    const { windowOf, forWindow } = senderLookup(wm);
    ipcMain.handle('goBack', forWindow((wd, index) => {
        wd.tabs.goBack(index);
    }));
    ipcMain.handle('goForward', forWindow((wd, index) => {
        wd.tabs.goForward(index);
    }));
    ipcMain.handle('reload', forWindow((wd, index) => {
        wd.tabs.reload(index);
    }));
    // Mouse thumb buttons forwarded from a page (see preload.js) — the page view
    // eats WM_APPCOMMAND, so this is how back/forward reach the tab over a page.
    ipcMain.on('nav:mouse', (_e, dir) => {
        try {
            const t = windowOf(_e)?.tabs;
            if (!t) return;
            if (dir === 'back') t.goBack(t.activeTabIndex);
            else if (dir === 'forward') t.goForward(t.activeTabIndex);
        }
        catch (e) { log.debug('tabs', 'nav:mouse', e); }
    });
    // Tab past the page's last control (preload.js): focus goes to the
    // address bar, the toolbar's keyboard entry point, as in other browsers.
    ipcMain.on('page:tab-out', (_e, reverse) => {
        try {
            const wd = windowOf(_e);
            const active = wd?.tabs?.tabMap.get(wd.tabs.activeTabIndex);
            if (!wd || active?.webContents !== _e.sender || wd.window.isDestroyed())
                return;
            const chrome = wd.window.webContents;
            chrome.executeJavaScript('(() => { const el = document.getElementById("searchBar"); if (el) { el.focus(); el.select(); } })()')
                .catch((e) => log.debug('tabs', 'tab-out bar', e))
                .finally(() => {
                    try { chrome.focus(); }
                    catch (e) { log.debug('tabs', 'tab-out focus', e); }
                });
            log.debug('tabs', `tab-out ${reverse ? 'backward' : 'forward'}`);
        }
        catch (e) { log.debug('tabs', 'page:tab-out', e); }
    });
    ipcMain.handle('stopTab', (_e, index) => {
        const wd = windowOf(_e);
        const tab = wd?.tabs?.tabMap.get(index);
        if (tab) {
            try {
                tab.webContents.stop();
            }
            catch (e) { log.debug('tabs', 'stopTab', e); }
        }
    });
    // Middle-click / Ctrl+click on Back or Forward: that page, in a new tab.
    ipcMain.handle('tab:openHistoryInNewTab', (_e, index, which) => {
        const wd = windowOf(_e);
        if (!wd?.tabs) return null;
        return wd.tabs.openHistoryInNewTab(Number(index), which === 'back' || which === 'forward' ? which : Number(which));
    });
    // Long-press / right-click on back-forward buttons: show the tab's full
    // navigation stack (newest first, current entry checked) as a native menu.
    ipcMain.handle('show-nav-history-menu', (_e, index, x, y) => {
        const wd = windowOf(_e);
        if (!wd?.tabs)
            return false;
        const h = wd.tabs.navigationHistory.getHistory(index);
        if (!h || !Array.isArray(h.entries) || h.entries.length < 2)
            return false;
        // The blank-tab root is not a place you can go back to (canGoBack
        // refuses it), so it is not offered here either.
        const template = [...h.entries].filter(entry => entry.data !== 'newtab').reverse().map(entry => ({
            // Prefer the page title (some browsers show titles in this list); fall
            // back to a compact host/path label when the title isn't known yet.
            label: entry.title || navEntryLabel(entry.data),
            // The site's own icon when we have it, else a globe — never a guess
            // from the page title.
            ...(() => {
                let host = '';
                try { host = new URL(entry.data).hostname; } catch { /* internal token */ }
                const fav = host ? faviconStore.getForHost(host) : '';
                return fav ? { iconUrl: fav } : { glyph: 'globe' };
            })(),
            type: 'checkbox',
            checked: entry.index === h.currentIndex,
            enabled: entry.index !== h.currentIndex,
            click: () => { try {
                wd.tabs.goToHistoryIndex(index, entry.index);
            }
            catch (e) { log.debug('tabs', 'show-nav-history-menu', e); } },
        }));
        // The app's menu (icons, theme, the same rows as everywhere else);
        // native only if the overlay cannot be shown.
        if (overlayMenu.popup(wd, template, x, y))
            return true;
        Menu.buildFromTemplate(template).popup({
            window: wd.window,
            x: Math.round(x),
            y: Math.round(y),
        });
        return true;
    });
    // ── Reader mode + Picture-in-Picture ─────────────────────────────────────
    ipcMain.handle('reader-toggle', (_e, index) => {
        const wd = windowOf(_e);
        if (!wd?.tabs)
            return false;
        const idx = (typeof index === 'number') ? index : wd.tabs.activeTabIndex;
        wd.tabs.toggleReader(idx);
        return true;
    });
    // Served to the reader page: find which tab this webContents is, return its article.
    ipcMain.handle('reader-get-article', (_e) => {
        const wd = windowOf(_e);
        if (!wd?.tabs)
            return null;
        for (const [idx, tab] of wd.tabs.tabMap) {
            if (tab?.webContents === _e.sender)
                return wd.tabs.getReaderArticle(idx);
        }
        return null;
    });
    // Called from the reader page's own "close" button. Guarded so it only ever
    // exits an active reader view (a normal page calling this is a no-op).
    ipcMain.handle('reader-exit', (_e) => {
        const wd = windowOf(_e);
        if (!wd?.tabs)
            return false;
        for (const [idx, tab] of wd.tabs.tabMap) {
            if (tab?.webContents === _e.sender && wd.tabs.readerMode.has(idx)) {
                wd.tabs.toggleReader(idx);
                return true;
            }
        }
        return false;
    });
    ipcMain.handle('toggle-pip', (_e, index) => {
        const wd = windowOf(_e);
        if (!wd?.tabs)
            return false;
        const idx = (typeof index === 'number') ? index : wd.tabs.activeTabIndex;
        wd.tabs.togglePictureInPicture(idx);
        return true;
    });
    // ── Menu actions (find / print / zoom on the active tab) ──────────────────
    const activeTabOf = (wd) => wd?.tabs ? (wd.tabs.tabMap.get(wd.tabs.activeTabIndex) || null) : null;
    ipcMain.handle('menu-find', (_e) => {
        const wd = windowOf(_e);
        const tab = activeTabOf(wd);
        if (tab && wd.tabs.findDialog) {
            try {
                wd.tabs.findDialog.show(tab);
            }
            catch (e) { log.debug('tabs', 'menu-find', e); }
            return true;
        }
        return false;
    });
    ipcMain.handle('menu-print', (_e) => {
        const tab = activeTabOf(windowOf(_e));
        if (tab) {
            try {
                tab.webContents.print();
            }
            catch (e) { log.debug('tabs', 'menu-print', e); }
        }
        return true;
    });
    /* Save the page you are on, as a complete document (the html plus the
       resources it needs) so it opens offline. Electron asks for the path
       itself, so there is no dialog to build here. */
    ipcMain.handle('menu-save-page', async (_e) => {
        const wd = windowOf(_e);
        const tab = activeTabOf(wd);
        if (!tab)
            return false;
        const { dialog } = require('electron');
        let name = 'page';
        try { name = (new URL(tab.webContents.getURL()).hostname || 'page').replace(/^www\./, ''); }
        catch (e) { log.debug('tabs', 'menu-save-page name', e); }
        try {
            const r = await dialog.showSaveDialog(wd.window, {
                title: 'Save page as',
                defaultPath: name + '.html',
                filters: [{ name: 'Web page, complete', extensions: ['html'] }],
            });
            if (r.canceled || !r.filePath)
                return false;
            await tab.webContents.savePage(r.filePath, 'HTMLComplete');
            return true;
        }
        catch (e) {
            log.warn('tabs', 'could not save the page', e);
            return false;
        }
    });
    ipcMain.handle('menu-zoom', (_e, dir) => {
        const wd = windowOf(_e);
        const tab = activeTabOf(wd);
        if (!tab)
            return 100;
        const wc = tab.webContents;
        try {
            if (dir !== 'get') {
                // Chrome's preset steps (features/zoom.js); anything else resets.
                const level = zoom.stepLevel(wc.getZoomLevel(), dir);
                wc.setZoomLevel(level);
                // Remember it for this site (never for private tabs).
                const idx = wd.tabs.activeTabIndex;
                zoom.remember(wd.tabs.tabUrls.get(idx) || '', level,
                    !wd.tabs.privateTabs.has(idx) && !wd.tabs.isPrivateWindow);
            }
            return Math.round(wc.getZoomFactor() * 100);
        }
        catch (e) {
            log.warn('tabs', 'menu zoom', e);
            return 100;
        }
    });
    // ── Navigation helpers (used by history / bookmarks pages) ───────────────
    ipcMain.handle('navigate-active-tab', (_e, url) => {
        const wd = windowOf(_e);
        if (!wd)
            return false;
        wd.tabs.loadUrl(wd.tabs.activeTabIndex, sanitizeUrl(url));
        focusReturn.refocusPage(wd);
        return true;
    });
    ipcMain.handle('active-tab-go-back', (_e) => {
        const wd = windowOf(_e);
        if (!wd)
            return false;
        wd.tabs.goBack(wd.tabs.activeTabIndex);
        return true;
    });
}

module.exports = { register };
