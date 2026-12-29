const log = require('./log');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { encrypt, decrypt, isEncrypted } = require('./encryption');
const { atomicWriteFileSync, atomicWriteFile, cleanStaleTemps } = require('./atomic-write');
const DEFAULTS = {
    // 'halo' or 'halo-light', preloads need it before the first paint
    // older versions stored the chosen theme here
    theme: 'default',
    // { mode: dark|light|system, accent: id or #rrggbb,
    // glow: off|subtle|full, tint: neutral|warm|cool }
    // null until the old `theme` has been migrated
    appearance: null,
    // from older versions, emptied after the migration
    customThemes: [],
    persistAllTabs: false,
    searchEngine: 'google', // or 'duckduckgo', 'bing'
    // only for engines that publish a suggestion address, never from private windows
    searchSuggestions: true,
    bookmarkBarVisible: false,
    blockShortform: false,
    adBlockEnabled: true,
    blockThirdPartyCookies: true,
    httpsUpgrade: true,
    stripTrackingParams: true,
    privacySignals: true,
    trimReferrer: true,
    // unloads background tabs you haven't used for a while
    tabSleepEnabled: true,
    // [] = OS language + English
    spellcheck: { enabled: true, languages: [] },
    tabSleepMinutes: 30,
    // hours, 0 = off
    tabArchiveHours: 0,
    // hosts w/o www
    mutedSites: [],
    // { commandId: [accelerator] }, [] = no key
    customShortcuts: {},
    // [{ id, url, name, profile, bounds }]
    siteApps: [],
    // needs a restart, see gpu-pref.js
    hardwareAcceleration: true,
    miniPlayerEnabled: true,
    // links to other sites open over an Essential instead of navigating it away
    essentialsPeek: true,
    // ids of notices you've closed, so they don't come back
    dismissedNotices: [],
    seenWelcome: false,
    // only asked once
    importPrompted: false,
    settingsPage: 'general',
    windowBounds: null,
    windowState: null,
    pomWork: 25, // minutes
    pomShortBreak: 5,
    pomLongBreak: 15,
    pomSessions: 4,
    // button -> visible, missing = shown
    utilityBar: {},
    // extension id -> false if unpinned
    extPinned: {},
    isolationHintSeen: false,
    // or 'side'
    tabBarSide: 'top',
    // px
    sidebarWidth: 256, // same as Tabs.SIDEBAR_W
    // 0 = no age limit, only the entry cap
    historyDays: 90,
    historyMaxEntries: 50000,
    // origin -> zoom, e.g. { 'https://example.com': 0.5 }
    siteZoom: {},
    // [{ id, name, keyword, url, suggest }], %s in `url` is the search. built-ins aren't listed
    customEngines: [],
    // back/forward entries and scroll position
    restoreTabHistory: true,
    // false = only the first window
    restoreAllWindows: true,
    // 'system' or a file name from locales/. doesn't change what websites see
    language: 'system',
    // `tiles` are the user's own [{ url, title }], `hidden` are urls they removed
    newTabPage: { shortcuts: true, tiles: [], hidden: [] },
    autoUpdate: true,
    // set right before restarting into an update, cleared once the tabs are back
    restoreAfterUpdate: false,
};
class Persistence {
    dir; // userData/northstar
    settingsPath;
    statePath;
    settings;
    _pendingState; // waiting for the delayed save
    _savingState;
    _quitHooked;
    _settingsWriteQueued;
    constructor() {
        const userDir = app.getPath('userData');
        this.dir = path.join(userDir, 'northstar');
        this.statePath = path.join(this.dir, 'tabs-state.json');
        this.settingsPath = path.join(this.dir, 'settings.json');
        this.ensureDir();
        cleanStaleTemps(this.dir);
        cleanStaleTemps(userDir); // bookmarks and history are one level up
        this.settings = this.loadSettings();
        this._hookSettingsFlushOnQuit();
    }
    // before-quit for a normal quit, will-quit for windows that save their bounds after that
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
    readEncrypted(filePath) {
        const raw = fs.readFileSync(filePath, 'utf-8');
        if (isEncrypted(raw))
            return decrypt(raw);
        // old plain text file, gets encrypted on the next save
        return raw;
    }
    writeEncrypted(filePath, data) {
        atomicWriteFileSync(filePath, encrypt(JSON.stringify(data, null, 2)));
    }
    // { obj } = fine
    // { locked } = can't be decrypted yet, retry later and never overwrite it
    // { corrupt } = empty or broken, use the backup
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
    // keep it so it can be looked at
    _setAside(filePath) {
        try { fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`); }
        catch (e) { log.debug('persistence', 'could not set aside corrupt file', e); }
    }
    // the keychain may not be ready at startup, so the file can be fine but unreadable
    // use the defaults in memory then, and don't save them over the real file (_loadFailed)
    loadSettings() {
        this._loadFailed = false;
        try {
            if (fs.existsSync(this.settingsPath)) {
                const r = this._readJson(this.settingsPath);
                if (r.obj)
                    return { ...DEFAULTS, ...r.obj };
                if (r.corrupt) {
                    // cut short by a crash, so nothing to protect. use the backup or defaults and
                    // keep saving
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
            // don't write defaults over it
            this._loadFailed = true;
            // expected before app ready, _reloadIfFailed fixes it later. only log if it still fails
            // after
            let ready = false;
            try { ready = app.isReady(); } catch (e2) { /* app not ready */ }
            if (ready)
                log.warn('persistence', 'settings unreadable (secure store unavailable) — keeping the file, retrying later', e);
            else
                log.debug('persistence', 'settings not yet readable (secure store not up pre-launch); will retry after ready', e);
        }
        return { ...DEFAULTS };
    }
    // true once we have the real settings
    _reloadIfFailed() {
        if (!this._loadFailed)
            return true;
        try {
            if (fs.existsSync(this.settingsPath)) {
                const r = this._readJson(this.settingsPath);
                if (r.locked)
                    throw r.locked;
                // it's broken and not locked, so the next save can replace it
                if (r.obj)
                    this.settings = { ...DEFAULTS, ...r.obj };
                else
                    this._setAside(this.settingsPath);
                this._loadFailed = false;
                return true;
            }
            // the file is gone, so start fresh
            this._loadFailed = false;
            return true;
        }
        catch (e) {
            log.debug('persistence', '_reloadIfFailed still failing', e);
            return false;
        }
    }
    // one write on the next tick, however many set() calls came before
    save() {
        if (this._settingsWriteQueued)
            return;
        this._settingsWriteQueued = true;
        setImmediate(() => this.flushSettingsSync());
    }
    flushSettingsSync() {
        if (!this._settingsWriteQueued)
            return;
        this._settingsWriteQueued = false;
        // would replace the real settings with defaults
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
        // get the real settings first, so this change isn't put on top of the defaults
        this._reloadIfFailed();
        this.settings[key] = value;
        this.save();
    }
    // still used by older callers
    getPersistMode() { this._reloadIfFailed(); return !!this.settings.persistAllTabs || !!this.settings.restoreAfterUpdate; }
    setPersistMode(enabled) { this._reloadIfFailed(); this.settings.persistAllTabs = !!enabled; this.save(); }
    hasState() {
        try {
            return fs.existsSync(this.statePath);
        }
        catch {
            return false;
        }
    }
    // v2 = { v: 2, windows: [...] }, v1 = a single window at the top level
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
    // or its backup if it got cut short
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
    // newest first, [] if there are none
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
    // windows close tab by tab on quit, each one saving less than before
    // the state saved at quit is the last one
    freeze() {
        this._frozen = true;
        require('./session-recovery').freeze();
    }
    // by window id, so a closed window drops out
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
        // older versions read the first window from the top level
        return { v: 2, windows, ...(windows[0] || { tabs: [], activeIndex: 0 }) };
    }
    // called on every tab event. async, and only the newest state gets written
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
        // window bounds are saved on close, so write the settings too
        this.flushSettingsSync();
        if (!this._pendingState)
            return;
        const s = this._pendingState;
        this._pendingState = null;
        this._stateGen = (this._stateGen || 0) + 1; // makes any async write in flight stale
        try {
            atomicWriteFileSync(this.statePath, encrypt(JSON.stringify(s)));
        }
        catch (e) { log.error('persistence', 'session state could not be flushed on quit', e); }
    }
    // sync, because quitting can cut an async write in half and lose the session
    saveStateSync(state) {
        this._pendingState = state;
        this.flushStateSync();
    }
}

module.exports = Persistence;