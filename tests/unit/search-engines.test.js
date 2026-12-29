'use strict';
/** Search engines: keywords, addresses, the user's own. */
module.exports = ({ test, assert, root, path }) => {
    const searchEngines = require(path.join(root, 'features/search-engines'));

    // ── Search engines ───────────────────────────────────────────────────────────
    const fakePersistence = (initial = []) => {
        let stored = initial;
        return { get: () => stored, set: (_k, v) => { stored = v; } };
    };

    test('a bare query goes to the default engine', () => {
        searchEngines.init(fakePersistence());
        const r = searchEngines.resolve('electron docs', 'duckduckgo');
        assert.strictEqual(r.url, 'https://duckduckgo.com/?q=electron%20docs');
        assert.strictEqual(r.viaKeyword, false);
    });

    test('a keyword prefix routes to that engine for one search', () => {
        searchEngines.init(fakePersistence());
        const r = searchEngines.resolve('b electron docs', 'google');
        assert.strictEqual(r.engine.id, 'bing');
        assert.strictEqual(r.query, 'electron docs');
        assert.strictEqual(r.viaKeyword, true);
    });

    test('a bare keyword with no query is just a search for that word', () => {
        searchEngines.init(fakePersistence());
        const r = searchEngines.resolve('b', 'google');
        assert.strictEqual(r.engine.id, 'google');
        assert.strictEqual(r.query, 'b');
    });

    test('custom engines can be added, used by keyword, and removed', () => {
        const store = fakePersistence();
        searchEngines.init(store);
        const saved = searchEngines.upsert({ name: 'Wiki', keyword: 'w', url: 'https://en.wikipedia.org/w/index.php?search=%s' });
        assert.ok(searchEngines.all().some(e => e.id === saved.id));
        const r = searchEngines.resolve('w electron', 'google');
        assert.strictEqual(r.engine.name, 'Wiki');
        assert.strictEqual(r.url, 'https://en.wikipedia.org/w/index.php?search=electron');
        assert.strictEqual(searchEngines.remove(saved.id), true);
        assert.strictEqual(searchEngines.all().some(e => e.id === saved.id), false);
    });

    test('an engine without %s is rejected', () => {
        searchEngines.init(fakePersistence());
        assert.throws(() => searchEngines.upsert({ name: 'Bad', url: 'https://example.com/search' }));
    });

    test('a custom engine cannot hijack a built-in id', () => {
        searchEngines.init(fakePersistence());
        const saved = searchEngines.upsert({ id: 'google', name: 'Not Google', url: 'https://evil.example/?q=%s' });
        assert.notStrictEqual(saved.id, 'google');
        assert.strictEqual(searchEngines.byId('google').name, 'Google');
    });

    test('query encoding survives characters that would break a URL', () => {
        searchEngines.init(fakePersistence());
        const r = searchEngines.resolve('a&b=c #d', 'google');
        assert.strictEqual(r.url, 'https://www.google.com/search?q=a%26b%3Dc%20%23d');
    });
};
