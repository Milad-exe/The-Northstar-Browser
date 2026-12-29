/**
 * IPC handlers — Essentials (pinned favourites; per space).
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const log = require('../features/log');
const spaces = require('../features/spaces');
const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager }) {
    const { windowOf } = senderLookup(windowManager);
    // ── Essentials (pinned favourites; per profile) ────────────────────────────
    const broadcastEssentials = () => {
        try {
            for (const w of windowManager.windows.values())
                w.window?.webContents?.send('essentials-changed');
        }
        catch (e) { log.debug('tabs', 'broadcastEssentials', e); }
    };
    // The Essential's identity — the url it was made from, plus its container.
    const essentialKey = (url, profile) => `${url}|${profile || ''}`;
    ipcMain.handle('essentials:list', (_e) => spaces.essentials(windowManager.spaceIdOf(_e.sender)));
    ipcMain.handle('essentials:add', (_e, url, title, profile) => {
        if (!/^https?:/i.test(url || '')) return false;
        let label = title;
        if (!label) { try { label = new URL(url).hostname.replace(/^www\./, ''); } catch { label = url; } }
        const ok = spaces.addEssential(windowManager.spaceIdOf(_e.sender), { url, title: label, profile: profile || null });
        if (ok) {
            // The tab it was made from BECOMES the tile's tab, the way dragging
            // a tab up into a global favourite does. Otherwise you were left with
            // the tab you promoted still in the strip and a tile that opened a
            // second copy of it on the first click.
            try { windowOf(_e)?.tabs?.adoptEssentialTab(essentialKey(url, profile), url); }
            catch (e) { log.debug('tabs', 'essentials:add adopt', e); }
            broadcastEssentials();
        }
        return ok;
    });
    // An Essential IS a tab: open it, or return to the one it already owns.
    ipcMain.handle('essentials:open', (_e, url, profile) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs || !/^https?:/i.test(url || ''))
            return null;
        const item = spaces.essentials(windowManager.spaceIdOf(_e.sender))
            .find(x => x.url === url && (x.profile || null) === (profile || null));
        const home = (item && item.home) || url;
        return windowRecord.tabs.openEssential(essentialKey(url, profile), home, profile || null);
    });
    // Take its tab back to its page (creating the tab if it has none).
    ipcMain.handle('essentials:goHome', (_e, url, profile) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs)
            return false;
        const item = spaces.essentials(windowManager.spaceIdOf(_e.sender))
            .find(x => x.url === url && (x.profile || null) === (profile || null));
        const home = (item && item.home) || url;
        return windowRecord.tabs.goHomeEssential(essentialKey(url, profile), home, profile || null);
    });
    // Which page it goes back to. Passing nothing uses the page its tab is on.
    ipcMain.handle('essentials:setHome', (_e, url, profile, home) => {
        const windowRecord = windowOf(_e);
        let next = home;
        if (!next && windowRecord?.tabs) {
            // Bindings are keyed by space, so reading the map directly here found
            // nothing and "use this page as its page" quietly did nothing.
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
        // Its tab stays open — removing an Essential is not closing a tab — but
        // it has to go back to being an ordinary row, since the strip hides the
        // row of any tab a tile owns and there is no tile left to reach it by.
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
