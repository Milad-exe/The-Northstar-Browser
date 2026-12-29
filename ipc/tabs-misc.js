/**
 * IPC handlers — connection warming, tab search, persistence mode and
 * favicons for the tab strip.
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const log = require('../features/log');
const { net } = require('electron');
const faviconStore = require('../features/favicon-store');
const { senderLookup } = require('./sender');
// Favicon fetch cache: page/favicon URL → data-URL (or '' for a known failure).
// Bounded; cleared wholesale when full. Lives for the process lifetime.
const _faviconCache = new Map();
// Fetch one URL over Electron's net stack; resolve a data: URL or '' on failure.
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
// Candidate favicon URLs to try in order. Only the site itself — never a
// third-party aggregator (Google's s2 service would leak every domain to
// Google). Try the given icon, then the site's root /favicon.ico as a fallback.
function faviconCandidates(url) {
    try {
        const u = new URL(url);
        const root = `${u.origin}/favicon.ico`;
        return url === root ? [url] : [url, root];
    }
    catch (e) { log.debug('tabs', 'faviconCandidates', e); }
    return [url];
}
// Fetch a favicon in the MAIN process and return it as a data: URL. The chrome
// renderer is a file:// page; on some setups (notably Windows) loading a remote
// favicon <img> straight from that origin fails, so the tab strip renders no
// icons. Fetching here — same network stack, no file:// origin — is reliable
// everywhere, cached, and the returned data URL can't itself fail to load.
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
    // ── Hover preconnect ──────────────────────────────────────────────────────
    // The web preload reports link hovers; warm DNS + TCP + TLS to that origin
    // so the click starts on a hot connection (~100–300 ms saved per cross-site
    // navigation). Uses the sender's own session, so private tabs warm the
    // private session and leave no trace in the default one.
    const preconnectCounts = new Map(); // webContents.id → count (per page lifetime budget)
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
    // ── Omnibox preconnect ─────────────────────────────────────────────────────
    // The chrome reports the highlighted URL suggestion's origin; warm it on the
    // ACTIVE tab's session (where the navigation will land) so Enter starts hot.
    // Skips private tabs so browsing intent for a private tab never touches the
    // network before the user commits. Origin-only — no path or query string.
    const omniboxPreconnectCounts = new Map(); // chrome wc.id → count
    ipcMain.on('omnibox-preconnect', (e, origin) => {
        try {
            if (typeof origin !== 'string' || !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(origin))
                return;
            const windowRecord = windowOf(e);
            if (!windowRecord?.tabs)
                return;
            const idx = windowRecord.tabs.activeTabIndex;
            // Never pre-warm from a private tab, or a whole private window.
            if (windowRecord.tabs.isPrivateWindow || windowRecord.tabs.tab(idx)?.private)
                return;
            const n = (omniboxPreconnectCounts.get(e.sender.id) || 0) + 1;
            if (n > 120)
                return; // per chrome-window lifetime budget
            if (n === 1)
                e.sender.once('destroyed', () => omniboxPreconnectCounts.delete(e.sender.id));
            omniboxPreconnectCounts.set(e.sender.id, n);
            const active = windowRecord.tabs.tab(idx)?.view;
            const sess = active?.webContents?.session || e.sender.session;
            sess.preconnect({ url: origin, numSockets: 1 });
        }
        catch (err) { log.debug('tabs', 'omnibox-preconnect', err); }
    });
    // ── Open-tab list for tab search (the NTP field, Ctrl+Shift+A) ───────────
    // Returns this window's tabs in the ACTIVE space, in the order the sidebar
    // draws them — never another space's tabs.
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
                continue; // a blank tab / the new-tab page isn't a search target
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
    // The strip's chevron: the same search Ctrl+Shift+A opens.
    ipcMain.handle('tabs:search-open', (e) => {
        windowOf(e)?.tabs?.openTabSearch();
    });
    // A Ctrl+Shift+A tab-search page is done: jump to `index` (null = back to
    // where the search began) and close the search page that sent this.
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
    // The command bar in tab search: the commands it can offer (only those
    // this window has a handler for), and running one — close the search page
    // first so the command acts on the tab the search was opened from.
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
    // ── Persistence mode ─────────────────────────────────────────────────────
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
    // Fallback favicon loader for the tab strip — used when the renderer's own
    // <img src=faviconUrl> fails to load (see renderer setFaviconFallback).
    ipcMain.handle('favicon-fetch', (_e, url) => fetchFaviconDataUrl(url));
    // Cached favicon for a host (from sites you've visited) — NO network fetch.
    // Used for omnibox suggestions / bookmarks so typing can't fire a favicon
    // request to every suggested domain.
    ipcMain.handle('favicon-cached', (_e, host) => faviconStore.getForHost(host));
}

module.exports = { register };
