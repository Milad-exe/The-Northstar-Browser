const log = require('../features/log');
const { sanitizeUrl } = require('../features/url-security');
const { isAppFileUrl } = require('../app-paths');
const focusReturn = require('../features/focus-return');
const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager }) {
    const { windowOf, forWindow } = senderLookup(windowManager);
    // saved with the session, the page throttles it
    ipcMain.on('page:scroll', (e, y) => {
        const windowRecord = windowOf(e);
        if (!windowRecord?.tabs || !Number.isFinite(y))
            return;
        for (const [idx, { view: tab }] of windowRecord.tabs.records) {
            if (tab?.webContents === e.sender) {
                windowRecord.tabs.updateTab(idx, { scroll: Math.max(0, Math.round(y)) });
                return;
            }
        }
    });
    ipcMain.handle('addTab', (_e) => {
        const windowRecord = windowOf(_e);
        // the caller loads something into it, e.g. Duplicate Tab
        return windowRecord ? windowRecord.tabs.createTab() : null;
    });
    // gets its own in-memory session
    ipcMain.handle('addPrivateTab', forWindow((windowRecord) => {
        windowRecord.tabs.openNewTabPage(true); // same page as Ctrl+T
    }));
    ipcMain.handle('tab:openAt', (_e, url, afterIndex, folder, activate) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs || typeof url !== 'string') return null;
        const after = Number.isInteger(afterIndex) ? afterIndex : null;
        return windowRecord.tabs.openUrlAt(sanitizeUrl(url), after, folder ? String(folder) : null, activate !== false);
    });
    // loads once you switch to it
    ipcMain.handle('addTabLazy', forWindow((windowRecord, url) => {
        const safe = sanitizeUrl(url);
        let title = safe;
        try {
            title = new URL(safe).hostname;
        }
        catch (e) { log.debug('tabs', 'addTabLazy', e); }
        windowRecord.tabs.createLazyTab(safe, title, false, false, true, true);
    }));
    ipcMain.handle('removeTab', forWindow((windowRecord, index) => {
        // the page may ask "Leave site?" first
        windowRecord.tabs.askToClose(index, () => windowRecord.tabs.removeTab(index));
    }));
    ipcMain.handle('switchTab', forWindow((windowRecord, index) => {
        windowRecord.tabs.showTab(index);
    }));
    ipcMain.handle('loadUrl', (e, index, url) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        if (!windowRecord)
            return;
        // data: urls are fine when typed into our own address bar or new-tab page,
        // blocked from anywhere else
        const typed = e.sender === windowRecord.window.webContents || isAppFileUrl(e.sender.getURL());
        windowRecord.tabs.loadUrl(index, sanitizeUrl(url, { allowData: typed }));
        // so Space and Page Down work right away
        if (windowRecord.tabs.activeTabIndex === index)
            focusReturn.refocusPage(windowRecord);
    });
    // so you're back in the right account
    // if the container is gone, make a new one for the site
    ipcMain.handle('tab:openInContainer', forWindow((windowRecord, containerId, url) => {
        const containers = require('../features/containers');
        const safe = sanitizeUrl(url);
        if (containerId != null && containers.getContainer(String(containerId)))
            windowRecord.tabs.openInContainer(safe, String(containerId));
        else
            windowRecord.tabs.openIsolatedInstance(safe);
    }));
    ipcMain.handle('tab:reopenClosed', forWindow((windowRecord) => { windowRecord.tabs?.reopenClosedTab(); }));
    ipcMain.handle('tab:setHome', (_e, index, url) => windowOf(_e)?.tabs?.setPinnedHome(index, url) || false);
    ipcMain.handle('tab:resetPinned', (_e, index) => windowOf(_e)?.tabs?.resetPinnedTab(index) || false);
    ipcMain.handle('tab:getHome', (_e, index) => windowOf(_e)?.tabs?.tab(Number(index))?.home || '');
    ipcMain.handle('tab:unload', (_e, index) => windowOf(_e)?.tabs?.unloadTab(index) || false);
    ipcMain.handle('tab:closePinnedPage', (_e, index) => windowOf(_e)?.tabs?.closePinnedPage(index) || false);
    ipcMain.handle('tab:unloadWorkspace', (_e, space) => windowOf(_e)?.tabs?.unloadSpace(space) || 0);
    ipcMain.handle('tab:setIcon', forWindow((windowRecord, index, icon) => {
        windowRecord.tabs?.setTabIcon(index, icon);
    }));
    ipcMain.handle('tab:setLabel', forWindow((windowRecord, index, label) => {
        windowRecord.tabs?.setTabLabel(index, label);
    }));
    ipcMain.handle('newWindow', () => {
        windowManager.createWindow();
    });
    ipcMain.handle('newPrivateWindow', (_e) => {
        windowManager.createWindow(800, 600, { private: true });
    });
    ipcMain.handle('isPrivateWindow', (_e) => {
        const windowRecord = windowOf(_e);
        return windowRecord?.tabs?.isPrivateWindow ?? false;
    });
    // sync so the renderer can set up in one go
    ipcMain.on('is-private-window-sync', (_e) => {
        const windowRecord = windowOf(_e);
        _e.returnValue = windowRecord?.tabs?.isPrivateWindow ?? false;
    });
    ipcMain.handle('getTabUrl', (_e, index) => {
        const windowRecord = windowOf(_e);
        return windowRecord ? (windowRecord.tabs.tab(index)?.url || '') : '';
    });
    ipcMain.handle('pinTab', (_e, index) => {
        const windowRecord = windowOf(_e);
        if (windowRecord && windowRecord.tabs) {
            windowRecord.tabs.pinTab(index);
            return true;
        }
        return false;
    });
    // seconds, 0 = off
    ipcMain.handle('tab:auto-reload-get', (_e, index) => windowOf(_e)?.tabs?.autoReload?.get(index) || 0);
    ipcMain.handle('tab:auto-reload-set', (_e, index, secs) => windowOf(_e)?.tabs?.autoReload?.set(index, secs) || 0);
    // not available in private tabs
    ipcMain.handle('tab:site-muted-get', (_e, index) => {
        const url = windowOf(_e)?.tabs?.tab(Number(index))?.url;
        return require('../features/site-mute').isMutedSite(url);
    });
    ipcMain.handle('tab:site-muted-set', (_e, index, on) => {
        const windowRecord = windowOf(_e);
        const t = windowRecord?.tabs;
        if (!t || t.isPrivateWindow || t.tab(Number(index))?.private || t.tab(Number(index))?.view?.isPrivate)
            return false;
        const siteMute = require('../features/site-mute');
        siteMute.bind(windowManager);
        return siteMute.set(t.tab(Number(index))?.url, !!on);
    });
    ipcMain.handle('tab:install-app', (_e, index) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs)
            return null;
        try { return require('../features/site-apps').installFromTab(windowRecord, Number(index))?.id || null; }
        catch (err) { log.error('tabs', 'install app', err); return null; }
    });
    ipcMain.handle('tab:dev-action', (_e, index, action) => {
        const tabs = windowOf(_e)?.tabs;
        const wc = tabs?.tab(Number(index))?.view?.webContents;
        const devMode = require('../features/dev-mode');
        if (!wc || !devMode.isDevUrl(tabs.tab(Number(index))?.url))
            return false;
        if (action === 'copy-url') {
            require('electron').clipboard.writeText(tabs.tab(Number(index))?.url || '');
            return true;
        }
        return devMode.run(wc, String(action));
    });
    ipcMain.handle('muteTab', (_e, index) => {
        const windowRecord = windowOf(_e);
        if (windowRecord && windowRecord.tabs) {
            windowRecord.tabs.muteTab(index);
            return true;
        }
        return false;
    });
    ipcMain.handle('reorderTabs', (_e, order) => {
        const windowRecord = windowOf(_e);
        if (windowRecord && windowRecord.tabs) {
            windowRecord.tabs.reorderTabs(order);
            return true;
        }
        return false;
    });
    // the order the tabs are drawn in, for Ctrl+1-9 and Ctrl+Tab
    // separate from tabOrder, reorderTabs only takes the full list for every space
    ipcMain.on('tabs:visual-order', (_e, order) => {
        const windowRecord = windowOf(_e);
        if (windowRecord?.tabs && Array.isArray(order))
            windowRecord.tabs.visualOrder = order.map(Number).filter(Number.isInteger);
    });
    ipcMain.handle('tab:duplicate', (_e, index) => {
        const windowRecord = windowOf(_e);
        return windowRecord?.tabs ? windowRecord.tabs.duplicateTab(Number(index)) : null;
    });
    ipcMain.handle('tabs:new-page', (e) => {
        const windowRecord = windowOf(e);
        return windowRecord?.tabs ? windowRecord.tabs.openInternalPage('home') : null;
    });
}

module.exports = { register };
