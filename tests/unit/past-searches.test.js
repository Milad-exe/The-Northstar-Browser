'use strict';
/**
 * Past searches: what is remembered, what is offered, and above all that
 * clearing history leaves none behind, in any space or any copy of a file.
 *
 * Every test has its own throwaway userData folder and a reversible stand-in
 * for the encryption, so no real profile or key is touched.
 */
const os = require('os');
const MARKED = 'sealed:';
const fakeEncryption = {
    encrypt: (s) => MARKED + Buffer.from(s, 'utf8').toString('base64'),
    decrypt: (s) => Buffer.from(s.slice(MARKED.length), 'base64').toString('utf8'),
    isEncrypted: (s) => s.startsWith(MARKED),
};
const DAY = 86400000;

module.exports = ({ test, assert, root, path, fs, electronStub }) => {
    const resolve = (rel) => require.resolve(path.join(root, rel));
    const FRESH = ['features/past-searches', 'features/history', 'features/json-store', 'features/window-manager'];

    /** The modules under test with a stand-in encryption, and a userData folder
     *  of their own. Other tests run between a test's awaits, so the shared
     *  stubs are only swapped while loading, and inside make(). */
    function setUp(spaces) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-past-test-'));
        const stubs = {
            'features/encryption': fakeEncryption,
            'features/crypto-worker': { encryptAsync: async (s) => fakeEncryption.encrypt(s), decryptAsync: async (s) => fakeEncryption.decrypt(s) },
            'features/spaces': { list: () => spaces.map((id) => ({ id })) },
        };
        const saved = [...FRESH, ...Object.keys(stubs)].map((rel) => [resolve(rel), require.cache[resolve(rel)]]);
        for (const [id] of saved) delete require.cache[id];
        for (const [rel, exports] of Object.entries(stubs)) {
            const id = resolve(rel);
            require.cache[id] = { id, filename: id, loaded: true, exports };
        }
        let modules;
        try { modules = FRESH.map((rel) => require(resolve(rel))); }
        finally {
            for (const [id, entry] of saved) {
                if (entry) require.cache[id] = entry;
                else delete require.cache[id];
            }
        }
        const [{ PastSearches, looksPrivate }, History, , WindowManager] = modules;
        /** Construct something whose files belong in this test's folder. */
        const make = (fn) => {
            const getPath = electronStub.app.getPath;
            electronStub.app.getPath = () => dir;
            try { return fn(); }
            finally { electronStub.app.getPath = getPath; }
        };
        return {
            dir, PastSearches, looksPrivate, History, WindowManager, make,
            files: () => fs.readdirSync(dir).sort(),
            /** Everything in the folder's files, unsealed, as one text. */
            contents: () => fs.readdirSync(dir).map((f) => fakeEncryption.decrypt(fs.readFileSync(path.join(dir, f), 'utf8'))).join('\n'),
        };
    }
    const alone = (name, fn, spaces = ['1']) => test(name, async () => {
        const it = setUp(spaces);
        try { await fn(it); }
        finally { fs.rmSync(it.dir, { recursive: true, force: true }); }
    });

    const NOW = Date.UTC(2026, 11, 28);

    alone('past searches: often and lately come first, and the typed text is never repeated', ({ make, PastSearches }) => {
        const s = make(() => new PastSearches());
        s.note('Rust  Tutorial', NOW - 60 * DAY);
        s.note('rust tutorial', NOW - 59 * DAY);
        s.note('rusty nail recipe', NOW - DAY);
        s.note('how to learn rust', NOW - DAY);
        s.note('rust', NOW);
        assert.deepStrictEqual(s.suggest('rust', 5), ['rusty nail recipe', 'rust tutorial', 'how to learn rust'], 'those that start with it, then those that hold it');
        assert.deepStrictEqual(s.suggest('rust ', 1), ['rust tutorial'], 'a finished word: not "rusty"');
        assert.deepStrictEqual(s.suggest('LEARN how', 5), ['how to learn rust'], 'any order, any case');
        assert.deepStrictEqual(s.suggest('ust', 5), [], 'only from the start of a word');
        assert.deepStrictEqual(s.suggest('  ', 5), []);
        assert.strictEqual(s.suggest('r', 2).length, 2);
    });

    alone('past searches: going back or to page 2 is the same search, not another', ({ make, PastSearches }) => {
        const s = make(() => new PastSearches());
        for (let i = 0; i < 5; i++) s.note('zebra once', NOW + i * 60000);
        s.note('zebra twice', NOW - DAY);
        s.note('zebra twice', NOW);
        assert.deepStrictEqual(s.suggest('zebra', 2), ['zebra twice', 'zebra once']);
    });

    alone('past searches: keys, numbers and addresses are not remembered, ordinary searches are', ({ looksPrivate }) => {
        const secret = ['4111 1111 1111 1111', '+1 (555) 010-9999', 'me@mail.example', 'https://a.example/x', 'password: zebra', 'Tr0ub4dor&3',
            'ghp_abcdefghijklmnop1234', 'a1b2c3d4e5f6a1b2c3d4e5f6', 'line one\nline two', 'x'.repeat(101), 'one two three four five six seven eight nine ten eleven twelve thirteen'];
        const ordinary = ['iphone 17 pro max', 'world cup 2026 schedule', '1984', 'c++ vs rust', 'C# 12 features', 'what is 25 * 40', 'node.js v24.1.0', 'Donaudampfschifffahrtsgesellschaft', 'windows 11 KB5034441', 'München wetter', '東京 天気'];
        assert.deepStrictEqual(secret.filter((t) => !looksPrivate(t)), []);
        assert.deepStrictEqual(ordinary.filter(looksPrivate), []);
    });

    alone('past searches: come back after a restart, sealed on disk, and a forgotten one leaves no copy', ({ make, PastSearches, contents, dir }) => {
        const s = make(() => new PastSearches('-p2'));
        s.note('zebra crossing', NOW);
        s.note('zebra fish', NOW);
        s._store.flushSync();
        s.note('zebra pen', NOW);
        s._store.flushSync();
        assert.ok(!fs.readFileSync(path.join(dir, 'past-searches-p2.json'), 'utf8').includes('zebra'));
        assert.deepStrictEqual(make(() => new PastSearches('-p2')).suggest('zebra', 9).sort(), ['zebra crossing', 'zebra fish', 'zebra pen']);
        s.forget('Zebra Fish');
        assert.ok(!contents().includes('zebra fish'), 'not in the file, nor in its backup');
        assert.deepStrictEqual(make(() => new PastSearches('-p2')).suggest('zebra', 9).sort(), ['zebra crossing', 'zebra pen']);
    });

    alone('past searches: a damaged file is no searches, not a crash', ({ make, PastSearches, dir }) => {
        fs.writeFileSync(path.join(dir, 'past-searches.json'), fakeEncryption.encrypt(JSON.stringify([['good one', 1, NOW], null, 'x', ['bad', -1, NOW], ['worse', 1, null], [7]])));
        assert.deepStrictEqual(make(() => new PastSearches()).suggest('good', 3), ['good one']);
        fs.writeFileSync(path.join(dir, 'past-searches.json'), '{ cut short');
        assert.deepStrictEqual(make(() => new PastSearches()).suggest('good', 3), []);
    });

    alone('history: clearing a range takes the searches in it, and age limits cover them', async ({ make, History }) => {
        const h = make(() => new History());
        h._searches.note('zebra old', Date.now() - 80 * DAY);
        h._searches.note('zebra week', Date.now() - 6 * DAY);
        h._searches.note('zebra now', Date.now());
        await h.clearSince(Date.now() - DAY);
        assert.deepStrictEqual(h.pastSearches('zebra', 9), ['zebra week', 'zebra old']);
        History.setRetention({ maxDays: 30 });
        assert.deepStrictEqual(h.pastSearches('zebra', 9), ['zebra week']);
    });

    alone('history: clearing leaves no page or search in any file, even one being written', async ({ make, History, contents, files }) => {
        const h = make(() => new History('-p3'));
        await h.addToHistory('https://first.example/', 'First');
        await h._flush();
        await h.addToHistory('https://second.example/', 'Second');
        h.noteSearch('zebra crossing');
        h._searches._store.flushSync();
        const writing = h._flush(); // a write already under way when you press Clear
        assert.ok(await h.clearHistory());
        await writing;
        assert.ok(!/example|zebra/.test(contents()), contents());
        assert.deepStrictEqual(files(), ['browsing-history-p3.json']);
        await h.destroy();
        assert.deepStrictEqual(files(), []);
    });

    alone('history: "Clear browsing data" reaches every space, and what deleted spaces left', async ({ make, WindowManager, History, files, dir, contents }) => {
        const windowManager = Object.create(WindowManager.prototype);
        const ids = ['1', '2', '9'];
        const stores = make(() => ids.map((id) => windowManager.historyFor(id)));
        for (const [i, id] of ids.entries()) {
            const h = stores[i];
            await h.addToHistory(`https://s${id}.example/`, 'T');
            h.noteSearch('zebra ' + id);
            await h._flush();
            h._searches._store.flushSync();
        }
        fs.writeFileSync(path.join(dir, 'past-searches-notes.json'), fakeEncryption.encrypt('not ours'));
        assert.deepStrictEqual(await History.leftoverSpaces(dir, ['1', '2']), ['9']);
        await windowManager.clearHistoryEverywhere(Date.now() + DAY);
        assert.ok(contents().includes('s9.example') && contents().includes('s2.example'), 'a range that holds nothing removes nothing');
        assert.strictEqual(await windowManager.clearHistoryEverywhere(0), true);
        assert.ok(!/\.example|zebra/.test(contents()), contents());
        assert.deepStrictEqual(files(), ['browsing-history-p2.json', 'browsing-history.json', 'past-searches-notes.json']);
    }, ['1', '2']);

    alone('history: clearing says what went, space by space', async ({ make, WindowManager }) => {
        const said = [];
        require(path.join(root, 'features/lifecycle')).on('history-removed', (e) => { if (e.spaceId.startsWith('told')) said.push(e); });
        const windowManager = Object.create(WindowManager.prototype);
        const [one, two] = make(() => ['told1', 'told2'].map((id) => { windowManager.historyFor('1'); return windowManager.historyFor(id); }));
        const HOUR = 3600e3;
        await one.importEntries([{ url: 'https://old.example/', lastVisit: Date.now() - DAY }, { url: 'https://new.example/', lastVisit: Date.now() - HOUR }]);
        await two.importEntries([{ url: 'https://old.example/', lastVisit: Date.now() - DAY }]);
        await windowManager.clearHistoryEverywhere(Date.now() - 2 * HOUR);
        assert.deepStrictEqual(said.splice(0), [{ allHistory: false, urls: ['https://new.example/'], spaceId: 'told1' }]);
        await windowManager.clearHistoryEverywhere(0);
        assert.deepStrictEqual(said.map((e) => [e.allHistory, e.urls, e.spaceId]).sort(), [[true, [], 'told1'], [true, [], 'told2']]);
    }, ['told1', 'told2']);

    // ── What was searched for, from the results page ─────────────────────────

    test('search engines: a results page gives back its search, and other pages none', () => {
        const engines = require(path.join(root, 'features/search-engines'));
        engines.init({ get: () => [
            { id: 'w', name: 'Wiki', keyword: 'w', url: 'https://en.wikipedia.org/w/index.php?title=Special:Search&search=%s' },
            { id: 'p', name: 'Path', keyword: 'p', url: 'https://find.example/for/%s/all' },
        ], set: () => { } });
        try {
            const pages = {
                'https://www.google.com/search?q=zebra+fish&start=10': 'zebra fish',
                'https://www.google.co.uk/search?q=zebra%26co': 'zebra&co',
                'https://duckduckgo.com/?q=zebra&ia=web': 'zebra',
                'https://www.bing.com/search?q=caf%C3%A9': 'café',
                'https://en.wikipedia.org/w/index.php?search=zebra&title=Special%3ASearch': 'zebra',
                'https://find.example/for/zebra%20fish/all': 'zebra fish',
                'https://www.google.com/maps?q=zebra': null,
                'https://www.google.com/search?q=+': null,
                'https://google.evil.example/search?q=zebra': null,
                'https://mail.google.com/search?q=zebra': null,
                'https://find.example/for/%E0%A4%A/all': null,
                'https://shop.example/search?q=zebra': null,
                'not an address': null,
            };
            for (const [url, query] of Object.entries(pages))
                assert.strictEqual(engines.queryOf(url), query, url);
            for (const engine of engines.all())
                assert.strictEqual(engines.queryOf(engines.buildUrl(engine, 'a b & c/d?')), 'a b & c/d?', engine.name);
        }
        finally { engines.init({ get: () => [] }); }
    });

    // ── Who is given them ────────────────────────────────────────────────────

    test('omnibox: past searches go to the browser\'s own pages only, and to no private window or tab', () => {
        const handlers = {};
        const asked = [];
        const history = { pastSearches: (q, n) => { asked.push([q, n]); return ['zebra']; }, forgetSearch: (t) => asked.push(['forget', t]) };
        const window = { tabs: { isPrivateWindow: false, activeTabIndex: 1, tab: () => ({ private: false }) } };
        require(path.join(root, 'ipc/omnibox')).register({ handle: (ch, fn) => { handlers[ch] = fn; } }, {
            windowManager: { getWindowByWebContents: () => window, spaceIdOf: () => '2', historyFor: (id) => { assert.strictEqual(id, '2'); return history; } },
        });
        const own = { sender: { getURL: () => require('url').pathToFileURL(path.join(root, 'renderer/Browser/index.html')).href } };
        const site = { sender: { getURL: () => 'https://a.example/' } };
        assert.deepStrictEqual(handlers['omnibox-searches'](own, 'z', 2), ['zebra']);
        assert.deepStrictEqual(handlers['omnibox-searches'](own, 'z', 9999), ['zebra']);
        handlers['omnibox-forget-search'](own, 'zebra');
        assert.deepStrictEqual(asked.splice(0), [['z', 2], ['z', 10], ['forget', 'zebra']]);
        handlers['omnibox-forget-search'](site, 'zebra');
        assert.deepStrictEqual(handlers['omnibox-searches'](site, 'z', 2), []);
        window.tabs.tab = () => ({ private: true });
        assert.deepStrictEqual(handlers['omnibox-searches'](own, 'z', 2), []);
        window.tabs = { isPrivateWindow: true, tab: () => null };
        assert.deepStrictEqual(handlers['omnibox-searches'](own, 'z', 2), []);
        assert.deepStrictEqual(asked, []);
    });
};
