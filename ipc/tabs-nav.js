const log = require('../features/log');
const overlayMenu = require('../features/overlay-menu');
const { Menu } = require('electron');
const { sanitizeUrl } = require('../features/url-security');
const commands = require('../features/commands');
const focusReturn = require('../features/focus-return');
const faviconStore = require('../features/favicon-store');
const { senderLookup } = require('./sender');
// e.g. "host/path…"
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
function register(ipcMain, { windowManager }) {
    const { windowOf, forWindow } = senderLookup(windowManager);
    ipcMain.handle('goBack', forWindow((windowRecord, index) => {
        windowRecord.tabs.goBack(index);
    }));
    ipcMain.handle('goForward', forWindow((windowRecord, index) => {
        windowRecord.tabs.goForward(index);
    }));
    ipcMain.handle('reload', forWindow((windowRecord, index) => {
        windowRecord.tabs.reload(index);
    }));
    // the page view eats the window's app-command event, so preload.js sends it
    ipcMain.on('nav:mouse', (_e, dir) => {
        try {
            const t = windowOf(_e)?.tabs;
            if (!t) return;
            if (dir === 'back') t.goBack(t.activeTabIndex);
            else if (dir === 'forward') t.goForward(t.activeTabIndex);
        }
        catch (e) { log.debug('tabs', 'nav:mouse', e); }
    });
    // Tab on the last control of a page (see preload.js) goes to the address bar
    ipcMain.on('page:tab-out', (_e, reverse) => {
        try {
            const windowRecord = windowOf(_e);
            const active = windowRecord?.tabs?.tab(windowRecord.tabs.activeTabIndex)?.view;
            if (!windowRecord || active?.webContents !== _e.sender || windowRecord.window.isDestroyed())
                return;
            const chrome = windowRecord.window.webContents;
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
        const windowRecord = windowOf(_e);
        const tab = windowRecord?.tabs?.tab(index)?.view;
        if (tab) {
            try {
                tab.webContents.stop();
            }
            catch (e) { log.debug('tabs', 'stopTab', e); }
        }
    });
    // middle-click or Ctrl+click
    ipcMain.handle('tab:openHistoryInNewTab', (_e, index, which) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs) return null;
        return windowRecord.tabs.openHistoryInNewTab(Number(index), which === 'back' || which === 'forward' ? which : Number(which));
    });
    // newest first, the current one is checked
    ipcMain.handle('show-nav-history-menu', (_e, index, x, y) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs)
            return false;
        const h = windowRecord.tabs.navigationHistory.getHistory(index);
        if (!h || !Array.isArray(h.entries) || h.entries.length < 2)
            return false;
        // canGoBack skips the blank tab too
        const template = [...h.entries].filter(entry => entry.data !== 'newtab').reverse().map(entry => ({
            // the title may not be known yet
            label: entry.title || navEntryLabel(entry.data),
            ...(() => {
                let host = '';
                try { host = new URL(entry.data).hostname; } catch { /* internal page */ }
                const fav = host ? faviconStore.getForHost(host) : '';
                return fav ? { iconUrl: fav } : { glyph: 'globe' };
            })(),
            type: 'checkbox',
            checked: entry.index === h.currentIndex,
            enabled: entry.index !== h.currentIndex,
            click: () => { try {
                windowRecord.tabs.goToHistoryIndex(index, entry.index);
            }
            catch (e) { log.debug('tabs', 'show-nav-history-menu', e); } },
        }));
        // only falls back to the native menu if ours can't be shown
        if (overlayMenu.popup(windowRecord, template, x, y))
            return true;
        Menu.buildFromTemplate(template).popup({
            window: windowRecord.window,
            x: Math.round(x),
            y: Math.round(y),
        });
        return true;
    });
    ipcMain.handle('reader-toggle', (_e, index) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs)
            return false;
        const idx = (typeof index === 'number') ? index : windowRecord.tabs.activeTabIndex;
        windowRecord.tabs.toggleReader(idx);
        return true;
    });
    ipcMain.handle('reader-get-article', (_e) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs)
            return null;
        for (const [idx, { view: tab }] of windowRecord.tabs.records) {
            if (tab?.webContents === _e.sender)
                return windowRecord.tabs.getReaderArticle(idx);
        }
        return null;
    });
    // does nothing on a page that isn't in reader mode
    ipcMain.handle('reader-exit', (_e) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs)
            return false;
        for (const [idx, { view: tab }] of windowRecord.tabs.records) {
            if (tab?.webContents === _e.sender && windowRecord.tabs.tab(idx)?.reading) {
                windowRecord.tabs.toggleReader(idx);
                return true;
            }
        }
        return false;
    });
    ipcMain.handle('toggle-pip', (_e, index) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs)
            return false;
        const idx = (typeof index === 'number') ? index : windowRecord.tabs.activeTabIndex;
        windowRecord.tabs.togglePictureInPicture(idx);
        return true;
    });
    const activeTabOf = (windowRecord) => windowRecord?.tabs ? (windowRecord.tabs.tab(windowRecord.tabs.activeTabIndex)?.view || null) : null;
    ipcMain.handle('menu-zoom', (_e, dir) => {
        const windowRecord = windowOf(_e);
        const tab = activeTabOf(windowRecord);
        if (!tab)
            return 100;
        const wc = tab.webContents;
        try {
            const id = { in: 'zoomIn', out: 'zoomOut', reset: 'zoomReset' }[dir]; // 'get' doesn't change anything
            if (id)
                commands.run(id, { tabs: windowRecord.tabs });
            return Math.round(wc.getZoomFactor() * 100);
        }
        catch (e) {
            log.warn('tabs', 'menu zoom', e);
            return 100;
        }
    });
    ipcMain.handle('navigate-active-tab', (_e, url) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord)
            return false;
        windowRecord.tabs.loadUrl(windowRecord.tabs.activeTabIndex, sanitizeUrl(url));
        focusReturn.refocusPage(windowRecord);
        return true;
    });
    ipcMain.handle('active-tab-go-back', (_e) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord)
            return false;
        windowRecord.tabs.goBack(windowRecord.tabs.activeTabIndex);
        return true;
    });
}

module.exports = { register };
