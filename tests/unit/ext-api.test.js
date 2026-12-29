'use strict';
/**
 * The chrome.* APIs this browser adds for extensions (ipc/ext-api/): which
 * channels exist, that each asks the caller's manifest first, and what
 * chrome.bookmarks answers. The handlers are driven as an extension page would
 * drive them, over a stand-in ipcMain.
 */
const EXT = 'abcdefghijklmnopabcdefghijklmnop';

const CHANNELS = [
    'ext:bookmarks.create', 'ext:bookmarks.get', 'ext:bookmarks.getChildren', 'ext:bookmarks.getRecent',
    'ext:bookmarks.getSubTree', 'ext:bookmarks.getTree', 'ext:bookmarks.move', 'ext:bookmarks.remove',
    'ext:bookmarks.search', 'ext:bookmarks.update',
    'ext:contextMenus.update',
    'ext:devtools.createPanel', 'ext:devtools.eval', 'ext:devtools.reload',
    'ext:dnr.getAvailableStaticRuleCount', 'ext:dnr.getEnabledRulesets', 'ext:dnr.getMatchedRules',
    'ext:dnr.getRules', 'ext:dnr.isRegexSupported', 'ext:dnr.testMatchOutcome',
    'ext:dnr.updateEnabledRulesets', 'ext:dnr.updateRules',
    'ext:getMediaStreamId',
    'ext:history.addUrl', 'ext:history.deleteAll', 'ext:history.deleteRange', 'ext:history.deleteUrl',
    'ext:history.getVisits', 'ext:history.search',
    'ext:identity.launchWebAuthFlow',
    'ext:proxy.clear', 'ext:proxy.get', 'ext:proxy.set',
    'ext:sidePanel.getOptions', 'ext:sidePanel.open', 'ext:sidePanel.setOptions', 'ext:sidePanel.setPanelBehavior',
    'ext:windows.getAll', 'ext:windows.getCurrent',
];
// The permission each API asks for. Not listed: windows needs none, devtools goes
// by its sender, and contextMenus asks only where the menu library is running.
const PERMISSION = {
    bookmarks: 'bookmarks', history: 'history', dnr: 'declarativeNetRequest',
    identity: 'identity', proxy: 'proxy', sidePanel: 'sidePanel', getMediaStreamId: 'tabCapture',
};

module.exports = ({ test, assert, root, path }) => {
    const resolve = (rel) => require.resolve(path.join(root, rel));

    /** The registered handlers, for an extension whose manifest asks for `permissions`. */
    function setUp(permissions = [], { bookmarks = [], windows = [] } = {}) {
        const stubs = {
            'features/extensions': { setGapHandlers() { }, onChanged() { } },
        };
        const fresh = [...Object.keys(stubs), 'features/ext-events', 'ipc/extensions',
            ...['index', 'windows', 'tab-capture', 'history', 'bookmarks', 'devtools'].map((name) => `ipc/ext-api/${name}`)].map((rel) => [resolve(rel), require.cache[resolve(rel)]]);
        for (const [id] of fresh) delete require.cache[id];
        for (const [rel, exports] of Object.entries(stubs))
            require.cache[resolve(rel)] = { id: resolve(rel), filename: resolve(rel), loaded: true, exports };
        const handlers = new Map();
        const twice = [];
        const calls = [];
        const store = {
            getAll: async () => bookmarks,
            ...Object.fromEntries(['add', 'addFolder', 'addFolderInto', 'moveIntoFolder', 'moveOutOfFolder', 'updateById', 'removeById']
                .map((name) => [name, async (...args) => { calls.push([name, ...args]); return 'new-id'; }])),
        };
        const windowManager = {
            windows: new Map(windows.map((w, i) => [i, w])),
            getAllWindows: () => windows,
            getMostRecentlyFocusedWindow: () => windows[0] || null,
            getPrimaryWindow: () => windows[0] || null,
            getWindowByWebContents: () => null,
            spaceIdOf: () => '1',
            bookmarksFor: () => store,
            historyFor: () => ({ loadHistory: async () => [] }),
        };
        try {
            require(resolve('ipc/extensions')).register({
                handle: (channel, fn) => { if (handlers.has(channel)) twice.push(channel); handlers.set(channel, fn); },
                on() { },
            }, { windowManager });
        }
        finally {
            for (const [id, had] of fresh) { if (had) require.cache[id] = had; else delete require.cache[id]; }
        }
        // The caller's own session holds its manifest, as in the browser.
        const session = { extensions: { getExtension: () => ({ manifest: { permissions } }) } };
        return {
            handlers, twice, calls,
            call: async (channel, args, origin = `chrome-extension://${EXT}`) => handlers.get(channel)({ senderFrame: { origin }, sender: { session } }, args),
        };
    }

    const BOOKMARKS = [
        { id: 1, type: 'bookmark', title: 'One', url: 'https://one.example/', addedAt: 10 },
        { id: 2, type: 'divider' },
        {
            id: 3, type: 'folder', title: 'Fold', addedAt: 30, children: [
                { id: 4, type: 'bookmark', title: 'Inner', url: 'https://inner.example/', addedAt: 40 },
                { id: 5, type: 'divider' },
                { id: 6, type: 'bookmark', url: 'https://untitled.example/' },
            ],
        },
    ];
    const ONE = { id: '1', parentId: '1', index: 0, title: 'One', dateAdded: 10, url: 'https://one.example/' };
    const INNER = { id: '4', parentId: '3', index: 0, title: 'Inner', dateAdded: 40, url: 'https://inner.example/' };
    const UNTITLED = { id: '6', parentId: '3', index: 1, title: '', dateAdded: 0, url: 'https://untitled.example/' };
    const FOLD = { id: '3', parentId: '1', index: 1, title: 'Fold', dateAdded: 30, children: [INNER, UNTITLED], dateGroupModified: 30 };
    const BAR = { id: '1', parentId: '0', index: 0, title: 'Bookmarks Bar', children: [ONE, FOLD] };

    test('extension APIs: every channel is there, once', () => {
        const { handlers, twice } = setUp();
        assert.deepStrictEqual([...handlers.keys()].filter((c) => c.startsWith('ext:')).sort(), CHANNELS);
        assert.deepStrictEqual(twice, []);
    });

    test('extension APIs: a web page is refused on every channel', async () => {
        const { call } = setUp(Object.values(PERMISSION));
        for (const channel of CHANNELS)
            await assert.rejects(call(channel, {}, 'https://evil.example'), /not an extension context/, channel);
    });

    test('extension APIs: each asks for its permission', async () => {
        const { call } = setUp([]);
        for (const channel of CHANNELS) {
            const perm = PERMISSION[channel.slice(4).split('.')[0]];
            if (perm)
                await assert.rejects(call(channel, { url: 'https://x.example/' }), new RegExp(`'${perm}`), channel);
        }
    });

    test('chrome.bookmarks: the tree and the ways to read it', async () => {
        const { call } = setUp(['bookmarks'], { bookmarks: BOOKMARKS });
        const ROOT = { id: '0', title: '', children: [BAR] };
        assert.deepStrictEqual(await call('ext:bookmarks.getTree'), [ROOT]);
        assert.deepStrictEqual(await call('ext:bookmarks.getSubTree', { id: '0' }), [ROOT]);
        assert.deepStrictEqual(await call('ext:bookmarks.getSubTree', { id: 3 }), [FOLD]);
        assert.deepStrictEqual(await call('ext:bookmarks.getSubTree', { id: 'gone' }), []);
        assert.deepStrictEqual(await call('ext:bookmarks.get', { id: ['4', 'gone', '1'] }), [INNER, BAR]);
        assert.deepStrictEqual(await call('ext:bookmarks.getChildren', { id: '0' }), [BAR]);
        assert.deepStrictEqual(await call('ext:bookmarks.getChildren', { id: '1' }), [ONE, FOLD]);
        assert.deepStrictEqual(await call('ext:bookmarks.getChildren', { id: '4' }), []);
        assert.deepStrictEqual(await call('ext:bookmarks.getRecent', { count: 2 }), [INNER, ONE]);
        assert.deepStrictEqual(await call('ext:bookmarks.search', { query: 'INNER' }), [INNER]);
        assert.deepStrictEqual(await call('ext:bookmarks.search', { query: { query: 'bookmarks bar' } }), []);
    });

    test('chrome.bookmarks: writes reach the right place in the store', async () => {
        const { call, calls } = setUp(['bookmarks'], { bookmarks: BOOKMARKS });
        await call('ext:bookmarks.create', { bookmark: { title: 'One', url: 'https://one.example/', parentId: '3' } });
        await call('ext:bookmarks.create', { bookmark: { title: 'Top', parentId: '1' } });
        await call('ext:bookmarks.create', { bookmark: { title: 'Deep', parentId: '3' } });
        await call('ext:bookmarks.update', { id: 4, changes: { title: 'x' } });
        await call('ext:bookmarks.move', { id: 4, dest: { parentId: '1' } });
        await call('ext:bookmarks.move', { id: 4, dest: { parentId: '3' } });
        await call('ext:bookmarks.remove', { id: 4 });
        assert.deepStrictEqual(calls, [
            ['add', 'https://one.example/', 'One', null], ['moveIntoFolder', 1, '3'],
            ['addFolder', 'Top'], ['addFolderInto', 'Deep', '3'],
            ['updateById', '4', { title: 'x' }],
            ['moveOutOfFolder', '4', null, null], ['moveIntoFolder', '4', '3'],
            ['removeById', '4'],
        ]);
    });

    test('chrome.history: what you delete is told to workers that may know, and a gone worker is forgotten', () => {
        const extEvents = require(path.join(root, 'features/ext-events'));
        const lifecycle = require(path.join(root, 'features/lifecycle'));
        const worker = (permissions, gone = false) => ({
            heard: [], isDestroyed: () => gone, scope: `chrome-extension://${EXT}/`, send(...args) { this.heard.push(args); },
            session: { extensions: { getExtension: () => ({ manifest: { permissions } }) } },
        });
        const may = worker(['history']), mayNot = worker([]), elsewhere = worker(['history']), gone = worker(['history'], true);
        for (const [sw, space] of [[may, '7'], [mayNot, '7'], [elsewhere, '8'], [gone, '9']])
            extEvents.addWorker(sw, space);
        lifecycle.emit('history-removed', { allHistory: false, urls: ['https://a.example/'], spaceId: '7' });
        assert.deepStrictEqual(may.heard, [['ext:history.visitRemoved', { allHistory: false, urls: ['https://a.example/'] }]]);
        assert.deepStrictEqual([mayNot.heard, elsewhere.heard, gone.heard], [[], [], []]);
        const spaces = extEvents.activeSpaceIds();
        assert.deepStrictEqual(['7', '8', '9'].map((id) => spaces.has(id)), [true, true, false]);
        for (const sw of [may, mayNot, elsewhere])
            sw.isDestroyed = () => true;
        extEvents.historyRemoved({ allHistory: true, urls: [] });
    });

    test('chrome.windows: private windows are not told of', async () => {
        const win = (id) => ({
            id, isDestroyed: () => false, getPosition: () => [5, 6], getSize: () => [800, 600], isMinimized: () => false,
            isMaximized: () => id === 2, isFullScreen: () => false, isFocused: () => id === 1, isAlwaysOnTop: () => false,
        });
        const { call } = setUp([], { windows: [{ window: win(1), private: true }, { window: win(2) }] });
        const TWO = {
            id: 2, focused: false, top: 6, left: 5, width: 800, height: 600, incognito: false, type: 'normal',
            state: 'maximized', alwaysOnTop: false, tabs: [], sessionId: 'default',
        };
        assert.deepStrictEqual(await call('ext:windows.getAll'), [TWO]);
        assert.deepStrictEqual(await call('ext:windows.getCurrent'), TWO);
    });
};
