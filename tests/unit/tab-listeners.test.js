'use strict';
/**
 * What a window listens for on a page (features/tabs/listeners.js): the order
 * it listens in, which addresses a page may not open, and where its new tabs,
 * windows and popups go.
 */
const { EventEmitter } = require('events');

// Several events have more than one listener, and those run in this order.
const ORDER = [
    'on focus', 'on input-event',
    'on zoom-changed', 'on will-navigate', 'on will-redirect', 'on will-navigate', 'on did-navigate',
    'on did-create-window', 'windowOpenHandler', 'on devtools-open-url', 'on did-navigate-in-page',
    'on enter-html-full-screen', 'on leave-html-full-screen',
    'on render-process-gone', 'on unresponsive', 'on responsive', 'ipc ns:pong', 'on input-event',
    'on did-stop-loading', 'on did-fail-load', 'on found-in-page', 'on page-title-updated', 'on page-favicon-updated',
    'on console-message', 'on did-start-navigation', 'pageTint',
    'on did-start-loading', 'on dom-ready', 'on did-finish-load', 'on did-stop-loading',
    'on media-started-playing', 'on media-paused', 'on audio-state-changed', 'ipc page-dirty', 'ipc page-pip',
    'on media-capture-started', 'on did-navigate',
];

module.exports = ({ test, assert, root, path, tabsWith }) => {
    const listeners = require(path.join(root, 'features/tabs/listeners'));
    const { hooksOf } = require(path.join(root, 'features/tabs/live-page'));
    const turn = () => new Promise((r) => setImmediate(() => setImmediate(r)));

    /** Tab 3 of a window, listened to; `opened` is what the page's links led to. */
    function setUp(record = {}, more = {}) {
        const order = [];
        const wc = new EventEmitter();
        const on = wc.on.bind(wc);
        wc.on = (event, fn) => { order.push(`on ${event}`); return on(event, fn); };
        Object.assign(wc, {
            ipc: Object.assign(new EventEmitter()), isDestroyed: () => false, isLoading: () => false,
            getURL: () => 'https://site.example/', getTitle: () => 'Site',
            setWindowOpenHandler(fn) { order.push('windowOpenHandler'); wc.open = fn; },
        });
        const onIpc = wc.ipc.on.bind(wc.ipc);
        wc.ipc.on = (channel, fn) => { order.push(`ipc ${channel}`); return onIpc(channel, fn); };
        const view = { webContents: wc, getVisible: () => true };
        const opened = [];
        const tabs = tabsWith({ 3: { view, url: 'https://site.example/', ...record } }, {
            ...listeners, activeTabIndex: 3,
            mainWindow: { isDestroyed: () => false, webContents: { isDestroyed: () => false, send() { }, executeJavaScript: async () => { } } },
            pageTint: { attach() { order.push('pageTint'); } },
            getWindowRecord: () => ({}), _essentialPeek: () => false,
            createTab: (from, front, priv, container = null) => { opened.push({ tab: true, from, front, private: !!priv, container }); return 9; },
            loadUrl: (index, url) => { opened.push({ index, url }); },
            windowManager: { createWindow: (w, h, options) => { opened.push({ window: options }); } },
            ...more,
        });
        tabs.setupTabListeners(3, view);
        return { tabs, view, wc, order, opened };
    }
    const link = (wc, url, disposition, features = '') => wc.open({ url, disposition, features });
    const BAD = ['javascript:alert(1)', 'data:text/html,x', 'vbscript:x', 'JAVASCRIPT:alert(1)'];

    test('a page is listened to in one fixed order', () => {
        assert.deepStrictEqual(setUp().order, ORDER);
    });

    test('a page moving to another window takes none of this window\'s listeners', () => {
        const { view, wc } = setUp();
        hooksOf(view).release();
        assert.deepStrictEqual(wc.eventNames(), []);
        assert.deepStrictEqual(wc.ipc.eventNames(), []);
    });

    test('a page cannot navigate itself to an address that runs code', () => {
        const { wc } = setUp();
        const stopped = (event, url) => { let hit = false; wc.emit(event, { preventDefault() { hit = true; } }, url); return hit; };
        for (const event of ['will-navigate', 'will-redirect']) {
            for (const url of BAD)
                assert.strictEqual(stopped(event, url), true, `${event} ${url}`);
            for (const url of ['https://a.example/', 'mailto:a@b.example', 'about:blank', 'not an address'])
                assert.strictEqual(stopped(event, url), false, `${event} ${url}`);
        }
    });

    test('nor open one, or something that is no address, in a tab, window or popup', async () => {
        const { wc, opened } = setUp();
        for (const url of [...BAD, 'not an address'])
            for (const disposition of ['foreground-tab', 'background-tab', 'new-window', 'new-popup']) {
                assert.deepStrictEqual(link(wc, url, disposition), { action: 'deny' });
                wc.emit('devtools-open-url', {}, url);
            }
        await turn();
        assert.deepStrictEqual(opened, []);
    });

    test('a link opens where its click asked, as the tab it came from', async () => {
        const go = async (record, more, disposition) => {
            const { wc, opened } = setUp(record, more);
            assert.deepStrictEqual(link(wc, 'https://b.example/', disposition), { action: 'deny' });
            await turn();
            return opened;
        };
        const loaded = { index: 9, url: 'https://b.example/' };
        assert.deepStrictEqual(await go({}, {}, 'foreground-tab'), [{ tab: true, from: 3, front: true, private: false, container: null }, loaded]);
        assert.deepStrictEqual(await go({}, {}, 'background-tab'), [{ tab: true, from: 3, front: false, private: false, container: null }, loaded]);
        assert.deepStrictEqual(await go({ private: true }, {}, 'background-tab'), [{ tab: true, from: 3, front: false, private: true, container: null }, loaded]);
        assert.deepStrictEqual(await go({ container: '7' }, {}, 'background-tab'), [{ tab: true, from: 3, front: false, private: false, container: '7' }, loaded]);
        assert.deepStrictEqual(await go({}, {}, 'new-window'), [{ window: { url: 'https://b.example/', private: false } }]);
        assert.deepStrictEqual(await go({}, { isPrivateWindow: true }, 'new-window'), [{ window: { url: 'https://b.example/', private: true } }]);
    });

    test('a script link, which arrives as a blank address, opens nothing', async () => {
        const { wc, opened } = setUp();
        for (const disposition of ['foreground-tab', 'background-tab', 'new-window'])
            assert.deepStrictEqual(link(wc, 'about:blank', disposition), { action: 'deny' });
        await turn();
        assert.deepStrictEqual(opened, []);
        assert.strictEqual(link(wc, 'about:blank', 'new-popup').action, 'allow', 'a popup is filled in by its page');
    });

    test('a link that failed is a step in the tab\'s history; one the app was loading is in it already', () => {
        const added = [];
        const { wc, view } = setUp({}, { navigationHistory: { addEntry: (index, url) => added.push([index, url]) } });
        wc.loadFile = () => { };
        const fail = (code, url, main = true) => { wc.emit('did-fail-load', {}, code, 'x', url, main); return added.splice(0); };
        assert.deepStrictEqual(fail(-102, 'file:///gone.html'), [[3, 'file:///gone.html']]);
        assert.strictEqual(view.isNavigatingProgrammatically(), true, 'the error page is ours');
        assert.deepStrictEqual(fail(-102, 'file:///gone.html'), []);
        view.setNavigatingProgrammatically(false);
        assert.deepStrictEqual(fail(-3, 'file:///stopped.html'), [], 'stopped, not failed');
        assert.deepStrictEqual(fail(-102, 'file:///frame.html', false), []);
    });

    test('a real popup is let through, sandboxed', async () => {
        const { wc, opened } = setUp();
        const popup = {
            action: 'allow',
            overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } },
        };
        assert.deepStrictEqual(link(wc, 'https://b.example/', 'new-popup'), popup);
        assert.deepStrictEqual(link(wc, 'https://b.example/', 'foreground-tab', 'width=300'), popup);
        await turn();
        assert.deepStrictEqual(opened, []);
    });

    test('a link opened from the developer tools opens behind', async () => {
        const { wc, opened } = setUp({ private: true });
        wc.emit('devtools-open-url', {}, 'https://b.example/');
        await turn();
        assert.deepStrictEqual(opened, [{ tab: true, from: 3, front: false, private: true, container: null }, { index: 9, url: 'https://b.example/' }]);
    });
};
