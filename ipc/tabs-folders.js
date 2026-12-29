/**
 * IPC handlers — folders (tab groups): create, rename, delete, collapse,
 * icon, assign a tab, reorder, move to another space, reparent, list.
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager }) {
    const { windowOf, forWindow } = senderLookup(windowManager);
    // ── Folders (tab groups) ───────────────────────────────────────────────────
    ipcMain.handle('folders:create', (_e, name, parent) => {
        const windowRecord = windowOf(_e);
        return windowRecord?.tabs ? windowRecord.tabs.createFolder(name, windowRecord.tabs.spaceId, parent) : null;
    });
    ipcMain.handle('folders:rename', forWindow((windowRecord, id, name) => { windowRecord.tabs?.renameFolder(id, name); }));
    ipcMain.handle('folders:delete', forWindow((windowRecord, id) => { windowRecord.tabs?.deleteFolder(id); }));
    ipcMain.handle('folders:toggle', forWindow((windowRecord, id, collapsed) => { windowRecord.tabs?.toggleFolder(id, collapsed); }));
    ipcMain.handle('folders:icon', forWindow((windowRecord, id, icon) => { windowRecord.tabs?.setFolderIcon(id, icon); }));
    ipcMain.handle('folders:assign', forWindow((windowRecord, index, folderId) => { windowRecord.tabs?.setTabFolder(index, folderId); }));
    ipcMain.handle('folders:reorder', forWindow((windowRecord, ids) => { windowRecord.tabs?.reorderFolders(ids); }));
    ipcMain.handle('folders:move', forWindow((windowRecord, id, space) => { windowRecord.tabs?.moveFolderToSpace(id, space); }));
    ipcMain.handle('folders:reparent', forWindow((windowRecord, id, parent) => { windowRecord.tabs?.reparentFolder(id, parent); }));
    ipcMain.handle('folders:list', (_e) => {
        const t = windowOf(_e)?.tabs;
        if (!t) return { folders: [], assignments: [] };
        const folders = t.foldersForSpace(t.spaceId).map(f => ({ ...f }));
        const ids = new Set(folders.map(f => f.id));
        return { folders, assignments: t.folderAssignments(ids) };
    });
}

module.exports = { register };
