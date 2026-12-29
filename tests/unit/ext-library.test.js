'use strict';
// The extension library as this browser uses it (features/ext-library.js), run
// against the INSTALLED electron-chrome-extensions on stand-in sessions, pages
// and windows: an update that moves a part we rely on fails here.
const EventEmitter = require('events');

module.exports = ({ test, assert, root, path, electronStub }) => {
    // The library copies electron's names when it loads: they must exist first.
    const windows = [];
    class MenuItem { constructor(o) { Object.assign(this, { type: 'normal', enabled: true }, o); this.click = () => o.click?.(); } }
    class Menu { constructor() { this.items = []; } append(i) { this.items.push(i); } }
    const extra = {
        ipcMain: new EventEmitter(), Menu, MenuItem,
        BaseWindow: { getAllWindows: () => [] }, BrowserWindow: { getAllWindows: () => windows, fromWebContents: () => null },
        nativeImage: { createFromPath: () => ({ resize() { return this; }, isEmpty: () => false, toDataURL: () => 'data:image/png;base64,aa' }) },
        webContents: { fromId: () => null }, session: {}, webFrameMain: {}, Notification: class { },
    };
    extra.ipcMain.handle = () => { };
    for (const [name, value] of Object.entries(extra))
        electronStub[name] ??= value;
    electronStub.app.isReady ??= () => true;
    const extLibrary = require(path.join(root, 'features/ext-library'));
    const { ElectronChromeExtensions } = require('electron-chrome-extensions');

    let ids = 700;
    class Page extends EventEmitter {
        constructor(session) { super(); this.id = ++ids; this.session = session; this.gone = false; }
        isDestroyed() { return this.gone; }
        isCurrentlyAudible() { return false; }
        isLoading() { return false; }
        getTitle() { return 't'; }
        getURL() { return `https://site.example/${this.id}`; }
        getType() { return 'webview'; }
        send() { }
        close() { this.gone = true; this.emit('destroyed'); }
    }
    class Win extends EventEmitter {
        constructor() { super(); this.id = ++ids; this.front = false; windows.push(this); }
        isDestroyed() { return false; }
        isFocused() { return this.front; }
        isAlwaysOnTop() { return false; }
        isMaximized() { return false; }
        isMinimized() { return false; }
        isFullScreen() { return false; }
        getPosition() { return [0, 0]; }
        getSize() { return [800, 600]; }
        getBounds() { return { x: 0, y: 0, width: 800, height: 600 }; }
    }
    function newSession() {
        const session = {
            extensions: new EventEmitter(), serviceWorkers: new EventEmitter(), cookies: new EventEmitter(),
            isPersistent: () => true, registerPreloadScript() { }, wakes: [], woken: [], running: {},
        };
        const worker = (scope) => ({ send: (channel, ...args) => session.woken.push([scope, channel, ...args]) });
        session.serviceWorkers.getAllRunning = () => session.running;
        session.serviceWorkers.getWorkerFromVersionID = (v) => (session.running[v] ? worker(session.running[v].scope) : null);
        session.serviceWorkers.startWorkerForScope = (scope) => {
            session.wakes.push(scope);
            return new Promise(r => { session.wake = () => r(worker(scope)); });
        };
        session.extensions.getAllExtensions = () => [];
        session.extensions.getExtension = (id) => (id === 'aaa' ? { id, name: 'Notes', path: root, manifest: { icons: { 16: 'i.png' } } } : null);
        return session;
    }
    function setup(session = newSession(), more = {}) {
        const asked = [];
        const library = extLibrary.attach(session, {
            openTab: () => { }, closeTab: () => { }, openWindow: () => { }, closeWindow: () => { }, popupOpened: () => { },
            selectTab: (page) => asked.push(page.id),
            clicked: (id, page) => asked.push(['clicked', id, page.id]),
            target: () => null, ...more,
        }, (options) => new ElectronChromeExtensions(options));
        const heard = [];
        library.host.ctx.router.sendEvent = (_to, name, ...args) => heard.push([name, ...args]);
        const call = (name, ...args) => library.host.ctx.router.handlers.get(name).callback({ type: 'frame', extension: { id: 'aaa' } }, ...args);
        const active = () => call('tabs.query', { active: true }).map(t => t.id);
        return { session, library, asked, heard, call, active };
    }

    test('the installed extension library still has every part we rely on', () => {
        assert.deepStrictEqual(extLibrary.missingParts(setup().library.host), {});
    });

    test('a part an update took away is named, with what stops working', () => {
        const { host } = setup().library;
        const api = { ...host.api, runtime: {} };
        assert.deepStrictEqual(extLibrary.missingParts({ ctx: host.ctx, api }), { 'looking for desktop apps': ['api.runtime.hostMap'] });
        const bare = extLibrary.missingParts({});
        assert.ok(bare['which tab is active'].includes('ctx.store.setActiveTab'));
        assert.ok(bare['toolbar buttons'].includes('ctx.router.handlers#browserAction.activate'));
    });

    test('the active tab is the one shown, not the last one opened', () => {
        const s = setup(), win = new Win();
        const shown = new Page(s.session), behind = new Page(s.session);
        s.library.addTab(shown, win);
        s.library.show(win, shown);
        s.heard.length = 0;
        s.library.addTab(behind, win);
        assert.deepStrictEqual(s.active(), [shown.id]);
        assert.deepStrictEqual(s.heard.map(h => h[0]), ['tabs.onCreated'], 'and nobody is told otherwise');
        s.library.show(win, behind);
        assert.deepStrictEqual(s.active(), [behind.id]);
        assert.deepStrictEqual(s.heard.at(-1), ['tabs.onActivated', { tabId: behind.id, windowId: win.id }]);
        const before = s.heard.length;
        s.library.show(win, behind);
        assert.strictEqual(s.heard.length, before, 'said once');
        assert.deepStrictEqual(s.asked, [], 'being told of tabs never switches the browser\'s');
    });

    test('over Settings or a private tab no tab is active; each window has its own', () => {
        const s = setup(), one = new Win(), two = new Win();
        const a = new Page(s.session), b = new Page(s.session);
        s.library.addTab(a, one);
        s.library.show(one, a);
        s.library.addTab(b, two);
        s.library.show(two, b);
        assert.deepStrictEqual(s.active().sort(), [a.id, b.id].sort());
        s.library.show(one, null);
        assert.deepStrictEqual(s.active(), [b.id]);
        s.library.addTab(new Page(s.session), one);
        assert.deepStrictEqual(s.active(), [b.id], 'a tab opened behind Settings is not active either');
    });

    test('an extension asking for a tab goes to the browser, which shows it', () => {
        const s = setup(), win = new Win(), a = new Page(s.session), b = new Page(s.session);
        for (const p of [a, b])
            s.library.addTab(p, win);
        s.library.show(win, a);
        s.library.host.api.tabs.onActivated(b.id);
        assert.deepStrictEqual(s.asked, [b.id]);
        assert.deepStrictEqual(s.active(), [a.id], 'until it is');
    });

    test('extensions of one session never see a tab signed in as another', () => {
        const s = setup(), win = new Win();
        s.library.host.ctx.store.addTab(new Page(newSession()), win);
        assert.deepStrictEqual(s.call('tabs.query', {}), []);
    });

    test('a tab that changes windows is still one tab, in its new window', () => {
        const s = setup(), from = new Win(), to = new Win(), page = new Page(s.session);
        s.library.addTab(page, from);
        s.library.show(from, page);
        s.library.moveTab(page, to);
        s.library.show(to, page);
        assert.deepStrictEqual(s.call('tabs.query', {}).map(t => [t.id, t.windowId, t.active]), [[page.id, to.id, true]]);
    });

    test('a window that lost its last tab is not listened to twice', () => {
        const s = setup(), win = new Win();
        for (let i = 0; i < 3; i++) {
            const page = new Page(s.session);
            s.library.addTab(page, win);
            page.close();
        }
        s.library.show(win, null);
        assert.strictEqual(win.listenerCount('focus'), 1);
    });

    test('toolbar buttons work on the page of their window, in its own session', () => {
        const work = setup(), win = new Win(), page = new Page(work.session);
        work.library.addTab(page, win);
        const to = { library: work.library, page, window: win };
        const main = setup(newSession(), { target: () => to });
        for (const s of [main, work])
            s.library.host.api.browserAction.getAction('aaa').title = 'Notes';
        work.library.host.api.browserAction.getAction('aaa').tabs[page.id] = { text: '3' };
        const state = main.call('browserAction.getState');
        assert.strictEqual(state.activeTabId, page.id);
        assert.deepStrictEqual(state.actions, [{ id: 'aaa', title: 'Notes', text: '3', tabs: {} }], 'with that tab\'s badge');
        const pressed = [];
        work.library.host.api.browserAction.activateClick = (d) => pressed.push(d.tabId);
        main.call('browserAction.activate', { eventType: 'click', extensionId: 'aaa', tabId: 5 });
        assert.deepStrictEqual(pressed, [page.id]);
        assert.deepStrictEqual(work.asked, [['clicked', 'aaa', page.id]]);
    });

    test('with no page to work on, a popup opens over the window and nothing else happens', () => {
        const win = new Win();
        let to = null;
        const s = setup(newSession(), { target: () => to });
        const press = () => s.call('browserAction.activate', { eventType: 'click', extensionId: 'aaa', tabId: 5 });
        const { store } = s.library.host.ctx, browserAction = s.library.host.api.browserAction, opened = [];
        browserAction.activateClick = () => opened.push(store.tabToWindow.get(store.getActiveTabOfCurrentWindow()));
        press();
        assert.deepStrictEqual(s.call('browserAction.getState'), { actions: [] }, 'a private window has no buttons');
        to = { library: s.library, page: null, window: win };
        press();
        assert.deepStrictEqual(opened, [], 'an extension without a popup is not told of a click');
        browserAction.getAction('aaa').popup = 'popup.html';
        press();
        assert.deepStrictEqual(opened, [win]);
        assert.strictEqual(store.getActiveTabOfCurrentWindow(), undefined, 'the stand-in is gone again');
        assert.deepStrictEqual(s.asked, [], 'no tab was granted');
    });

    test('chrome.windows.create opens the addresses it was given, its own files by name', async () => {
        const asked = [], win = new Win();
        const { library } = setup(newSession(), { openWindow: (options) => { asked.push(options); return win; } });
        const extension = { id: 'aaa', url: 'chrome-extension://aaa/' };
        const create = (details) => library.host.ctx.router.handlers.get('windows.create').callback({ type: 'frame', extension }, details);
        assert.strictEqual((await create({ url: 'popup.html', type: 'popup' })).id, win.id);
        await create({ url: ['https://a.example/x', '/b.html'] });
        await create({});
        await create();
        assert.strictEqual(await create({ url: 'https://a.example/', incognito: true }), null, 'a private window is not described');
        assert.deepStrictEqual(asked, [
            { urls: ['chrome-extension://aaa/popup.html'], private: false },
            { urls: ['https://a.example/x', 'chrome-extension://aaa/b.html'], private: false },
            { urls: [], private: false }, { urls: [], private: false },
            { urls: ['https://a.example/'], private: true },
        ]);
        for (const url of ['javascript:alert(1)', 'data:text/html,x', 'chrome://settings', 'http://'])
            await assert.rejects(create({ url }), /Invalid url/, url);
        assert.strictEqual(asked.length, 5);
    });

    test('right-click items of extensions become rows, and can be changed', () => {
        const s = setup(), win = new Win(), page = new Page(s.session);
        const params = { pageURL: 'https://site.example/', mediaType: 'none' };
        s.library.host.api.contextMenus.addContextItem('aaa', { id: 'one', title: 'Save page' });
        assert.deepStrictEqual(s.library.menuItems(page, params), [], 'not for a page extensions do not know');
        s.library.addTab(page, win);
        const [only] = s.library.menuItems(page, params);
        assert.strictEqual(only.label, 'Save page');
        assert.match(only.iconUrl, /^data:image/);
        only.click();
        assert.strictEqual(s.heard.at(-1)[0], 'contextMenus.onClicked');
        s.library.host.api.contextMenus.addContextItem('aaa', { id: 'two', title: 'Clip page' });
        const [group] = s.library.menuItems(page, params);
        assert.deepStrictEqual([group.label, group.submenu.map(r => r.label)], ['Notes', ['Save page', 'Clip page']]);
        s.library.updateMenuItem('aaa', 'two', { title: 'Clipped', enabled: false, id: 'x' });
        const changed = s.library.menuItems(page, params)[0].submenu[1];
        assert.deepStrictEqual([changed.label, changed.enabled], ['Clipped', false]);
        assert.throws(() => s.library.updateMenuItem('aaa', 'nope', {}), /Cannot find menu item/);
    });

    test('extension events: a running worker is messaged, starts coalesce, nothing after quit', async () => {
        const on = {}, saved = electronStub.app.on;
        const guardPath = require.resolve(path.join(root, 'features/ext-worker-guard'));
        const libraryPath = require.resolve(path.join(root, 'features/ext-library'));
        const kept = [guardPath, libraryPath].map(p => require.cache[p]);
        delete require.cache[guardPath];
        delete require.cache[libraryPath];
        electronStub.app.on = (name, fn) => { (on[name] ||= []).push(fn); };
        const session = newSession(), pages = [];
        const { host } = require(libraryPath).attach(session, {}, (o) => new ElectronChromeExtensions(o));
        electronStub.app.on = saved;
        [guardPath, libraryPath].forEach((p, i) => { if (kept[i]) require.cache[p] = kept[i]; });
        const { router } = host.ctx;
        router.listeners.set('tabs.onUpdated', [
            { type: 'service-worker', extensionId: 'aaa' },
            { type: 'frame', extensionId: 'bbb', host: { isDestroyed: () => false, send: (channel) => pages.push(channel) } },
        ]);
        router.sendEvent(undefined, 'tabs.onUpdated', 1);
        router.sendEvent(undefined, 'tabs.onUpdated', 2);
        assert.deepStrictEqual(session.wakes, ['chrome-extension://aaa/'], 'asleep: one start for both');
        assert.strictEqual(pages.length, 2, 'extension pages get theirs');
        session.wake();
        await new Promise(r => setTimeout(r, 0));
        assert.deepStrictEqual(session.woken.map(w => w[2]), [1, 2]);
        session.running = { 7: { scope: 'chrome-extension://aaa/' } };
        router.sendEvent('aaa', 'tabs.onUpdated', 3);
        assert.deepStrictEqual([session.wakes.length, session.woken.at(-1)[2], pages.length], [1, 3, 2]);
        assert.strictEqual(router.listeners.get('tabs.onUpdated').length, 2, 'nobody was unsubscribed');
        session.running = {};
        for (const fn of on['before-quit'])
            fn();
        router.sendEvent(undefined, 'tabs.onUpdated', 4);
        assert.deepStrictEqual([session.wakes.length, pages.length], [1, 2], 'nothing is delivered once quitting');
    });
};
