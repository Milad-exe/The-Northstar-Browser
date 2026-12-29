'use strict';
/**
 * How a new tab's page view is built (features/tabs.js): with which session,
 * and in which order it is placed, loaded and handed to extensions.
 */
module.exports = ({ test, assert, root, path, electronStub }) => {
    const at = (file) => require.resolve(path.join(root, file));
    const steps = [];

    class View {
        constructor({ webPreferences }) {
            this.prefs = webPreferences;
            steps.push('view');
            const step = (name) => (...args) => { steps.push([name, ...args].join(' ')); };
            this.webContents = {
                setWebRTCIPHandlingPolicy: step('webrtc'), loadURL: step('load'), setUserAgent: () => steps.push('user agent'),
                on: (event) => steps.push(`on ${event}`), ipc: { on() { } }, isDestroyed: () => false, session: webPreferences.session,
            };
            this.setVisible = step('visible');
        }
        setBorderRadius() { steps.push('corners'); }
        setBounds() { steps.push('bounds'); }
        setBackgroundColor() { steps.push('ground'); }
    }

    /** features/tabs.js on the views above; the cached copy is put back. */
    function loadTabs() {
        const id = at('features/tabs.js');
        const cached = require.cache[id];
        delete require.cache[id];
        electronStub.WebContentsView = View;
        try { return require(id); }
        finally {
            delete electronStub.WebContentsView;
            if (cached) require.cache[id] = cached;
            else delete require.cache[id];
        }
    }
    const Tabs = loadTabs();

    /** Run `make` against a window in space 1; what it did, and the tab it made. */
    function build(make, more = {}) {
        const swaps = [
            ['features/spaces.js', 'sessionFor', (space) => `space ${space}`],
            ['features/containers.js', 'getSession', (id) => `container ${id}`],
            ['features/containers.js', 'colorFor', () => null],
            ['features/containers.js', 'meta', () => null],
            ['features/private-session.js', 'createTabSession', () => 'private'],
            ['features/extensions.js', 'addTab', () => steps.push('extensions')],
        ].map(([file, name, fake]) => {
            const mod = require(at(file));
            const own = Object.getOwnPropertyDescriptor(mod, name);
            mod[name] = fake;
            return () => { if (own) Object.defineProperty(mod, name, own); else delete mod[name]; };
        });
        const tabs = Object.assign(Object.create(Tabs.prototype), {
            records: new Map(), tabOrder: [], nextTabIndex: 0, activeTabIndex: -1, spaceId: '1', isPrivateWindow: false,
            mainWindow: { isDestroyed: () => false, contentView: { addChildView: () => steps.push('add') }, webContents: { send: (channel) => steps.push(`send ${channel}`) } },
            navigationHistory: { initializeTab: () => steps.push('history') },
            raiseFloatingViews: () => steps.push('raise'), getTabBounds: () => ({}), _pageRadius: () => 0,
            setupTabListeners: () => steps.push('listeners'), showTab: () => steps.push('show'),
            sendTabUpdate: () => steps.push('update'), _watchTitle: () => steps.push('title'), saveStateDebounced() { },
        }, more);
        steps.length = 0;
        try {
            const index = make(tabs);
            const { view, ...record } = tabs.tab(index);
            return { did: [...steps], view, record };
        }
        finally { swaps.forEach((undo) => undo()); }
    }

    test('a new tab loads its blank page before anything listens to it', () => {
        const { did, view, record } = build((t) => t.createTab());
        const index = (name) => { const i = did.indexOf(name); assert.ok(i >= 0, `${name} in ${did.join(', ')}`); return i; };
        const inOrder = ['view', 'corners', 'add', 'load about:blank', 'raise', 'user agent', 'ground', 'extensions', 'on context-menu', 'bounds', 'history', 'listeners', 'send tab-created', 'show', 'update', 'title'];
        assert.deepStrictEqual([...inOrder].sort((a, b) => index(a) - index(b)), inOrder);
        assert.ok(index('visible false') < index('history'), 'hidden until it is shown');
        assert.strictEqual(did.length, inOrder.length + 1, did.join(', '));
        assert.strictEqual(view.prefs.session, 'space 1');
        assert.deepStrictEqual([record.workspace, record.container, record.private], ['1', null, false]);
    });

    test('a new tab\'s view is set up as every page view is', () => {
        const { view } = build((t) => t.createTab());
        const { session, preload, ...prefs } = view.prefs;
        assert.deepStrictEqual(prefs, {
            autoplayPolicy: 'user-gesture-required', contextIsolation: true, nodeIntegration: false, scrollBounce: true, navigateOnDragDrop: true,
        });
        assert.strictEqual(path.normalize(preload), at('preload/preload.js'));
    });

    test('a private tab has a session of its own and no extensions', () => {
        for (const make of [(t) => t.createTab(null, true, true), (t) => t.createTab(null, true, true, '7')]) {
            const { did, view, record } = build(make);
            assert.strictEqual(view.prefs.session, 'private');
            assert.strictEqual(view.prefs.v8CacheOptions, 'none');
            assert.strictEqual(view.privateSession, 'private');
            assert.ok(did.includes('webrtc disable_non_proxied_udp'));
            assert.ok(!did.includes('extensions'));
            assert.deepStrictEqual([record.private, record.container, view.isPrivate], [true, null, true]);
        }
        const { view, record } = build((t) => t.createTab(), { isPrivateWindow: true });
        assert.deepStrictEqual([view.prefs.session, record.private], ['private', true]);
    });

    test('a tab in a container uses its session', () => {
        const { view, record } = build((t) => t.createTab(null, true, false, 7));
        assert.deepStrictEqual([view.prefs.session, view.containerId, record.container], ['container 7', '7', '7']);
    });

    test('a tab opened behind is muted and holds its media', () => {
        const { did, view } = build((t) => t.createTab(null, false));
        assert.ok(!did.includes('show'));
        assert.deepStrictEqual([view.mutedUntilShown, view.bgHoldMedia, view.webContents.audioMuted], [true, true, true]);
    });
};
