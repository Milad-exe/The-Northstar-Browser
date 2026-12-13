'use strict';
/**
 * IPC handlers — the address bar's local suggestion engine and its search
 * suggestions (the native build's history.rs omnibox-* channels and
 * handlers/omnibox.rs search-suggest, answered the same way).
 *
 *   omnibox-rank (query, tabs, limit) → ranked rows: this space's history and
 *       bookmarks plus the open tabs the chrome sends (features/suggest.js).
 *   omnibox-sites () → hosts sure enough to complete inline, most used first.
 *   omnibox-typed (url) → the visit that follows counts as typed (never from
 *       a private window or tab).
 *   search-suggest (url) → the engine's suggestion text, fetched here; only
 *       the known suggestion services, never for a private window or tab.
 */
const log = require('../features/log');
const { isTrustedInternalSender } = require('../features/ipc-guard');
const { isPlaceholderTitle } = require('../features/history');
const suggest = require('../features/suggest');

const DAY_MS = 86400000;
const SUGGEST_TIMEOUT_MS = 3000;
const SUGGEST_MAX = 64 * 1024;
const SUGGEST_PREFIXES = [
    'https://suggestqueries.google.com/complete/search?',
    'https://duckduckgo.com/ac/?',
    'https://api.bing.com/osjson.aspx?',
];

/** The suggestion services the chrome asks (renderer.js getSearchSuggestions). */
function isSuggestUrl(url) {
    return typeof url === 'string' && SUGGEST_PREFIXES.some(p => url.startsWith(p));
}

/** History and bookmarks of a space, as suggestion candidates (history.rs candidates()). */
async function candidatesFor(wm, space) {
    const now = Date.now();
    const out = [];
    let hist = [];
    try { hist = await wm.historyFor(space).loadHistory(); }
    catch (e) { log.warn('omnibox', 'history for candidates', e); }
    for (const e of hist || []) {
        if (!e || !e.url)
            continue;
        const title = isPlaceholderTitle(e.title, e.url) ? '' : String(e.title || '');
        const t = Date.parse(e.timestamp || '');
        out.push(suggest.candidate(suggest.SOURCE.HISTORY, e.url, title, {
            visits: Math.max(1, Number(e.visitCount) || 0),
            typed: Math.max(0, Number(e.typedCount) || 0),
            ageDays: Number.isNaN(t) ? null : Math.max(0, now - t) / DAY_MS,
            profile: e.profile || null,
        }));
    }
    let bms = [];
    try { bms = await wm.bookmarksFor(space).getAll(); }
    catch (e) { log.warn('omnibox', 'bookmarks for candidates', e); }
    for (const b of bms || []) {
        if (!b || typeof b.url !== 'string' || !b.url)
            continue;
        if (b.type && b.type !== 'bookmark')
            continue;
        out.push(suggest.candidate(suggest.SOURCE.BOOKMARK, b.url, String(b.title || ''), { profile: b.profile || null }));
    }
    return out;
}

/** A private window, or its active tab is private: nothing recorded or sent. */
function isPrivate(wd) {
    const t = wd?.tabs;
    if (!t)
        return true;
    return !!(t.isPrivateWindow || t.privateTabs?.has?.(t.activeTabIndex));
}

function register(ipcMain, { wm }) {
    const trusted = (e) => { try { return isTrustedInternalSender(e.sender); } catch { return false; } };

    ipcMain.handle('omnibox-rank', async (e, query, tabs, limit) => {
        if (!trusted(e))
            return [];
        const q = String(query || '');
        if (!q.trim())
            return [];
        const n = Math.min(Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 12, 50);
        const cands = await candidatesFor(wm, wm.profileOf(e.sender));
        for (const t of Array.isArray(tabs) ? tabs : []) {
            const idx = Number.isInteger(t?.index) && t.index >= 0 ? t.index : null;
            cands.push(suggest.candidate(suggest.SOURCE.TAB, String(t?.url || ''), String(t?.title || ''), { tab: idx }));
        }
        return suggest.rank(q, cands, n).map(suggest.row);
    });

    ipcMain.handle('omnibox-sites', async (e) => {
        if (!trusted(e))
            return [];
        const cands = await candidatesFor(wm, wm.profileOf(e.sender));
        return suggest.completionSites(cands, 600).map(s => s.host);
    });

    ipcMain.handle('omnibox-typed', (e, url) => {
        if (!trusted(e))
            return null;
        const wd = wm.getWindowByWebContents(e.sender);
        if (isPrivate(wd))
            return null;
        try { wm.historyFor(wm.profileOf(e.sender)).noteTyped(String(url || '')); }
        catch (err) { log.warn('omnibox', 'omnibox-typed', err); }
        return null;
    });

    ipcMain.handle('search-suggest', async (e, url) => {
        if (!trusted(e))
            return '';
        const wd = wm.getWindowByWebContents(e.sender);
        if (isPrivate(wd) || !isSuggestUrl(url))
            return '';
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), SUGGEST_TIMEOUT_MS);
        try {
            const { net } = require('electron');
            const res = await net.fetch(url, { signal: ctl.signal, cache: 'no-store' });
            if (!res.ok)
                return '';
            const buf = Buffer.from(await res.arrayBuffer());
            return buf.subarray(0, SUGGEST_MAX).toString('utf8');
        }
        catch (err) {
            log.debug('omnibox', 'suggestions: ' + err);
            return '';
        }
        finally {
            clearTimeout(timer);
        }
    });
}

module.exports = { register, isSuggestUrl, candidatesFor };
