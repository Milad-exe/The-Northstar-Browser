// HTML5 drag events don't cross views, so dragging out of the dropdown polls the cursor and
// sends the position to the bar
// the bar's overflow list opens here too, as a folder with the id BAR_ROOT
const log = require('../features/log');
const overlayMenu = require('../features/overlay-menu');
const { W_SM } = require('../features/overlay-bounds');
const { Menu } = require('electron');
const { broadcastBookmarksChanged } = require('./utils');
const { sanitizeUrl } = require('../features/url-security');
const focusReturn = require('../features/focus-return');
const { destroyOverlayView } = require('../features/overlay-view');
const { definePanel } = require('../features/panel');
// ms
const EXTERN_DRAG_POLL_MS = 30;
// in case the end of a drag never reaches us, e.g. the page crashed
const EXTERN_DRAG_MAX_MS = 20000;
// not a real folder, these rows sit at the top level
// same value in renderer/lib/bookmark-bar.js and renderer/FolderDropdown/dropdown.js
const BAR_ROOT = '__root__';
const MAX_H = 500;

const panel = definePanel({
    name: 'folder-dropdown',
    field: 'folderDropdown',
    fresh: true,
    preload: 'folder-dropdown-preload.js',
    page: 'renderer/FolderDropdown/index.html',
    width: W_SM,
    align: 'left',
    // clicking in a row's right-click menu shouldn't close the list under it
    extraViews: windowRecord => windowRecord.ctxMenuPending ? [windowRecord.ctxMenu, ...(windowRecord.ctxSubs || [])] : [],
    onClose: (windowRecord) => { windowRecord.folderDropdownId = null; },
});

function register(ipcMain, { windowManager, screen, webContents }) {
    ipcMain.handle('folder-dropdown-open', (_e, anchor, folder, { dragging = false } = {}) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        const again = windowRecord.folderDropdownId === folder.id;
        if (panel.close(windowRecord) && again)
            return false;
        windowRecord.folderDropdownId = folder.id;
        const children = folder.children || [];
        return panel.open(windowRecord, {
            anchor, height: guessHeight(children), keys: !dragging,
            show: (wc) => wc.send('folder-dropdown-init', { children, folderId: folder.id, title: folder.title || 'Folder' }),
        });
    });
    ipcMain.on('folder-dropdown-close', (_e) => panel.close(windowManager.getWindowByWebContents(_e.sender)));
    // starting a drag can push this view below the others
    ipcMain.on('folder-dropdown-raise', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord?.folderDropdown)
            panel.raise(windowRecord);
    });
    ipcMain.on('folder-dropdown-update-bounds', (_e, width, height) => {
        panel.resize(windowManager.getWindowByWebContents(_e.sender), { width, height: Math.min(height, MAX_H), stay: true });
    });
    ipcMain.on('folder-dropdown-navigate', (_e, url) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return;
        panel.close(windowRecord, { to: 'page' });
        windowRecord.tabs?.loadUrl(windowRecord.tabs.activeTabIndex, sanitizeUrl(url));
    });
    ipcMain.on('folder-dropdown-new-tab', (_e, url) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return;
        panel.close(windowRecord);
        if (windowRecord.tabs) {
            const idx = windowRecord.tabs.createTab(windowRecord.tabs.activeTabIndex, false);
            windowRecord.tabs.loadUrl(idx, sanitizeUrl(url));
        }
    });
    ipcMain.on('folder-dropdown-ctx-menu', (_e, item) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord)
            showFolderDropdownContextMenu(windowRecord, item, windowManager, webContents);
    });
    let pollInterval = null;
    let polledRecord = null;
    let pollBackstop = null;
    // off screen but still alive, its page is the one that reports the end of the drag
    let dragSource = null;
    function stopPoll() {
        if (pollInterval) {
            clearInterval(pollInterval);
            pollInterval = null;
        }
        clearTimeout(pollBackstop);
        pollBackstop = null;
        if (dragSource) {
            const had = focusReturn.webContentsIdOf(dragSource);
            destroyOverlayView(polledRecord?.window, dragSource, 'folder-dropdown drag source');
            focusReturn.handBack(polledRecord, had);
            dragSource = null;
        }
        polledRecord = null;
    }
    ipcMain.on('folder-dropdown-drag-start', (_e, id, folderId) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return;
        stopPoll();
        dragSource = panel.close(windowRecord, { keepPage: true }) || null;
        windowRecord.window.webContents.send('extern-bookmark-drag-start', id, folderId);
        // lets the bar highlight drop targets
        polledRecord = windowRecord;
        pollBackstop = setTimeout(() => {
            log.debug('folder-dropdown', 'extern drag never reported its end; stopping');
            const w = polledRecord;
            stopPoll();
            try { w?.window.webContents.send('extern-bookmark-drag-end'); }
            catch (e) { log.debug('folder-dropdown', 'backstop drag-end', e); }
        }, EXTERN_DRAG_MAX_MS);
        pollInterval = setInterval(() => {
            if (!polledRecord) {
                stopPoll();
                return;
            }
            const cursor = screen.getCursorScreenPoint();
            const winBounds = polledRecord.window.getBounds();
            try {
                polledRecord.window.webContents.send('extern-bookmark-drag-position', cursor.x - winBounds.x, cursor.y - winBounds.y);
            }
            catch (e) { log.debug('folder-dropdown', 'folder-dropdown-drag-start', e); }
        }, EXTERN_DRAG_POLL_MS);
    });
    ipcMain.on('folder-dropdown-drag-end', (_e) => {
        // the drag source is off screen and no longer maps to a window, so use
        // the one the poll remembered
        const windowRecord = windowManager.getWindowByWebContents(_e.sender) || polledRecord;
        stopPoll();
        if (windowRecord)
            windowRecord.window.webContents.send('extern-bookmark-drag-end');
    });
    ipcMain.on('extern-bookmark-drop', (_e) => {
        stopPoll();
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord)
            windowRecord.window.webContents.send('extern-bookmark-drag-end');
    });
}
function showFolderDropdownContextMenu(windowRecord, item, windowManager, webContents) {
    const { type, id, url, title } = item || {};
    if (id === BAR_ROOT)
        return; // right-click between rows in the overflow list, the bar has its own menu for that
    const parentFolderId = item?.parentFolderId === BAR_ROOT ? null : item?.parentFolderId;
    const broadcast = () => broadcastBookmarksChanged(webContents);
    const closeAndFocus = () => panel.close(windowRecord);
    // renameId starts an inline rename, for an item that was just created
    async function refreshPanel(folderId, renameId = null) {
        if (!windowRecord.folderDropdown)
            return;
        broadcast();
        try {
            const all = await windowManager.bookmarksFor(windowRecord.spaceId || "1").getAll();
            const folder = findFolderDeep(all, folderId);
            if (!folder)
                return;
            panel.send(windowRecord, 'folder-dropdown-refresh-panel', { folderId, children: folder.children || [], renameId });
        }
        catch (e) { log.debug('folder-dropdown', 'refreshPanel', e); }
    }
    const startInlineRename = (itemId, itemTitle) => panel.send(windowRecord, 'folder-dropdown-start-rename', { id: itemId, title: itemTitle });
    const addHereItems = parentFolderId ? [
        { type: 'separator' },
        { label: 'New folder here', click: async () => {
                const newId = await windowManager.bookmarksFor(windowRecord.spaceId || "1").addFolderInto('New Folder', parentFolderId);
                if (newId)
                    await refreshPanel(parentFolderId, newId);
            } },
        { label: 'New divider here', click: async () => {
                await windowManager.bookmarksFor(windowRecord.spaceId || "1").addDividerInto(parentFolderId);
                await refreshPanel(parentFolderId);
            } },
    ] : [];
    let template = [];
    if (type === 'bookmark') {
        template = [
            { label: 'Open', click: () => { closeAndFocus(); windowRecord.tabs.loadUrl(windowRecord.tabs.activeTabIndex, url); } },
            { label: 'Open in new tab', click: () => { closeAndFocus(); const i = windowRecord.tabs.createTab(windowRecord.tabs.activeTabIndex, true); windowRecord.tabs.loadUrl(i, url); } },
            { label: 'Open in background tab', click: () => { const i = windowRecord.tabs.createTab(windowRecord.tabs.activeTabIndex, false); windowRecord.tabs.loadUrl(i, url); } },
            { type: 'separator' },
            { label: 'Edit…', click: () => { closeAndFocus(); windowRecord.window.webContents.send('bookmark-edit-prompt', { id, url, title }); } },
            { label: 'Delete', click: async () => {
                    await windowManager.bookmarksFor(windowRecord.spaceId || "1").removeById(id);
                    if (parentFolderId)
                        await refreshPanel(parentFolderId);
                    else {
                        broadcast();
                        closeAndFocus();
                    }
                } },
            ...addHereItems,
        ];
    }
    else if (type === 'folder') {
        template = [
            { label: 'Open all in new tabs', click: async () => {
                    const all = await windowManager.bookmarksFor(windowRecord.spaceId || "1").getAll();
                    const folder = findFolderDeep(all, id);
                    if (folder?.children) {
                        folder.children.filter(c => c.type === 'bookmark').forEach(c => {
                            const i = windowRecord.tabs.createTab(windowRecord.tabs.activeTabIndex, false);
                            windowRecord.tabs.loadUrl(i, c.url);
                        });
                    }
                } },
            { type: 'separator' },
            { label: 'Rename…', click: () => startInlineRename(id, title) },
            { label: 'Delete', click: async () => {
                    await windowManager.bookmarksFor(windowRecord.spaceId || "1").removeById(id);
                    if (parentFolderId)
                        await refreshPanel(parentFolderId);
                    else {
                        broadcast();
                        closeAndFocus();
                    }
                } },
            ...addHereItems,
        ];
    }
    else if (type === 'folder-bg') {
        template = [
            { label: 'New folder here', click: async () => {
                    const newId = await windowManager.bookmarksFor(windowRecord.spaceId || "1").addFolderInto('New Folder', id);
                    if (newId)
                        await refreshPanel(id, newId);
                } },
            { label: 'New divider here', click: async () => {
                    await windowManager.bookmarksFor(windowRecord.spaceId || "1").addDividerInto(id);
                    await refreshPanel(id);
                } },
            { type: 'separator' },
            { label: 'Rename…', click: () => startInlineRename(id, title) },
            { label: 'Delete', click: async () => {
                    await windowManager.bookmarksFor(windowRecord.spaceId || "1").removeById(id);
                    broadcast();
                    closeAndFocus();
                } },
        ];
    }
    else if (type === 'divider') {
        template = [
            { label: 'Delete divider', click: async () => {
                    await windowManager.bookmarksFor(windowRecord.spaceId || "1").removeById(id);
                    if (parentFolderId)
                        await refreshPanel(parentFolderId);
                    else
                        broadcast();
                } },
            ...addHereItems,
        ];
    }
    if (template.length)
        if (!overlayMenu.popup(windowRecord, template, 0, 0))
            Menu.buildFromTemplate(template).popup({ window: windowRecord.window });
}
function guessHeight(children) {
    const itemCount = children.filter(c => c.type !== 'divider').length || 1;
    const sepCount = children.filter(c => c.type === 'divider').length;
    // only for the first frame, the page then measures itself
    return Math.min(itemCount * 32 + sepCount * 9 + 8, 480);
}
function findFolderDeep(items, targetId) {
    for (const it of items) {
        if (it.id === targetId)
            return it;
        if (it.type === 'folder' && it.children) {
            const found = findFolderDeep(it.children, targetId);
            if (found)
                return found;
        }
    }
    return null;
}

module.exports = { register, close: panel.close };