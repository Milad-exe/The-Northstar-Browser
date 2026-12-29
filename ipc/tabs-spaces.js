/**
 * IPC handlers — spaces and the profiles (cookie jars) they use.
 *
 * Covers: the space list (current, rename, update, create, reorder, delete,
 * switch in place), the space switcher menu, and the named profiles
 * ("containers") a space can be bound to.
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const log = require('../features/log');
const { isTrustedInternalSender } = require('../features/ipc-guard');
const overlayMenu = require('../features/overlay-menu');
const { Menu } = require('electron');
const { senderLookup } = require('./sender');
function register(ipcMain, { wm }) {
    const { windowOf, forWindow } = senderLookup(wm);
    // ── Profiles (browsing selves; windows belong to one) ─────────
    const profiles = require('../features/profiles');
    const broadcastProfiles = () => {
        try {
            for (const w of wm.windows.values())
                w.window?.webContents?.send('profiles:changed');
        }
        catch (e) { log.debug('tabs', 'broadcastProfiles', e); }
    };
    ipcMain.handle('profiles:current', (_e) => {
        const wd = windowOf(_e);
        return profiles.meta(wd?.profileId || '1');
    });
    ipcMain.handle('profiles:list', () => profiles.list());
    ipcMain.handle('profiles:rename', (_e, id, name) => {
        const p = profiles.rename(id, name);
        broadcastProfiles();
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
        const p = profiles.update(id, patch);
        if (!p) {
            log.warn('tabs', `profiles:update for unknown space ${id}`);
            return null;
        }
        broadcastProfiles();
        // A new profile for a space: its open tabs move onto it, in every window.
        if (patch && 'container' in patch) rebindSpace(id);
        broadcastLogins(); // Settings › Profiles lists which spaces use which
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
    ipcMain.handle('workspaces:switch', forWindow((wd, id) => {
        wm.switchWorkspace(wd, id);
    }));
    ipcMain.handle('workspaces:create', (_e) => {
        const p = profiles.create();
        broadcastProfiles();
        const wd = windowOf(_e);
        if (wd)
            wm.switchWorkspace(wd, p.id);
        return p;
    });
    // Delete a space: close its tabs, move off it if it is active, then drop the
    // record and wipe its jar. Destructive and not recoverable — the renderer
    // confirms first.
    ipcMain.handle('workspaces:reorder', (_e, ids) => {
        const ok = profiles.reorder(ids);
        if (ok) broadcastProfiles();
        return ok;
    });
    ipcMain.handle('workspaces:delete', (_e, id) => {
        const wd = windowOf(_e);
        const key = String(id);
        if (!wd?.tabs || key === '1' || profiles.list().length <= 1)
            return false;
        if (String(wd.tabs.profileId) === key) {
            const other = profiles.list().find(p => p.id !== key);
            if (!other)
                return false;
            wm.switchWorkspace(wd, other.id);
        }
        for (const idx of wd.tabs.tabsInWorkspace(key))
            try { wd.tabs.removeTab(idx); }
            catch (e) { log.debug('tabs', 'workspaces:delete', e); }
        // Folders belonging to the space go with it.
        try {
            wd.tabs.folders = wd.tabs.folders.filter(f => String(f.workspace) !== key);
            wd.tabs.broadcastFolders();
        }
        catch (e) { log.debug('tabs', 'workspaces:delete', e); }
        const ok = profiles.remove(key);
        if (ok) {
            wm.deleteSpaceHistory(key);
            broadcastProfiles();
        }
        return ok;
    });
    // Switcher menu: pick a workspace (switches in place), open one in a NEW
    // window, add a workspace, or rename the current one.
    ipcMain.on('profiles:menu', (_e, x, y, targetId) => {
        const wd = windowOf(_e);
        if (!wd)
            return;
        const current = wd.profileId || '1';
        const renameTarget = targetId || current;
        const template = [{ label: 'Spaces', enabled: false }, { type: 'separator' }];
        for (const p of profiles.list()) {
            template.push({
                label: p.name, type: 'checkbox', checked: p.id === current,
                click: () => { if (p.id !== current) wm.switchWorkspace(wd, p.id); },
            });
        }
        template.push({ type: 'separator' }, {
            label: 'New space…',
            click: () => {
                const p = profiles.create();
                broadcastProfiles();
                wm.switchWorkspace(wd, p.id);
                try { wd.window.webContents.send('rename-profile', p.id); } catch (e) { log.debug('tabs', 'profiles:menu', e); } // prompt to name it
            },
        }, {
            label: 'Open in new window',
            submenu: profiles.list().map(p => ({ label: p.name, click: () => wm.createWindow(1000, 700, { profile: p.id }) })),
        }, {
            label: 'Rename space…',
            click: () => { try { wd.window.webContents.send('rename-profile', renameTarget); } catch (e) { log.debug('tabs', 'profiles:menu', e); } },
        });
        try {
            if (overlayMenu.popup(wd, template, x, y))
                return;
            Menu.buildFromTemplate(template).popup({ window: wd.window, x: Math.round(x), y: Math.round(y) });
        }
        catch (e) { log.debug('tabs', 'profiles:menu', e); }
    });
    // ── Profiles: which cookie jar ("who you are signed in as") a space uses ──
    // Internally these are named containers; a space's binding is its
    // `container` ('default' = the shared Default profile). The spaces
    // themselves are called "profiles" in features/profiles.js — historical.
    function rebindSpace(spaceId) {
        for (const w of wm.windows.values()) {
            try { w.tabs?.rebindWorkspaceSession?.(String(spaceId)); }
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
    /* Every profile with the spaces that use it, Default first — what the
       Settings page and the pickers draw. */
    ipcMain.handle('containers:profiles', () => {
        const containers = require('../features/containers');
        const spaces = profiles.list();
        const usedBy = (id) => spaces.filter(s => String(s.container || 'default') === String(id))
            .map(s => ({ id: s.id, name: s.name, emoji: s.emoji, order: spaces.indexOf(s) }));
        return [
            { id: 'default', name: 'Default', color: null, builtin: true, spaces: usedBy('default') },
            ...containers.listNamed().map(c => ({ id: c.id, name: c.name, color: c.color, builtin: false, spaces: usedBy(c.id) })),
        ];
    });
    ipcMain.handle('containers:update', (_e, id, patch) => {
        if (!isTrustedInternalSender(_e.sender)) return null;
        const r = require('../features/containers').update(String(id), patch || {});
        broadcastLogins(); broadcastProfiles();
        return r;
    });
    ipcMain.handle('containers:remove', (_e, id) => {
        if (!isTrustedInternalSender(_e.sender)) return false;
        const containers = require('../features/containers');
        // Spaces on this profile go back to Default (and their tabs with them)
        // before its jar is wiped.
        const moved = [];
        for (const p of profiles.list()) {
            if (String(p.container) === String(id)) {
                profiles.update(p.id, { container: 'default' });
                moved.push(p.id);
            }
        }
        for (const s of moved) rebindSpace(s);
        const ok = containers.remove(String(id));
        broadcastProfiles(); broadcastLogins();
        return ok;
    });
    ipcMain.handle('containers:createNamed', (_e, name) => {
        const c = require('../features/containers').createNamed(name);
        broadcastLogins();
        return c;
    });
}

module.exports = { register };
