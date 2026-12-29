/**
 * IPC handlers — folder-dropdown WebContentsView and extern bookmark drag.
 *
 * The folder dropdown is a panel (features/panel.js) that appears when the
 * user clicks a folder in the bookmark bar. Because HTML5 drag events don't
 * cross WebContentsView boundaries, dragging an item out of the dropdown uses
 * a cursor-polling loop to forward position events to the bar renderer.
 *
 * The bar's overflow list ("» N") opens here too, as a folder whose id is
 * BAR_ROOT and whose children are the entries that did not fit.
 */
const log = require('../features/log');
const overlayMenu = require('../features/overlay-menu');
const { W_SM } = require('../features/overlay-bounds');
const { Menu } = require('electron');
const { broadcastBookmarksChanged } = require('./utils');
const { sanitizeUrl } = require('../features/url-security');
const focusReturn = require('../features/focus-return');
const { destroyOverlayView } = require('../features/overlay-view');
const { definePanel } = require('../features/panel');
// Cursor-poll interval when dragging a bookmark out of the dropdown (ms)
const EXTERN_DRAG_POLL_MS = 30;
// Backstop: a drag whose end never reaches us (the page died, the drop landed
// outside every surface) stops polling and frees the dropdown after this long.
const EXTERN_DRAG_MAX_MS = 20000;
// Not a real folder: its rows sit at the top level of the bookmark tree.
// Mirrored in renderer/lib/bookmark-bar.js and renderer/FolderDropdown/dropdown.js.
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
    // A row's right-click menu works on the list under it (New folder here,
    // Rename): choosing from it is not leaving the list.
    also: wd => wd.ctxMenuPending ? [wd.ctxMenu, ...(wd.ctxSubs || [])] : [],
    onClose: (wd) => { wd.folderDropdownId = null; },
});

function register(ipcMain, { wm, screen, webContents }) {
    // ── Open / close ──────────────────────────────────────────────────────────
    // The same folder again closes it; another folder takes its place.
    // `dragging`: a bookmark held over the folder sprang it open.
    ipcMain.handle('folder-dropdown-open', (_e, anchor, folder, { dragging = false } = {}) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return false;
        const again = wd.folderDropdownId === folder.id;
        if (panel.close(wd) && again)
            return false;
        wd.folderDropdownId = folder.id;
        const children = folder.children || [];
        return panel.open(wd, {
            anchor, height: guessHeight(children), keys: !dragging,
            show: (wc) => wc.send('folder-dropdown-init', { children, folderId: folder.id, title: folder.title || 'Folder' }),
        });
    });
    ipcMain.on('folder-dropdown-close', (_e) => panel.close(wm.getWindowByWebContents(_e.sender)));
    // Called from dragstart — Electron's drag system can silently demote the
    // view's z-order when another WebContentsView has focus.
    ipcMain.on('folder-dropdown-raise', (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd?.folderDropdown)
            panel.raise(wd);
    });
    // ── Resize / navigate ─────────────────────────────────────────────────────
    ipcMain.on('folder-dropdown-update-bounds', (_e, width, height) => {
        panel.resize(wm.getWindowByWebContents(_e.sender), { width, height: Math.min(height, MAX_H), stay: true });
    });
    ipcMain.on('folder-dropdown-navigate', (_e, url) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return;
        // A bookmark opened here: the keyboard goes to the page it loads in.
        panel.close(wd, { to: 'page' });
        wd.tabs?.loadUrl(wd.tabs.activeTabIndex, sanitizeUrl(url));
    });
    ipcMain.on('folder-dropdown-new-tab', (_e, url) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return;
        panel.close(wd);
        if (wd.tabs) {
            const idx = wd.tabs.createTab(wd.tabs.activeTabIndex, false);
            wd.tabs.loadUrl(idx, sanitizeUrl(url));
        }
    });
    // ── Context menu ──────────────────────────────────────────────────────────
    ipcMain.on('folder-dropdown-ctx-menu', (_e, item) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd)
            showFolderDropdownContextMenu(wd, item, wm, webContents);
    });
    // ── Extern drag (from dropdown → bookmark bar) ────────────────────────────
    let pollInterval = null;
    let pollWindowData = null;
    let pollBackstop = null;
    // The dropdown the drag left from: off screen but alive until the drag
    // ends, because its page is the one that reports the end.
    let dragSource = null;
    function stopPoll() {
        if (pollInterval) {
            clearInterval(pollInterval);
            pollInterval = null;
        }
        clearTimeout(pollBackstop);
        pollBackstop = null;
        if (dragSource) {
            const had = focusReturn.idOf(dragSource);
            destroyOverlayView(pollWindowData?.window, dragSource, 'folder-dropdown drag source');
            focusReturn.handBack(pollWindowData, had);
            dragSource = null;
        }
        pollWindowData = null;
    }
    ipcMain.on('folder-dropdown-drag-start', (_e, id, folderId) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return;
        stopPoll();
        dragSource = panel.close(wd, { keepPage: true }) || null;
        wd.window.webContents.send('extern-bookmark-drag-start', id, folderId);
        // Poll cursor position and forward to the bar renderer so it can
        // highlight drop targets (HTML5 drag doesn't cross view boundaries).
        pollWindowData = wd;
        pollBackstop = setTimeout(() => {
            log.debug('folder-dropdown', 'extern drag never reported its end; stopping');
            const w = pollWindowData;
            stopPoll();
            try { w?.window.webContents.send('extern-bookmark-drag-end'); }
            catch (e) { log.debug('folder-dropdown', 'backstop drag-end', e); }
        }, EXTERN_DRAG_MAX_MS);
        pollInterval = setInterval(() => {
            if (!pollWindowData) {
                stopPoll();
                return;
            }
            const cursor = screen.getCursorScreenPoint();
            const winBounds = pollWindowData.window.getBounds();
            try {
                pollWindowData.window.webContents.send('extern-bookmark-drag-position', cursor.x - winBounds.x, cursor.y - winBounds.y);
            }
            catch (e) { log.debug('folder-dropdown', 'folder-dropdown-drag-start', e); }
        }, EXTERN_DRAG_POLL_MS);
    });
    ipcMain.on('folder-dropdown-drag-end', (_e) => {
        // The sender is the off-screen drag source, which no longer resolves
        // to its window — the poll remembers which window it was.
        const wd = wm.getWindowByWebContents(_e.sender) || pollWindowData;
        stopPoll();
        if (wd)
            wd.window.webContents.send('extern-bookmark-drag-end');
    });
    ipcMain.on('extern-bookmark-drop', (_e) => {
        stopPoll();
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd)
            wd.window.webContents.send('extern-bookmark-drag-end');
    });
}
// ── showFolderDropdownContextMenu ─────────────────────────────────────────────
function showFolderDropdownContextMenu(wd, item, wm, webContents) {
    const { type, id, url, title } = item || {};
    if (id === BAR_ROOT)
        return; // the gaps of the overflow list; the bar has its own menu
    const parentFolderId = item?.parentFolderId === BAR_ROOT ? null : item?.parentFolderId;
    const broadcast = () => broadcastBookmarksChanged(webContents);
    const closeAndFocus = () => panel.close(wd);
    // Refresh the open dropdown panel for a specific folder without closing it.
    // Optionally triggers inline rename for a newly-created item.
    async function refreshPanel(folderId, renameId = null) {
        if (!wd.folderDropdown)
            return;
        broadcast();
        try {
            const all = await wm.bookmarksFor(wd.profileId || "1").getAll();
            const folder = findFolderDeep(all, folderId);
            if (!folder)
                return;
            panel.send(wd, 'folder-dropdown-refresh-panel', { folderId, children: folder.children || [], renameId });
        }
        catch (e) { log.debug('folder-dropdown', 'refreshPanel', e); }
    }
    const startInlineRename = (itemId, itemTitle) => panel.send(wd, 'folder-dropdown-start-rename', { id: itemId, title: itemTitle });
    // "New folder / divider here" items scoped to the parent folder being viewed
    const addHereItems = parentFolderId ? [
        { type: 'separator' },
        { label: 'New folder here', click: async () => {
                const newId = await wm.bookmarksFor(wd.profileId || "1").addFolderInto('New Folder', parentFolderId);
                if (newId)
                    await refreshPanel(parentFolderId, newId);
            } },
        { label: 'New divider here', click: async () => {
                await wm.bookmarksFor(wd.profileId || "1").addDividerInto(parentFolderId);
                await refreshPanel(parentFolderId);
            } },
    ] : [];
    let template = [];
    if (type === 'bookmark') {
        template = [
            { label: 'Open', click: () => { closeAndFocus(); wd.tabs.loadUrl(wd.tabs.activeTabIndex, url); } },
            { label: 'Open in new tab', click: () => { closeAndFocus(); const i = wd.tabs.createTab(wd.tabs.activeTabIndex, true); wd.tabs.loadUrl(i, url); } },
            { label: 'Open in background tab', click: () => { const i = wd.tabs.createTab(wd.tabs.activeTabIndex, false); wd.tabs.loadUrl(i, url); } },
            { type: 'separator' },
            { label: 'Edit…', click: () => { closeAndFocus(); wd.window.webContents.send('bookmark-edit-prompt', { id, url, title }); } },
            { label: 'Delete', click: async () => {
                    await wm.bookmarksFor(wd.profileId || "1").removeById(id);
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
                    const all = await wm.bookmarksFor(wd.profileId || "1").getAll();
                    const folder = findFolderDeep(all, id);
                    if (folder?.children) {
                        folder.children.filter(c => c.type === 'bookmark').forEach(c => {
                            const i = wd.tabs.createTab(wd.tabs.activeTabIndex, false);
                            wd.tabs.loadUrl(i, c.url);
                        });
                    }
                } },
            { type: 'separator' },
            { label: 'Rename…', click: () => startInlineRename(id, title) },
            { label: 'Delete', click: async () => {
                    await wm.bookmarksFor(wd.profileId || "1").removeById(id);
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
                    const newId = await wm.bookmarksFor(wd.profileId || "1").addFolderInto('New Folder', id);
                    if (newId)
                        await refreshPanel(id, newId);
                } },
            { label: 'New divider here', click: async () => {
                    await wm.bookmarksFor(wd.profileId || "1").addDividerInto(id);
                    await refreshPanel(id);
                } },
            { type: 'separator' },
            { label: 'Rename…', click: () => startInlineRename(id, title) },
            { label: 'Delete', click: async () => {
                    await wm.bookmarksFor(wd.profileId || "1").removeById(id);
                    broadcast();
                    closeAndFocus();
                } },
        ];
    }
    else if (type === 'divider') {
        template = [
            { label: 'Delete divider', click: async () => {
                    await wm.bookmarksFor(wd.profileId || "1").removeById(id);
                    if (parentFolderId)
                        await refreshPanel(parentFolderId);
                    else
                        broadcast();
                } },
            ...addHereItems,
        ];
    }
    if (template.length)
        if (!overlayMenu.popup(wd, template, 0, 0))
            Menu.buildFromTemplate(template).popup({ window: wd.window });
}
// ── Helpers ──────────────────────────────────────────────────────────────────
/** The list's height, near enough for its first frame. */
function guessHeight(children) {
    const itemCount = children.filter(c => c.type !== 'divider').length || 1;
    const sepCount = children.filter(c => c.type === 'divider').length;
    // First-frame estimate only — the page measures itself and reports back
    // (updateBounds). Rows are --row-h and separators are 1px inside --sp-2
    // margins, so an estimate built from 28px rows clipped the last item.
    return Math.min(itemCount * 32 + sepCount * 9 + 8, 480);
}
/** Recursively find a folder node by id inside the bookmark tree. */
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