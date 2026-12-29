/**
 * IPC handlers — bookmark CRUD, bar context menus, and the bookmark-prompt overlay.
 *
 * All mutating operations broadcast 'bookmarks-changed' to every open WebContents
 * so every view (bookmark bar, bookmarks page, history) stays in sync.
 */
const log = require('../features/log');
const commands = require('../features/commands');
const overlayMenu = require('../features/overlay-menu');
const { Menu } = require('electron');
const { definePanel } = require('../features/panel');
const { broadcastBookmarksChanged } = require('./utils');
const { sanitizeUrl } = require('../features/url-security');
const { W_MD } = require('../features/overlay-bounds');

const prompt = definePanel({
    name: 'bookmark-prompt',
    field: 'bookmarkPrompt',
    fresh: true,
    preload: 'bookmark-prompt-preload.js',
    page: 'renderer/BookmarkPrompt/index.html',
    width: W_MD,
    height: 260,
    onClose: (windowRecord) => windowRecord.window.webContents.send('bookmark-prompt-closed'),
});

function register(ipcMain, { windowManager, webContents }) {
    const broadcast = () => broadcastBookmarksChanged(webContents);
    // Bookmarks store of the SENDER's window's profile.
    const bookmarksFor = (e) => windowManager.bookmarksFor(windowManager.spaceIdOf(e.sender));
    const getSenderTabIndex = (windowRecord, senderWebContents) => {
        if (!windowRecord?.tabs?.records)
            return null;
        for (const [index, { view: tab }] of windowRecord.tabs.records) {
            if (tab?.webContents === senderWebContents)
                return index;
        }
        // From the window's own chrome (the bookmarks bar, the address bar):
        // the tab you're on is the one it relates to, so it opens next to it.
        const active = windowRecord.tabs.activeTabIndex;
        return windowRecord.tabs.records.has(active) ? active : null;
    };
    // ── Read ─────────────────────────────────────────────────────────────────
    ipcMain.handle('bookmarks-get', async (_e) => {
        return bookmarksFor(_e).getAll();
    });
    // Importing from other browsers is handled by the import wizard — see
    // ipc/import-wizard.js (it writes bookmarks/history/engines straight into the
    // active profile's stores and broadcasts the same change events).
    // The star acts on the ACTIVE tab's page, so its profile (if any) tags the
    // favourite — a page starred in a profile is that profile's favourite.
    const activeProfileTag = (senderWc) => {
        const windowRecord = windowManager.getWindowByWebContents(senderWc);
        return windowRecord?.tabs ? (windowRecord.tabs.tab(windowRecord.tabs.activeTabIndex)?.container || null) : null;
    };
    ipcMain.handle('bookmarks-has', async (_e, url) => {
        return bookmarksFor(_e).has(url, activeProfileTag(_e.sender));
    });
    // ── Write ─────────────────────────────────────────────────────────────────
    ipcMain.handle('bookmarks-add-all-tabs', async (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        try { return await windowRecord?.tabs?.bookmarkAllTabs(); }
        catch (e) { log.warn('bookmarks', 'bookmark all tabs failed', e); return null; }
    });
    ipcMain.handle('bookmarks-add', async (_e, url, title) => {
        const added = await bookmarksFor(_e).add(sanitizeUrl(url), title, activeProfileTag(_e.sender));
        broadcast();
        return added;
    });
    ipcMain.handle('bookmarks-remove', async (_e, url) => {
        const ok = await bookmarksFor(_e).remove(url, activeProfileTag(_e.sender));
        broadcast();
        return ok;
    });
    ipcMain.handle('bookmarks-remove-by-id', async (_e, id) => {
        const ok = await bookmarksFor(_e).removeById(id);
        broadcast();
        return ok;
    });
    ipcMain.handle('bookmarks-update-title', async (_e, url, title) => {
        await bookmarksFor(_e).updateTitle(url, title);
        broadcast();
        return true;
    });
    ipcMain.handle('bookmarks-update-by-id', async (_e, id, updates) => {
        const ok = await bookmarksFor(_e).updateById(id, updates);
        broadcast();
        return ok;
    });
    // ── Folders & structure ───────────────────────────────────────────────────
    ipcMain.handle('bookmarks-add-folder', async (_e, title) => {
        const id = await bookmarksFor(_e).addFolder(title);
        broadcast();
        return id;
    });
    ipcMain.handle('bookmarks-add-divider', async (_e) => {
        const id = await bookmarksFor(_e).addDivider();
        broadcast();
        return id;
    });
    ipcMain.handle('bookmarks-reorder', async (_e, ids) => {
        await bookmarksFor(_e).reorder(ids);
        broadcast();
        return true;
    });
    ipcMain.handle('bookmarks-reorder-in-folder', async (_e, folderId, orderedIds) => {
        const ok = await bookmarksFor(_e).reorderInFolder(folderId, orderedIds);
        if (ok)
            broadcast();
        return ok;
    });
    ipcMain.handle('bookmarks-move-into-folder', async (_e, itemId, folderId, insertBeforeId) => {
        const ok = await bookmarksFor(_e).moveIntoFolder(itemId, folderId, insertBeforeId);
        if (ok)
            broadcast();
        return ok;
    });
    ipcMain.handle('bookmarks-move-out-of-folder', async (_e, itemId, folderId, insertBeforeId) => {
        const ok = await bookmarksFor(_e).moveOutOfFolder(itemId, folderId, insertBeforeId);
        if (ok)
            broadcast();
        return ok;
    });
    // ── Tab helpers ───────────────────────────────────────────────────────────
    ipcMain.handle('open-url-in-new-tab', (_e, url, switchToTab = false, asHere = false) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        const sourceTabIndex = getSenderTabIndex(windowRecord, _e.sender);
        const shouldActivate = !!switchToTab;
        const isPrivate = !!asHere && !!windowRecord.tabs.tab(sourceTabIndex)?.private;
        const idx = windowRecord.tabs.createTab(sourceTabIndex, shouldActivate, isPrivate);
        windowRecord.tabs.loadUrl(idx, sanitizeUrl(url));
        return true;
    });
    // Shift+Enter on an address-bar suggestion: open it in a NEW window, as a
    // native browser does. From a private window or tab the new one is private too.
    ipcMain.handle('open-url-in-new-window', (_e, url) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        const safe = sanitizeUrl(url);
        if (!windowRecord || !safe)
            return false;
        windowManager.createWindow(1000, 700, { url: safe, private: !!(windowRecord.tabs?.isPrivateWindow || windowRecord.tabs?.tab(windowRecord.tabs.activeTabIndex)?.private) });
        return true;
    });
    ipcMain.handle('open-bookmarks-tab', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord?.tabs)
            commands.run('bookmarksPage', { tabs: windowRecord.tabs });
    });
    // ── Bookmark-prompt overlay ───────────────────────────────────────────────
    const showPrompt = (how) => (_e, anchor, url, title, hasObj, id, mode) => prompt[how](windowManager.getWindowByWebContents(_e.sender), {
        anchor, show: (wc) => wc.send('init-prompt', { url, title, hasObj, id, mode }),
    });
    ipcMain.handle('bookmark-prompt-open', showPrompt('open'));
    ipcMain.handle('bookmark-prompt-toggle', showPrompt('toggle')); // the star button
    // The keyboard goes back to the page, not the chrome: left in the chrome,
    // the address field kept it after a save, so Page Down and the like went
    // nowhere (the native build's refocus_page).
    ipcMain.handle('bookmark-prompt-close', (_e) => prompt.close(windowManager.getWindowByWebContents(_e.sender), { to: 'page' }));
    // ── Bar context menu ──────────────────────────────────────────────────────
    ipcMain.on('show-bookmark-bar-context-menu', (_e, item) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord)
            showBookmarkBarContextMenu(windowRecord, item, windowManager, webContents);
    });
    // Simple single-bookmark context menu (used from the bookmarks page)
    ipcMain.on('show-bookmark-context-menu', (_e, url) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return;
        const sourceTabIndex = getSenderTabIndex(windowRecord, _e.sender);
        const template = [
            { label: 'Open in new tab', click: () => { const i = windowRecord.tabs.createTab(sourceTabIndex, true); windowRecord.tabs.loadUrl(i, url); } },
            { label: 'Open in background tab', click: () => { const i = windowRecord.tabs.createTab(sourceTabIndex, false); windowRecord.tabs.loadUrl(i, url); } },
            { label: 'Open in new window', click: () => { try { windowManager.createWindow(1000, 700, { url }); } catch (e) { log.warn('bookmarks', 'open in window failed', e); } } },
            { label: 'Open in new private window', click: () => { try { windowManager.createWindow(1000, 700, { url, private: true }); } catch (e) { log.warn('bookmarks', 'open in window failed', e); } } },
            { type: 'separator' },
            { label: 'Copy link address', click: () => { require('electron').clipboard.writeText(url); } },
            { type: 'separator' },
            { label: 'Delete', click: async () => { await bookmarksFor(_e).remove(url); broadcast(); } },
        ];
        // The app's own menu, like every other right-click; native only if it
        // cannot be shown.
        if (!overlayMenu.popup(windowRecord, template, 0, 0))
            Menu.buildFromTemplate(template).popup({ window: windowRecord.window });
    });
}
// ── showBookmarkBarContextMenu ────────────────────────────────────────────────
function showBookmarkBarContextMenu(windowRecord, item, windowManager, webContents) {
    const { type, id, url, title } = item || {};
    const broadcast = () => broadcastBookmarksChanged(webContents);
    const addItems = [
        { type: 'separator' },
        { label: 'Add bookmark…', click: () => windowRecord.window.webContents.send('bookmark-add-from-bar') },
        { label: 'Add folder…', click: () => windowRecord.window.webContents.send('bookmark-new-folder-prompt') },
        { label: 'Add divider', click: async () => { await windowManager.bookmarksFor(windowRecord.spaceId || "1").addDivider(); broadcast(); } },
        { type: 'separator' },
        commands.menuItem('bookmarksPage', { tabs: windowRecord.tabs }),
    ];
    // A Northstar window — normal or private — showing these addresses.
    const openInWindow = (urls, makePrivate) => {
        const list = (urls || []).filter(Boolean);
        if (!list.length)
            return;
        try { windowManager.createWindow(1000, 700, list.length === 1 ? { url: list[0], private: !!makePrivate } : { urls: list, private: !!makePrivate }); }
        catch (e) { log.warn('bookmarks', 'open in window failed', e); }
    };
    const folderUrls = async () => {
        const all = await windowManager.bookmarksFor(windowRecord.spaceId || "1").getAll();
        const find = (list) => { for (const b of list || []) { if (b.id === id) return b; const f = find(b.children); if (f) return f; } return null; };
        return (find(all)?.children || []).filter(c => c.type === 'bookmark').map(c => c.url);
    };
    let template = [];
    if (type === 'bookmark') {
        template = [
            { label: 'Open', click: () => windowRecord.tabs.loadUrl(windowRecord.tabs.activeTabIndex, url) },
            { label: 'Open in new tab', click: () => { const i = windowRecord.tabs.createTab(windowRecord.tabs.activeTabIndex, true); windowRecord.tabs.loadUrl(i, url); } },
            { label: 'Open in background tab', click: () => { const i = windowRecord.tabs.createTab(windowRecord.tabs.activeTabIndex, false); windowRecord.tabs.loadUrl(i, url); } },
            { label: 'Open in new window', click: () => openInWindow([url], false) },
            { label: 'Open in new private window', click: () => openInWindow([url], true) },
            { type: 'separator' },
            { label: 'Edit…', click: () => windowRecord.window.webContents.send('bookmark-edit-prompt', { id, url, title }) },
            { label: 'Copy link address', click: () => require('electron').clipboard.writeText(url || '') },
            { label: 'Delete', click: async () => { await windowManager.bookmarksFor(windowRecord.spaceId || "1").removeById(id); broadcast(); } },
            ...addItems,
        ];
    }
    else if (type === 'folder') {
        template = [
            { label: 'Open all in new window', click: async () => openInWindow(await folderUrls(), false) },
            { label: 'Open all in new private window', click: async () => openInWindow(await folderUrls(), true) },
            { label: 'Open all in new tabs', click: async () => {
                    const all = await windowManager.bookmarksFor(windowRecord.spaceId || "1").getAll();
                    const folder = all.find(b => b.id === id);
                    if (folder?.children) {
                        folder.children.filter(c => c.type === 'bookmark').forEach(c => {
                            const i = windowRecord.tabs.createTab(windowRecord.tabs.activeTabIndex, false);
                            windowRecord.tabs.loadUrl(i, c.url);
                        });
                    }
                } },
            { type: 'separator' },
            { label: 'Rename…', click: () => windowRecord.window.webContents.send('bookmark-folder-rename', { id, title }) },
            { label: 'Delete', click: async () => { await windowManager.bookmarksFor(windowRecord.spaceId || "1").removeById(id); broadcast(); } },
            ...addItems,
        ];
    }
    else if (type === 'divider') {
        template = [
            { label: 'Delete divider', click: async () => { await windowManager.bookmarksFor(windowRecord.spaceId || "1").removeById(id); broadcast(); } },
        ];
    }
    else {
        // bar background
        template = [
            { label: 'Add bookmark…', click: () => windowRecord.window.webContents.send('bookmark-add-from-bar') },
            { label: 'Add folder…', click: () => windowRecord.window.webContents.send('bookmark-new-folder-prompt') },
            { label: 'Add divider', click: async () => { await windowManager.bookmarksFor(windowRecord.spaceId || "1").addDivider(); broadcast(); } },
            { type: 'separator' },
            commands.menuItem('bookmarksPage', { tabs: windowRecord.tabs }),
            commands.menuItem('toggleBookmarkBar', { tabs: windowRecord.tabs }),
        ];
    }
    if (!overlayMenu.popup(windowRecord, template, 0, 0))
        Menu.buildFromTemplate(template).popup({ window: windowRecord.window });
}

module.exports = { register };