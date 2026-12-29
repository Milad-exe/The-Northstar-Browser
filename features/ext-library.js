'use strict';
// the only file that touches electron-chrome-extensions' internals
// it treats every tab it hears about as the active one, so a password manager could act on
// a page you weren't looking at. here the browser says what's shown
// NEEDS lists the internals we use, ext-library.test.js checks them against the installed version
const log = require('./log');
const nativeHosts = require('./native-hosts');
const workerGuard = require('./ext-worker-guard');
const { isBlockedProtocol } = require('./url-security');

const isFn = (v) => typeof v === 'function';
const isA = (type) => (v) => v instanceof type;
const hasCallback = (v) => typeof v?.callback === 'function';
const NEEDS = {
    'which tab is active': {
        'ctx.store.tabs': isA(Set), 'ctx.store.windows': isA(Set),
        'ctx.store.tabToWindow': isA(WeakMap), 'ctx.store.windowToActiveTab': isA(WeakMap),
        'ctx.store.tabDetailsCache': isA(Map), 'ctx.store.addTab': isFn, 'ctx.store.addWindow': isFn,
        'ctx.store.setActiveTab': isFn, 'ctx.store.emit': isFn, 'api.tabs.onActivated': isFn,
        'ctx.router.broadcastEvent': isFn,
    },
    'toolbar buttons': {
        'ctx.router.handlers#browserAction.getState': hasCallback, 'ctx.router.handlers#browserAction.activate': hasCallback,
        'api.browserAction.activateClick': isFn, 'api.browserAction.activateContextMenu': isFn,
        'api.browserAction.getPopupUrl': isFn, 'api.browserAction.observers': isA(Set),
        'ctx.store.getActiveTabOfCurrentWindow': isFn,
    },
    'toolbar icons': { 'api.browserAction.handleCRXRequest': isFn },
    'waking extension workers': { 'ctx.router.sendEvent': isFn, 'ctx.router.listeners': isA(Map) },
    'changing right-click items': { 'api.contextMenus.menus': isA(Map) },
    'opening windows': { 'ctx.router.handlers#windows.create': hasCallback },
    'looking for desktop apps': { 'ctx.router.handlers#runtime.connectNative': hasCallback, 'api.runtime.hostMap': (v) => !!v },
};

function read(host, path) {
    const [way, key] = path.split('#');
    const at = way.split('.').reduce((o, name) => o?.[name], host);
    return key ? at?.get?.(key) : at;
}

// internals the installed version no longer has, by feature
function missingParts(host) {
    const out = {};
    for (const [feature, parts] of Object.entries(NEEDS)) {
        const gone = Object.entries(parts).filter(([path, fits]) => !fits(read(host, path))).map(([path]) => path);
        if (gone.length)
            out[feature] = gone;
    }
    return out;
}

const bySession = new Map(); // Electron session -> Library
const buttonsSeenBy = new Set(); // chrome pages that show a toolbar

const libraryFor = (session) => bySession.get(session) || null;

class Library {
    constructor(session, browser, make) {
        this.session = session;
        this.browser = browser;
        this.adding = false;
        this.windowsSeen = new WeakSet();
        this.host = make({
            license: 'GPL-3.0',
            session,
            createTab: (details) => browser.openTab(details, session),
            selectTab: (page) => browser.selectTab(page),
            removeTab: (page) => browser.closeTab(page),
            createWindow: async (details) => browser.openWindow({ urls: details?.url || [], private: false }),
            removeWindow: (window) => browser.closeWindow(window),
        });
        this.host.on?.('browser-action-popup-created', (popup) => browser.popupOpened(popup));
        const gone = missingParts(this.host);
        for (const [feature, parts] of Object.entries(gone)) {
            log.error('ext-library', `electron-chrome-extensions has changed: "${feature}" works without `
                + `this browser's fixes, because it no longer has ${parts.join(', ')}`);
        }
        this.has = (feature) => !gone[feature];
        if (this.has('which tab is active'))
            this._stopGuessingTheActiveTab();
        if (this.has('toolbar buttons'))
            this._routeButtons();
        if (this.has('waking extension workers'))
            this._deliverThroughGuard();
        if (this.has('opening windows'))
            this._openWindowsOnTheirPages();
        if (this.has('looking for desktop apps'))
            this._rememberMissingApps();
    }

    addTab(page, window) { this.host.addTab(page, window); }

    // removeTab would close it and adding it again would watch it twice, so just change its window
    moveTab(page, window) {
        const { store } = this.host.ctx;
        if (!this.has('which tab is active') || !store.tabs.has(page)) {
            this.addTab(page, window);
            return;
        }
        const from = store.tabToWindow.get(page);
        if (from && store.windowToActiveTab.get(from) === page)
            store.windowToActiveTab.delete(from);
        this._registerWindow(window);
        store.tabToWindow.set(page, window);
        page.emit('tab-updated'); // makes the library read the tab again
    }

    show(window, page) {
        if (!this.has('which tab is active')) {
            if (page)
                this.host.selectTab(page);
            return;
        }
        const { store, router } = this.host.ctx;
        const known = page && store.tabs.has(page) ? page : null;
        this._registerWindow(window);
        if (window.isFocused())
            store.lastFocusedWindowId = window.id;
        const before = store.windowToActiveTab.get(window) || null;
        if (before === known)
            return;
        if (known)
            store.windowToActiveTab.set(window, known);
        else
            store.windowToActiveTab.delete(window);
        for (const [id, info] of store.tabDetailsCache) {
            if (info.windowId === window.id)
                info.active = id === known?.id;
        }
        store.emit('active-tab-changed', known, window); // redraws the toolbar
        if (known)
            router.broadcastEvent('tabs.onActivated', { tabId: known.id, windowId: window.id });
    }

    _stopGuessingTheActiveTab() {
        const { host } = this;
        const { store } = host.ctx;
        const add = store.addTab.bind(store);
        store.addTab = (page, window) => {
            // one session's extensions never see another session's tabs
            if (page.session !== this.session || store.tabs.has(page))
                return;
            this._registerWindow(window);
            this.adding = true;
            try { add(page, window); }
            finally { this.adding = false; }
        };
        // the library guessing the active tab, or an extension asking. show() confirms it
        const ask = (page) => {
            if (page && !this.adding)
                this.browser.selectTab(page);
        };
        store.setActiveTab = ask;
        host.api.tabs.onActivated = (id) => ask([...store.tabs].find(p => !p.isDestroyed() && p.id === id));
    }

    // it forgets a window whose last tab closed, then would listen to it twice
    _registerWindow(window) {
        const { store } = this.host.ctx;
        if (this.windowsSeen.has(window)) {
            store.windows.add(window);
            return;
        }
        this.windowsSeen.add(window);
        store.addWindow(window);
    }

    // the toolbar always asks the default session's library, so send it to the one the page belongs
    // to
    _routeButtons() {
        const { router } = this.host.ctx;
        const browserAction = this.host.api.browserAction;
        const state = router.handlers.get('browserAction.getState');
        const activate = router.handlers.get('browserAction.activate');
        this.ownState = state.callback;
        browserAction.observers = buttonsSeenBy;
        state.callback = (event) => {
            const to = this.browser.target(event.sender);
            if (!to)
                return { actions: [] };
            const theirs = new Map(to.library.ownState().actions.map(a => [a.id, a]));
            return {
                activeTabId: to.page?.id,
                // use our list even if theirs is still loading, so buttons don't blink
                actions: this.ownState().actions.map((own) => {
                    const { tabs, ...action } = theirs.get(own.id) || { ...own, tabs: {} };
                    return { ...action, ...tabs[to.page?.id], tabs: {} };
                }),
            };
        };
        activate.callback = (event, details) => {
            const to = event.type === 'frame' && this.browser.target(event.sender);
            if (!to)
                return;
            if (details.eventType === 'contextmenu')
                to.library.host.api.browserAction.activateContextMenu(details);
            else if (details.eventType === 'click')
                to.library._click(details, to);
        };
    }

    _click(details, { page, window }) {
        const { store } = this.host.ctx;
        const browserAction = this.host.api.browserAction;
        if (page) {
            this.browser.clicked(details.extensionId, page);
            browserAction.activateClick({ ...details, tabId: page.id });
            return;
        }
        // the popup still opens over Settings or a private tab, but the library can't open one w/o
        // a tab,
        // so it gets a stand-in that only carries the window
        if (!browserAction.getPopupUrl(details.extensionId, -1))
            return;
        const standIn = { id: -1 };
        store.tabToWindow.set(standIn, window);
        store.getActiveTabOfCurrentWindow = () => standIn;
        try { browserAction.activateClick({ ...details, tabId: -1 }); }
        finally { delete store.getActiveTabOfCurrentWindow; }
    }

    menuItems(page, params) {
        if (this.has('which tab is active') && !this.host.ctx.store.tabs.has(page))
            return [];
        return this.host.getContextMenuItems(page, params).map(menuRowFrom);
    }

    // chrome.contextMenus.update, the library doesn't have it
    updateMenuItem(extensionId, itemId, changes) {
        const item = this.has('changing right-click items') && this.host.api.contextMenus.menus.get(extensionId)?.get(itemId);
        if (!item)
            throw new Error(`Cannot find menu item with id ${itemId}`);
        const { id, onclick, ...rest } = changes || {};
        Object.assign(item, rest);
    }

    // the library passes urls on as written, but "popup.html" means the extension's own page
    _openWindowsOnTheirPages() {
        const create = this.host.ctx.router.handlers.get('windows.create');
        const open = create.callback;
        create.callback = async (event, details) => {
            const urls = [details?.url || []].flat().map((url) => {
                const full = URL.canParse(url, event.extension.url) ? new URL(url, event.extension.url).href : '';
                if (!full || /^chrome:/.test(full) || isBlockedProtocol(full))
                    throw new Error(`Invalid url: "${url}".`);
                return full;
            });
            if (!details?.incognito)
                return open(event, { ...details, url: urls });
            // extensions don't see private windows, so open it but don't describe it
            this.browser.openWindow({ urls, private: true });
            return null;
        };
    }

    // starting a worker per event is where Electron crashed (ext-worker-guard.js)
    // extension pages keep the library's own delivery, it never starts a worker
    _deliverThroughGuard() {
        const { router } = this.host.ctx;
        const send = router.sendEvent.bind(router);
        workerGuard.watchQuit();
        router.sendEvent = (target, name, ...args) => {
            const all = router.listeners.get(name);
            if (workerGuard.stopped() || !all?.length)
                return;
            for (const { type, extensionId } of all) {
                if (type === 'service-worker' && (!target || target === extensionId))
                    workerGuard.deliver(this.session, extensionId, `crx-${name}`, args);
            }
            const pages = all.filter(l => l.type !== 'service-worker');
            if (!pages.length)
                return;
            router.listeners.set(name, pages);
            try { send(target, name, ...args); }
            finally { router.listeners.set(name, all); }
        };
    }

    _rememberMissingApps() {
        const { runtime } = this.host.api;
        const connect = this.host.ctx.router.handlers.get('runtime.connectNative');
        const open = connect.callback;
        connect.callback = (event, connectionId, application, ...rest) => nativeHosts.connect(
            `${event?.extension?.id}|${application}`,
            async () => {
                await open(event, connectionId, application, ...rest);
                const connection = runtime.hostMap[connectionId];
                return { settled: Promise.resolve(connection?.ready).then(() => !!connection?.connected) };
            },
            () => event.sender.send(`crx-native-msg-${connectionId}-disconnect`),
        );
    }
}

function menuRowFrom(item) {
    if (item.type === 'separator')
        return { type: 'separator' };
    return {
        label: item.label,
        enabled: item.enabled,
        ...(item.icon && !item.icon.isEmpty() ? { icon: item.icon, iconUrl: item.icon.toDataURL() } : {}),
        ...(item.submenu ? { submenu: item.submenu.items.map(menuRowFrom) } : { click: () => item.click() }),
    };
}

function attach(session, browser, make) {
    const library = new Library(session, browser, make);
    bySession.set(session, library);
    return library;
}

// the library's icon handler, except it picks the library the tab belongs to and falls back
// to the extension's icon. an MV3 setIcon({ imageData }) gets dropped, which left a grey letter
function serveIcons(session) {
    const { session: sessions, webContents } = require('electron');
    if (session.protocol.isProtocolHandled('crx'))
        session.protocol.unhandle('crx');
    session.protocol.handle('crx', async (request) => {
        let url;
        try { url = new URL(request.url); }
        catch { return new Response('Invalid URL', { status: 404 }); }
        const partition = url.searchParams.get('partition') || '_self';
        const own = libraryFor(partition === '_self' ? session : sessions.fromPartition(partition));
        if (!own?.has('toolbar icons'))
            return new Response(null, { status: 404 });
        const page = webContents.fromId(Number(url.searchParams.get('tabId')) || -1);
        const theirs = (page && libraryFor(page.session)) || own;
        const icon = await theirs.host.api.browserAction.handleCRXRequest(request);
        if (icon.status === 200 || !url.searchParams.has('tabId'))
            return icon;
        log.debug('ext-library', 'no icon for this tab, using the extension\'s', url.pathname);
        url.searchParams.delete('tabId');
        return own.host.api.browserAction.handleCRXRequest(new Request(url.href));
    });
}

module.exports = { attach, of: libraryFor, serveIcons, missingParts };
