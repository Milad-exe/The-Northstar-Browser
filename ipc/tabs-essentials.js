// essentials are pinned favourites, saved per space
const log = require('../features/log');
const spaces = require('../features/spaces');
const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager }) {
    const { windowOf } = senderLookup(windowManager);
    const broadcastEssentials = () => {
        try {
            for (const w of windowManager.windows.values())
                w.window?.webContents?.send('essentials-changed');
        }
        catch (e) { log.debug('tabs', 'broadcastEssentials', e); }
    };
    const essentialKey = (url, profile) => `${url}|${profile || ''}`;
    ipcMain.handle('essentials:list', (_e) => spaces.essentials(windowManager.spaceIdOf(_e.sender)));
    ipcMain.handle('essentials:add', (_e, url, title, profile) => {
        if (!/^https?:/i.test(url || '')) return false;
        let label = title;
        if (!label) { try { label = new URL(url).hostname.replace(/^www\./, ''); } catch { label = url; } }
        const ok = spaces.addEssential(windowManager.spaceIdOf(_e.sender), { url, title: label, profile: profile || null });
        if (ok) {
            // reuse the tab it came from, otherwise the first click opens a second copy
            try { windowOf(_e)?.tabs?.adoptEssentialTab(essentialKey(url, profile), url); }
            catch (e) { log.debug('tabs', 'essentials:add adopt', e); }
            broadcastEssentials();
        }
        return ok;
    });
    // returns to its tab if it already has one
    ipcMain.handle('essentials:open', (_e, url, profile) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs || !/^https?:/i.test(url || ''))
            return null;
        const item = spaces.essentials(windowManager.spaceIdOf(_e.sender))
            .find(x => x.url === url && (x.profile || null) === (profile || null));
        const home = (item && item.home) || url;
        return windowRecord.tabs.openEssential(essentialKey(url, profile), home, profile || null);
    });
    // creates the tab if there isn't one
    ipcMain.handle('essentials:goHome', (_e, url, profile) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs)
            return false;
        const item = spaces.essentials(windowManager.spaceIdOf(_e.sender))
            .find(x => x.url === url && (x.profile || null) === (profile || null));
        const home = (item && item.home) || url;
        return windowRecord.tabs.goHomeEssential(essentialKey(url, profile), home, profile || null);
    });
    // defaults to the page its tab is on
    ipcMain.handle('essentials:setHome', (_e, url, profile, home) => {
        const windowRecord = windowOf(_e);
        let next = home;
        if (!next && windowRecord?.tabs) {
            // keyed by space, so go through essentialTabIndex and not the map
            const bound = windowRecord.tabs.essentialTabIndex(essentialKey(url, profile));
            if (bound != null)
                next = windowRecord.tabs.tab(bound)?.url;
        }
        const ok = spaces.setEssentialHome(windowManager.spaceIdOf(_e.sender), url, profile || null, next);
        if (ok) broadcastEssentials();
        return ok;
    });
    ipcMain.handle('essentials:rename', (_e, url, profile, title) => {
        const ok = spaces.renameEssential(windowManager.spaceIdOf(_e.sender), url, profile || null, title);
        if (ok) broadcastEssentials();
        return ok;
    });
    ipcMain.handle('essentials:icon', (_e, url, profile, icon) => {
        const ok = spaces.setEssentialIcon(windowManager.spaceIdOf(_e.sender), url, profile || null, icon);
        if (ok) broadcastEssentials();
        return ok;
    });
    ipcMain.handle('essentials:remove', (_e, url, profile) => {
        const ok = spaces.removeEssential(windowManager.spaceIdOf(_e.sender), url, profile || null);
        // keep the tab open but turn it back into a normal row, rows of tabs that
        // belong to a tile are hidden
        if (ok) {
            for (const w of windowManager.windows.values()) {
                try { w.tabs?.unbindEssential(essentialKey(url, profile)); }
                catch (e) { log.debug('tabs', 'essentials:remove unbind', e); }
            }
        }
        broadcastEssentials();
        return ok;
    });
}

module.exports = { register };
