// fills in chrome.* namespaces that neither Electron nor electron-chrome-extensions has
// only added when missing, so a native one always wins (except declarativeNetRequest, see below)
// sessions, browsingData, contentSettings, debugger etc. are left out on purpose, a stub that does
// nothing makes the extension think it worked
// two gotchas:
// a preload runs in an isolated world, so it needs executeInMainWorld to reach the worker's globals
// electron-chrome-extensions freezes `chrome` before this runs, so we copy and rebind it
// mainWorldScript() gets serialized and can't use anything else in this file, it goes through
// __inkExtBridge
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// extensions are third-party code, w/o this check they could call any IPC channel, passwords
// included
const ALLOWED = /^ext:/;
const guard = (channel) => {
    if (!ALLOWED.test(String(channel)))
        throw new Error(`blocked channel: ${channel}`);
    return channel;
};
const bridge = {
    invoke: (channel, payload) => ipcRenderer.invoke(guard(channel), payload),
    on: (channel, cb) => ipcRenderer.on(guard(channel), (_e, data) => cb(data)),
    reportGap: (id, api) => { try { ipcRenderer.send('ext:unsupported', { id, api }); } catch { } },
    // inspectedWindow.tabId has to be sync. only filled in for devtools pages, a sendSync here
    // would run on every page load
    devtoolsTabId: -1,
};

// runs inside the worker's own global scope
function mainWorldScript() {
    const api = globalThis.__inkExtBridge;
    const current = globalThis.chrome;
    if (!api || !current)
        return;

    const withCallback = (fn) => function (...args) {
        let cb = null;
        if (typeof args[args.length - 1] === 'function')
            cb = args.pop();
        const p = Promise.resolve()
            .then(() => fn(...args))
            .catch((err) => {
                // strip Electron's "Error invoking remote method" prefix, extensions check for the
                // exact error text
                const raw = String(err && err.message || err);
                const message = raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '');
                // chrome.runtime may be frozen, callers then only get the rejection
                try { globalThis.chrome.runtime.lastError = { message }; }
                catch { }
                throw new Error(message);
            });
        if (!cb)
            return p;
        p.then((v) => cb(v), () => cb(undefined));
        return undefined;
    };
    // doesn't subscribe until an extension adds a listener
    const makeEvent = (channel, transform) => {
        const listeners = new Set();
        let wired = false;
        return {
            addListener(fn) {
                listeners.add(fn);
                if (!wired) {
                    wired = true;
                    api.on(channel, (data) => {
                        const args = transform ? transform(data) : [data];
                        for (const l of listeners) {
                            try { l(...args); }
                            catch { }
                        }
                    });
                }
            },
            removeListener(fn) { listeners.delete(fn); },
            hasListener(fn) { return listeners.has(fn); },
            hasListeners() { return listeners.size > 0; },
        };
    };

    const add = {};

    if (!current.tabCapture) {
        add.tabCapture = {
            getMediaStreamId: withCallback((options = {}) => api.invoke('ext:getMediaStreamId', {
                targetTabId: options.targetTabId ?? null,
                consumerTabId: options.consumerTabId ?? null,
            })),
            capture: withCallback(() => {
                api.reportGap(current.runtime && current.runtime.id, 'chrome.tabCapture.capture');
                throw new Error('chrome.tabCapture.capture is not implemented');
            }),
            getCapturedTabs: withCallback(() => []),
            onStatusChanged: makeEvent('ext:tabCapture.status'),
        };
    }

    if (current.contextMenus) {
        const menus = current.contextMenus;
        add.contextMenus = {
            ...menus,
            update: withCallback((id, props) => {
                const { onclick, ...changes } = props || {};
                return api.invoke('ext:contextMenus.update', { id, changes });
            }),
        };
    }

    {
        add.declarativeNetRequest = {
            updateDynamicRules: withCallback((o = {}) => api.invoke('ext:dnr.updateRules', { kind: 'dynamic', ...o })),
            getDynamicRules: withCallback(() => api.invoke('ext:dnr.getRules', { kind: 'dynamic' })),
            updateSessionRules: withCallback((o = {}) => api.invoke('ext:dnr.updateRules', { kind: 'session', ...o })),
            getSessionRules: withCallback(() => api.invoke('ext:dnr.getRules', { kind: 'session' })),
            updateEnabledRulesets: withCallback((o = {}) => api.invoke('ext:dnr.updateEnabledRulesets', o)),
            getEnabledRulesets: withCallback(() => api.invoke('ext:dnr.getEnabledRulesets', {})),
            getAvailableStaticRuleCount: withCallback(() => api.invoke('ext:dnr.getAvailableStaticRuleCount', {})),
            getMatchedRules: withCallback((filter) => api.invoke('ext:dnr.getMatchedRules', { filter: filter || null })),
            testMatchOutcome: withCallback((request) => api.invoke('ext:dnr.testMatchOutcome', { request })),
            isRegexSupported: withCallback((o = {}) => api.invoke('ext:dnr.isRegexSupported', o)),
            setExtensionActionOptions: withCallback(() => undefined),
            updateStaticRules: withCallback(() => undefined),
            getDisabledRuleIds: withCallback(() => []),
            onRuleMatchedDebug: makeEvent('ext:dnr.ruleMatched'),
            // extensions compare against these
            DYNAMIC_RULESET_ID: '_dynamic',
            SESSION_RULESET_ID: '_session',
            MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES: 5000,
            MAX_NUMBER_OF_STATIC_RULESETS: 100,
            MAX_NUMBER_OF_ENABLED_STATIC_RULESETS: 50,
            MAX_NUMBER_OF_REGEX_RULES: 1000,
            GETMATCHEDRULES_QUOTA_INTERVAL: 10,
            MAX_GETMATCHEDRULES_CALLS_PER_INTERVAL: 20,
            ResourceType: {
                MAIN_FRAME: 'main_frame', SUB_FRAME: 'sub_frame', STYLESHEET: 'stylesheet',
                SCRIPT: 'script', IMAGE: 'image', FONT: 'font', OBJECT: 'object',
                XMLHTTPREQUEST: 'xmlhttprequest', PING: 'ping', CSP_REPORT: 'csp_report',
                MEDIA: 'media', WEBSOCKET: 'websocket', OTHER: 'other',
            },
            RuleActionType: {
                BLOCK: 'block', REDIRECT: 'redirect', ALLOW: 'allow',
                UPGRADE_SCHEME: 'upgradeScheme', MODIFY_HEADERS: 'modifyHeaders',
                ALLOW_ALL_REQUESTS: 'allowAllRequests',
            },
            HeaderOperation: { APPEND: 'append', SET: 'set', REMOVE: 'remove' },
            DomainType: { FIRST_PARTY: 'firstParty', THIRD_PARTY: 'thirdParty' },
        };
    }

    if (!current.history) {
        add.history = {
            search: withCallback((q = {}) => api.invoke('ext:history.search', q)),
            getVisits: withCallback((o = {}) => api.invoke('ext:history.getVisits', o)),
            addUrl: withCallback((o = {}) => api.invoke('ext:history.addUrl', o)),
            deleteUrl: withCallback((o = {}) => api.invoke('ext:history.deleteUrl', o)),
            deleteRange: withCallback((o = {}) => api.invoke('ext:history.deleteRange', o)),
            deleteAll: withCallback(() => api.invoke('ext:history.deleteAll', {})),
            onVisited: makeEvent('ext:history.visited'),
            onVisitRemoved: makeEvent('ext:history.visitRemoved'),
        };
    }

    if (!current.bookmarks) {
        add.bookmarks = {
            get: withCallback((id) => api.invoke('ext:bookmarks.get', { id })),
            getChildren: withCallback((id) => api.invoke('ext:bookmarks.getChildren', { id })),
            getTree: withCallback(() => api.invoke('ext:bookmarks.getTree', {})),
            getSubTree: withCallback((id) => api.invoke('ext:bookmarks.getSubTree', { id })),
            getRecent: withCallback((count) => api.invoke('ext:bookmarks.getRecent', { count })),
            search: withCallback((query) => api.invoke('ext:bookmarks.search', { query })),
            create: withCallback((b) => api.invoke('ext:bookmarks.create', { bookmark: b })),
            update: withCallback((id, changes) => api.invoke('ext:bookmarks.update', { id, changes })),
            move: withCallback((id, dest) => api.invoke('ext:bookmarks.move', { id, dest })),
            remove: withCallback((id) => api.invoke('ext:bookmarks.remove', { id })),
            removeTree: withCallback((id) => api.invoke('ext:bookmarks.remove', { id, tree: true })),
            onCreated: makeEvent('ext:bookmarks.created', (d) => [d.id, d.node]),
            onRemoved: makeEvent('ext:bookmarks.removed', (d) => [d.id, d.info]),
            onChanged: makeEvent('ext:bookmarks.changed', (d) => [d.id, d.info]),
            onMoved: makeEvent('ext:bookmarks.moved', (d) => [d.id, d.info]),
            onChildrenReordered: makeEvent('ext:bookmarks.reordered', (d) => [d.id, d.info]),
        };
    }

    if (!current.identity) {
        add.identity = {
            launchWebAuthFlow: withCallback((details = {}) => api.invoke('ext:identity.launchWebAuthFlow', {
                url: details.url, interactive: details.interactive !== false,
            })),
            // sync in the real API, and it only needs our own origin
            getRedirectURL: (path = '') => {
                let id = '';
                try { id = current.runtime?.id || location.hostname; }
                catch { }
                return `https://${id}.chromiumapp.org/${String(path).replace(/^\/+/, '')}`;
            },
            // there's no browser-level Google account, so this always fails
            // same error text as the real API, extensions check for it and fall back to
            // launchWebAuthFlow, which works here
            getAuthToken: withCallback(() => {
                api.reportGap(current.runtime && current.runtime.id, 'chrome.identity.getAuthToken');
                throw new Error('The user is not signed in.');
            }),
            removeCachedAuthToken: withCallback(() => ({})),
            clearAllCachedAuthTokens: withCallback(() => undefined),
            getProfileUserInfo: withCallback(() => ({ email: '', id: '' })),
            getAccounts: withCallback(() => []),
            onSignInChanged: makeEvent('ext:identity.signInChanged'),
        };
    }

    if (!current.proxy) {
        // a ChromeSetting object, not plain methods
        add.proxy = {
            settings: {
                set: withCallback((details = {}) => api.invoke('ext:proxy.set', { value: details.value, scope: details.scope })),
                get: withCallback(() => api.invoke('ext:proxy.get', {})),
                clear: withCallback(() => api.invoke('ext:proxy.clear', {})),
                onChange: makeEvent('ext:proxy.change'),
            },
            onProxyError: makeEvent('ext:proxy.error'),
        };
    }

    let isDevtoolsPage = false;
    try { isDevtoolsPage = typeof location !== 'undefined' && /(?:\?|&)__inkDevtools=1(?:&|$)/.test(location.search); }
    catch { }
    if (isDevtoolsPage && !current.devtools) {
        const noop = () => { };
        const paneStub = () => ({
            setPage: noop, setObject: noop, setExpression: noop, setHeight: noop,
            onShown: makeEvent('ext:devtools.never'), onHidden: makeEvent('ext:devtools.never'),
        });
        add.devtools = {
            inspectedWindow: {
                // there's one hidden devtools page for all tabs, so this is the tab that was active
                // when it loaded
                // eval() below uses whichever tab is active now
                tabId: api.devtoolsTabId ?? -1,
                // eval(expr, options?, callback), and the callback gets (result, exceptionInfo)
                eval: function (expression, optionsOrCb, maybeCb) {
                    const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
                    const p = api.invoke('ext:devtools.eval', { expression });
                    if (!cb)
                        return p.then(r => r.value);
                    p.then((r) => cb(r.value, r.error ? { isError: true, value: r.error } : undefined),
                        (e) => cb(undefined, { isError: true, value: String(e && e.message || e) }));
                    return undefined;
                },
                reload: (opts = {}) => { api.invoke('ext:devtools.reload', { ignoreCache: !!opts.ignoreCache }); },
                // no resource tracker here, so nothing to report
                getResources: withCallback(() => []),
                onResourceAdded: makeEvent('ext:devtools.never'),
                onResourceContentCommitted: makeEvent('ext:devtools.never'),
            },
            panels: {
                themeName: 'default',
                create: function (title, iconPath, pagePath, cb) {
                    const p = api.invoke('ext:devtools.createPanel', { title, iconPath, pagePath });
                    const panel = {
                        onShown: makeEvent('ext:devtools.panelShown'),
                        onHidden: makeEvent('ext:devtools.panelHidden'),
                        onSearch: makeEvent('ext:devtools.never'),
                        createStatusBarButton: () => ({ onClicked: makeEvent('ext:devtools.never'), update: noop }),
                    };
                    p.then(() => { if (cb) try { cb(panel); } catch { } });
                    return undefined;
                },
                // can't reach the Elements/Sources panels, so these do nothing
                elements: {
                    createSidebarPane: (t, cb) => { if (cb) try { cb(paneStub()); } catch { } },
                    onSelectionChanged: makeEvent('ext:devtools.never'),
                },
                sources: {
                    createSidebarPane: (t, cb) => { if (cb) try { cb(paneStub()); } catch { } },
                    onSelectionChanged: makeEvent('ext:devtools.never'),
                },
                setOpenResourceHandler: noop,
                openResource: noop,
            },
            network: {
                getHAR: withCallback(() => ({ log: { version: '1.2', creator: { name: 'northstar', version: '1' }, entries: [] } })),
                onRequestFinished: makeEvent('ext:devtools.requestFinished'),
                onNavigated: makeEvent('ext:devtools.navigated'),
            },
        };
    }

    if (!current.sidePanel) {
        add.sidePanel = {
            setOptions: withCallback((o = {}) => api.invoke('ext:sidePanel.setOptions', o)),
            getOptions: withCallback((o = {}) => api.invoke('ext:sidePanel.getOptions', o)),
            setPanelBehavior: withCallback((o = {}) => api.invoke('ext:sidePanel.setPanelBehavior', o)),
            open: withCallback((o = {}) => api.invoke('ext:sidePanel.open', o)),
        };
    }

    if (current.windows && typeof current.windows.getCurrent === 'function') {
        const nativeWindows = current.windows;
        const fill = async (value, channel) => {
            const empty = value == null || (Array.isArray(value) && value.length === 0);
            if (!empty)
                return value;
            try { return await api.invoke(channel, {}); }
            catch { return value; }
        };
        const wrap = (name, channel) => {
            const original = nativeWindows[name];
            if (typeof original !== 'function')
                return;
            windowsShim[name] = function (...args) {
                const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
                const result = Promise.resolve(original.apply(nativeWindows, args))
                    .then((v) => fill(v, channel))
                    .catch(async (e) => {
                        const filled = await fill(null, channel);
                        if (filled == null)
                            throw e;
                        return filled;
                    });
                if (cb) { result.then(cb, () => cb(null)); return undefined; }
                return result;
            };
        };
        var windowsShim = Object.create(null);
        for (const key of Reflect.ownKeys(nativeWindows)) {
            const desc = Object.getOwnPropertyDescriptor(nativeWindows, key);
            try { Object.defineProperty(windowsShim, key, desc); }
            catch { }
        }
        wrap('getCurrent', 'ext:windows.getCurrent');
        wrap('getLastFocused', 'ext:windows.getCurrent');
        wrap('getAll', 'ext:windows.getAll');
        add.windows = windowsShim;
    }

    if (!Object.keys(add).length)
        return;
    // the object is frozen but the binding isn't, so build a new one and swap it in
    const next = {};
    for (const key of Reflect.ownKeys(current)) {
        // native API props are non-configurable, so copying one first makes our override throw
        if (Object.prototype.hasOwnProperty.call(add, key))
            continue;
        const desc = Object.getOwnPropertyDescriptor(current, key);
        try { Object.defineProperty(next, key, desc); }
        catch { }
    }
    for (const [name, impl] of Object.entries(add)) {
        // lets a probe tell ours from a native one
        try { Object.defineProperty(impl, '__inkPolyfill', { value: true, enumerable: false }); }
        catch { }
        try { Object.defineProperty(next, name, { value: impl, enumerable: true, configurable: true }); }
        catch { }
    }
    try { globalThis.chrome = next; }
    catch { }
}

// registered as a frame preload too, so this runs on every web page and has to bail out quickly
function isExtensionContext() {
    try {
        if (typeof location !== 'undefined' && location.protocol)
            return location.protocol === 'chrome-extension:';
    }
    catch { }
    return true; // not sure where we are (worker starting up), so let it through
}

// an uncaught error in a listener crashes the whole browser in a worker's preload
// (V8Initializer::MessageHandlerInWorker)
// so call each one separately and log the error in the worker's console
function containListenerErrors(ipc) {
    ipc.emit = function (channel, ...args) {
        const listeners = ipc.rawListeners(channel);
        for (const listener of listeners) {
            try { Reflect.apply(listener, ipc, args); }
            catch (e) {
                try {
                    console.error(e);
                    ipc.send('ext:listener-error', { channel: String(channel), name: String(e && e.name || 'Error') });
                }
                catch { }
            }
        }
        return listeners.length > 0;
    };
}

// so only devtools pages pay for the sync call
function isDevtoolsPage() {
    try { return typeof location !== 'undefined' && /(?:\?|&)__inkDevtools=1(?:&|$)/.test(location.search); }
    catch { return false; }
}

try {
    if (!isExtensionContext())
        return;
    if (typeof document === 'undefined')
        containListenerErrors(ipcRenderer);
    if (isDevtoolsPage()) {
        try { bridge.devtoolsTabId = ipcRenderer.sendSync('ext:devtools.tabIdSync') ?? -1; }
        catch { }
    }
    if (!process.contextIsolated) {
        // no isolation, so this is already the worker's scope
        globalThis.__inkExtBridge = bridge;
        mainWorldScript();
    }
    else {
        contextBridge.exposeInMainWorld('__inkExtBridge', bridge);
        if ('executeInMainWorld' in contextBridge)
            contextBridge.executeInMainWorld({ func: mainWorldScript });
        else
            console.warn('[northstar] executeInMainWorld unavailable — extension gap APIs not installed');
    }
}
catch (e) {
    try { console.warn('[northstar] extension polyfill failed:', e && e.message); }
    catch { }
}
