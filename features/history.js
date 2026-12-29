const log = require('./log');
const path = require('path');
const fs = require('fs').promises;
const { app } = require('electron');
const { encrypt, decrypt, isEncrypted } = require('./encryption');
const { encryptAsync, decryptAsync } = require('./crypto-worker');
const { atomicWriteFile, atomicWriteFileSync, rescueUnreadable, dropCopies } = require('./atomic-write');
const { PastSearches } = require('./past-searches');
const { mostVisited } = require('../renderer/lib/util');
// browsing history, in memory with one delayed encrypted write (flushed on quit)
// deletes are written right away and leave no backup behind
// searches live in past-searches.js, but clearing and age limits cover both
// 90 days like most browsers, the cap stops the file growing forever
// the settings come in through setRetention(), History can exist before Persistence does
const DEFAULT_MAX_ENTRIES = 50000;
const DEFAULT_MAX_DAYS = 90;
let MAX_ENTRIES = DEFAULT_MAX_ENTRIES;
let MAX_DAYS = DEFAULT_MAX_DAYS;
const WRITE_DELAY_MS = 500;
// min gap between writes, a page that keeps changing its title would rewrite the file every second
const MIN_WRITE_GAP_MS = 5000;
// a title change after this is a counter or a timer, not the page loading
const TITLE_LEARN_MS = 60000;
// a visit this soon after the address bar counts as typed
const TYPED_WINDOW_MS = 30000;
// tiles fade with age, so refresh them even if the history didn't change
const TOP_SITES_TTL_MS = 60000;
// host w/o www., null if it has none
function siteOf(url) {
    try {
        const h = new URL(url).hostname.toLowerCase();
        return h ? h.replace(/^www\./, '') : null;
    }
    catch {
        return null;
    }
}
// 0 days = no age limit
function setRetention({ maxEntries, maxDays } = {}) {
    if (Number.isFinite(maxEntries) && maxEntries > 0)
        MAX_ENTRIES = Math.min(500000, Math.floor(maxEntries));
    if (Number.isFinite(maxDays) && maxDays >= 0)
        MAX_DAYS = Math.floor(maxDays);
}
class History {
    file;
    initialized;
    // goes up on every change, so callers know when to throw away what they worked out from the
    // list
    version = 0;
    _entries = null;
    // { entries, byKey }, newest entry per url+profile so we don't have to scan
    _lookup = null;
    _writeTimer;
    _quitHooked;
    // '' for the first space, '-p2' etc. for the others, each has its own history
    constructor(fileSuffix = '') {
        this.file = null;
        this.initialized = false;
        this._writeTimer = null;
        this._quitHooked = false;
        this._typedPending = null; // { host, at }, set by noteTyped()
        this._searches = new PastSearches(fileSuffix);
        this.initPath(fileSuffix);
    }
    initPath(fileSuffix = '') {
        const name = `browsing-history${fileSuffix}.json`;
        try {
            this.file = path.join(app.getPath('userData'), name);
        }
        catch {
            this.file = path.join(process.cwd(), name);
        }
    }
    async ensureFile() {
        if (this.initialized)
            return true;
        if (!this.file)
            return false;
        try {
            await fs.stat(this.file);
        }
        catch {
            // no file yet
            await fs.writeFile(this.file, encrypt('[]'), 'utf8');
        }
        this.initialized = true;
        return true;
    }
    // newest first
    get cache() {
        return this._entries;
    }
    set cache(entries) {
        this._entries = entries;
        this._bumpVersion();
    }
    _bumpVersion() {
        this.version++;
    }
    async load() {
        if (this.cache)
            return this.cache;
        await this.ensureFile();
        try {
            const raw = await fs.readFile(this.file, 'utf8');
            // older files are plain text, they get encrypted on the next write
            const plaintext = isEncrypted(raw) ? await decryptAsync(raw) : raw;
            const data = JSON.parse(plaintext);
            // old entries call the container `persona`
            for (const e of (Array.isArray(data) ? data : (data?.entries || [])))
                if (e && e.persona !== undefined && e.profile === undefined) { e.profile = e.persona; delete e.persona; }
            this.cache = Array.isArray(data) ? data : [];
        }
        catch (e) {
            const backup = rescueUnreadable(this.file, (t) => JSON.parse(isEncrypted(t) ? decrypt(t) : t), 'history', e);
            this.cache = Array.isArray(backup) ? backup : [];
        }
        return this.cache;
    }
    _scheduleWrite() {
        // don't restart the timer, a steady trickle of changes would put the write off forever
        if (!this._writeTimer) {
            const sinceLast = Date.now() - (this._lastWriteAt || 0);
            const delay = Math.max(WRITE_DELAY_MS, MIN_WRITE_GAP_MS - sinceLast);
            this._writeTimer = setTimeout(() => {
                this._flush().catch(e => log.warn('history', 'history write failed', e));
            }, delay);
        }
        if (!this._quitHooked) {
            this._quitHooked = true;
            try {
                app.on('before-quit', () => this.flushSync());
            }
            catch (e) { log.debug('history', '_scheduleWrite', e); }
        }
    }
    _flush() {
        return (this._writing = this._write());
    }
    // a write that's already running could still leave a backup, so wait for it first
    async _flushForgetting({ all = false } = {}) {
        const earlier = this._writing;
        await this._flush();
        await earlier?.catch(e => log.debug('history', 'the write before a deletion', e));
        dropCopies(this.file, { all });
    }
    async _write() {
        clearTimeout(this._writeTimer);
        this._writeTimer = null;
        if (!this.cache)
            return;
        this._lastWriteAt = Date.now();
        // `gen` tells which write is newest, flushSync() on quit makes this one stale
        const gen = this._writeGen = (this._writeGen || 0) + 1;
        this._inFlight = true;
        try {
            const text = await encryptAsync(JSON.stringify(this.cache));
            if (gen !== this._writeGen)
                return;
            await atomicWriteFile(this.file, text, { stillWanted: () => gen === this._writeGen });
        }
        finally {
            if (gen === this._writeGen)
                this._inFlight = false;
        }
    }
    // on quit, so a pending write isn't lost
    flushSync() {
        if ((!this._writeTimer && !this._inFlight) || !this.cache)
            return;
        clearTimeout(this._writeTimer);
        this._writeTimer = null;
        this._writeGen = (this._writeGen || 0) + 1; // makes any write in flight stale
        this._inFlight = false;
        try {
            atomicWriteFileSync(this.file, encrypt(JSON.stringify(this.cache)));
        }
        catch (e) { log.error('history', 'history could not be flushed on quit', e); }
    }
    // newest first, so cut at the first one that's too old
    _prune(history) {
        const keep = this._retainedLength(history);
        if (keep < history.length) {
            this._dropFromLookup(history.slice(keep));
            history.length = keep;
            this._bumpVersion();
        }
        return history;
    }
    _retainedLength(history) {
        let keep = history.length;
        if (MAX_DAYS > 0) {
            const cutoff = Date.now() - MAX_DAYS * 86400000;
            keep = 0;
            for (let i = history.length - 1; i >= 0; i--) {
                const t = Date.parse(history[i].timestamp);
                if (Number.isFinite(t) && t >= cutoff) {
                    keep = i + 1;
                    break;
                }
            }
        }
        return Math.min(keep, MAX_ENTRIES);
    }
    _entriesByKey() {
        const entries = this._entries || [];
        if (this._lookup?.entries !== entries) {
            const byKey = new Map();
            for (const e of entries) {
                if (!e)
                    continue;
                const k = entryKey(e.url, e.profile);
                if (!byKey.has(k))
                    byKey.set(k, e);
            }
            this._lookup = { entries, byKey };
        }
        return this._lookup.byKey;
    }
    _dropFromLookup(removed) {
        if (this._lookup?.entries !== this._entries)
            return; // gets rebuilt on next use anyway
        const { byKey } = this._lookup;
        for (const e of removed) {
            if (!e)
                continue;
            const k = entryKey(e.url, e.profile);
            if (byKey.get(k) === e)
                byKey.delete(k);
        }
    }
    async loadHistory() {
        const h = await this.load();
        // the file can be older than the limit, or the limit got stricter
        const before = h.length;
        this._prune(h);
        if (h.length !== before)
            this._scheduleWrite();
        return h;
    }
    async addToHistory(url, title, profile = null, profileName = null) {
        if (isSearchResultUrl(url))
            return;
        const profileKey = profile || null;
        // the title isn't known yet when a navigation commits, getTitle() returns the url w/o the
        // scheme
        // store nothing, updateTitle() fills it in later
        const history = await this.load();
        // the same page in two profiles is two entries
        const byKey = this._entriesByKey();
        const key = entryKey(url, profileKey);
        const prev = byKey.get(key) || null;
        const at = prev ? history.indexOf(prev) : -1;
        if (at !== -1)
            history.splice(at, 1);
        const clean = isPlaceholderTitle(title, url) ? '' : String(title).trim();
        // keep the old title, the new visit only has a placeholder
        const kept = (!clean && prev && prev.title) ? prev.title : clean;
        // used for ranking (suggest.js). entries from before counts existed count as one visit
        const visits = (prev ? Math.max(1, Number(prev.visitCount) || 0) : 0) + 1;
        let typed = prev ? Math.max(0, Number(prev.typedCount) || 0) : 0;
        // by site, so a redirect to https or www still counts as typed
        const pending = this._typedPending;
        this._typedPending = null;
        if (pending && Date.now() - pending.at <= TYPED_WINDOW_MS) {
            if (siteOf(url) === pending.host)
                typed++;
            else
                this._typedPending = pending;
        }
        const entry = {
            url, title: kept, timestamp: new Date().toISOString(),
            ...(profileKey ? { profile: profileKey, profileName: profileName || null } : {}),
            visitCount: visits,
            ...(typed ? { typedCount: typed } : {}),
        };
        history.unshift(entry);
        byKey.set(key, entry);
        this._bumpVersion();
        this._prune(history);
        this._scheduleWrite();
    }
    // from another browser: { url, title, lastVisit (epoch ms) }. keeps the visit times, returns
    // how many were added
    async importEntries(entries, profile = null) {
        const profileKey = profile || null;
        const history = await this.load();
        const seen = new Set(history.map(e => e.url + '|' + (e.profile || '')));
        let added = 0;
        for (const e of entries || []) {
            if (!e || !e.url || isSearchResultUrl(e.url))
                continue;
            const key = e.url + '|' + (profileKey || '');
            if (seen.has(key))
                continue;
            seen.add(key);
            const title = isPlaceholderTitle(e.title, e.url) ? '' : String(e.title || '').trim();
            const ts = e.lastVisit ? new Date(e.lastVisit).toISOString() : new Date().toISOString();
            history.push({ url: e.url, title, timestamp: ts, ...(profileKey ? { profile: profileKey, profileName: null } : {}) });
            added++;
        }
        history.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
        this._lookup = null; // order changed, so rebuild it
        this._bumpVersion();
        this._prune(history);
        this._scheduleWrite();
        return added;
    }
    // a placeholder never replaces a real title
    async updateTitle(url, title, profile = null) {
        if (!url || isPlaceholderTitle(title, url))
            return false;
        const profileKey = profile || null;
        await this.load();
        const entry = this._entriesByKey().get(entryKey(url, profileKey));
        if (!entry || entry.title === String(title).trim())
            return false;
        // already has one, so this is the page changing it (countdown, unread count)
        if (entry.title && Date.now() - Date.parse(entry.timestamp) > TITLE_LEARN_MS)
            return false;
        entry.title = String(title).trim();
        this._bumpVersion();
        this._scheduleWrite();
        return true;
    }
    // most visited, worked out here so the page doesn't get a copy of the whole history
    // `exclude` is an array because a Set doesn't survive IPC
    async topSites(n, exclude = null) {
        const entries = await this.loadHistory();
        const ask = JSON.stringify([n, exclude]);
        const kept = this._topSites;
        if (kept && kept.ask === ask && kept.version === this.version && Date.now() - kept.at < TOP_SITES_TTL_MS)
            return kept.sites;
        const sites = mostVisited(entries, n, Array.isArray(exclude) ? new Set(exclude) : null);
        this._topSites = { ask, version: this.version, at: Date.now(), sites };
        return sites;
    }
    // call when the address bar sends a tab to `url`
    noteTyped(url) {
        const host = siteOf(url);
        this._typedPending = host ? { host, at: Date.now() } : null;
    }
    async removeFromHistory(url, timestamp) {
        try {
            const history = await this.load();
            // timestamp = drop just that visit, none = every visit to the url
            this.cache = history.filter(e => !(e.url === url && (timestamp == null || e.timestamp === timestamp)));
            await this._flushForgetting(); // it's a privacy action, so write now
            return true;
        }
        catch {
            return false;
        }
    }
    async clearHistory() {
        try {
            await this.ensureFile();
            this.cache = [];
            this._searches.clear();
            await this._flushForgetting({ all: true });
            return true;
        }
        catch (e) {
            log.error('history', 'history could not be cleared', e);
            return false;
        }
    }
    // keeps older ones, 0 = clear everything
    async clearSince(sinceMs) {
        try {
            if (!sinceMs)
                return this.clearHistory();
            const history = await this.load();
            this.cache = history.filter(e => {
                const t = Date.parse(e.timestamp || 0);
                return isNaN(t) ? true : t < sinceMs;
            });
            this._searches.clearBetween(sinceMs);
            await this._flushForgetting();
            return true;
        }
        catch (e) {
            log.error('history', 'history could not be cleared', e);
            return false;
        }
    }
    // when a space is deleted, takes the files with it
    async destroy() {
        await this.clearHistory();
        await fs.unlink(this.file);
        this.initialized = false;
    }
    // never call this for a private tab
    noteSearch(text) {
        this._searches.note(text);
    }
    // best match first
    pastSearches(typed, limit) {
        if (MAX_DAYS > 0)
            this._searches.trimBefore(Date.now() - MAX_DAYS * 86400000);
        return this._searches.suggest(typed, limit);
    }
    forgetSearch(text) {
        this._searches.forget(text);
    }
    clearSearchesBetween(from, to) {
        this._searches.clearBetween(from, to);
    }
}
// history files in `dir` for spaces that aren't in `known`
async function leftoverSpaces(dir, known) {
    const ids = new Set();
    for (const n of await fs.readdir(dir)) {
        const m = /^(?:browsing-history|past-searches)-p(\d+)\.json/.exec(n);
        if (m && !known.includes(m[1]))
            ids.add(m[1]);
    }
    return [...ids];
}
const entryKey = (url, profile) => url + '\u0000' + (profile || '');

// before <title> is parsed getTitle() returns the url w/o the scheme (sometimes w/o www)
function isPlaceholderTitle(title, url) {
    const t = String(title || '').trim().replace(/\/$/, '');
    if (!t)
        return true;
    if (t === String(url || '').trim())
        return true;
    try {
        const u = new URL(url);
        const host = u.hostname;
        const bare = (host + u.pathname + u.search).replace(/\/$/, '');
        for (const c of [bare, bare.replace(/^www\./, ''), host, host.replace(/^www\./, '')]) {
            if (t === c)
                return true;
        }
    }
    catch { /* not a valid url, the check above is all we have */ }
    return false;
}

function isSearchResultUrl(rawUrl) {
    if (!rawUrl)
        return false;
    try {
        const u = new URL(rawUrl);
        const host = u.hostname.toLowerCase();
        const profileKey = u.pathname.toLowerCase();
        const params = u.searchParams;
        if (host.includes('google.') && (profileKey.startsWith('/search') || profileKey.startsWith('/url') || params.has('q')))
            return true;
        if (host.includes('bing.com') && (profileKey.startsWith('/search') || params.has('q')))
            return true;
        if (host.includes('duckduckgo.com') && params.has('q'))
            return true;
        if (profileKey.includes('/search') && params.has('q'))
            return true;
    }
    catch (e) { log.debug('history', 'isSearchResultUrl', e); }
    return false;
}

History.setRetention = setRetention;
History.leftoverSpaces = leftoverSpaces;
module.exports = History;
module.exports.isPlaceholderTitle = isPlaceholderTitle;
module.exports.isSearchResultUrl = isSearchResultUrl;