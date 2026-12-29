const log = require('../features/log');
const { net } = require('electron');
const faviconStore = require('../features/favicon-store');
const { senderLookup } = require('./sender');
// '' = known failure, the whole cache gets cleared when it's full
const _faviconCache = new Map();
// resolves to a data: url, or '' on failure
function fetchFaviconOnce(url) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (v) => { if (!settled) {
            settled = true;
            resolve(v);
        } };
        try {
            const req = net.request({ url, useSessionCookies: false });
            const chunks = [];
            let total = 0;
            req.on('response', (res) => {
                const status = res.statusCode || 0;
                const type = String(res.headers['content-type'] || res.headers['Content-Type'] || '');
                if (status < 200 || status >= 300 || !type.includes('image')) {
                    res.on('data', () => { });
                    res.on('end', () => done(''));
                    return;
                }
                res.on('data', (c) => {
                    total += c.length;
                    if (total > 512 * 1024) {
                        try {
                            req.abort();
                        }
                        catch (e) { log.debug('tabs', 'done', e); }
                        return done('');
                    }
                    chunks.push(c);
                });
                res.on('end', () => {
                    if (!chunks.length)
                        return done('');
                    const mime = type.split(';')[0].trim() || 'image/x-icon';
                    done(`data:${mime};base64,${Buffer.concat(chunks).toString('base64')}`);
                });
                res.on('error', () => done(''));
            });
            req.on('error', () => done(''));
            setTimeout(() => { try {
                req.abort();
            }
            catch (e) { log.debug('tabs', 'done', e); } done(''); }, 6000);
            req.end();
        }
        catch {
            done('');
        }
    });
}
// only ask the site itself, a favicon service would see every domain you visit
function faviconCandidates(url) {
    try {
        const u = new URL(url);
        const root = `${u.origin}/favicon.ico`;
        return url === root ? [url] : [url, root];
    }
    catch (e) { log.debug('tabs', 'faviconCandidates', e); }
    return [url];
}
// on Windows a remote favicon often won't load from a file:// page, so fetch it
// here and return a data: url
async function fetchFaviconDataUrl(url) {
    if (!url || !/^https?:\/\//i.test(url))
        return '';
    const cached = _faviconCache.get(url);
    if (cached !== undefined)
        return cached;
    let result = '';
    for (const cand of faviconCandidates(url)) {
        result = await fetchFaviconOnce(cand);
        if (result)
            break;
    }
    if (_faviconCache.size > 1000)
        _faviconCache.clear();
    _faviconCache.set(url, result);
    return result;
}
function register(ipcMain, { windowManager }) {
    const { windowOf } = senderLookup(windowManager);
    const preconnectCounts = new Map(); // webContents.id -> count, resets with every page load
    ipcMain.on('link-preconnect', (e, origin) => {
        try {
            if (typeof origin !== 'string' || !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(origin))
                return;
            const n = (preconnectCounts.get(e.sender.id) || 0) + 1;
            if (n > 60)
                return;
            if (n === 1)
                e.sender.once('destroyed', () => preconnectCounts.delete(e.sender.id));
            preconnectCounts.set(e.sender.id, n);
            e.sender.session.preconnect({ url: origin, numSockets: 1 });
        }
        catch (e) { log.debug('tabs', 'n', e); }
    });
    const omniboxPreconnectCounts = new Map();
    ipcMain.on('omnibox-preconnect', (e, origin) => {
        try {
            if (typeof origin !== 'string' || !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(origin))
                return;
            const windowRecord = windowOf(e);
            if (!windowRecord?.tabs)
                return;
            const idx = windowRecord.tabs.activeTabIndex;
            if (windowRecord.tabs.isPrivateWindow || windowRecord.tabs.tab(idx)?.private)
                return;
            const n = (omniboxPreconnectCounts.get(e.sender.id) || 0) + 1;
            if (n > 120)
                return; // limit per window
            if (n === 1)
                e.sender.once('destroyed', () => omniboxPreconnectCounts.delete(e.sender.id));
            omniboxPreconnectCounts.set(e.sender.id, n);
            const active = windowRecord.tabs.tab(idx)?.view;
            const sess = active?.webContents?.session || e.sender.session;
            sess.preconnect({ url: origin, numSockets: 1 });
        }
        catch (err) { log.debug('tabs', 'omnibox-preconnect', err); }
    });
    ipcMain.handle('tabs:list-open', (e) => {
        const windowRecord = windowOf(e);
        const tabs = windowRecord?.tabs;
        if (!tabs)
            return [];
        let idxs;
        try { idxs = windowRecord.shortcuts?._orderedTabIndexes?.(); }
        catch (err) { log.debug('tabs', 'list-open order', err); }
        if (!Array.isArray(idxs))
            idxs = tabs.tabsInSpace ? tabs.tabsInSpace(tabs.spaceId) : [...tabs.records.keys()];
        const out = [];
        for (const i of idxs) {
            const url = String(tabs.tab(i)?.url || '');
            if (!url || url === 'newtab' || url === 'home')
                continue; // a blank tab isn't worth finding
            const tab = tabs.tab(i)?.view;
            let title = '';
            try {
                if (tab && tab.webContents && !tab.webContents.isDestroyed())
                    title = tab.webContents.getTitle() || '';
            }
            catch (err) { log.debug('tabs', 'list-open title', err); }
            out.push({ index: i, url, title: title || tab?.lazyTitle || url });
        }
        return out;
    });
    ipcMain.handle('tabs:search-open', (e) => {
        windowOf(e)?.tabs?.openTabSearch();
    });
    // index = null goes back to where the search started
    ipcMain.handle('tabs:search-done', (e, index) => {
        const windowRecord = windowOf(e);
        const tabs = windowRecord?.tabs;
        if (!tabs)
            return false;
        for (const [i, { view: tab }] of tabs.records) {
            if (tab.webContents === e.sender)
                return tabs.finishTabSearch(i, Number.isInteger(index) ? index : null);
        }
        return false;
    });
    // closes the search page first, so the command runs on the tab you came from
    ipcMain.handle('tabs:list-commands', (e) => {
        const handlers = windowOf(e)?.shortcuts?.commandHandlers?.() || {};
        return require('../features/commands').paletteActions().filter(a => typeof handlers[a.id] === 'function');
    });
    ipcMain.handle('tabs:run-command', (e, id) => {
        const windowRecord = windowOf(e);
        const tabs = windowRecord?.tabs;
        if (!tabs || typeof id !== 'string')
            return false;
        if (!require('../features/commands').PALETTE.some(([cid]) => cid === id))
            return false;
        const run = windowRecord.shortcuts?.commandHandlers?.()[id];
        if (typeof run !== 'function')
            return false;
        for (const [i, { view: tab }] of tabs.records) {
            if (tab.webContents === e.sender) {
                tabs.finishTabSearch(i, null);
                break;
            }
        }
        try { run(); }
        catch (err) { log.error('tabs', 'run-command ' + id, err); return false; }
        return true;
    });
    ipcMain.handle('getPersistMode', () => {
        return windowManager.persistence.getPersistMode();
    });
    ipcMain.handle('setPersistMode', (_e, enabled) => {
        windowManager.persistence.setPersistMode(!!enabled);
        const windowRecord = windowOf(_e);
        if (windowRecord && windowRecord.tabs) {
            try {
                windowRecord.tabs.saveStateDebounced();
            }
            catch (e) { log.debug('tabs', 'setPersistMode', e); }
        }
        return true;
    });
    // used when the renderer's own <img> fails to load
    ipcMain.handle('favicon-fetch', (_e, url) => fetchFaviconDataUrl(url));
    // cache only, otherwise typing would ping every suggested domain
    ipcMain.handle('favicon-cached', (_e, host) => faviconStore.getForHost(host));
}

module.exports = { register };
