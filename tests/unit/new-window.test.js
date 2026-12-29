'use strict';
/**
 * Opening a window (createWindow in features/window-manager.js): its size, what
 * it listens for and in which order, what it opens on, and what closing it saves.
 */
const { EventEmitter } = require('events');

const LISTENS = [
    'window swipe', 'window app-command', 'window system-context-menu', 'hook 161',
    'window maximize', 'window unmaximize', 'window enter-full-screen', 'window leave-full-screen', 'window ready-to-show',
    'load', 'timer 3000', 'window resize', 'window move', 'window close', 'window focus',
    'new Tabs', 'new Shortcuts', 'page context-menu', 'page did-finish-load', 'window closed', 'windowOpenHandler',
];

module.exports = ({ test, assert, root, path, electronStub }) => {
    const at = (file) => require.resolve(path.join(root, file));
    const AREA = { x: 0, y: 0, width: 1920, height: 1040 };

    /** Run `body(kit)` with a WindowManager whose windows, tabs and timers are stand-ins. */
    function withManager(body, { settings = {}, saved = [], locked = false } = {}) {
        const did = [], timers = [];
        class Page extends EventEmitter {
            on(event, fn) { did.push(`page ${event}`); return super.on(event, fn); }
            once(event, fn) { did.push(`page ${event}`); return super.on(event, fn); }
            send(...args) { did.push(['send', ...args].join(' ')); }
            isDestroyed() { return false; }
            isLoading() { return false; }
            focus() { did.push('focus chrome'); }
            setWindowOpenHandler(fn) { did.push('windowOpenHandler'); this.open = fn; }
        }
        class BrowserWindow extends EventEmitter {
            static getFocusedWindow() { return BrowserWindow.focused || null; }
            static getAllWindows() { return []; }
            constructor(options) {
                super();
                Object.assign(this, { options, webContents: new Page(), bounds: { x: options.x ?? 50, y: options.y ?? 50, width: options.width, height: options.height } });
            }
            on(event, fn) { did.push(`window ${event}`); return super.on(event, fn); }
            once(event, fn) { did.push(`window ${event}`); return super.on(event, fn); }
            hookWindowMessage(id) { did.push(`hook ${id}`); }
            loadFile() { did.push('load'); }
            isDestroyed() { return false; }
            isVisible() { return false; }
            isMaximized() { return false; }
            isFullScreen() { return false; }
            isMinimized() { return false; }
            getNormalBounds() { return this.bounds; }
            getBounds() { return this.bounds; }
            getContentBounds() { return this.bounds; }
            show() { did.push('show'); }
            showInactive() { did.push('show inactive'); }
            maximize() { did.push('maximize'); }
            setFullScreen(on) { did.push(`full screen ${on}`); }
            focus() { did.push('focus window'); }
        }
        class Tabs {
            constructor(window, history, persistence, options) {
                did.push('new Tabs');
                Object.assign(this, { options, records: new Map(), folders: [], activeTabIndex: -1, spaceId: options.space, isPrivateWindow: options.private });
            }
            setShortcuts() { } setWindowManager() { }
            tab(i) { return this.records.get(i); }
            add(url) { const i = this.records.size; this.records.set(i, { url, workspace: this.spaceId }); return i; }
            createTab(_from, front, priv) { did.push(`tab front=${front} private=${priv}`); return this.add(''); }
            loadUrl(i, url) { did.push(`go ${i} ${url}`); }
            showTab(i) { did.push(`show tab ${i}`); this.activeTabIndex = i; }
            openInternalPage(page) { did.push(`open ${page}`); }
            broadcastFolders() { did.push(`folders ${this.folders.length} next ${this._folderSeq}`); }
            tabsInSpace(space) { return [...this.records].filter(([, r]) => r.workspace === space).map(([i]) => i); }
            buildSerializableState() { return 'state'; }
            stopSaving() { did.push('stop saving'); }
            windowClosed() { did.push('tabs closed'); }
        }
        const stubs = {
            'features/tabs.js': Tabs,
            'features/shortcuts.js': class { constructor() { did.push('new Shortcuts'); } registerAllShortcuts() { did.push('shortcuts on'); } unregisterAllShortcuts() { did.push('shortcuts off'); } },
            'features/space-lock.js': { safeSpace: (id) => (locked ? '1' : id), isOpen: () => !locked },
            'features/theme-runtime.js': { captionOverlay: () => 'caption', groundOf: () => '#123456', syncNativeTheme() { did.push('native theme'); }, repaintAll() { did.push('repaint'); } },
            'features/popup-dismiss.js': { dismissAll() { } },
            'features/overlay-menu.js': { popup: () => true, hide() { } },
            'features/startup-trace.js': { done() { did.push('launch time'); } },
            'features/recently-closed.js': { recordWindow() { did.push('recently closed'); } },
            'features/session-recovery.js': { record: (id, state) => did.push(`recovery ${id} ${state}`) },
        };
        const undo = [];
        const swap = (object, key, value) => {
            const had = Object.getOwnPropertyDescriptor(object, key);
            object[key] = value;
            undo.push(() => { if (had) Object.defineProperty(object, key, had); else delete object[key]; });
        };
        swap(electronStub, 'BrowserWindow', BrowserWindow);
        swap(electronStub, 'webContents', { getFocusedWebContents: () => null });
        swap(electronStub, 'screen', { getDisplayMatching: () => ({ workArea: AREA }), getAllDisplays: () => [{ workArea: AREA }], getPrimaryDisplay: () => ({ workArea: AREA }), getCursorScreenPoint: () => ({ x: 480, y: 70 }) });
        swap(global, 'setTimeout', (fn, ms) => { did.push(`timer ${ms}`); timers.push(fn); return timers.length; });
        for (const [file, exports] of Object.entries(stubs))
            swap(require.cache, at(file), { id: at(file), filename: at(file), loaded: true, exports });
        const id = at('features/window-manager.js');
        swap(require.cache, id, undefined);
        delete require.cache[id];
        try {
            const WindowManager = require(id);
            const windowManager = new WindowManager();
            windowManager.cachedPersistence = {
                get: (key) => settings[key], set: (key) => did.push(`set ${key}`),
                hasState: () => saved.length > 0, loadAllWindowStates: () => structuredClone(saved),
                saveWindowState: (i) => did.push(`save window ${i}`), forgetWindowState: (i) => did.push(`forget window ${i}`),
                flushStateSync: () => did.push('flush'), freeze: () => did.push('freeze'),
            };
            windowManager.historyFor = (space) => `history ${space}`;
            windowManager._addSavedTabs = (tabs, rows) => rows.map((row) => { const i = tabs.add(row.url); Object.assign(tabs.tab(i), { workspace: row.workspace || '1' }); return i; });
            /** Open a window; `loaded` lets its chrome finish loading. */
            const open = (args = [], loaded = true) => {
                did.length = 0;
                const windowRecord = windowManager.createWindow(...args);
                if (loaded) { did.length = 0; windowRecord.window.webContents.emit('did-finish-load'); }
                return windowRecord;
            };
            return body({ windowManager, did, timers, open, BrowserWindow });
        }
        finally { undo.reverse().forEach((fn) => fn()); }
    }
    /** What a window opened with `options` does once its chrome has loaded. */
    const opensOn = (options, more) => withManager(({ open, did }) => { open([800, 600, options]); return [...did]; }, more);
    const READY = ['shortcuts on', 'repaint'];

    test('a window listens in one fixed order', () => {
        if (process.platform !== 'win32') return;
        withManager(({ open, did }) => {
            open([], false);
            assert.deepStrictEqual(did.filter((d) => LISTENS.includes(d)), LISTENS);
            assert.deepStrictEqual(did.filter((d) => /^(window|page|hook|timer|new) /.test(d) && !LISTENS.includes(d)), []);
        });
    });

    test('a right-click on the title area is handed to the chrome where the pointer is', () => {
        withManager(({ open, did }) => {
            const { window } = open([800, 600]);
            window.bounds = { x: 400, y: 50, width: 800, height: 600 };
            const sent = [];
            window.webContents.send = (...args) => sent.push(args);
            let stopped = false;
            window.emit('system-context-menu', { preventDefault() { stopped = true; } }, { x: 120, y: 30 });
            assert.strictEqual(stopped, true, 'not the system\'s menu');
            assert.deepStrictEqual(sent, [['chrome-context-menu', { x: 80, y: 20 }]]);
        });
    });

    test('an address the chrome opens gets a window on that address', () => {
        withManager(({ windowManager, open }) => {
            const asked = [];
            const ask = (options, url) => {
                const { window } = open([800, 600, options]);
                windowManager.createWindow = (w, h, o) => asked.push(o);
                assert.deepStrictEqual(window.webContents.open({ url }), { action: 'deny' });
                delete windowManager.createWindow;
            };
            ask({}, 'https://a.example/');
            ask({ private: true }, 'https://a.example/');
            ask({}, 'about:blank');
            assert.deepStrictEqual(asked, [{ url: 'https://a.example/', private: false }, { url: 'https://a.example/', private: true }, {}]);
        });
    });

    test('a window\'s size: as saved, else as asked, else beside the last one', () => {
        const size = (o) => [o.x, o.y, o.width, o.height];
        withManager(({ open, BrowserWindow }) => {
            const first = open([1000, 700]).window;
            assert.deepStrictEqual(size(first.options), [undefined, undefined, 1000, 700]);
            first.bounds = { x: 100, y: 80, width: 900, height: 650 };
            first.emit('focus');
            const second = open([1000, 700]).window;
            assert.deepStrictEqual(size(second.options), [124, 104, 900, 650], 'cascaded from the last focused');
            BrowserWindow.focused = first;
            first.bounds = { x: 1300, y: 80, width: 900, height: 650 };
            assert.deepStrictEqual(size(open([1000, 700]).window.options), [0, 0, 900, 650], 'starts over at the corner');
        }, { settings: {} });
        withManager(({ open }) => {
            assert.deepStrictEqual(size(open().window.options), [10, 20, 1100, 800]);
        }, { settings: { windowState: { normalBounds: { x: 10, y: 20, width: 1100, height: 800 } } } });
        withManager(({ open }) => {
            assert.deepStrictEqual(size(open().window.options), [30, 40, 1200, 700]);
        }, { settings: { windowBounds: { x: 30, y: 40, width: 1200, height: 700 } } });
    });

    test('a window shows once it has painted, as it was left', () => {
        const shows = (settings, options) => withManager(({ open, did }) => {
            const { window } = open([800, 600, options], false);
            assert.strictEqual(window.options.show, false);
            did.length = 0;
            window.emit('ready-to-show');
            return [...did];
        }, { settings });
        assert.deepStrictEqual(shows({}), ['show', 'launch time']);
        assert.deepStrictEqual(shows({ windowState: { isMaximized: true } }), ['maximize', 'show', 'launch time']);
        assert.deepStrictEqual(shows({ windowState: { isMaximized: true, isFullScreen: true } }), ['full screen true', 'show', 'launch time']);
        assert.deepStrictEqual(shows({}, { inactive: true }), ['show inactive', 'launch time']);
        assert.deepStrictEqual(shows({}, { deferShow: true }), []);
        for (const [options, late] of [[{}, ['show']], [{ deferShow: true }, []]])
            withManager(({ open, did, timers }) => {
                open([800, 600, options], false);
                did.length = 0;
                timers[0]();
                assert.deepStrictEqual(did, late, 'a chrome that never paints');
            });
    });

    test('a window opens on what it was opened for', () => {
        assert.deepStrictEqual(opensOn({}), ['open home', ...READY]);
        assert.deepStrictEqual(opensOn({ private: true }), ['send set-private-window true', 'open home', ...READY]);
        assert.deepStrictEqual(opensOn({ url: 'https://a.example/' }), ['tab front=true private=false', 'go 0 https://a.example/', ...READY]);
        assert.deepStrictEqual(opensOn({ urls: ['https://a.example/', 'https://b.example/'], private: true }), [
            'send set-private-window true', 'tab front=true private=true', 'go 0 https://a.example/',
            'tab front=false private=true', 'go 1 https://b.example/', 'show tab 0', ...READY,
        ]);
        assert.deepStrictEqual(opensOn({ takeTab: () => true, url: 'https://a.example/' }), READY);
        assert.deepStrictEqual(opensOn({ takeTab: () => false, url: 'https://a.example/' }).slice(0, 2), ['tab front=true private=false', 'go 0 https://a.example/']);
    });

    test('the first window takes back last session, the next ones do not', () => {
        const saved = [
            { profile: '1', activeWorkspace: '2', activeIndex: 2, folders: [{ id: 'f4' }], tabs: [{ url: 'https://a.example/' }, { url: 'newtab' }, { url: 'https://b.example/', workspace: '2' }, { url: 'https://c.example/', workspace: '2' }] },
            { profile: '1', tabs: [{ url: 'https://d.example/' }] },
        ];
        withManager(({ windowManager, open, did }) => {
            const windowRecord = open();
            assert.deepStrictEqual(did, ['folders 1 next 5', 'show tab 2', 'timer 400', ...READY]);
            assert.deepStrictEqual([...windowRecord.tabs.records.values()].map((r) => r.url), ['https://a.example/', 'https://b.example/', 'https://c.example/']);
            assert.deepStrictEqual([windowRecord.spaceId, windowRecord.tabs.spaceId, windowRecord.tabs.history], ['2', '2', 'history 2']);
            assert.strictEqual(windowManager.restored, true);
            open();
            assert.deepStrictEqual(did, ['open home', ...READY]);
        }, { saved });
        assert.deepStrictEqual(opensOn({ space: '3' }, { saved }), ['open home', ...READY], 'saved in another space');
        withManager(({ open }) => assert.strictEqual(open().spaceId, '1'), { saved, locked: true });
        assert.deepStrictEqual(opensOn({ restoreState: { profile: '1', tabs: [{ url: 'https://e.example/' }] } }), ['folders 0 next undefined', 'show tab 0', ...READY]);
    });

    test('closing the last window saves the session, closing one of several forgets it', () => {
        const save = (d) => !/^(set|focus|timer|show$)/.test(d);
        withManager(({ windowManager, open, did }) => {
            const [a, b] = [open(), open()];
            a.tabs.add('https://a.example/');
            b.tabs.add('https://b.example/');
            did.length = 0;
            b.window.emit('close');
            assert.deepStrictEqual(did.filter(save), ['recently closed', 'stop saving', 'forget window 1', 'recovery 1 null']);
            did.length = 0;
            b.window.emit('closed');
            assert.deepStrictEqual(did.filter(save), ['shortcuts off', 'tabs closed']);
            assert.ok(did.includes('focus window'), 'the window left comes forward');
            assert.deepStrictEqual([...windowManager.windows.keys()], [0]);
            did.length = 0;
            a.window.emit('close');
            assert.deepStrictEqual(did.filter(save), ['save window 0', 'flush', 'freeze']);
        });
        withManager(({ windowManager, open, did }) => {
            const a = open();
            did.length = 0;
            a.window.emit('close');
            assert.deepStrictEqual(did.filter(save), [], 'nothing open, nothing to save');
            a.tabs.add('https://a.example/');
            windowManager._quitting = true;
            a.window.emit('close');
            assert.deepStrictEqual(did.filter(save), [], 'quitting has saved it already');
        });
    });
};
