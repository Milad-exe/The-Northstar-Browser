// the panel behind the lock icon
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
    // lines up with the lock icon
    align: 'left',
    width: W_MD,
    height: 300, // a first guess, the page measures itself (site-info-resize)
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
// permission changes go to this tab's session
function activeTabOf(windowRecord) {
    try {
        return windowRecord.tabs.tab(windowRecord.tabs.activeTabIndex)?.view || null;
    }
    catch {
        return null;
    }
}
// an open camera or mic stream keeps running after you revoke it, so reload
// for a private tab only that tab, otherwise every normal tab on the origin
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
// counts the whole site (eTLD+1), subdomains included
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
    ipcMain.handle('open-site-info', (e, anchor) => {
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        if (!windowRecord)
            return false;
        if (panel.close(windowRecord))
            return false;
        const info = computeInfo(activeUrlOf(windowRecord), sitePermissions);
        if (info.internal || !info.origin)
            return false; // our own pages have nothing to show
        // private tabs keep theirs in memory, nothing gets saved
        const tab = activeTabOf(windowRecord);
        info.private = !!(tab && tab.isPrivate);
        windowRecord.siteInfoSession = tab && !tab.webContents.isDestroyed() ? tab.webContents.session : null;
        if (info.private && windowRecord.siteInfoSession) {
            info.permissions = permissionPrompt.listStates(windowRecord.siteInfoSession, info.origin);
        }
        info.site = sitePermissions.siteOf(info.host);
        info.protectionOff = sitePermissions.isProtectionOff(info.site);
        // read-only in a private window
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
        // also true for a one-time grant that's still active
        const prev = info.private && windowRecord.siteInfoSession
            ? permissionPrompt.effectiveState(windowRecord.siteInfoSession, info.origin, name)
            : sitePermissions.state(info.origin, name);
        const wasUsable = prev === 'allow' || permissionPrompt.hasTempAllow(info.origin, name);
        if (info.private) {
            if (windowRecord.siteInfoSession)
                permissionPrompt.setOverride(windowRecord.siteInfoSession, info.origin, name, value);
        }
        else {
            sitePermissions.set(info.origin, name, value); // also clears one-time grants
        }
        if (value !== 'allow' && wasUsable && permissionPrompt.liveUse(name)) {
            reloadOriginTabs(windowManager, info.origin, { privateSession: info.private ? windowRecord.siteInfoSession : null });
        }
        return true;
    });
    // saved with a delay, applied to open tabs right away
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
            // a space or profile has its own site data
            const sess = windowRecord.siteInfoSession || session.defaultSession;
            try {
                await sess.clearStorageData({ origin: info.origin });
                return true;
            }
            catch (e) { log.debug('site-info', 'sess', e); }
        }
        return false;
    });
    ipcMain.handle('site-info-resize', (e, height) => {
        panel.resize(windowManager.getWindowByWebContents(e.sender), { height: Math.max(80, Math.min(560, Math.round(height))) });
    });
    // reload so it takes effect right away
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
    // on when ad blocking is on and the site isn't excluded
    // async, a sync call here blocked every page's document-start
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