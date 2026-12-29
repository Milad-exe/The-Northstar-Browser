/**
 * IPC — lock-icon site-info panel (connection, permissions, clear data).
 *
 * A panel (features/panel.js), so it draws above the page. Opened from the chrome renderer when the address-bar lock icon
 * is clicked; the panel's own preload (siteinfo-preload.js) reads/writes data.
 */
const log = require('../features/log');
const { session } = require('electron');
const { W_MD } = require('../features/overlay-bounds');
const { definePanel } = require('../features/panel');
const siteStyles = require('../features/site-styles');

const panel = definePanel({
    name: 'site-info',
    field: 'siteInfoView',
    fresh: true,
    preload: 'siteinfo-preload.js',
    page: 'renderer/SiteInfo/index.html',
    // Hangs from the lock glyph, so from the left edge of the address field.
    align: 'left',
    width: W_MD,
    height: 300, // a first guess; its page measures itself (site-info-resize)
    aboutPage: true,
    onClose: (windowRecord) => { windowRecord.siteInfoInfo = windowRecord.siteInfoSession = null; },
});

function computeInfo(url, sitePermissions) {
    let origin = null, host = '', secure = false, internal = false;
    try {
        const u = new URL(url);
        origin = u.origin;
        host = u.hostname;
        secure = u.protocol === 'https:';
        internal = !/^https?:$/.test(u.protocol);
    }
    catch {
        internal = true;
    }
    return {
        origin, host, secure, internal,
        permissions: origin && !internal ? sitePermissions.list(origin) : [],
    };
}
function activeUrlOf(windowRecord) {
    try {
        return windowRecord.tabs.tab(windowRecord.tabs.activeTabIndex)?.url || '';
    }
    catch {
        return '';
    }
}
// The active tab's webContents (permission changes are scoped to its session).
function activeTabOf(windowRecord) {
    try {
        return windowRecord.tabs.tab(windowRecord.tabs.activeTabIndex)?.view || null;
    }
    catch {
        return null;
    }
}
// Revoking an in-use grant (camera/mic/location) only takes effect on reload —
// an already-open stream keeps running otherwise. Reload every tab currently on
// the origin, in the scope the change applies to: just this private tab's
// session for a private override, all non-private tabs for a stored change.
function reloadOriginTabs(windowManager, origin, { privateSession = null } = {}) {
    for (const w of windowManager.getAllWindows()) {
        if (!w.tabs)
            continue;
        w.tabs.records.forEach(({ view: tab }, index) => {
            try {
                const wc = tab.webContents;
                if (!wc || wc.isDestroyed())
                    return;
                if (privateSession ? wc.session !== privateSession : tab.isPrivate)
                    return;
                if (new URL(wc.getURL()).origin !== origin)
                    return;
                w.tabs.reload(index);
            }
            catch (e) { log.debug('site-info', 'reloadOriginTabs', e); }
        });
    }
}
// Cookies whose domain belongs to the site (eTLD+1) — for the panel's counter.
async function countCookies(site, sess) {
    if (!site)
        return 0;
    try {
        const all = await (sess || session.defaultSession).cookies.get({});
        return all.filter(c => {
            const d = (c.domain || '').replace(/^\./, '');
            return d === site || d.endsWith('.' + site);
        }).length;
    }
    catch {
        return 0;
    }
}
function register(ipcMain, { windowManager }) {
    const sitePermissions = require('../features/site-permissions');
    const permissionPrompt = require('../features/permission-prompt');
    // Toggle open at the lock icon's rect.
    ipcMain.handle('open-site-info', (e, anchor) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        if (!windowRecord)
            return false;
        if (panel.close(windowRecord))
            return false;
        const info = computeInfo(activeUrlOf(windowRecord), sitePermissions);
        if (info.internal || !info.origin)
            return false; // nothing to show for internal pages
        // Permission changes apply to the active tab's session: private tabs get
        // in-memory, session-scoped overrides (never written to disk); normal
        // tabs get the persistent per-origin store.
        const tab = activeTabOf(windowRecord);
        info.private = !!(tab && tab.isPrivate);
        windowRecord.siteInfoSession = tab && !tab.webContents.isDestroyed() ? tab.webContents.session : null;
        if (info.private && windowRecord.siteInfoSession) {
            info.permissions = permissionPrompt.listStates(windowRecord.siteInfoSession, info.origin);
        }
        info.site = sitePermissions.siteOf(info.host);
        info.protectionOff = sitePermissions.isProtectionOff(info.site);
        // Your own CSS for this host (features/site-styles.js). Read-only in a
        // private window: private leaves nothing behind.
        info.styleHost = siteStyles.hostOf(info.origin);
        info.siteStyle = siteStyles.get(info.styleHost);
        windowRecord.siteInfoInfo = info;
        return panel.open(windowRecord, { anchor });
    });
    ipcMain.handle('site-info-current', async (e) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        const info = windowRecord?.siteInfoInfo;
        if (!info)
            return { internal: true, permissions: [] };
        return { ...info, cookieCount: await countCookies(info.site, windowRecord.siteInfoSession) };
    });
    ipcMain.handle('site-permission-set', (e, name, value) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        const info = windowRecord && windowRecord.siteInfoInfo;
        if (!info || !info.origin)
            return true;
        // Was the permission usable before this change? (stored/override allow,
        // or a doorhanger grant without "Remember" that's still live)
        const prev = info.private && windowRecord.siteInfoSession
            ? permissionPrompt.effectiveState(windowRecord.siteInfoSession, info.origin, name)
            : sitePermissions.state(info.origin, name);
        const wasUsable = prev === 'allow' || permissionPrompt.hasTempAllow(info.origin, name);
        if (info.private) {
            if (windowRecord.siteInfoSession)
                permissionPrompt.setOverride(windowRecord.siteInfoSession, info.origin, name, value);
        }
        else {
            sitePermissions.set(info.origin, name, value); // also clears temp grants (change event)
        }
        // Revoking camera/mic/location that a page may be actively using only
        // takes effect on reload (an open stream keeps running) — reload the
        // origin's tabs stopping the device when you block it.
        if (value !== 'allow' && wasUsable && permissionPrompt.liveUse(name)) {
            reloadOriginTabs(windowManager, info.origin, { privateSession: info.private ? windowRecord.siteInfoSession : null });
        }
        return true;
    });
    // Site style edits from the panel: saved (debounced) and applied live to
    // every open tab of the host.
    ipcMain.handle('site-style-set', (e, css) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        const info = windowRecord && windowRecord.siteInfoInfo;
        if (!info || !info.styleHost || info.private)
            return false;
        info.siteStyle = siteStyles.set(info.styleHost, css);
        siteStyles.applyToHost(windowManager, info.styleHost);
        return true;
    });
    ipcMain.handle('site-clear-data', async (e) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        const info = windowRecord && windowRecord.siteInfoInfo;
        if (info && info.origin) {
            // The tab's own: a Space or Profile keeps its site data apart.
            const sess = windowRecord.siteInfoSession || session.defaultSession;
            try {
                await sess.clearStorageData({ origin: info.origin });
                return true;
            }
            catch (e) { log.debug('site-info', 'sess', e); }
        }
        return false;
    });
    // Panel reports its content height so we can size the view snugly.
    ipcMain.handle('site-info-resize', (e, height) => {
        panel.resize(windowManager.getWindowByWebContents(e.sender), { height: Math.max(80, Math.min(560, Math.round(height))) });
    });
    // Per-site protections shield: persist, close the panel, reload the page so
    // the change takes effect immediately (most browsers do the same).
    ipcMain.handle('site-protection-set', (e, off) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        const info = windowRecord && windowRecord.siteInfoInfo;
        if (!info || !info.site)
            return false;
        sitePermissions.setProtection(info.site, !!off);
        panel.close(windowRecord);
        try {
            windowRecord.tabs.reload(windowRecord.tabs.activeTabIndex);
        }
        catch (e) { log.debug('site-info', 'site-protection-set', e); }
        return true;
    });
    // One async round trip answering "should cosmetic hiding stay on for this
    // host?" (ad-block enabled AND the site's shield is not off). Replaces the
    // old sendSync channel that blocked every page's document-start.
    ipcMain.handle('cosmetic-filter-state', (_e, host) => {
        try {
            const privacy = require('../features/privacy');
            if (privacy.getConfig().adBlockEnabled === false)
                return false;
            return !sitePermissions.isProtectionOff(sitePermissions.siteOf(host || ''));
        }
        catch {
            return true;
        }
    });
    ipcMain.handle('close-site-info', (e) => panel.close(windowManager.getWindowByWebContents(e.sender)));
}

module.exports = { register };