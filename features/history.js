const log = require('./log');
const path = require('path');
const fs = require('fs').promises;
const { app } = require('electron');
const { encrypt, decrypt, isEncrypted } = require('./encryption');
const { encryptAsync, decryptAsync } = require('./crypto-worker');
const { atomicWriteFile, atomicWriteFileSync, rescueUnreadable, dropCopies } = require('./atomic-write');
const { PastSearches } = require('./past-searches');
const { mostVisited } = require('../renderer/lib/util');
/**
 * Browsing history — kept in memory, persisted with a write-behind.
 *
 * The old implementation hit the disk for EVERYTHING: every keystroke in the
 * address bar (suggestions search) and every page navigation re-read, decrypted
 * and re-parsed the whole file, then re-encrypted and rewrote it. Now the list
 * loads once, all reads are memory-speed, and mutations schedule one coalesced
 * encrypted write 500 ms later (flushed synchronously on quit so nothing is
 * lost). Privacy-motivated deletions (remove / clear) flush immediately and
 * leave no backup copy behind.
 *
 * What you searched for is kept beside the pages (features/past-searches.js):
 * result pages are not history entries, but clearing and age limits cover both.
 */
// Retention. The old 1000-entry cap was days of browsing, not months: the page
// you half-remember from last week was routinely already gone. Most browsers keep 90
// days; match that, with a generous entry ceiling so the file can't grow without
// bound on a heavy day. Both are settings (see DEFAULTS in persistence.js) —
// this module reads them through setRetention(), because History is constructed
// before Persistence in some paths and must never depend on it.
const DEFAULT_MAX_ENTRIES = 50000;
const DEFAULT_MAX_DAYS = 90;
let MAX_ENTRIES = DEFAULT_MAX_ENTRIES;
let MAX_DAYS = DEFAULT_MAX_DAYS;
const WRITE_DELAY_MS = 500;
// Each write re-serialises and re-encrypts the whole store, so writes are
// spaced at least this far apart. A debounce alone never settles for a page
// whose title ticks (a timer, "(3) Inbox") — it rewrote the file every second.
const MIN_WRITE_GAP_MS = 5000;
// A visit learns its title while it is this young; after that a changing title
// is the page ticking, not the page arriving.
const TITLE_LEARN_MS = 60000;
// How long after the address bar sends you somewhere the visit counts as typed.
const TYPED_WINDOW_MS = 30000;
// The new-tab page's most-visited sites fade with the age of each visit, so a
// result kept for an unchanged history is still refreshed this often.
const TOP_SITES_TTL_MS = 60000;
/** An address's site: host without www., lower-cased; null when it has none. */
function siteOf(url) {
    try {
        const h = new URL(url).hostname.toLowerCase();
        return h ? h.replace(/^www\./, '') : null;
    }
    catch {
        return null;
    }
}
/** Apply the user's retention settings (0 days = keep until the cap). */
function setRetention({ maxEntries, maxDays } = {}) {
    if (Number.isFinite(maxEntries) && maxEntries > 0)
        MAX_ENTRIES = Math.min(500000, Math.floor(maxEntries));
    if (Number.isFinite(maxDays) && maxDays >= 0)
        MAX_DAYS = Math.floor(maxDays);
}
class History {
    file; // JSON store path (userData)
    initialized;
    /**
     * Bumped on every change to the entries (a visit, a title, a removal, an
     * import, a retention trim, a new list). Readers that derive something
     * from the whole list (the address bar's candidate index, the new-tab
     * page's tiles) keep it while the version is unchanged.
     */
    version = 0;
    _entries = null;
    // { entries, byKey }: each url+profile's newest entry, beside the list, so
    // a visit or a title finds its entry without a scan. Rebuilt whenever the
    // list itself is replaced (see _entriesByKey).
    _lookup = null;
    _writeTimer; // debounced flush
    _quitHooked;
    // fileSuffix scopes the store per profile ('' = profile 1's legacy file,
    // '-p2' etc. for other profiles — each profile has its OWN history).
    constructor(fileSuffix = '') {
        this.file = null;
        this.initialized = false;
        this._writeTimer = null;
        this._quitHooked = false;
        this._typedPending = null; // { host, at } from noteTyped()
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
            // File doesn't exist — write an empty encrypted history
            await fs.writeFile(this.file, encrypt('[]'), 'utf8');
        }
        this.initialized = true;
        return true;
    }
    /** The entries, newest first: the single source of truth once loaded. */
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
    // ── Load once; every later read is served from memory ────────────────────
    async load() {
        if (this.cache)
            return this.cache;
        await this.ensureFile();
        try {
            const raw = await fs.readFile(this.file, 'utf8');
            // Plaintext legacy file — migrated to encrypted on next write.
            // Decrypted on a worker thread when big (features/crypto-worker.js).
            const plaintext = isEncrypted(raw) ? await decryptAsync(raw) : raw;
            const data = JSON.parse(plaintext);
            // Entries written before the rename tag their container as `persona`.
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
    // ── Write-behind ──────────────────────────────────────────────────────────
    _scheduleWrite() {
        // One pending write carries every change made before it fires; never
        // push it back, or a steady trickle of changes postpones it forever.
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
    /** Write now, and keep no copy of what was just deleted. A write already
     *  under way finishes first: it could still leave a backup behind. */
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
        // Encrypted on a worker thread when big (features/crypto-worker.js):
        // the main process only pays for the JSON. A quit while this is in
        // flight writes synchronously (flushSync) and this older copy is
        // dropped — the generation tells which write is newest.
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
    // Quit path — a pending debounced write must not die with the process.
    flushSync() {
        if ((!this._writeTimer && !this._inFlight) || !this.cache)
            return;
        clearTimeout(this._writeTimer);
        this._writeTimer = null;
        this._writeGen = (this._writeGen || 0) + 1; // any async write in flight is now stale
        this._inFlight = false;
        try {
            atomicWriteFileSync(this.file, encrypt(JSON.stringify(this.cache)));
        }
        catch (e) { log.error('history', 'history could not be flushed on quit', e); }
    }
    /**
     * Trim in place to the retention window. Entries are newest-first, so the
     * age cut is a truncation once the first too-old entry is found — no scan of
     * the whole list on every visit.
     */
    _prune(history) {
        const keep = this._retainedLength(history);
        if (keep < history.length) {
            this._dropFromLookup(history.slice(keep));
            history.length = keep;
            this._bumpVersion();
        }
        return history;
    }
    /** How many of the newest entries the retention settings keep. */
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
    // ── Lookup by url + profile ──────────────────────────────────────────────
    /** url+profile → that address's newest entry, for the current list. */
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
    /** Entries about to leave the list (trimmed from its old end). */
    _dropFromLookup(removed) {
        if (this._lookup?.entries !== this._entries)
            return; // rebuilt on next use anyway
        const { byKey } = this._lookup;
        for (const e of removed) {
            if (!e)
                continue;
            const k = entryKey(e.url, e.profile);
            if (byKey.get(k) === e)
                byKey.delete(k);
        }
    }
    // ── Public API (signatures unchanged) ─────────────────────────────────────
    async loadHistory() {
        const h = await this.load();
        // An existing file may predate the retention window (or a tightened
        // setting) — bring it inside on first read rather than on next visit.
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
        // A visit is recorded the moment navigation commits, and at that point
        // webContents.getTitle() has not seen the document's <title> yet — it
        // returns Chromium's placeholder, which is the URL with the scheme
        // stripped. Storing that gave every history row a title like
        // "youtube.com/shorts/6wLZkAWtTvQ", so the address bar and the palette
        // showed the URL twice and never the page. Store nothing instead and
        // let updateTitle() fill it in when the real one arrives.
        const history = await this.load();
        // Dedup by URL *and profile* — the same page under two profiles (e.g. Gmail
        // as Work vs Personal) is treated as two distinct entries, not one.
        const byKey = this._entriesByKey();
        const key = entryKey(url, profileKey);
        const prev = byKey.get(key) || null;
        const at = prev ? history.indexOf(prev) : -1;
        if (at !== -1)
            history.splice(at, 1);
        const clean = isPlaceholderTitle(title, url) ? '' : String(title).trim();
        // Re-visiting must not lose the title already learned: the new visit
        // arrives with a placeholder while the old entry holds the real thing,
        // and the old entry is about to be spliced away.
        const kept = (!clean && prev && prev.title) ? prev.title : clean;
        // Visit and typed counts: what the address bar's ranking and inline
        // completion weigh (features/suggest.js). An entry from before counts
        // went in reads as one visit.
        const visits = (prev ? Math.max(1, Number(prev.visitCount) || 0) : 0) + 1;
        let typed = prev ? Math.max(0, Number(prev.typedCount) || 0) : 0;
        // The address bar sent you here: a typed visit (matched by site, so a
        // redirect from http to https or to www still counts).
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
    /**
     * Bulk-add history imported from another browser. Each entry is
     * { url, title, lastVisit (ms epoch) }. Deduped by url+profile against what is
     * already stored; original visit times are preserved. Returns the count added.
     */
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
        history.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1)); // newest first
        this._lookup = null; // reordered: rebuilt on next use
        this._bumpVersion();
        this._prune(history);
        this._scheduleWrite();
        return added;
    }
    /**
     * Fill in the title once the page actually has one.
     *
     * Called from the tab's page-title-updated handler. Only ever upgrades: a
     * placeholder never overwrites a real title, so a page that re-titles
     * itself to its own URL mid-session cannot undo what we already knew.
     */
    async updateTitle(url, title, profile = null) {
        if (!url || isPlaceholderTitle(title, url))
            return false;
        const profileKey = profile || null;
        await this.load();
        const entry = this._entriesByKey().get(entryKey(url, profileKey));
        if (!entry || entry.title === String(title).trim())
            return false;
        // Already titled and no longer a fresh visit: the page is re-titling
        // itself (a countdown, an unread count). Keep the title it arrived with.
        if (entry.title && Date.now() - Date.parse(entry.timestamp) > TITLE_LEARN_MS)
            return false;
        entry.title = String(title).trim();
        this._bumpVersion();
        this._scheduleWrite();
        return true;
    }
    /**
     * The new-tab page's most-visited tiles: util.mostVisited over the whole
     * history, answered here so the page receives n rows instead of a copy of
     * every entry. `exclude` is an array of urls (a Set does not cross IPC).
     * Kept while the history is unchanged, for at most TOP_SITES_TTL_MS.
     */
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
    /**
     * The address bar is sending a tab to `url` (typed, or a suggestion
     * picked): the visit that follows within TYPED_WINDOW_MS counts as typed.
     */
    noteTyped(url) {
        const host = siteOf(url);
        this._typedPending = host ? { host, at: Date.now() } : null;
    }
    async removeFromHistory(url, timestamp) {
        try {
            const history = await this.load();
            // With a timestamp, drop that one visit (the History page); without
            // one, forget every visit to the url (Shift+Delete on a suggestion).
            this.cache = history.filter(e => !(e.url === url && (timestamp == null || e.timestamp === timestamp)));
            await this._flushForgetting(); // deletion is a privacy action — persist now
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
    // Remove entries newer than `sinceMs` (keep older ones). sinceMs = 0 clears all.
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
    /** The Space is gone: so are its pages, its searches and their files. */
    async destroy() {
        await this.clearHistory();
        await fs.unlink(this.file);
        this.initialized = false;
    }
    // ── What you searched for ────────────────────────────────────────────────
    /** You searched for `text` (never called for a private tab). */
    noteSearch(text) {
        this._searches.note(text);
    }
    /** Your past searches that fit what is typed so far, best first. */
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
/** Spaces with history files in `dir` that are not in `known` (ids). */
async function leftoverSpaces(dir, known) {
    const ids = new Set();
    for (const n of await fs.readdir(dir)) {
        const m = /^(?:browsing-history|past-searches)-p(\d+)\.json/.exec(n);
        if (m && !known.includes(m[1]))
            ids.add(m[1]);
    }
    return [...ids];
}
// ── Helpers ──────────────────────────────────────────────────────────────────
/** One address under one container profile: how visits are deduplicated. */
const entryKey = (url, profile) => url + '\u0000' + (profile || '');

/**
 * Is `title` Chromium's stand-in rather than the page's own?
 *
 * Before a document's <title> is parsed, getTitle() returns the URL with the
 * scheme (and sometimes the www) removed. It looks like a title, it is not
 * one, and stored as one it is indistinguishable from a page that really is
 * called "example.com/path".
 */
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
    catch { /* unparseable url — the equality check above is all we have */ }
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