/**
 * Chrome extension support, backed by:
 *   - electron-chrome-web-store  (MIT) — install from the Chrome Web Store,
 *     persistence, startup loading, auto-update.
 *   - electron-chrome-extensions (GPL-3.0) — implements the chrome.* APIs
 *     (tabs, windows, action/popups, contextMenus, storage, messaging) so
 *     extensions actually function.  We ship under the library's GPL-3.0
 *     license (declared in the constructor); distributing this build therefore
 *     makes the browser GPL-3.0 unless a separate patron license is obtained.
 *
 * Every session a normal tab can have (the default one, and each profile's own)
 * holds the same extensions, each with its own storage.
 * Private tabs get none.
 *
 * The library that implements chrome.* is reached through ext-library.js.
 */
'use strict';
const log = require('./log');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');
const extLibrary = require('./ext-library');

// A .crx is a ZIP archive behind a signing header. crx-verify checks that
// signature and says where the ZIP starts; slicing in pure JS (vs. shelling out
// to `unzip`) keeps .crx install working on Windows, which has no `unzip`.
const { verifyCrx, reconcileManifestKey } = require('./crx-verify');
// Extensions never get file:// access. Chrome keeps it off until the user
// turns it on per extension; here the app's own UI (the chrome, Settings,
// every internal page) is file://, so an extension with file access could
// inject script into the browser itself.
const LOAD_OPTIONS = Object.freeze({ allowFileAccess: false });
/**
 * What an install prompt tells the user the extension can do, worst first.
 * Pure (manifest in, sentences out) so the unit tests can pin it.
 */
const PERMISSION_WARNINGS = [
    ['debugger', 'Read and change everything on every site, including your passwords'],
    ['proxy', 'Route all of your traffic through a server it chooses'],
    ['history', 'Read and change your browsing history'],
    ['tabs', 'Read the address and title of every tab'],
    ['bookmarks', 'Read and change your bookmarks'],
    ['tabCapture', 'Capture the contents of a tab you invoke it on'],
    ['desktopCapture', 'Capture your screen'],
    ['cookies', 'Read and change cookies for the sites it can access'],
    ['downloads', 'Manage your downloads'],
    ['management', 'Manage your other extensions'],
    ['identity', 'Sign you in to services through a web page'],
    ['nativeMessaging', 'Talk to programs installed on your computer'],
    ['clipboardRead', 'Read what you copy'],
    ['geolocation', 'Know your location'],
    ['notifications', 'Show notifications'],
    ['declarativeNetRequest', 'Block or change network requests'],
    ['declarativeNetRequestWithHostAccess', 'Block or change network requests'],
];
function describePermissions(manifest) {
    const perms = new Set(Array.isArray(manifest?.permissions) ? manifest.permissions : []);
    const hosts = [...(Array.isArray(manifest?.host_permissions) ? manifest.host_permissions : []),
        ...[...perms].filter(p => typeof p === 'string' && (p === '<all_urls>' || p.includes('://')))];
    for (const cs of Array.isArray(manifest?.content_scripts) ? manifest.content_scripts : [])
        for (const m of Array.isArray(cs?.matches) ? cs.matches : [])
            hosts.push(m);
    const out = [];
    const everywhere = hosts.some(h => h === '<all_urls>' || /^(\*|https?):\/\/\*\//.test(h));
    if (everywhere)
        out.push('Read and change your data on every website');
    else if (hosts.length) {
        const names = [...new Set(hosts.map(h => String(h).replace(/^[^:]+:\/\//, '').replace(/\/.*$/, '')))];
        out.push('Read and change your data on ' + (names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more sites` : names.join(', ')));
    }
    const seen = new Set();
    for (const [perm, text] of PERMISSION_WARNINGS)
        if (perms.has(perm) && !seen.has(text)) {
            seen.add(text);
            out.push(text);
        }
    return out;
}
// Loaded lazily in setup(): these two libraries are the heaviest requires in
// the main process, and setup() only runs AFTER the first window exists — as
// top-level imports they would sit on the startup critical path for nothing.
let ElectronChromeExtensions;
let webStore; // { installChromeWebStore, installExtension, uninstallExtension }
function loadLibs() {
    if (!ElectronChromeExtensions) {
        ({ ElectronChromeExtensions } = require('electron-chrome-extensions'));
        webStore = require('electron-chrome-web-store');
    }
}
// Session's extension API surface moved to session.extensions in newer Electron.
const extApi = (session) => session.extensions || session;
const loadedIn = (session) => extApi(session).getAllExtensions?.() || [];
class Extensions {
    session; // Electron session extensions are loaded into
    windowManager; // WindowManager — to resolve windows for popups
    popups; // live browser-action PopupViews (closed on tab switch/clicks)
    listeners; // subscribers to extension-list changes
    disabled;
    disabledFile;
    unpackedFile;
    constructor() {
        this.session = null;
        this.windowManager = null;
        // One library per SESSION: every space and profile needs its own or its
        // tabs are invisible to chrome.* there.
        this.hosts = new Map(); // Electron session → its library (ext-library.js)
        this.ready = new Set(); // sessions whose installed extensions are all in
        this.loads = new Map(); // session → paths being loaded into it
        this.settled = new Promise(r => { this._settle = r; }); // setup() is done
        this.unpackedFile = null;
        this.disabledFile = null;
        this.disabled = {}; // id → { path, name, version, description, optionsUrl } for disabled extensions
        this.listeners = new Set();
        this.popups = new Set();
        this.popupListeners = new Set(); // ipc/popup-dismiss arms on a new popup
    }
    /** Called with each new action popup (ipc/popup-dismiss.js arms on it). */
    onPopupCreated(fn) { this.popupListeners.add(fn); }
    _trackPopup(popup) {
        this.popups.add(popup);
        const win = popup.browserWindow;
        try { win?.once('closed', () => this.popups.delete(popup)); }
        catch (e) { log.debug('extensions', 'popup closed hook', e); }
        // The library closes a popup that loses focus only while focus stays
        // inside the app; switching to another app left it floating over
        // whatever you switched to. Chrome closes it either way.
        try {
            win?.on('blur', () => setTimeout(() => {
                try {
                    if (popup.isDestroyed?.() || !win || win.isDestroyed() || win.isFocused())
                        return;
                    if (win.webContents.isDevToolsOpened())
                        return; // inspecting the popup, as the library allows
                    popup.destroy();
                }
                catch (e) { log.debug('extensions', 'popup blur close', e); }
            }, 60));
        }
        catch (e) { log.debug('extensions', 'popup blur hook', e); }
        for (const fn of this.popupListeners) {
            try { fn(popup); }
            catch (e) { log.debug('extensions', 'popup listener', e); }
        }
    }
    /** The popups open over `window`. */
    popupsOf(window) {
        return [...this.popups].filter(p => {
            try { return !p.isDestroyed?.() && p.parent === window; }
            catch { return false; }
        });
    }
    /** Build a chrome.* host bound to one session. */
    _makeHost(session) {
        const host = extLibrary.attach(session, {
            openTab: (details, from) => this._createTab(details, from),
            selectTab: (wc) => this._selectTab(wc),
            closeTab: (wc) => this._removeTab(wc),
            openWindow: ({ urls, private: isPrivate }) => this.windowManager.createWindow(1000, 700, {
                urls, private: isPrivate, space: this._spaceOf(session),
            }).window,
            closeWindow: (win) => { try { win.close(); }
                catch (e) { log.debug('extensions', '_makeHost', e); } },
            popupOpened: (popup) => this._trackPopup(popup),
            // A press on the toolbar button, not the extension's own
            // chrome.action.openPopup(): the grant chrome.tabCapture needs.
            clicked: (id, page) => require('./ext-permissions').grantActionClick(id, page),
            target: (chromePage) => this._buttonTarget(chromePage),
        }, (options) => new ElectronChromeExtensions(options));
        // No quit in the middle of a load (features/ext-worker-guard.js).
        try { require('./ext-worker-guard').guardLoads(session); }
        catch (e) { log.warn('extensions', 'worker guard', e); }
        // The toolbar's icons (crx://extension-icon/…).
        try { extLibrary.serveIcons(session); }
        catch (e) { log.error('extensions', 'serveIcons', e); }
        this._registerPolyfill(session);
        this._wireDnr(session);
        // An extension that is disabled, removed or reloaded stops steering
        // this session's traffic; the user's own proxy comes back.
        extApi(session).on?.('extension-unloaded', (_e, ext) => {
            if (!ext?.id)
                return;
            require('./ext-proxy').clear(ext.id, session)
                .catch((e) => log.debug('extensions', 'proxy cleanup', e));
        });
        // Installed or updated here: every other session gets the same copy.
        extApi(session).on?.('extension-loaded', (_e, ext) => {
            if (!this.ready.has(session))
                return;
            for (const other of this.ready) {
                if (other !== session)
                    this._loadInto(other, ext);
            }
        });
        return host;
    }
    /**
     * Ask before a Web Store install, naming what the extension will be able
     * to do — the library installs on the page's say-so otherwise.
     */
    async _confirmInstall({ localizedName, manifest, browserWindow } = {}) {
        const lines = describePermissions(manifest);
        const name = localizedName || manifest?.name || 'this extension';
        try {
            const { dialog } = require('electron');
            const opts = {
                type: 'question',
                buttons: ['Add extension', 'Cancel'],
                defaultId: 1,
                cancelId: 1,
                noLink: true,
                message: `Add “${name}”?`,
                detail: lines.length
                    ? 'It will be able to:\n' + lines.map(l => '•  ' + l).join('\n')
                    : 'It asks for no special permissions.',
            };
            const { response } = browserWindow && !browserWindow.isDestroyed()
                ? await dialog.showMessageBox(browserWindow, opts)
                : await dialog.showMessageBox(opts);
            return { action: response === 0 ? 'allow' : 'deny' };
        }
        catch (e) {
            log.warn('extensions', 'install prompt failed; not installing', e);
            return { action: 'deny' };
        }
    }

    /** What a press on a toolbar button in this window is about: the page shown
     *  there and the library it belongs to. No page over Settings or a private
     *  tab; nothing at all in a private window. */
    _buttonTarget(chromePage) {
        const windowRecord = this.windowManager.getAllWindows().find(w => w.window.webContents === chromePage);
        if (!windowRecord?.tabs || windowRecord.tabs.isPrivateWindow)
            return null;
        const page = this._pageForExtensions(windowRecord.tabs.tab(windowRecord.tabs.activeTabIndex));
        return { window: windowRecord.window, page, library: (page && this.hosts.get(page.session)) || this.hosts.get(this.session) };
    }
    /** The page of a tab extensions may know about, else null: never a private
     *  tab, never one of the browser's own pages (Settings, History). */
    _pageForExtensions(tab) {
        return tab?.view && !tab.private && !tab.view.pageType ? tab.view.webContents : null;
    }
    /**
     * Feed extension rulesets to the declarativeNetRequest engine. Rules are
     * keyed by extension id and shared across sessions, so registering the same
     * extension from several sessions is idempotent — but only the default
     * session may UNregister, or unloading a space would strip rules the other
     * spaces are still using.
     */
    _wireDnr(session) {
        const dnr = require('./dnr');
        const api = extApi(session);
        try {
            for (const ext of api.getAllExtensions?.() || [])
                dnr.registerExtension(ext);
        }
        catch (e) { log.debug('extensions', '_wireDnr', e); }
        api.on?.('extension-loaded', (_e, ext) => {
            try { dnr.registerExtension(ext); }
            catch (e) { log.debug('extensions', '_wireDnr', e); }
        });
        api.on?.('extension-unloaded', (_e, ext) => {
            if (session === this.session && ext?.id)
                dnr.unregisterExtension(ext.id);
        });
    }
    /**
     * Fill the chrome.* gaps in extension service workers. Registered per
     * session, since each space hosts its own extension processes.
     */
    _registerPolyfill(session) {
        try {
            session.registerPreloadScript({
                type: 'service-worker',
                id: 'northstar-ext-polyfill',
                filePath: path.join(__dirname, '../preload/ext-polyfill.js'),
            });
            // Extension PAGES need the same APIs — a content blocker's popup
            // toggles per-site rules through declarativeNetRequest. The script
            // bails on any non-chrome-extension:// origin.
            session.registerPreloadScript({
                type: 'frame',
                id: 'northstar-ext-polyfill-frame',
                filePath: path.join(__dirname, '../preload/ext-polyfill.js'),
            });
            // A service worker's IPC does NOT go through the global ipcMain — each
            // worker has its own router — so the gap layer's handlers have to be
            // attached to every worker as it starts.
            session.serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
                if (runningStatus !== 'running')
                    return;
                let sw = null;
                try { sw = session.serviceWorkers.getWorkerFromVersionID(versionId); }
                catch (e) { log.debug('extensions', '_registerPolyfill', e); }
                if (!sw || sw._inkGapWired)
                    return;
                sw._inkGapWired = true;
                /* The gap layer lives in ipc/, which is a LAYER ABOVE this one.
                   Fetching it from here inverted that — features reaching up
                   into ipc — and was the single edge every circular dependency
                   in this tree routed through. ipc/extensions hands it down at
                   register() time instead. */
                try { this._gapHandlers && this._gapHandlers(sw, this.windowManager); }
                catch (e) { log.error('extensions', 'extension gap handlers', e); }
            });
        }
        catch (e) {
            console.error('extension polyfill registration:', e.message);
        }
    }
    /**
     * Who wires the chrome.* gap layer onto a new service worker. Injected by
     * ipc/extensions at registration rather than required from here, so this
     * module never depends on the layer above it.
     */
    setGapHandlers(fn) {
        this._gapHandlers = typeof fn === 'function' ? fn : null;
    }
    /**
     * The host for a session, created on first use. Spaces and containers get
     * their own sessions, so each loads the same installed extensions with its
     * own storage — the way Chrome spaces work.
     */
    ensureForSession(session) {
        if (!session || !this.hosts.has(this.session))
            return null; // setup() has not run yet; nothing to attach to
        const existing = this.hosts.get(session);
        if (existing)
            return existing;
        let host = null;
        try {
            loadLibs();
            host = this._makeHost(session);
            this.hosts.set(session, host);
            // The store's page works here too; what is installed comes from the
            // default session, unpacked ones and all.
            webStore.installChromeWebStore({
                session,
                loadExtensions: false,
                autoUpdate: false, // the default session's host owns updating
                beforeInstall: (d) => this._confirmInstall(d),
            }).catch((e) => log.error('extensions', 'web store for session', e));
            this.settled.then(async () => {
                await Promise.all(loadedIn(this.session).map(ext => this._loadInto(session, ext)));
                this.ready.add(session);
                // Installed while those were loading.
                for (const ext of loadedIn(this.session))
                    this._loadInto(session, ext);
            }).catch((e) => log.error('extensions', 'extensions for session', e));
        }
        catch (e) {
            console.error('ensureForSession:', e.message);
        }
        return host;
    }
    /** The copy of an installed extension in `session`, replacing another
     *  version of it. Not one that is turned off or on its way out. */
    async _loadInto(session, ext) {
        if (this.disabled[ext.id] || this._readPendingRemoval().includes(ext.id))
            return;
        if (!this.loads.has(session))
            this.loads.set(session, new Set());
        const loads = this.loads.get(session);
        const have = loadedIn(session).find(e => e.id === ext.id);
        if (have?.path === ext.path || loads.has(ext.path))
            return;
        loads.add(ext.path);
        try {
            if (have)
                extApi(session).removeExtension(ext.id);
            await extApi(session).loadExtension(ext.path, LOAD_OPTIONS);
        }
        catch (e) { log.warn('extensions', `could not load ${ext.id} into a session`, e); }
        finally { loads.delete(ext.path); }
    }
    /** Every session extensions are loaded into: the default one and each
     *  space/container session that has a host. */
    _sessions() {
        const all = new Set(this.hosts.keys());
        if (this.session)
            all.add(this.session);
        return [...all];
    }
    /** Unload `id` from every session (a space keeps its own copy loaded). */
    _unloadEverywhere(id) {
        for (const s of this._sessions()) {
            try {
                if (loadedIn(s).some(e => e.id === id))
                    extApi(s).removeExtension(id);
            }
            catch (e) { log.warn('extensions', `could not unload ${id} from a session`, e); }
        }
    }
    /** The host that owns a webContents, by its session. */
    _hostFor(webContents) {
        try { return this.hosts.get(webContents.session) || this.ensureForSession(webContents.session); }
        catch { return null; }
    }
    onChanged(fn) { this.listeners.add(fn); }
    _emit() { for (const fn of this.listeners) {
        try {
            fn();
        }
        catch (e) { log.debug('extensions', '_emit', e); }
    } }
    /** Call once in app.whenReady, after the session is configured. */
    async setup(session, windowManager) {
        loadLibs();
        this.session = session;
        this.windowManager = windowManager;
        this.unpackedFile = path.join(app.getPath('userData'), 'extensions-unpacked.json');
        this.disabledFile = path.join(app.getPath('userData'), 'extensions-disabled.json');
        try {
            this.disabled = JSON.parse(fs.readFileSync(this.disabledFile, 'utf-8')) || {};
        }
        catch {
            this.disabled = {};
        }
        // MUST come BEFORE installChromeWebStore loads persisted extensions:
        // the library only gives a toolbar button to an extension it saw load.
        this.hosts.set(session, this._makeHost(session));
        // A removal whose files were locked last time finishes now, before
        // the store loader would load the extension again.
        this._finishPendingRemovals();
        // Enable Web Store install + load store-installed extensions on startup.
        await webStore.installChromeWebStore({
            session,
            loadExtensions: true,
            allowUnpackedExtensions: true,
            autoUpdate: true,
            beforeInstall: (d) => this._confirmInstall(d),
        }).catch((e) => log.error('extensions', 'installChromeWebStore', e));
        // Reload any persisted unpacked extensions (the web store loader only
        // manages store-installed ones).
        for (const dir of this._readUnpacked()) {
            if (fs.existsSync(path.join(dir, 'manifest.json'))) {
                try {
                    await extApi(session).loadExtension(dir, LOAD_OPTIONS);
                }
                catch (e) { log.debug('extensions', 'setup', e); }
            }
        }
        // Re-apply "disabled" state: the web store loader enabled everything, so
        // unload the ones the user had disabled (keeping their record to re-enable).
        const api = extApi(session);
        for (const id of Object.keys(this.disabled)) {
            const ext = loadedIn(session).find(e => e.id === id);
            if (ext) {
                this.disabled[id] = this._disabledRecord(ext);
                try {
                    api.removeExtension(id);
                }
                catch (e) { log.debug('extensions', 'ext', e); }
            }
        }
        this._saveDisabled();
        extApi(session).on?.('extension-loaded', () => this._emit());
        extApi(session).on?.('extension-unloaded', () => this._emit());
        // NOTE: devtools_page loading is deliberately NOT done here. It used to
        // be, and that ran before any tab existed, so chrome.devtools.
        // inspectedWindow.tabId resolved to -1 — which breaks React DevTools,
        // since it uses that id to connect its backend. Discovery is lazy
        // instead (ipc/extensions.js 'devtools-panels-list'), by which point
        // there is a real tab to inspect.
        this.ready.add(session);
        this._settle();
        // Tabs from before the library was there.
        for (const windowRecord of windowManager.getAllWindows())
            this._introduce(windowRecord);
        this._emit();
    }
    // ── Tab wiring (called from Tabs) ──────────────────────────────────────────
    _introduce(windowRecord) {
        if (!windowRecord.tabs)
            return;
        for (const [, tab] of windowRecord.tabs.records) {
            const page = this._pageForExtensions(tab);
            if (page)
                this.addTab(page, windowRecord.window);
        }
        this.tabShown(windowRecord.tabs);
    }
    addTab(webContents, browserWindow) {
        try {
            // The library of this tab's own session: any other cannot see it.
            this._hostFor(webContents)?.addTab(webContents, browserWindow);
        }
        catch (e) { log.warn('extensions', 'addTab', e); }
    }
    /** The tab is in another window now. */
    moveTab(webContents, browserWindow) {
        try { this._hostFor(webContents)?.moveTab(webContents, browserWindow); }
        catch (e) { log.warn('extensions', 'moveTab', e); }
    }
    /** `tabs` shows another tab. Every session hears it: for the ones the page
     *  does not belong to, that window has no active tab now. */
    tabShown(tabs) {
        this.closePopups(); // switching tabs dismisses an open action popup
        if (tabs.isPrivateWindow)
            return;
        const page = this._pageForExtensions(tabs.tab(tabs.activeTabIndex));
        for (const [session, library] of this.hosts) {
            try { library.show(tabs.mainWindow, page?.session === session ? page : null); }
            catch (e) { log.warn('extensions', 'tabShown', e); }
        }
    }
    /** Close any open browser-action popups. */
    closePopups() {
        for (const popup of [...this.popups]) {
            try {
                popup.destroy();
            }
            catch (e) { log.debug('extensions', 'closePopups', e); }
            this.popups.delete(popup);
        }
    }
    /** Extensions' rows for the menu of a page (chrome.contextMenus). */
    pageMenuItems(webContents, params) {
        try { return this.hosts.get(webContents.session)?.menuItems(webContents, params) || []; }
        catch (e) {
            log.warn('extensions', 'pageMenuItems', e);
            return [];
        }
    }
    // ── chrome.tabs.* callbacks ────────────────────────────────────────────────
    /** The window an extension means when it names none. Never a private one:
     *  extensions do not run there and must not put a page in it. */
    _activeWindow() {
        const normal = this.windowManager.getAllWindows().filter(windowRecord => windowRecord.tabs && !windowRecord.tabs.isPrivateWindow);
        const recent = [this.windowManager.getMostRecentlyFocusedWindow(), this.windowManager.getPrimaryWindow()];
        return recent.find(windowRecord => normal.includes(windowRecord)) || normal[0] || null;
    }
    _findTab(wc) {
        for (const windowRecord of this.windowManager.getAllWindows()) {
            for (const [idx, { view: tab }] of windowRecord.tabs.records) {
                if (tab?.webContents === wc)
                    return { windowRecord, idx };
            }
        }
        return null;
    }
    async _createTab(details, session) {
        const windowRecord = this.windowManager.getAllWindows().find(w => w.window.id === details.windowId && !w.tabs?.isPrivateWindow)
            || this._activeWindow();
        if (!windowRecord)
            throw new Error('No current window');
        const idx = windowRecord.tabs.createTab(null, details.active !== false, false, this._containerFor(windowRecord.tabs, session));
        if (details.url)
            windowRecord.tabs.loadUrl(idx, details.url);
        return [windowRecord.tabs.tab(idx)?.view.webContents, windowRecord.window];
    }
    /** The Space whose own session this is, or null (a Profile's). */
    _spaceOf(session) {
        const spaces = require('./spaces');
        return spaces.list().find(p => spaces.sessionFor(p.id) === session)?.id ?? null;
    }
    /** The profile a new tab in `tabs` needs to be signed in as the extension
     *  asking for it is; null when the space's own is that one. */
    _containerFor(tabs, session) {
        if (require('./spaces').sessionFor(tabs.spaceId) === session)
            return null;
        for (const [, { view, container }] of tabs.records) {
            if (container && view?.webContents?.session === session)
                return container;
        }
        return null;
    }
    _selectTab(wc) {
        const hit = this._findTab(wc);
        if (hit && hit.windowRecord.tabs.activeTabIndex !== hit.idx)
            hit.windowRecord.tabs.showTab(hit.idx);
    }
    _removeTab(wc) {
        const hit = this._findTab(wc);
        if (hit)
            hit.windowRecord.tabs.removeTab(hit.idx);
    }
    // ── Management API (Settings) ──────────────────────────────────────────────
    // Icon served by the crx:// handler (works for loaded extensions).
    _iconFor(ext) { return `crx://extension-icon/${ext.id}/32/2`; }
    _optionsUrl(ext) {
        const m = ext.manifest || {};
        const page = m.options_page || m.options_ui?.page;
        return page ? `chrome-extension://${ext.id}/${String(page).replace(/^\/+/, '')}` : null;
    }
    _disabledRecord(ext) {
        return {
            path: ext.path,
            name: ext.name,
            version: ext.manifest?.version || '',
            description: ext.manifest?.description || '',
            optionsUrl: this._optionsUrl(ext),
        };
    }
    /** An installed extension that is on, as loaded in any session. */
    find(id) {
        for (const s of this._sessions()) {
            const ext = loadedIn(s).find(e => e.id === id);
            if (ext)
                return ext;
        }
        return null;
    }
    list() {
        const rows = loadedIn(this.session).map(e => ({
            id: e.id,
            name: e.name,
            version: e.manifest?.version || '',
            description: e.manifest?.description || '',
            icon: this._iconFor(e),
            optionsUrl: this._optionsUrl(e),
            enabled: true,
        }));
        for (const [id, record] of Object.entries(this.disabled)) {
            if (rows.some(r => r.id === id))
                continue;
            rows.push({
                id, name: record.name, version: record.version || '',
                description: record.description || '', icon: null,
                optionsUrl: record.optionsUrl || null, enabled: false,
            });
        }
        rows.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        return rows;
    }
    async setEnabled(id, enabled) {
        if (enabled) {
            const record = this.disabled[id];
            delete this.disabled[id];
            if (record?.path)
                await Promise.all(this._sessions().map(s => this._loadInto(s, { id, path: record.path })));
        }
        else {
            const ext = loadedIn(this.session).find(e => e.id === id);
            if (ext) {
                this.disabled[id] = this._disabledRecord(ext);
                // Every session: a space on its own session kept running a
                // "disabled" extension when only the default one was told.
                this._unloadEverywhere(id);
            }
        }
        this._saveDisabled();
        this._emit();
        return true;
    }
    openOptions(id) {
        const ext = this.find(id);
        const url = ext ? this._optionsUrl(ext) : null;
        if (!url)
            return false;
        const windowRecord = this._activeWindow();
        if (windowRecord?.tabs) {
            // Open AND focus — a background tab looks like nothing happened.
            const idx = windowRecord.tabs.createLazyTab(url, ext.name, false, false, true, true);
            try {
                windowRecord.tabs.showTab(idx);
            }
            catch (e) { log.debug('extensions', 'ext', e); }
        }
        return true;
    }
    _saveDisabled() { try {
        fs.writeFileSync(this.disabledFile, JSON.stringify(this.disabled, null, 2));
    }
    catch (e) { log.debug('extensions', '_saveDisabled', e); } }
    async installById(id) {
        const cleanId = String(id || '').trim().match(/[a-p]{32}/i)?.[0] || String(id || '').trim();
        loadLibs();
        const ext = await webStore.installExtension(cleanId, { session: this.session });
        this._emit();
        return { id: ext.id, name: ext.name };
    }
    async installUnpacked(sourcePath) {
        if (!fs.existsSync(path.join(sourcePath, 'manifest.json'))) {
            throw new Error('Folder has no manifest.json');
        }
        const ext = await extApi(this.session).loadExtension(sourcePath, LOAD_OPTIONS);
        this._addUnpacked(sourcePath);
        this._emit();
        return { id: ext.id, name: ext.name };
    }
    async installCrx(crxPath) {
        const dest = path.join(app.getPath('userData'), 'extensions-unpacked', crypto.randomUUID());
        const buf = fs.readFileSync(crxPath);
        let verdict;
        try { verdict = verifyCrx(buf); }
        catch (e) { throw new Error('Refused .crx: ' + (e && e.message ? e.message : e)); }
        fs.mkdirSync(dest, { recursive: true });
        try {
            // Loaded here, not at startup: only an install needs to unzip.
            const AdmZip = require('adm-zip');
            new AdmZip(buf.subarray(verdict.zipOffset)).extractAllTo(dest, true);
        }
        catch (e) {
            fs.rmSync(dest, { recursive: true, force: true });
            throw new Error('Could not unpack .crx: ' + (e && e.message ? e.message : e));
        }
        const root = fs.existsSync(path.join(dest, 'manifest.json')) ? dest : this._findManifestRoot(dest);
        if (!root) {
            fs.rmSync(dest, { recursive: true, force: true });
            throw new Error('No manifest.json in the .crx');
        }
        // The id must be the one the archive was signed with, not whatever
        // the manifest claims (crx-verify.js).
        try {
            const file = path.join(root, 'manifest.json');
            const { manifest, changed, warning } = reconcileManifestKey(JSON.parse(fs.readFileSync(file, 'utf-8')), verdict);
            if (warning)
                log.warn('extensions', `${path.basename(crxPath)}: ${warning}`);
            if (changed)
                fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
        }
        catch (e) {
            fs.rmSync(dest, { recursive: true, force: true });
            throw new Error('Refused .crx: ' + (e && e.message ? e.message : e));
        }
        return this.installUnpacked(root);
    }
    async remove(id) {
        // Note where it lives first: once unloaded, the path is gone with it.
        const extPath = this.find(id)?.path || this.disabled[id]?.path || null;
        try { require('./ext-proxy').clear(id); }
        catch (e) { log.debug('extensions', 'remove', e); }
        require('./ext-permissions').revokeAll(id);
        // Unload it from EVERY session first. The store copy is one folder on
        // disk shared by all of them, and Windows will not delete a folder an
        // extension is still loaded from: removing it from the default session
        // alone left the files (so it came back on the next start) and left it
        // running in every space with its own session.
        this._unloadEverywhere(id);
        if (this.disabled[id]) {
            delete this.disabled[id];
            this._saveDisabled();
        }
        this._removeUnpackedById(id, extPath);
        await this._deleteStoreCopy(id);
        this._emit();
        return true;
    }
    /**
     * Delete a store install's folder (userData/Extensions/<id>). A worker that
     * is still shutting down can hold a file for a moment, so retry briefly;
     * if it still will not go, note it and finish the job at the next start,
     * before anything loads it.
     */
    async _deleteStoreCopy(id) {
        if (!/^[a-p]{32}$/.test(String(id)))
            return; // not a store id: nothing of ours in Extensions/
        const dir = path.join(app.getPath('userData'), 'Extensions', id);
        for (let attempt = 0; attempt < 6; attempt++) {
            try {
                await fs.promises.rm(dir, { recursive: true, force: true });
                this._setPendingRemoval(id, false);
                return;
            }
            catch (e) {
                if (attempt === 5) {
                    log.warn('extensions', `could not delete ${id}'s files yet; they go at the next start`, e);
                    this._setPendingRemoval(id, true);
                    return;
                }
                await new Promise(r => setTimeout(r, 250));
            }
        }
    }
    _pendingRemovalFile() { return path.join(app.getPath('userData'), 'extensions-pending-removal.json'); }
    _readPendingRemoval() {
        try {
            const a = JSON.parse(fs.readFileSync(this._pendingRemovalFile(), 'utf-8'));
            return Array.isArray(a) ? a : [];
        }
        catch (e) {
            if (e.code !== 'ENOENT')
                log.debug('extensions', 'pending removal read', e);
            return [];
        }
    }
    _setPendingRemoval(id, pending) {
        const list = this._readPendingRemoval().filter(x => x !== id);
        if (pending)
            list.push(id);
        try {
            if (list.length)
                fs.writeFileSync(this._pendingRemovalFile(), JSON.stringify(list));
            else
                fs.rmSync(this._pendingRemovalFile(), { force: true });
        }
        catch (e) { log.warn('extensions', 'could not record a pending removal', e); }
    }
    /** At startup, before the store loader runs: finish removals that failed. */
    _finishPendingRemovals() {
        for (const id of this._readPendingRemoval()) {
            if (!/^[a-p]{32}$/.test(String(id)))
                continue;
            try {
                fs.rmSync(path.join(app.getPath('userData'), 'Extensions', id), { recursive: true, force: true });
                this._setPendingRemoval(id, false);
            }
            catch (e) { log.warn('extensions', `still could not delete ${id}'s files`, e); }
        }
    }
    // ── Unpacked registry ──────────────────────────────────────────────────────
    _readUnpacked() {
        try {
            const a = JSON.parse(fs.readFileSync(this.unpackedFile, 'utf-8'));
            return Array.isArray(a) ? a : [];
        }
        catch {
            return [];
        }
    }
    _writeUnpacked(list) { try {
        fs.writeFileSync(this.unpackedFile, JSON.stringify(list, null, 2));
    }
    catch (e) { log.debug('extensions', '_writeUnpacked', e); } }
    _addUnpacked(dir) { const l = this._readUnpacked(); if (!l.includes(dir)) {
        l.push(dir);
        this._writeUnpacked(l);
    } }
    /**
     * Forget an unpacked extension so it does not come back on the next start.
     * A folder the user picked is left on disk (it is theirs); the copy we
     * extracted from a .crx into userData is ours, so it goes.
     */
    _removeUnpackedById(id, extPath) {
        if (!extPath)
            return;
        const norm = (p) => {
            const r = path.resolve(String(p));
            return process.platform === 'win32' ? r.toLowerCase() : r;
        };
        const target = norm(extPath);
        const list = this._readUnpacked();
        const kept = list.filter(dir => norm(dir) !== target);
        if (kept.length !== list.length)
            this._writeUnpacked(kept);
        const crxRoot = norm(path.join(app.getPath('userData'), 'extensions-unpacked')) + path.sep;
        if (target.startsWith(crxRoot)) {
            // Remove the whole extraction folder, not just a nested manifest root.
            const top = path.join(app.getPath('userData'), 'extensions-unpacked', target.slice(crxRoot.length).split(path.sep)[0]);
            try { fs.rmSync(top, { recursive: true, force: true }); }
            catch (e) { log.warn('extensions', `could not delete ${id}'s files`, e); }
        }
    }
    _findManifestRoot(dir) {
        if (fs.existsSync(path.join(dir, 'manifest.json')))
            return dir;
        let entries = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return null;
        }
        const subs = entries.filter(e => e.isDirectory());
        for (const s of subs) {
            const found = this._findManifestRoot(path.join(dir, s.name));
            if (found)
                return found;
        }
        return null;
    }
}

module.exports = new Extensions();
module.exports.describePermissions = describePermissions;