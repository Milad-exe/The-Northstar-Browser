// extension support: electron-chrome-web-store installs them, electron-chrome-extensions
// runs the chrome.* APIs. that one is GPL-3.0, so any build we ship is too
// every session gets the same extensions with their own storage, private tabs get none
'use strict';
const log = require('./log');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');
const extLibrary = require('./ext-library');

// a .crx is a zip behind a signed header. cut it off in JS, Windows has no unzip
const { verifyCrx, reconcileManifestKey } = require('./crx-verify');
// our own UI is file://, so an extension with file access could inject into the browser itself
const LOAD_OPTIONS = Object.freeze({ allowFileAccess: false });
// worst first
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
// heavy requires, loaded in setup() so they don't slow down the first window
let ElectronChromeExtensions;
let webStore;
function loadLibs() {
    if (!ElectronChromeExtensions) {
        ({ ElectronChromeExtensions } = require('electron-chrome-extensions'));
        webStore = require('electron-chrome-web-store');
    }
}
// newer Electron moved these to session.extensions
const extApi = (session) => session.extensions || session;
const loadedIn = (session) => extApi(session).getAllExtensions?.() || [];
class Extensions {
    session;
    windowManager;
    popups; // closed on tab switch or a click elsewhere
    listeners;
    disabled;
    disabledFile;
    unpackedFile;
    constructor() {
        this.session = null;
        this.windowManager = null;
        // w/o its own library a space's tabs are invisible to chrome.* there
        this.hosts = new Map(); // session -> its library
        this.ready = new Set(); // sessions with all their extensions loaded
        this.loads = new Map(); // session -> paths being loaded into it
        this.settled = new Promise(r => { this._settle = r; }); // setup() is done
        this.unpackedFile = null;
        this.disabledFile = null;
        this.disabled = {}; // id -> { path, name, version, description, optionsUrl }
        this.listeners = new Set();
        this.popups = new Set();
        this.popupListeners = new Set();
    }
    onPopupCreated(fn) { this.popupListeners.add(fn); }
    _trackPopup(popup) {
        this.popups.add(popup);
        const win = popup.browserWindow;
        try { win?.once('closed', () => this.popups.delete(popup)); }
        catch (e) { log.debug('extensions', 'popup closed hook', e); }
        // the library only closes it while focus stays in the app, switching apps left it floating
        try {
            win?.on('blur', () => setTimeout(() => {
                try {
                    if (popup.isDestroyed?.() || !win || win.isDestroyed() || win.isFocused())
                        return;
                    if (win.webContents.isDevToolsOpened())
                        return; // devtools open on the popup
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
    popupsOf(window) {
        return [...this.popups].filter(p => {
            try { return !p.isDestroyed?.() && p.parent === window; }
            catch { return false; }
        });
    }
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
            // a real click on the button, not openPopup(). tabCapture needs that
            clicked: (id, page) => require('./ext-permissions').grantActionClick(id, page),
            target: (chromePage) => this._buttonTarget(chromePage),
        }, (options) => new ElectronChromeExtensions(options));
        // don't quit in the middle of a load
        try { require('./ext-worker-guard').guardLoads(session); }
        catch (e) { log.warn('extensions', 'worker guard', e); }
        try { extLibrary.serveIcons(session); }
        catch (e) { log.error('extensions', 'serveIcons', e); }
        this._registerPolyfill(session);
        this._wireDnr(session);
        // gives the user their own proxy back
        extApi(session).on?.('extension-unloaded', (_e, ext) => {
            if (!ext?.id)
                return;
            require('./ext-proxy').clear(ext.id, session)
                .catch((e) => log.debug('extensions', 'proxy cleanup', e));
        });
        // every other session gets the same copy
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
    // the library installs right away if we don't ask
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

    // the page shown there and its library
    // no page over Settings or a private tab, null in a private window
    _buttonTarget(chromePage) {
        const windowRecord = this.windowManager.getAllWindows().find(w => w.window.webContents === chromePage);
        if (!windowRecord?.tabs || windowRecord.tabs.isPrivateWindow)
            return null;
        const page = this._pageForExtensions(windowRecord.tabs.tab(windowRecord.tabs.activeTabIndex));
        return { window: windowRecord.window, page, library: (page && this.hosts.get(page.session)) || this.hosts.get(this.session) };
    }
    // never a private tab or one of our own pages
    _pageForExtensions(tab) {
        return tab?.view && !tab.private && !tab.view.pageType ? tab.view.webContents : null;
    }
    // rules are shared across sessions, so only the default one may unregister them,
    // unloading a space would drop rules the others still use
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
    // per session, each space runs its own extension processes
    _registerPolyfill(session) {
        try {
            session.registerPreloadScript({
                type: 'service-worker',
                id: 'northstar-ext-polyfill',
                filePath: path.join(__dirname, '../preload/ext-polyfill.js'),
            });
            // pages need the APIs too, e.g. a blocker's popup sets per-site rules
            session.registerPreloadScript({
                type: 'frame',
                id: 'northstar-ext-polyfill-frame',
                filePath: path.join(__dirname, '../preload/ext-polyfill.js'),
            });
            // a worker's IPC doesn't go through ipcMain, so add the handlers to each one as it
            // starts
            session.serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
                if (runningStatus !== 'running')
                    return;
                let sw = null;
                try { sw = session.serviceWorkers.getWorkerFromVersionID(versionId); }
                catch (e) { log.debug('extensions', '_registerPolyfill', e); }
                if (!sw || sw._inkGapWired)
                    return;
                sw._inkGapWired = true;
                // handed down by ipc/extensions, requiring it from here made everything circular
                try { this._gapHandlers && this._gapHandlers(sw, this.windowManager); }
                catch (e) { log.error('extensions', 'extension gap handlers', e); }
            });
        }
        catch (e) {
            console.error('extension polyfill registration:', e.message);
        }
    }
    setGapHandlers(fn) {
        this._gapHandlers = typeof fn === 'function' ? fn : null;
    }
    // made on first use
    ensureForSession(session) {
        if (!session || !this.hosts.has(this.session))
            return null; // setup() hasn't run yet
        const existing = this.hosts.get(session);
        if (existing)
            return existing;
        let host = null;
        try {
            loadLibs();
            host = this._makeHost(session);
            this.hosts.set(session, host);
            // so the store page works here too, but what's installed comes from the default session
            webStore.installChromeWebStore({
                session,
                loadExtensions: false,
                autoUpdate: false, // the default session does the updating
                beforeInstall: (d) => this._confirmInstall(d),
            }).catch((e) => log.error('extensions', 'web store for session', e));
            this.settled.then(async () => {
                await Promise.all(loadedIn(this.session).map(ext => this._loadInto(session, ext)));
                this.ready.add(session);
                // installed while those were loading
                for (const ext of loadedIn(this.session))
                    this._loadInto(session, ext);
            }).catch((e) => log.error('extensions', 'extensions for session', e));
        }
        catch (e) {
            console.error('ensureForSession:', e.message);
        }
        return host;
    }
    // replaces another version, skips one that's off or being removed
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
    _sessions() {
        const all = new Set(this.hosts.keys());
        if (this.session)
            all.add(this.session);
        return [...all];
    }
    _unloadEverywhere(id) {
        for (const s of this._sessions()) {
            try {
                if (loadedIn(s).some(e => e.id === id))
                    extApi(s).removeExtension(id);
            }
            catch (e) { log.warn('extensions', `could not unload ${id} from a session`, e); }
        }
    }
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
    // call once in whenReady, after the session is configured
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
        // has to run before installChromeWebStore, extensions only get a button if the library sees
        // them load
        this.hosts.set(session, this._makeHost(session));
        // has to run before the store loader, it would load the extension again
        this._finishPendingRemovals();
        await webStore.installChromeWebStore({
            session,
            loadExtensions: true,
            allowUnpackedExtensions: true,
            autoUpdate: true,
            beforeInstall: (d) => this._confirmInstall(d),
        }).catch((e) => log.error('extensions', 'installChromeWebStore', e));
        // the store loader only knows store installs
        for (const dir of this._readUnpacked()) {
            if (fs.existsSync(path.join(dir, 'manifest.json'))) {
                try {
                    await extApi(session).loadExtension(dir, LOAD_OPTIONS);
                }
                catch (e) { log.debug('extensions', 'setup', e); }
            }
        }
        // the store loader enabled everything, so unload the disabled ones again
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
        // don't load devtools pages here. there's no tab yet, so tabId would be -1 and React
        // DevTools
        // can't connect. ipc/extensions.js does it when the panel list is asked for
        this.ready.add(session);
        this._settle();
        // tabs opened before the library was there
        for (const windowRecord of windowManager.getAllWindows())
            this._introduce(windowRecord);
        this._emit();
    }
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
            // no other session can see it
            this._hostFor(webContents)?.addTab(webContents, browserWindow);
        }
        catch (e) { log.warn('extensions', 'addTab', e); }
    }
    moveTab(webContents, browserWindow) {
        try { this._hostFor(webContents)?.moveTab(webContents, browserWindow); }
        catch (e) { log.warn('extensions', 'moveTab', e); }
    }
    // every session hears it, the ones the page isn't in now have no active tab there
    tabShown(tabs) {
        this.closePopups();
        if (tabs.isPrivateWindow)
            return;
        const page = this._pageForExtensions(tabs.tab(tabs.activeTabIndex));
        for (const [session, library] of this.hosts) {
            try { library.show(tabs.mainWindow, page?.session === session ? page : null); }
            catch (e) { log.warn('extensions', 'tabShown', e); }
        }
    }
    closePopups() {
        for (const popup of [...this.popups]) {
            try {
                popup.destroy();
            }
            catch (e) { log.debug('extensions', 'closePopups', e); }
            this.popups.delete(popup);
        }
    }
    // rows from chrome.contextMenus
    pageMenuItems(webContents, params) {
        try { return this.hosts.get(webContents.session)?.menuItems(webContents, params) || []; }
        catch (e) {
            log.warn('extensions', 'pageMenuItems', e);
            return [];
        }
    }
    // for when an extension doesn't name one. never a private window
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
    // null = a Profile's session
    _spaceOf(session) {
        const spaces = require('./spaces');
        return spaces.list().find(p => spaces.sessionFor(p.id) === session)?.id ?? null;
    }
    // what a new tab needs to have the same logins as the extension, null = the space's own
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
                // every session, or a space with its own session keeps running it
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
            // focus it, a background tab looks like nothing happened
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
            // only installing needs it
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
        // the id has to be the one it was signed with, not what the manifest says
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
        // the path is gone once it's unloaded
        const extPath = this.find(id)?.path || this.disabled[id]?.path || null;
        try { require('./ext-proxy').clear(id); }
        catch (e) { log.debug('extensions', 'remove', e); }
        require('./ext-permissions').revokeAll(id);
        // from every session first, Windows won't delete a folder an extension is still loaded from
        // and the leftover came back on the next start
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
    // a worker that's shutting down can hold a file for a moment, so retry
    // if it still won't go, finish on the next start
    async _deleteStoreCopy(id) {
        if (!/^[a-p]{32}$/.test(String(id)))
            return; // not a store id, nothing to delete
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
    // before the store loader runs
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
    // a folder the user picked stays on disk, one we unpacked from a .crx gets deleted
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
            // the whole folder, not just the nested one with the manifest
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