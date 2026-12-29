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
 *   omnibox-searches (query, limit) → your own past searches in this space
 *       (features/past-searches.js); omnibox-forget-search (text) drops one.
 *       Nothing is asked of anyone, and a private window or tab gets none.
 *   search-suggest (url) → the engine's suggestion text, fetched here, without
 *       cookies; only the known services, never for a private window or tab.
 */
const log = require('../features/log');
const { isTrustedInternalSender } = require('../features/ipc-guard');
const { isPlaceholderTitle } = require('../features/history');
const suggest = require('../features/suggest');

const DAY_MS = 86400000;
const SUGGEST_TIMEOUT_MS = 3000;
const SUGGEST_MAX = 64 * 1024;
/* Only services that publish this address for browsers to use, in their own
   OpenSearch file (https://duckduckgo.com/opensearch.xml). Google restricts its
   to approved clients (2015 notice) and Bing offers none, so neither is here:
   add one only with its permission. */
const SUGGEST_PREFIXES = [
    'https://duckduckgo.com/ac/?',
];

/** The suggestion services the chrome asks (renderer/lib/address-suggestions.js). */
function isSuggestUrl(url) {
    return typeof url === 'string' && SUGGEST_PREFIXES.some(p => url.startsWith(p));
}

/**
 * A history store's entries as suggestion candidates, kept per store and
 * rebuilt only when its version moves (a visit, a title, a removal…), so a
 * keystroke no longer re-reads and re-parses the whole history. Ages are not
 * part of it: they are measured at each use (withAges), so the index never
 * goes stale with time.
 */
const historyIndexes = new WeakMap();

function historyIndexFor(store, entries) {
    const version = store?.version;
    const cached = store ? historyIndexes.get(store) : null;
    if (cached && cached.version === version && cached.entries === entries)
        return cached;
    const index = { version, entries, ...indexEntries(entries) };
    if (store && Number.isFinite(version))
        historyIndexes.set(store, index);
    return index;
}

/** { candidates, times }: one history candidate per usable entry, and its visit time (ms, NaN if unknown). */
function indexEntries(entries) {
    const candidates = [];
    const times = [];
    for (const e of entries || []) {
        if (!e || !e.url)
            continue;
        const title = isPlaceholderTitle(e.title, e.url) ? '' : String(e.title || '');
        candidates.push(suggest.candidate(suggest.SOURCE.HISTORY, e.url, title, {
            visits: Math.max(1, Number(e.visitCount) || 0),
            typed: Math.max(0, Number(e.typedCount) || 0),
            ageDays: null,
            profile: e.profile || null,
        }));
        times.push(Date.parse(e.timestamp || ''));
    }
    return { candidates, times };
}

/** The index's candidates with each one's age in days as of `now`. */
function withAges(index, now) {
    const { candidates, times } = index;
    for (let i = 0; i < candidates.length; i++) {
        const t = times[i];
        candidates[i].ageDays = Number.isNaN(t) ? null : Math.max(0, now - t) / DAY_MS;
    }
    return candidates;
}

function bookmarkCandidates(bookmarks) {
    const out = [];
    for (const b of bookmarks || []) {
        if (!b || typeof b.url !== 'string' || !b.url)
            continue;
        if (b.type && b.type !== 'bookmark')
            continue;
        out.push(suggest.candidate(suggest.SOURCE.BOOKMARK, b.url, String(b.title || ''), { profile: b.profile || null }));
    }
    return out;
}

/**
 * History and bookmarks of a space, as suggestion candidates (history.rs
 * candidates()). A fresh array each call; the history candidates in it are
 * shared with later calls, so callers must not change them.
 */
async function candidatesFor(windowManager, space) {
    let store = null;
    let hist = [];
    try {
        store = windowManager.historyFor(space);
        hist = await store.loadHistory();
    }
    catch (e) { log.warn('omnibox', 'history for candidates', e); }
    let bms = [];
    try { bms = await windowManager.bookmarksFor(space).getAll(); }
    catch (e) { log.warn('omnibox', 'bookmarks for candidates', e); }
    const history = withAges(historyIndexFor(store, hist), Date.now());
    return history.concat(bookmarkCandidates(bms));
}

/** A private window, or its active tab is private: nothing recorded or sent. */
function isPrivate(windowRecord) {
    const t = windowRecord?.tabs;
    if (!t)
        return true;
    return !!(t.isPrivateWindow || t.tab(t.activeTabIndex)?.private);
}

function register(ipcMain, { windowManager }) {
    const isTrusted = (e) => { try { return isTrustedInternalSender(e.sender); } catch { return false; } };

    ipcMain.handle('omnibox-rank', async (e, query, tabs, limit) => {
        if (!isTrusted(e))
            return [];
        const q = String(query || '');
        if (!q.trim())
            return [];
        const n = Math.min(Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 12, 50);
        const cands = await candidatesFor(windowManager, windowManager.spaceIdOf(e.sender));
        for (const t of Array.isArray(tabs) ? tabs : []) {
            const idx = Number.isInteger(t?.index) && t.index >= 0 ? t.index : null;
            cands.push(suggest.candidate(suggest.SOURCE.TAB, String(t?.url || ''), String(t?.title || ''), { tab: idx }));
        }
        return suggest.rank(q, cands, n).map(suggest.row);
    });

    ipcMain.handle('omnibox-searches', (e, query, limit) => {
        if (!isTrusted(e) || isPrivate(windowManager.getWindowByWebContents(e.sender)))
            return [];
        const n = Math.min(Number.isInteger(limit) && limit > 0 ? limit : 3, 10);
        return windowManager.historyFor(windowManager.spaceIdOf(e.sender)).pastSearches(String(query || ''), n);
    });

    ipcMain.handle('omnibox-forget-search', (e, text) => {
        if (isTrusted(e))
            windowManager.historyFor(windowManager.spaceIdOf(e.sender)).forgetSearch(String(text || ''));
    });

    ipcMain.handle('omnibox-sites', async (e) => {
        if (!isTrusted(e))
            return [];
        const cands = await candidatesFor(windowManager, windowManager.spaceIdOf(e.sender));
        return suggest.completionSites(cands, 600).map(s => s.host);
    });

    ipcMain.handle('omnibox-typed', (e, url) => {
        if (!isTrusted(e))
            return null;
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        if (isPrivate(windowRecord))
            return null;
        try { windowManager.historyFor(windowManager.spaceIdOf(e.sender)).noteTyped(String(url || '')); }
        catch (err) { log.warn('omnibox', 'omnibox-typed', err); }
        return null;
    });

    ipcMain.handle('search-suggest', async (e, url) => {
        if (!isTrusted(e))
            return '';
        const windowRecord = windowManager.getWindowByWebContents(e.sender);
        if (isPrivate(windowRecord) || !isSuggestUrl(url))
            return '';
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), SUGGEST_TIMEOUT_MS);
        try {
            const { net } = require('electron');
            const res = await net.fetch(url, { signal: controller.signal, cache: 'no-store', credentials: 'omit' });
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
