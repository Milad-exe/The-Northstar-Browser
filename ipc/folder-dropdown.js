/**
 * IPC handlers — folder-dropdown WebContentsView and extern bookmark drag.
 *
 * The folder dropdown is a transparent cascading panel that appears when the
 * user clicks a folder in the bookmark bar. Because HTML5 drag events don't
 * cross WebContentsView boundaries, dragging an item out of the dropdown uses
 * a cursor-polling loop to forward position events to the bar renderer.
 *
 * The bar's overflow list ("» N") opens here too, as a folder whose id is
 * BAR_ROOT and whose children are the entries that did not fit.
 */
const log = require('../features/log');
const overlayMenu = require('../features/overlay-menu');
const { panelBounds, withShadow, cardRect, W_SM } = require('../features/overlay-bounds');
const { Menu } = require('electron');
const { closeFolderDropdown, destroyOverlayView, broadcastBookmarksChanged } = require('./utils');
const { sanitizeUrl } = require('../features/url-security');
const focusReturn = require('../features/focus-return');
const { createOverlayView } = require('../features/overlay-view');
const popupDismiss = require('../features/popup-dismiss');
// Cursor-poll interval when dragging a bookmark out of the dropdown (ms)
const EXTERN_DRAG_POLL_MS = 30;
// Backstop: a drag whose end never reaches us (the page died, the drop landed
// outside every surface) stops polling and frees the dropdown after this long.
const EXTERN_DRAG_MAX_MS = 20000;
// Not a real folder: its rows sit at the top level of the bookmark tree.
// Mirrored in renderer/lib/bookmark-bar.js and renderer/FolderDropdown/dropdown.js.
const BAR_ROOT = '__root__';
function register(ipcMain, { wm, screen, webContents }) {
    // ── Open / close ──────────────────────────────────────────────────────────
    ipcMain.handle('folder-dropdown-open', async (_e, anchorRect, folderData) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return false;
        // Toggle: clicking the same folder again closes it
        if (wd.folderDropdown && wd.folderDropdownId === folderData.id) {
            const was = focusReturn.idOf(wd.folderDropdown);
            closeFolderDropdown(wd);
            focusReturn.handBack(wd, was);
            return true;
        }
        closeFolderDropdown(wd);
        try {
            const view = createOverlayView(wd.window, {
                preload: 'folder-dropdown-preload.js',
                page: 'renderer/FolderDropdown/index.html',
                shadow: true,
                logTag: 'folder-dropdown',
            });
            wd.folderDropdown = view;
            popupDismiss.arm(wd); // watch for a press outside it
            wd.folderDropdownId = folderData.id;
            wd.folderDropdownAnchor = anchorRect || null; // its button (ipc/menu.js content-view-click)
            view.setBounds(initialBounds(anchorRect, folderData, wd.window));
            await new Promise(res => {
                view.webContents.once('did-finish-load', res);
                view.webContents.once('destroyed', res);
            });
            // Closed (or replaced by another folder) while it was loading.
            if (view.webContents.isDestroyed() || wd.folderDropdown !== view)
                return false;
            // Re-insert as last child to ensure it renders above all tab views
            wd.window.contentView.removeChildView(view);
            wd.window.contentView.addChildView(view);
            view.webContents.on('console-message', (_e, level, msg, line) => {
                const tag = ['', 'warn', 'error', 'debug'][level] || '';
                log.debug('folder-dropdown', `[${tag || 'log'}:${line}] ${msg}`);
            });
            view.webContents.send('folder-dropdown-init', {
                children: folderData.children || [],
                folderId: folderData.id,
                title: folderData.title || 'Folder',
            });
            return true;
        }
        catch (err) {
            log.error('folder-dropdown', 'folder-dropdown-open', err);
            closeFolderDropdown(wd);
            return false;
        }
    });
    ipcMain.on('folder-dropdown-close', (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd) {
            const was = focusReturn.idOf(wd.folderDropdown);
            closeFolderDropdown(wd);
            focusReturn.handBack(wd, was);
        }
    });
    // Re-insert the dropdown as the last contentView child so it stays above
    // tab views. Called from dragstart — Electron's drag system can silently
    // demote the view's z-order when another WebContentsView has focus.
    ipcMain.on('folder-dropdown-raise', (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd?.folderDropdown)
            return;
        try {
            wd.window.contentView.removeChildView(wd.folderDropdown);
            wd.window.contentView.addChildView(wd.folderDropdown);
        }
        catch (e) { log.debug('folder-dropdown', 'folder-dropdown-raise', e); }
    });
    // ── Resize / navigate ─────────────────────────────────────────────────────
    ipcMain.on('folder-dropdown-update-bounds', (_e, width, height) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd?.folderDropdown)
            return;
        try {
            const b = cardRect(wd.folderDropdown.getBounds());
            const winW = wd.window.getContentBounds().width;
            b.width = width;
            b.height = Math.min(height, 500);
            if (b.x + b.width > winW)
                b.x = Math.max(0, winW - b.width);
            wd.folderDropdown.setBounds(withShadow(b));
        }
        catch (e) { log.debug('folder-dropdown', 'folder-dropdown-update-bounds', e); }
    });
    ipcMain.on('folder-dropdown-navigate', (_e, url) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return;
        closeFolderDropdown(wd);
        wd.tabs?.loadUrl(wd.tabs.activeTabIndex, sanitizeUrl(url));
        // A bookmark opened here: the keyboard goes to the page it loads in.
        focusReturn.refocusPage(wd);
    });
    ipcMain.on('folder-dropdown-new-tab', (_e, url) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return;
        const was = focusReturn.idOf(wd.folderDropdown);
        closeFolderDropdown(wd);
        focusReturn.handBack(wd, was);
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
            destroyOverlayView(pollWindowData ? pollWindowData.window : null, dragSource, 'folder-dropdown drag source');
            dragSource = null;
        }
        pollWindowData = null;
    }
    ipcMain.on('folder-dropdown-drag-start', (_e, id, folderId) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return;
        stopPoll();
        dragSource = closeFolderDropdown(wd, { keepAlive: true });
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
    const closeAndFocus = () => { const was = focusReturn.idOf(wd.folderDropdown); closeFolderDropdown(wd); focusReturn.handBack(wd, was); };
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
            wd.folderDropdown.webContents.send('folder-dropdown-refresh-panel', {
                folderId,
                children: folder.children || [],
                renameId,
            });
        }
        catch (e) { log.debug('folder-dropdown', 'refreshPanel', e); }
    }
    const startInlineRename = (itemId, itemTitle) => {
        if (!wd.folderDropdown)
            return;
        try {
            wd.folderDropdown.webContents.send('folder-dropdown-start-rename', { id: itemId, title: itemTitle });
        }
        catch (e) { log.debug('folder-dropdown', 'startInlineRename', e); }
    };
    // "New Folder / Divider Here" items scoped to the parent folder being viewed
    const addHereItems = parentFolderId ? [
        { type: 'separator' },
        { label: 'New Folder Here', click: async () => {
                const newId = await wm.bookmarksFor(wd.profileId || "1").addFolderInto('New Folder', parentFolderId);
                if (newId)
                    await refreshPanel(parentFolderId, newId);
            } },
        { label: 'New Divider Here', click: async () => {
                await wm.bookmarksFor(wd.profileId || "1").addDividerInto(parentFolderId);
                await refreshPanel(parentFolderId);
            } },
    ] : [];
    let template = [];
    if (type === 'bookmark') {
        template = [
            { label: 'Open', click: () => { closeAndFocus(); wd.tabs.loadUrl(wd.tabs.activeTabIndex, url); } },
            { label: 'Open in New Tab', click: () => { closeAndFocus(); const i = wd.tabs.createTab(wd.tabs.activeTabIndex, true); wd.tabs.loadUrl(i, url); } },
            { label: 'Open in Background', click: () => { const i = wd.tabs.createTab(wd.tabs.activeTabIndex, false); wd.tabs.loadUrl(i, url); } },
            { type: 'separator' },
            { label: 'Edit', click: () => { closeAndFocus(); wd.window.webContents.send('bookmark-edit-prompt', { id, url, title }); } },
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
            { label: 'Open All in New Tabs', click: async () => {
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
            { label: 'Rename', click: () => startInlineRename(id, title) },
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
            { label: 'New Folder Here', click: async () => {
                    const newId = await wm.bookmarksFor(wd.profileId || "1").addFolderInto('New Folder', id);
                    if (newId)
                        await refreshPanel(id, newId);
                } },
            { label: 'New Divider Here', click: async () => {
                    await wm.bookmarksFor(wd.profileId || "1").addDividerInto(id);
                    await refreshPanel(id);
                } },
            { type: 'separator' },
            { label: 'Rename', click: () => startInlineRename(id, title) },
            { label: 'Delete', click: async () => {
                    await wm.bookmarksFor(wd.profileId || "1").removeById(id);
                    broadcast();
                    closeAndFocus();
                } },
        ];
    }
    else if (type === 'divider') {
        template = [
            { label: 'Delete Divider', click: async () => {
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
/** Compute initial pixel bounds for a newly opened dropdown. */
function initialBounds(anchorRect, folderData, win) {
    const children = folderData.children || [];
    const itemCount = children.filter(c => c.type !== 'divider').length || 1;
    const sepCount = children.filter(c => c.type === 'divider').length;
    // First-frame estimate only — the page measures itself and reports back
    // (updateBounds). Rows are --row-h and separators are 1px inside --sp-2
    // margins, so an estimate built from 28px rows clipped the last item.
    const h = Math.min(itemCount * 32 + sepCount * 9 + 8, 480);
    return withShadow(panelBounds(win, { anchor: anchorRect, align: 'left', width: W_SM, height: h }));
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

module.exports = { register };