/**
 * IPC handlers — basic tab operations.
 *
 * Covers: create (normal, private, lazy, at a drop position, the new-tab page),
 * close, switch, load, open in a container, pin, mute, reorder, the drawn order,
 * duplicate, reopen closed, a pinned tab's home and icon/label, unload, new
 * windows and the private-window query.
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const log = require('../features/log');
const { sanitizeUrl } = require('../features/url-security');
const { isAppFileUrl } = require('../app-paths');
const focusReturn = require('../features/focus-return');
const { senderLookup } = require('./sender');
function register(ipcMain, { wm }) {
    const { windowOf, forWindow } = senderLookup(wm);
    // Reading position from a page's preload (throttled there). Stored per tab
    // so buildSerializableState() can put it in the session file.
    ipcMain.on('page:scroll', (e, y) => {
        const wd = windowOf(e);
        if (!wd?.tabs || !Number.isFinite(y))
            return;
        for (const [idx, tab] of wd.tabs.tabMap) {
            if (tab?.webContents === e.sender) {
                wd.tabs.tabScroll.set(idx, Math.max(0, Math.round(y)));
                return;
            }
        }
    });
    // ── Basic tab operations ──────────────────────────────────────────────────
    ipcMain.handle('addTab', (_e) => {
        const wd = windowOf(_e);
        // Returns the new tab's index so callers can load into it (Duplicate Tab).
        return wd ? wd.tabs.createTab() : null;
    });
    // Private tab: fully isolated in-memory session, wiped when the tab closes.
    ipcMain.handle('addPrivateTab', forWindow((wd) => {
        wd.tabs.openNewTabPage(true); // on the private new-tab page, like Ctrl+T
    }));
    // A drop on the tab strip: a new tab exactly where the drop line was.
    ipcMain.handle('tab:openAt', (_e, url, afterIndex, folder, activate) => {
        const wd = windowOf(_e);
        if (!wd?.tabs || typeof url !== 'string') return null;
        const after = Number.isInteger(afterIndex) ? afterIndex : null;
        return wd.tabs.openUrlAt(sanitizeUrl(url), after, folder ? String(folder) : null, activate !== false);
    });
    // Open a URL in a new background tab without loading it until the user switches to it
    ipcMain.handle('addTabLazy', forWindow((wd, url) => {
        const safe = sanitizeUrl(url);
        let title = safe;
        try {
            title = new URL(safe).hostname;
        }
        catch (e) { log.debug('tabs', 'addTabLazy', e); }
        wd.tabs.createLazyTab(safe, title, false, false, true, true);
    }));
    ipcMain.handle('removeTab', forWindow((wd, index) => {
        // The close button: the page may ask "Leave site?" first.
        wd.tabs.askToClose(index, () => wd.tabs.removeTab(index));
    }));
    ipcMain.handle('switchTab', forWindow((wd, index) => {
        wd.tabs.showTab(index);
    }));
    // User-initiated open (omnibox / bookmark / history): may auto-route a flagged
    // site into its isolated tenant instance (openUrlUserInitiated), unlike the
    // internal wd.tabs.loadUrl used for programmatic loads.
    ipcMain.handle('loadUrl', (e, index, url) => {
        const wd = wm.getWindowByWebContents(e.sender);
        if (!wd)
            return;
        // A data: address TYPED into the browser's own bar or new-tab page
        // opens, as in other browsers; from anywhere else it stays blocked.
        const typed = e.sender === wd.window.webContents || isAppFileUrl(e.sender.getURL());
        wd.tabs.openUrlUserInitiated(index, sanitizeUrl(url, { allowData: typed }));
        // Entered in the address field: the keyboard goes to the page, as in
        // other browsers (Space and Page Down scroll it at once).
        if (wd.tabs.activeTabIndex === index)
            focusReturn.refocusPage(wd);
    });
    // Reopen a container-tagged history/bookmark/suggestion in its container (a
    // new tab on that container's session, so you land back in the right
    // account). If the container is gone, fall back to a fresh one for the site.
    ipcMain.handle('tab:openInContainer', forWindow((wd, containerId, url) => {
        const containers = require('../features/containers');
        const safe = sanitizeUrl(url);
        if (containerId != null && containers.meta(String(containerId)))
            wd.tabs.openInContainer(safe, String(containerId));
        else
            wd.tabs.openIsolatedInstance(safe);
    }));
    ipcMain.handle('tab:reopenClosed', forWindow((wd) => { wd.tabs?.reopenClosedTab(); }));
    ipcMain.handle('tab:setHome', (_e, index, url) => windowOf(_e)?.tabs?.setPinnedHome(index, url) || false);
    ipcMain.handle('tab:resetPinned', (_e, index) => windowOf(_e)?.tabs?.resetPinnedTab(index) || false);
    ipcMain.handle('tab:getHome', (_e, index) => windowOf(_e)?.tabs?.pinnedHome.get(Number(index)) || '');
    ipcMain.handle('tab:unload', (_e, index) => windowOf(_e)?.tabs?.unloadTab(index) || false);
    ipcMain.handle('tab:closePinnedPage', (_e, index) => windowOf(_e)?.tabs?.closePinnedPage(index) || false);
    ipcMain.handle('tab:unloadWorkspace', (_e, ws) => windowOf(_e)?.tabs?.unloadWorkspace(ws) || 0);
    ipcMain.handle('tab:setIcon', forWindow((wd, index, icon) => {
        wd.tabs?.setTabIcon(index, icon);
    }));
    ipcMain.handle('tab:setLabel', forWindow((wd, index, label) => {
        wd.tabs?.setTabLabel(index, label);
    }));
    ipcMain.handle('newWindow', () => {
        wm.createWindow();
    });
    ipcMain.handle('newPrivateWindow', (_e) => {
        wm.createWindow(800, 600, { private: true });
    });
    ipcMain.handle('isPrivateWindow', (_e) => {
        const wd = windowOf(_e);
        return wd?.tabs?.isPrivateWindow ?? false;
    });
    // Synchronous variant used during renderer startup (keeps init single-tick)
    ipcMain.on('is-private-window-sync', (_e) => {
        const wd = windowOf(_e);
        _e.returnValue = wd?.tabs?.isPrivateWindow ?? false;
    });
    ipcMain.handle('getTabUrl', (_e, index) => {
        const wd = windowOf(_e);
        return wd ? (wd.tabs.tabUrls.get(index) || '') : '';
    });
    ipcMain.handle('pinTab', (_e, index) => {
        const wd = windowOf(_e);
        if (wd && wd.tabs) {
            wd.tabs.pinTab(index);
            return true;
        }
        return false;
    });
    // Speaker icon on a tab → toggle that tab's audio.
    // "Reload every…" (features/tabs/auto-reload.js): seconds, 0 = off.
    ipcMain.handle('tab:auto-reload-get', (_e, index) => windowOf(_e)?.tabs?.autoReload?.get(index) || 0);
    ipcMain.handle('tab:auto-reload-set', (_e, index, secs) => windowOf(_e)?.tabs?.autoReload?.set(index, secs) || 0);
    // "Always mute this site" (features/site-mute.js). Not from private.
    ipcMain.handle('tab:site-muted-get', (_e, index) => {
        const url = windowOf(_e)?.tabs?.tabUrls?.get(Number(index));
        return require('../features/site-mute').isMutedSite(url);
    });
    ipcMain.handle('tab:site-muted-set', (_e, index, on) => {
        const wd = windowOf(_e);
        const t = wd?.tabs;
        if (!t || t.isPrivateWindow || t.privateTabs?.has?.(Number(index)) || t.tabMap.get(Number(index))?.isPrivate)
            return false;
        const siteMute = require('../features/site-mute');
        siteMute.bind(wm);
        return siteMute.set(t.tabUrls.get(Number(index)), !!on);
    });
    // "Open in ▸ App window" (features/site-apps.js).
    ipcMain.handle('tab:install-app', (_e, index) => {
        const wd = windowOf(_e);
        if (!wd?.tabs)
            return null;
        try { return require('../features/site-apps').installFromTab(wd, Number(index))?.id || null; }
        catch (err) { log.error('tabs', 'install app', err); return null; }
    });
    // The address bar's Dev chip on local pages (features/dev-mode.js).
    ipcMain.handle('tab:dev-action', (_e, index, action) => {
        const tabs = windowOf(_e)?.tabs;
        const wc = tabs?.tabMap?.get(Number(index))?.webContents;
        const devMode = require('../features/dev-mode');
        if (!wc || !devMode.isDevUrl(tabs.tabUrls.get(Number(index))))
            return false;
        if (action === 'copy-url') {
            require('electron').clipboard.writeText(tabs.tabUrls.get(Number(index)) || '');
            return true;
        }
        return devMode.run(wc, String(action));
    });
    ipcMain.handle('muteTab', (_e, index) => {
        const wd = windowOf(_e);
        if (wd && wd.tabs) {
            wd.tabs.muteTab(index);
            return true;
        }
        return false;
    });
    ipcMain.handle('reorderTabs', (_e, order) => {
        const wd = windowOf(_e);
        if (wd && wd.tabs) {
            wd.tabs.reorderTabs(order);
            return true;
        }
        return false;
    });
    // The order the chrome DRAWS this space's tabs in — what Ctrl+1–9 and
    // Ctrl+Tab follow (Shortcuts._orderedTabIndexes). Kept apart from tabOrder:
    // reorderTabs above only accepts a full every-space order.
    ipcMain.on('tabs:visual-order', (_e, order) => {
        const wd = windowOf(_e);
        if (wd?.tabs && Array.isArray(order))
            wd.tabs.visualOrder = order.map(Number).filter(Number.isInteger);
    });
    ipcMain.handle('tab:duplicate', (_e, index) => {
        const wd = windowOf(_e);
        return wd?.tabs ? wd.tabs.duplicateTab(Number(index)) : null;
    });
    // Open the new-tab page (P2 pivot: the Palette's replacement). "+" and the
    // "New tab" menu items call this.
    ipcMain.handle('tabs:new-page', (e) => {
        const wd = windowOf(e);
        return wd?.tabs ? wd.tabs.openInternalPage('home') : null;
    });
}

module.exports = { register };
