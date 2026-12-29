/**
 * IPC handlers — allSpaces and the spaces (cookie jars) they use.
 *
 * Covers: the space list (current, rename, update, create, reorder, delete,
 * switch in place), the space switcher menu, and the named spaces
 * ("containers") a space can be bound to.
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const log = require('../features/log');
const { isTrustedInternalSender } = require('../features/ipc-guard');
const overlayMenu = require('../features/overlay-menu');
const { Menu } = require('electron');
const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager }) {
    const { windowOf, forWindow } = senderLookup(windowManager);
    // ── Profiles (browsing selves; windows belong to one) ─────────
    const spaces = require('../features/spaces');
    const broadcastSpaces = () => {
        try {
            for (const w of windowManager.windows.values())
                w.window?.webContents?.send('profiles:changed');
        }
        catch (e) { log.debug('tabs', 'broadcastSpaces', e); }
    };
    ipcMain.handle('profiles:current', (_e) => {
        const windowRecord = windowOf(_e);
        return spaces.getSpace(windowRecord?.spaceId || '1');
    });
    ipcMain.handle('profiles:list', () => spaces.list());
    ipcMain.handle('profiles:rename', (_e, id, name) => {
        const p = spaces.rename(id, name);
        broadcastSpaces();
        return p;
    });
    ipcMain.handle('profiles:update', (_e, id, patch) => {
        if (!isTrustedInternalSender(_e.sender)) {
            log.warn('tabs', 'blocked profiles:update from untrusted sender');
            return null;
        }
        // The lock flag is set only through space-lock:set, which verifies you
        // first — never by a plain update.
        if (patch && typeof patch === 'object' && 'locked' in patch) {
            patch = { ...patch };
            delete patch.locked;
        }
        // A space's own look keeps only known keys with known values.
        const themeRuntime = require('../features/theme-runtime');
        if (patch && typeof patch === 'object' && 'look' in patch)
            patch = { ...patch, look: themeRuntime.lookPatch(patch) };
        const p = spaces.update(id, patch);
        if (!p) {
            log.warn('tabs', `profiles:update for unknown space ${id}`);
            return null;
        }
        broadcastSpaces();
        // A new profile for a space: its open tabs move onto it, in every window.
        if (patch && 'container' in patch) rebindSpace(id);
        broadcastLogins(); // Settings › Profiles lists which allSpaces use which
        // A space's theme is worn by every window in that space, so changing it
        // has to re-resolve the surfaces — nothing moved, but what they resolve
        // to did.
        if (patch && ('theme' in patch || 'look' in patch)) {
            try { themeRuntime.onSpaceLookChanged(); }
            catch (e) { log.warn('tabs', 'profiles:update look', e); }
        }
        return p;
    });
    // Switch this window to a workspace IN PLACE.
    ipcMain.handle('workspaces:switch', forWindow((windowRecord, id) => {
        windowManager.switchSpace(windowRecord, id);
    }));
    ipcMain.handle('workspaces:create', (_e) => {
        const p = spaces.create();
        broadcastSpaces();
        const windowRecord = windowOf(_e);
        if (windowRecord)
            windowManager.switchSpace(windowRecord, p.id);
        return p;
    });
    // Delete a space: close its tabs, move off it if it is active, then drop the
    // record and wipe its jar. Destructive and not recoverable — the renderer
    // confirms first.
    ipcMain.handle('workspaces:reorder', (_e, ids) => {
        const ok = spaces.reorder(ids);
        if (ok) broadcastSpaces();
        return ok;
    });
    ipcMain.handle('workspaces:delete', (_e, id) => {
        const windowRecord = windowOf(_e);
        const key = String(id);
        if (!windowRecord?.tabs || key === '1' || spaces.list().length <= 1)
            return false;
        if (String(windowRecord.tabs.spaceId) === key) {
            const other = spaces.list().find(p => p.id !== key);
            if (!other)
                return false;
            windowManager.switchSpace(windowRecord, other.id);
        }
        for (const idx of windowRecord.tabs.tabsInSpace(key))
            try { windowRecord.tabs.removeTab(idx); }
            catch (e) { log.debug('tabs', 'workspaces:delete', e); }
        // Folders belonging to the space go with it.
        try {
            windowRecord.tabs.folders = windowRecord.tabs.folders.filter(f => String(f.workspace) !== key);
            windowRecord.tabs.broadcastFolders();
        }
        catch (e) { log.debug('tabs', 'workspaces:delete', e); }
        const ok = spaces.remove(key);
        if (ok) {
            windowManager.deleteSpaceHistory(key);
            broadcastSpaces();
        }
        return ok;
    });
    // Switcher menu: pick a workspace (switches in place), open one in a NEW
    // window, add a workspace, or rename the current one.
    ipcMain.on('profiles:menu', (_e, x, y, targetId) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord)
            return;
        const current = windowRecord.spaceId || '1';
        const renameTarget = targetId || current;
        const template = [{ label: 'Spaces', enabled: false }, { type: 'separator' }];
        for (const p of spaces.list()) {
            template.push({
                label: p.name, type: 'checkbox', checked: p.id === current,
                click: () => { if (p.id !== current) windowManager.switchSpace(windowRecord, p.id); },
            });
        }
        template.push({ type: 'separator' }, {
            label: 'New space…',
            click: () => {
                const p = spaces.create();
                broadcastSpaces();
                windowManager.switchSpace(windowRecord, p.id);
                try { windowRecord.window.webContents.send('rename-profile', p.id); } catch (e) { log.debug('tabs', 'profiles:menu', e); } // prompt to name it
            },
        }, {
            label: 'Open in new window',
            submenu: spaces.list().map(p => ({ label: p.name, click: () => windowManager.createWindow(1000, 700, { space: p.id }) })),
        }, {
            label: 'Rename space…',
            click: () => { try { windowRecord.window.webContents.send('rename-profile', renameTarget); } catch (e) { log.debug('tabs', 'profiles:menu', e); } },
        });
        try {
            if (overlayMenu.popup(windowRecord, template, x, y))
                return;
            Menu.buildFromTemplate(template).popup({ window: windowRecord.window, x: Math.round(x), y: Math.round(y) });
        }
        catch (e) { log.debug('tabs', 'profiles:menu', e); }
    });
    // ── Profiles: which cookie jar ("who you are signed in as") a space uses ──
    // Internally these are named containers; a space's binding is its
    // `container` ('default' = the shared Default profile). The allSpaces
    // themselves are called "spaces" in features/spaces.js — historical.
    function rebindSpace(spaceId) {
        for (const w of windowManager.windows.values()) {
            try { w.tabs?.rebindSpaceSession?.(String(spaceId)); }
            catch (e) { log.warn('tabs', 'could not move a space’s tabs to its new profile', e); }
        }
    }
    const broadcastLogins = () => {
        for (const wc of require('electron').webContents.getAllWebContents()) {
            try { wc.send('login-profiles:changed'); }
            catch (e) { log.debug('tabs', 'broadcastLogins', e); }
        }
    };
    ipcMain.handle('containers:listNamed', (_e) => {
        const containers = require('../features/containers');
        return containers.listNamed();
    });
    /* Every profile with the allSpaces that use it, Default first — what the
       Settings page and the pickers draw. */
    ipcMain.handle('containers:profiles', () => {
        const containers = require('../features/containers');
        const allSpaces = spaces.list();
        const usedBy = (id) => allSpaces.filter(s => String(s.container || 'default') === String(id))
            .map(s => ({ id: s.id, name: s.name, emoji: s.emoji, order: allSpaces.indexOf(s) }));
        return [
            { id: 'default', name: 'Default', color: null, builtin: true, spaces: usedBy('default') },
            ...containers.listNamed().map(c => ({ id: c.id, name: c.name, color: c.color, builtin: false, spaces: usedBy(c.id) })),
        ];
    });
    ipcMain.handle('containers:update', (_e, id, patch) => {
        if (!isTrustedInternalSender(_e.sender)) return null;
        const r = require('../features/containers').update(String(id), patch || {});
        broadcastLogins(); broadcastSpaces();
        return r;
    });
    ipcMain.handle('containers:remove', (_e, id) => {
        if (!isTrustedInternalSender(_e.sender)) return false;
        const containers = require('../features/containers');
        // Spaces on this profile go back to Default (and their tabs with them)
        // before its jar is wiped.
        const moved = [];
        for (const p of spaces.list()) {
            if (String(p.container) === String(id)) {
                spaces.update(p.id, { container: 'default' });
                moved.push(p.id);
            }
        }
        for (const s of moved) rebindSpace(s);
        const ok = containers.remove(String(id));
        broadcastSpaces(); broadcastLogins();
        return ok;
    });
    ipcMain.handle('containers:createNamed', (_e, name) => {
        const c = require('../features/containers').createNamed(name);
        broadcastLogins();
        return c;
    });
}

module.exports = { register };
