/**
 * IPC handlers — bookmark CRUD, bar context menus, and the bookmark-prompt overlay.
 *
 * All mutating operations broadcast 'bookmarks-changed' to every open WebContents
 * so every view (bookmark bar, bookmarks page, history) stays in sync.
 */
const log = require('../features/log');
const overlayMenu = require('../features/overlay-menu');
const path = require('path');
const { resolveAppFile } = require('../app-paths');
const { WebContentsView, Menu } = require('electron');
const { broadcastBookmarksChanged, closeBookmarkPrompt } = require('./utils');
const { sanitizeUrl } = require('../features/url-security');
// Bookmark-prompt popup dimensions
const { panelBounds, PANEL_RADIUS, W_MD } = require('../features/overlay-bounds');
const PROMPT_W = W_MD;
const PROMPT_H = 260;
function register(ipcMain, { wm, webContents }) {
    const broadcast = () => broadcastBookmarksChanged(webContents);
    // Bookmarks store of the SENDER's window's profile.
    const bmFor = (e) => wm.bookmarksFor(wm.profileOf(e.sender));
    const getSenderTabIndex = (wd, senderWebContents) => {
        if (!wd?.tabs?.tabMap)
            return null;
        for (const [index, tab] of wd.tabs.tabMap.entries()) {
            if (tab?.webContents === senderWebContents)
                return index;
        }
        // From the window's own chrome (the bookmarks bar, the address bar):
        // the tab you're on is the one it relates to, so it opens next to it.
        const active = wd.tabs.activeTabIndex;
        return wd.tabs.tabMap.has(active) ? active : null;
    };
    // ── Read ─────────────────────────────────────────────────────────────────
    ipcMain.handle('bookmarks-get', async (_e) => {
        return bmFor(_e).getAll();
    });
    // Importing from other browsers is handled by the import wizard — see
    // ipc/import-wizard.js (it writes bookmarks/history/engines straight into the
    // active profile's stores and broadcasts the same change events).
    // The star acts on the ACTIVE tab's page, so its profile (if any) tags the
    // favourite — a page starred in a profile is that profile's favourite.
    const activeProfileTag = (senderWc) => {
        const wd = wm.getWindowByWebContents(senderWc);
        return wd?.tabs ? (wd.tabs.tabContainers.get(wd.tabs.activeTabIndex) || null) : null;
    };
    ipcMain.handle('bookmarks-has', async (_e, url) => {
        return bmFor(_e).has(url, activeProfileTag(_e.sender));
    });
    // ── Write ─────────────────────────────────────────────────────────────────
    ipcMain.handle('bookmarks-add-all-tabs', async (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        try { return await wd?.tabs?.bookmarkAllTabs(); }
        catch (e) { log.warn('bookmarks', 'bookmark all tabs failed', e); return null; }
    });
    ipcMain.handle('bookmarks-add', async (_e, url, title) => {
        const added = await bmFor(_e).add(sanitizeUrl(url), title, activeProfileTag(_e.sender));
        broadcast();
        return added;
    });
    ipcMain.handle('bookmarks-remove', async (_e, url) => {
        const ok = await bmFor(_e).remove(url, activeProfileTag(_e.sender));
        broadcast();
        return ok;
    });
    ipcMain.handle('bookmarks-remove-by-id', async (_e, id) => {
        const ok = await bmFor(_e).removeById(id);
        broadcast();
        return ok;
    });
    ipcMain.handle('bookmarks-update-title', async (_e, url, title) => {
        await bmFor(_e).updateTitle(url, title);
        broadcast();
        return true;
    });
    ipcMain.handle('bookmarks-update-by-id', async (_e, id, updates) => {
        const ok = await bmFor(_e).updateById(id, updates);
        broadcast();
        return ok;
    });
    // ── Folders & structure ───────────────────────────────────────────────────
    ipcMain.handle('bookmarks-add-folder', async (_e, title) => {
        const id = await bmFor(_e).addFolder(title);
        broadcast();
        return id;
    });
    ipcMain.handle('bookmarks-add-divider', async () => {
        const id = await bmFor(_e).addDivider();
        broadcast();
        return id;
    });
    ipcMain.handle('bookmarks-reorder', async (_e, ids) => {
        await bmFor(_e).reorder(ids);
        broadcast();
        return true;
    });
    ipcMain.handle('bookmarks-reorder-in-folder', async (_e, folderId, orderedIds) => {
        const ok = await bmFor(_e).reorderInFolder(folderId, orderedIds);
        if (ok)
            broadcast();
        return ok;
    });
    ipcMain.handle('bookmarks-move-into-folder', async (_e, itemId, folderId, insertBeforeId) => {
        const ok = await bmFor(_e).moveIntoFolder(itemId, folderId, insertBeforeId);
        if (ok)
            broadcast();
        return ok;
    });
    ipcMain.handle('bookmarks-move-out-of-folder', async (_e, itemId, folderId, insertBeforeId) => {
        const ok = await bmFor(_e).moveOutOfFolder(itemId, folderId, insertBeforeId);
        if (ok)
            broadcast();
        return ok;
    });
    // ── Tab helpers ───────────────────────────────────────────────────────────
    ipcMain.handle('open-url-in-new-tab', (_e, url, switchToTab = false) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return false;
        const sourceTabIndex = getSenderTabIndex(wd, _e.sender);
        const shouldActivate = !!switchToTab;
        const idx = wd.tabs.createTab(sourceTabIndex, shouldActivate);
        wd.tabs.loadUrl(idx, sanitizeUrl(url));
        return true;
    });
    // Shift+Enter on an address-bar suggestion: open it in a NEW window, as a
    // native browser does. From a private window the new one is private too.
    ipcMain.handle('open-url-in-new-window', (_e, url) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        const safe = sanitizeUrl(url);
        if (!wd || !safe)
            return false;
        wm.createWindow(1000, 700, { url: safe, private: !!wd.tabs?.isPrivateWindow });
        return true;
    });
    ipcMain.handle('open-bookmarks-tab', (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd?.tabs)
            wd.tabs.openInternalPage('bookmarks');
    });
    // ── Bookmark-prompt overlay ───────────────────────────────────────────────
    ipcMain.handle('bookmark-prompt-open', async (_e, bounds, url, title, hasObj, id, mode) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return false;
        try {
            if (!wd.bookmarkPrompt) {
                wd.bookmarkPrompt = new WebContentsView({
                    webPreferences: {
                        preload: path.join(__dirname, '../preload/bookmark-prompt-preload.js'),
                        contextIsolation: true,
                        nodeIntegration: false,
                    },
                });
                wd.bookmarkPrompt.setBackgroundColor('#00000000');
                try { wd.bookmarkPrompt.setBorderRadius(PANEL_RADIUS); } catch (e) { log.debug('bookmarks', 'bookmark-prompt-open', e); }
                wd.window.contentView.addChildView(wd.bookmarkPrompt);
                require('./popup-dismiss').arm(wd); // watch for a press outside it
            }
            wd.bookmarkPrompt.setBounds(panelBounds(wd.window, {
                anchor: { right: Math.floor(bounds.right), bottom: Math.floor(bounds.bottom) },
                width: PROMPT_W, height: PROMPT_H,
            }));
            const view = wd.bookmarkPrompt;
            view.webContents.loadFile(resolveAppFile('renderer/BookmarkPrompt/index.html'));
            await new Promise(res => {
                view.webContents.once('did-finish-load', res);
                view.webContents.once('destroyed', res);
            });
            // Dismissed while it was loading.
            if (view.webContents.isDestroyed() || wd.bookmarkPrompt !== view)
                return false;
            view.webContents.focus();
            view.webContents.send('init-prompt', { url, title, hasObj, id, mode });
            return true;
        }
        catch (err) {
            log.error('bookmarks', 'bookmark-prompt-open', err);
            return false;
        }
    });
    ipcMain.handle('bookmark-prompt-close', (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd || !wd.bookmarkPrompt)
            return false;
        try {
            closeBookmarkPrompt(wd);
            // The keyboard goes back to the page, not the chrome: left in the
            // chrome, the address field kept it after a save, so Page Down
            // and the like went nowhere (the native build's refocus_page).
            require('../features/focus-return').refocusPage(wd);
            wd.window.webContents.send('bookmark-prompt-closed');
            return true;
        }
        catch (err) {
            log.error('bookmarks', 'bookmark-prompt-close', err);
            return false;
        }
    });
    // ── Bar context menu ──────────────────────────────────────────────────────
    ipcMain.on('show-bookmark-bar-context-menu', (_e, item) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd)
            showBookmarkBarContextMenu(wd, item, wm, webContents);
    });
    // Simple single-bookmark context menu (used from the bookmarks page)
    ipcMain.on('show-bookmark-context-menu', (_e, url) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return;
        const sourceTabIndex = getSenderTabIndex(wd, _e.sender);
        const template = [
            { label: 'Open in new tab', click: () => { const i = wd.tabs.createTab(sourceTabIndex, true); wd.tabs.loadUrl(i, url); } },
            { label: 'Open in background tab', click: () => { const i = wd.tabs.createTab(sourceTabIndex, false); wd.tabs.loadUrl(i, url); } },
            { label: 'Open in new window', click: () => { try { wm.createWindow(1000, 700, { url }); } catch (e) { log.warn('bookmarks', 'open in window failed', e); } } },
            { label: 'Open in new private window', click: () => { try { wm.createWindow(1000, 700, { url, private: true }); } catch (e) { log.warn('bookmarks', 'open in window failed', e); } } },
            { type: 'separator' },
            { label: 'Copy link address', click: () => { require('electron').clipboard.writeText(url); } },
            { type: 'separator' },
            { label: 'Delete', click: async () => { await bmFor(_e).remove(url); broadcast(); } },
        ];
        // The app's own menu, like every other right-click; native only if it
        // cannot be shown.
        if (!overlayMenu.popup(wd, template, 0, 0))
            Menu.buildFromTemplate(template).popup({ window: wd.window });
    });
}
// ── showBookmarkBarContextMenu ────────────────────────────────────────────────
function showBookmarkBarContextMenu(wd, item, wm, webContents) {
    const { type, id, url, title, bookmarkBarVisible: barVisible } = item || {};
    const broadcast = () => broadcastBookmarksChanged(webContents);
    const addItems = [
        { type: 'separator' },
        { label: 'Add bookmark…', click: () => wd.window.webContents.send('bookmark-add-from-bar') },
        { label: 'Add folder…', click: () => wd.window.webContents.send('bookmark-new-folder-prompt') },
        { label: 'Add divider', click: async () => { await wm.bookmarksFor(wd.profileId || "1").addDivider(); broadcast(); } },
        { type: 'separator' },
        { label: 'Open bookmarks manager', accelerator: 'CmdOrCtrl+Shift+O', click: () => wd.tabs.openInternalPage('bookmarks') },
    ];
    // A Northstar window — normal or private — showing these addresses.
    const openInWindow = (urls, makePrivate) => {
        const list = (urls || []).filter(Boolean);
        if (!list.length)
            return;
        try { wm.createWindow(1000, 700, list.length === 1 ? { url: list[0], private: !!makePrivate } : { urls: list, private: !!makePrivate }); }
        catch (e) { log.warn('bookmarks', 'open in window failed', e); }
    };
    const folderUrls = async () => {
        const all = await wm.bookmarksFor(wd.profileId || "1").getAll();
        const find = (list) => { for (const b of list || []) { if (b.id === id) return b; const f = find(b.children); if (f) return f; } return null; };
        return (find(all)?.children || []).filter(c => c.type === 'bookmark').map(c => c.url);
    };
    let template = [];
    if (type === 'bookmark') {
        template = [
            { label: 'Open', click: () => wd.tabs.loadUrl(wd.tabs.activeTabIndex, url) },
            { label: 'Open in new tab', click: () => { const i = wd.tabs.createTab(wd.tabs.activeTabIndex, true); wd.tabs.loadUrl(i, url); } },
            { label: 'Open in background tab', click: () => { const i = wd.tabs.createTab(wd.tabs.activeTabIndex, false); wd.tabs.loadUrl(i, url); } },
            { label: 'Open in new window', click: () => openInWindow([url], false) },
            { label: 'Open in new private window', click: () => openInWindow([url], true) },
            { type: 'separator' },
            { label: 'Edit…', click: () => wd.window.webContents.send('bookmark-edit-prompt', { id, url, title }) },
            { label: 'Copy link address', click: () => require('electron').clipboard.writeText(url || '') },
            { label: 'Delete', click: async () => { await wm.bookmarksFor(wd.profileId || "1").removeById(id); broadcast(); } },
            ...addItems,
        ];
    }
    else if (type === 'folder') {
        template = [
            { label: 'Open all in new window', click: async () => openInWindow(await folderUrls(), false) },
            { label: 'Open all in new private window', click: async () => openInWindow(await folderUrls(), true) },
            { label: 'Open all in new tabs', click: async () => {
                    const all = await wm.bookmarksFor(wd.profileId || "1").getAll();
                    const folder = all.find(b => b.id === id);
                    if (folder?.children) {
                        folder.children.filter(c => c.type === 'bookmark').forEach(c => {
                            const i = wd.tabs.createTab(wd.tabs.activeTabIndex, false);
                            wd.tabs.loadUrl(i, c.url);
                        });
                    }
                } },
            { type: 'separator' },
            { label: 'Rename…', click: () => wd.window.webContents.send('bookmark-folder-rename', { id, title }) },
            { label: 'Delete', click: async () => { await wm.bookmarksFor(wd.profileId || "1").removeById(id); broadcast(); } },
            ...addItems,
        ];
    }
    else if (type === 'divider') {
        template = [
            { label: 'Delete divider', click: async () => { await wm.bookmarksFor(wd.profileId || "1").removeById(id); broadcast(); } },
        ];
    }
    else {
        // bar background
        template = [
            { label: 'Add bookmark…', click: () => wd.window.webContents.send('bookmark-add-from-bar') },
            { label: 'Add folder…', click: () => wd.window.webContents.send('bookmark-new-folder-prompt') },
            { label: 'Add divider', click: async () => { await wm.bookmarksFor(wd.profileId || "1").addDivider(); broadcast(); } },
            { type: 'separator' },
            { label: 'Open bookmarks manager', accelerator: 'CmdOrCtrl+Shift+O', click: () => wd.tabs.openInternalPage('bookmarks') },
            { label: 'Show bookmarks bar', type: 'checkbox', checked: !!barVisible, accelerator: 'CmdOrCtrl+Shift+B',
                click: () => wd.window.webContents.send('toggle-bookmark-bar') },
        ];
    }
    if (!overlayMenu.popup(wd, template, 0, 0))
        Menu.buildFromTemplate(template).popup({ window: wd.window });
}

module.exports = { register };