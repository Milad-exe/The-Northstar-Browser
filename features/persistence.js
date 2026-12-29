const log = require('./log');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { encrypt, decrypt, isEncrypted } = require('./encryption');
const { atomicWriteFileSync, atomicWriteFile, cleanStaleTemps } = require('./atomic-write');
const DEFAULTS = {
    // The `data-theme` id of the mode shown ('halo' | 'halo-light'): preloads
    // read it before first paint. Kept in step by features/theme-runtime.js;
    // before Halo it held the chosen theme, which migration reads once.
    theme: 'default',
    // The look (Halo): { mode: 'dark'|'light'|'system', accent: <accent id> |
    // '#rrggbb', glow: 'off'|'subtle'|'full', tint: 'neutral'|'warm'|'cool' }.
    // null until the first run with Halo migrates the old `theme` into it.
    appearance: null,
    // Pre-Halo user themes, read once by that migration and then emptied.
    customThemes: [],
    persistAllTabs: false,
    searchEngine: 'google', // 'google' | 'duckduckgo' | 'bing'
    // Send what's typed in the address bar to the search engine for live
    // suggestions, when it is one that offers them (ipc/omnibox.js); never from
    // private windows. Off = local results only.
    searchSuggestions: true,
    bookmarkBarVisible: false,
    blockShortform: false,
    adBlockEnabled: true,
    // Privacy / tracking protection (default to maximum protection)
    blockThirdPartyCookies: true,
    httpsUpgrade: true,
    stripTrackingParams: true,
    privacySignals: true,
    trimReferrer: true,
    // Performance: discard renderer processes of long-inactive background tabs
    tabSleepEnabled: true,
    // Spell check for every session (features/spellcheck.js). languages: []
    // means automatic — the OS locale plus English.
    spellcheck: { enabled: true, languages: [] },
    tabSleepMinutes: 30,
    // Auto-archive: close tabs unused for this many hours onto the shelf
    // (features/tabs/archive.js). 0 = off; 12, 24 or 168 otherwise.
    tabArchiveHours: 0,
    // "Always mute this site" (features/site-mute.js): hosts, without www.
    mutedSites: [],
    // Your own keys (Settings › Shortcuts; features/commands.js setOverrides):
    // { commandId: [accelerator, …] }, an empty list = no key.
    customShortcuts: {},
    // Sites installed as apps (features/site-apps.js): [{ id, url, name, profile, bounds }].
    siteApps: [],
    // "Use graphics acceleration when available". Applied at launch from a
    // plain mirror file (features/gpu-pref.js); changes need a relaunch.
    hardwareAcceleration: true,
    // Mini player overlay for media playing in a background tab
    miniPlayerEnabled: true,
    // An Essential stays on its site: a link leaving it opens as a glance over
    // it rather than navigating it away (a preview floats over the pin instead of navigating it).
    essentialsPeek: true,
    /* Notices the user has said no to, by id. A browser-level notice (be the
       default browser, sign in to this network) must never come back once it
       has been answered — that is the whole difference between a notice and a
       nag. */
    dismissedNotices: [],
    // The first-run card shows once, on a profile that has never had a tab.
    seenWelcome: false,
    // The "import from another browser" wizard is offered once, on first launch.
    importPrompted: false,
    settingsPage: 'general',
    windowBounds: null,
    windowState: null,
    pomWork: 25, // minutes
    pomShortBreak: 5,
    pomLongBreak: 15,
    pomSessions: 4,
    // Toolbar customization: which utility-bar buttons are visible (missing key = shown)
    utilityBar: {},
    // Extension pinning: extension id → false when unpinned from the toolbar
    extPinned: {},
    // One-time hint shown the first time a tab runs in an isolated session
    isolationHintSeen: false,
    // Tab strip placement: 'top' (default) or 'side' (left sidebar)
    tabBarSide: 'top',
    // Width of the left tab sidebar (px), drag-resizable.
    sidebarWidth: 256, // Tabs.SIDEBAR_W
    // History retention: age window in days (0 = only the entry cap applies)
    // and a hard ceiling on entries.
    historyDays: 90,
    historyMaxEntries: 50000,
    // Per-origin zoom levels ({ 'https://example.com': 0.5 }) — see features/zoom.js.
    siteZoom: {},
    // User-defined search engines: [{ id, name, keyword, url, suggest }] where
    // `url` contains %s. The built-ins (google/duckduckgo/bing) stay implicit.
    customEngines: [],
    // Session restore fidelity: per-tab back/forward entries + scroll position.
    restoreTabHistory: true,
    // Every window's tabs come back, not just the first window's.
    restoreAllWindows: true,
    // Interface language: 'system' follows the OS, otherwise a locale id from
    // locales/*.json. Web pages are unaffected (Accept-Language is not touched).
    language: 'system',
    // The new-tab page (renderer/NewTab): which sections show (both off = the
    // minimal, field-only page), the user's own shortcut tiles
    // [{ url, title }], and the urls of tiles they removed with ×.
    newTabPage: { shortcuts: true, tiles: [], hidden: [] },
    // Check for, download and install updates in the background (features/updates.js).
    autoUpdate: true,
    // One-shot: the relaunch into an update keeps every tab (set by
    // features/updates.js install(), cleared after the next launch restores).
    restoreAfterUpdate: false,
};
class Persistence {
    dir; // ~/<userData>/northstar
    settingsPath;
    statePath;
    settings;
    _pendingState; // tab state waiting for the debounced save
    _savingState;
    _quitHooked;
    _settingsWriteQueued; // a settings write is scheduled for the next turn
    constructor() {
        const userDir = app.getPath('userData');
        this.dir = path.join(userDir, 'northstar');
        this.statePath = path.join(this.dir, 'tabs-state.json');
        this.settingsPath = path.join(this.dir, 'settings.json');
        this.ensureDir();
        cleanStaleTemps(this.dir);
        cleanStaleTemps(userDir); // bookmarks and history live one level up
        this.settings = this.loadSettings();
        this._hookSettingsFlushOnQuit();
    }
    /* A settings write scheduled for the next turn must not die with the
       process. 'before-quit' covers the normal quit; 'will-quit' covers the
       windows that close (and save their bounds) after it. */
    _hookSettingsFlushOnQuit() {
        for (const event of ['before-quit', 'will-quit']) {
            try { app.on(event, () => this.flushSettingsSync()); }
            catch (e) { log.warn('persistence', `could not hook the settings flush on ${event}`, e); }
        }
    }
    ensureDir() {
        try {
            if (!fs.existsSync(this.dir))
                fs.mkdirSync(this.dir, { recursive: true });
        }
        catch (e) { log.error('persistence', 'profile directory could not be created', e); }
    }
    // ── Encrypted read / write helpers (sync, for startup path) ──────────────
    readEncrypted(filePath) {
        const raw = fs.readFileSync(filePath, 'utf-8');
        if (isEncrypted(raw))
            return decrypt(raw);
        // Legacy plaintext — return as-is; will be re-saved encrypted on next write
        return raw;
    }
    writeEncrypted(filePath, data) {
        atomicWriteFileSync(filePath, encrypt(JSON.stringify(data, null, 2)));
    }
    /**
     * Read and parse one state file. Returns `{ obj }` on success, `{ locked }`
     * when the content is encrypted but can't be decrypted yet (the OS secure
     * store isn't up: retry later, never overwrite), or `{ corrupt }` when the
     * file is empty or doesn't parse (a crash cut it short: nothing to protect,
     * so the backup or defaults take its place and saving resumes).
     */
    _readJson(filePath) {
        const raw = fs.readFileSync(filePath, 'utf-8');
        let plaintext = raw;
        if (isEncrypted(raw)) {
            try { plaintext = decrypt(raw); }
            catch (e) { return { locked: e }; }
        }
        try {
            const obj = JSON.parse(plaintext);
            if (obj && typeof obj === 'object')
                return { obj };
            return { corrupt: new Error('not a JSON object') };
        }
        catch (e) { return { corrupt: e }; }
    }
    /** A file that read as corrupt: its backup, if that one is whole. */
    _readBackup(filePath) {
        try {
            if (!fs.existsSync(filePath + '.bak'))
                return null;
            const r = this._readJson(filePath + '.bak');
            return r.obj || null;
        }
        catch (e) {
            log.debug('persistence', 'backup unreadable', e);
            return null;
        }
    }
    /** Keep a corrupt file beside the profile for inspection, out of the way. */
    _setAside(filePath) {
        try { fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`); }
        catch (e) { log.debug('persistence', 'could not set aside corrupt file', e); }
    }
    // ── Settings ──────────────────────────────────────────────────────────────
    /**
     * Load settings from disk. Distinguishes THREE cases:
     *  - no file (fresh profile): defaults, and it's safe to write them.
     *  - file present + decrypts: the real settings.
     *  - file present but UNREADABLE (the OS secure store is briefly unavailable
     *    at startup, so the key can't be unwrapped): defaults IN MEMORY, but
     *    `_loadFailed` is set so we never overwrite the good file with them. A
     *    later read/write retries the decrypt once the store is up (_reloadIfFailed).
     * The last case is why the window position (and other settings) used to reset:
     * defaults were written straight over the real file on the next save.
     */
    loadSettings() {
        this._loadFailed = false;
        try {
            if (fs.existsSync(this.settingsPath)) {
                const r = this._readJson(this.settingsPath);
                if (r.obj)
                    return { ...DEFAULTS, ...r.obj };
                if (r.corrupt) {
                    // Empty or cut short (a crash mid-write): there is nothing
                    // to protect, so DON'T latch into "never write" — that kept
                    // every later change from being saved. Take the backup if
                    // it is whole, else defaults, and go on saving.
                    const backup = this._readBackup(this.settingsPath);
                    log.warn('persistence', backup ? 'settings file was damaged — restored the backup copy' : 'settings file was damaged and had no backup — starting from defaults', r.corrupt);
                    this._setAside(this.settingsPath);
                    if (backup) {
                        this.settings = { ...DEFAULTS, ...backup };
                        this._settingsWriteQueued = true;
                        setImmediate(() => this.flushSettingsSync());
                    }
                    return { ...DEFAULTS, ...(backup || {}) };
                }
                throw r.locked;
            }
        }
        catch (e) {
            // The file exists but could not be read/decrypted — do NOT let defaults
            // be persisted over it.
            this._loadFailed = true;
            // Before app 'ready' the OS secure store isn't up yet, so a failure
            // here is EXPECTED and self-heals on the first post-ready access
            // (_reloadIfFailed) — settings load a moment later and are never
            // clobbered. Only make noise if it is STILL failing after ready, which
            // would be a real "secure store unavailable" situation.
            let ready = false;
            try { ready = app.isReady(); } catch (e2) { /* app not ready */ }
            if (ready)
                log.warn('persistence', 'settings unreadable (secure store unavailable) — keeping the file, retrying later', e);
            else
                log.debug('persistence', 'settings not yet readable (secure store not up pre-launch); will retry after ready', e);
        }
        return { ...DEFAULTS };
    }
    /** Retry a failed decrypt (the secure store may be available now). Returns
     *  true once the real settings are in hand. */
    _reloadIfFailed() {
        if (!this._loadFailed)
            return true;
        try {
            if (fs.existsSync(this.settingsPath)) {
                const r = this._readJson(this.settingsPath);
                if (r.locked)
                    throw r.locked;
                // Damaged rather than locked: keep what is in memory and
                // let the next save replace it.
                if (r.obj)
                    this.settings = { ...DEFAULTS, ...r.obj };
                else
                    this._setAside(this.settingsPath);
                this._loadFailed = false;
                return true;
            }
            // File vanished — treat as fresh.
            this._loadFailed = false;
            return true;
        }
        catch (e) {
            log.debug('persistence', '_reloadIfFailed still failing', e);
            return false;
        }
    }
    /**
     * Schedule one settings write for the next turn of the event loop. Every
     * set() made before it fires rides along, so a burst (window bounds + window
     * state, several zoom steps in one handler) costs one encrypted write, not
     * one per key. flushSettingsSync() writes it now (quit, session flush).
     */
    save() {
        if (this._settingsWriteQueued)
            return;
        this._settingsWriteQueued = true;
        setImmediate(() => this.flushSettingsSync());
    }
    /** Write pending settings synchronously (so the file is never half-written). */
    flushSettingsSync() {
        if (!this._settingsWriteQueued)
            return;
        this._settingsWriteQueued = false;
        // Never overwrite a settings file we could not read: that is exactly how a
        // transient decrypt failure at startup turned into permanent data loss
        // (defaults written over the real settings). Skip until the reload works.
        if (this._loadFailed && !this._reloadIfFailed())
            return;
        try {
            this.writeEncrypted(this.settingsPath, this.settings);
        }
        catch (e) { log.error('persistence', 'settings could not be written — changes will be lost on restart', e); }
    }
    getAll() { this._reloadIfFailed(); return { ...this.settings }; }
    get(key) { this._reloadIfFailed(); return this.settings[key] ?? DEFAULTS[key]; }
    set(key, value) {
        if (!(key in DEFAULTS))
            return;
        // Adopt the real settings first (if a startup decrypt failed) so this write
        // lands on top of them rather than on defaults.
        this._reloadIfFailed();
        this.settings[key] = value;
        this.save();
    }
    // Legacy API
    getPersistMode() { this._reloadIfFailed(); return !!this.settings.persistAllTabs || !!this.settings.restoreAfterUpdate; }
    setPersistMode(enabled) { this._reloadIfFailed(); this.settings.persistAllTabs = !!enabled; this.save(); }
    // ── Tab State ─────────────────────────────────────────────────────────────
    hasState() {
        try {
            return fs.existsSync(this.statePath);
        }
        catch {
            return false;
        }
    }
    /**
     * Session state. v2 holds one entry PER WINDOW (`{ v: 2, windows: [...] }`);
     * v1 was a single window's worth at the top level and every window
     * overwrote it, so closing the browser with three windows open brought one
     * back. v1 files still load — they read as a one-window session.
     */
    loadState() {
        try {
            if (!fs.existsSync(this.statePath))
                return null;
            const obj = this._readStateObj();
            if (obj && Array.isArray(obj.windows) && obj.windows.length)
                return obj.windows[0];
            if (!obj || !Array.isArray(obj.tabs))
                return null;
            return obj;
        }
        catch (e) {
            log.warn('persistence', 'session could not be read', e);
            return null;
        }
    }
    /** The session file, or its backup when it was cut short. */
    _readStateObj() {
        const r = this._readJson(this.statePath);
        if (r.obj)
            return r.obj;
        if (r.locked)
            throw r.locked;
        const backup = this._readBackup(this.statePath);
        log.warn('persistence', backup ? 'session file was damaged — restored the backup copy' : 'session file was damaged and had no backup', r.corrupt);
        return backup;
    }
    /** Every saved window, newest layout first. Empty array when there is none. */
    loadAllWindowStates() {
        try {
            if (!fs.existsSync(this.statePath))
                return [];
            const obj = this._readStateObj();
            if (obj && Array.isArray(obj.windows))
                return obj.windows.filter(w => w && Array.isArray(w.tabs) && w.tabs.length);
            if (obj && Array.isArray(obj.tabs) && obj.tabs.length)
                return [obj];
            return [];
        }
        catch (e) {
            log.warn('persistence', 'session could not be read', e);
            return [];
        }
    }
    /**
     * Stop accepting session updates. Shutdown tears every window down tab by
     * tab, and each removal used to write a smaller state than the last — so the
     * snapshot taken at quit was immediately overwritten by an emptier one and
     * the session came back with a single tab. The quit snapshot is final.
     */
    freeze() {
        this._frozen = true;
        require('./session-recovery').freeze();
    }
    /**
     * Record one window's state and persist the whole set. Keyed by the live
     * window id so a window that closes drops out of the file, and the order
     * follows the order windows were opened.
     */
    saveWindowState(windowId, state) {
        if (this._frozen)
            return;
        if (!this._windowStates)
            this._windowStates = new Map();
        if (state)
            this._windowStates.set(windowId, state);
        else
            this._windowStates.delete(windowId);
        this.saveState(this._composeState());
    }
    forgetWindowState(windowId, { flush = false } = {}) {
        if (this._frozen)
            return;
        if (!this._windowStates?.has(windowId))
            return;
        this._windowStates.delete(windowId);
        const composed = this._composeState();
        if (flush)
            this.saveStateSync(composed);
        else
            this.saveState(composed);
    }
    _composeState() {
        const windows = [...(this._windowStates?.values() || [])];
        // Keep the first window's fields at the top level as well: older builds
        // (and anything reading the file directly) still find what they expect.
        return { v: 2, windows, ...(windows[0] || { tabs: [], activeIndex: 0 }) };
    }
    // Called (debounced) on every tab event during browsing — the encrypted
    // write happens asynchronously so it never blocks the main event loop.
    // Concurrent calls coalesce: while a write is in flight the newest state
    // waits its turn, and a quit hook flushes anything still pending.
    saveState(state) {
        if (this._frozen)
            return;
        this._pendingState = state;
        if (!this._quitHooked) {
            this._quitHooked = true;
            try {
                app.on('before-quit', () => this.flushStateSync());
            }
            catch (e) { log.debug('persistence', 'saveState', e); }
        }
        if (this._savingState)
            return;
        this._savingState = true;
        (async () => {
            while (this._pendingState) {
                const s = this._pendingState;
                this._pendingState = null;
                try {
                    const gen = this._stateGen = (this._stateGen || 0) + 1;
                    await atomicWriteFile(this.statePath, encrypt(JSON.stringify(s)), { stillWanted: () => gen === this._stateGen });
                }
                catch (e) { log.error('persistence', 'session state could not be written', e); }
            }
            this._savingState = false;
        })();
    }
    flushStateSync() {
        // The quit and last-window paths call this; pending settings (the
        // window bounds saved on close) must land with the session.
        this.flushSettingsSync();
        if (!this._pendingState)
            return;
        const s = this._pendingState;
        this._pendingState = null;
        this._stateGen = (this._stateGen || 0) + 1; // an async write in flight is now stale
        try {
            atomicWriteFileSync(this.statePath, encrypt(JSON.stringify(s)));
        }
        catch (e) { log.error('persistence', 'session state could not be flushed on quit', e); }
    }
    // Durable save for the last-window-close / quit paths: writes synchronously so
    // the file is complete before the process exits. (The async saveState() can be
    // interrupted mid-write by quit, leaving a truncated, unparseable file — which
    // silently drops the whole restore-on-launch state.)
    saveStateSync(state) {
        this._pendingState = state;
        this.flushStateSync();
    }
}

module.exports = Persistence;