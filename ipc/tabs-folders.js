/**
 * IPC handlers — folders (tab groups): create, rename, delete, collapse,
 * icon, assign a tab, reorder, move to another space, reparent, list.
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const { senderLookup } = require('./sender');
function register(ipcMain, { wm }) {
    const { windowOf, forWindow } = senderLookup(wm);
    // ── Folders (tab groups) ───────────────────────────────────────────────────
    ipcMain.handle('folders:create', (_e, name, parent) => {
        const wd = windowOf(_e);
        return wd?.tabs ? wd.tabs.createFolder(name, wd.tabs.profileId, parent) : null;
    });
    ipcMain.handle('folders:rename', forWindow((wd, id, name) => { wd.tabs?.renameFolder(id, name); }));
    ipcMain.handle('folders:delete', forWindow((wd, id) => { wd.tabs?.deleteFolder(id); }));
    ipcMain.handle('folders:toggle', forWindow((wd, id, collapsed) => { wd.tabs?.toggleFolder(id, collapsed); }));
    ipcMain.handle('folders:icon', forWindow((wd, id, icon) => { wd.tabs?.setFolderIcon(id, icon); }));
    ipcMain.handle('folders:assign', forWindow((wd, index, folderId) => { wd.tabs?.setTabFolder(index, folderId); }));
    ipcMain.handle('folders:reorder', forWindow((wd, ids) => { wd.tabs?.reorderFolders(ids); }));
    ipcMain.handle('folders:move', forWindow((wd, id, workspace) => { wd.tabs?.moveFolderToWorkspace(id, workspace); }));
    ipcMain.handle('folders:reparent', forWindow((wd, id, parent) => { wd.tabs?.reparentFolder(id, parent); }));
    ipcMain.handle('folders:list', (_e) => {
        const t = windowOf(_e)?.tabs;
        if (!t) return { folders: [], assignments: [] };
        const folders = t.foldersForWorkspace(t.profileId).map(f => ({ ...f }));
        const ids = new Set(folders.map(f => f.id));
        const assignments = [...t.tabFolders.entries()].filter(([idx, fid]) => t.tabMap.has(idx) && ids.has(fid));
        return { folders, assignments };
    });
}

module.exports = { register };
