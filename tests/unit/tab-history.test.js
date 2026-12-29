'use strict';
/** A tab's Back/Forward tree, and how a step is taken. */
module.exports = ({ test, assert, root, path, tabsWith }) => {
    const NavigationHistory = require(path.join(root, 'features/navigation-history'));

    // ── Navigation history (back/forward tree) ───────────────────────────────────
    test('restoring a tab rebuilds a walkable back/forward tree', () => {
        const nav = new NavigationHistory();
        nav.restoreTab(7, [
            { url: 'https://a.example', title: 'A' },
            { url: 'https://b.example', title: 'B' },
            { url: 'https://c.example', title: 'C' },
        ], 2);
        assert.strictEqual(nav.getCurrentUrl(7), 'https://c.example');
        assert.strictEqual(nav.canGoBack(7), true);
        assert.strictEqual(nav.canGoForward(7), false);
        assert.strictEqual(nav.goBack(7), 'https://b.example');
        assert.strictEqual(nav.goBack(7), 'https://a.example');
        assert.strictEqual(nav.goBack(7), null, 'the oldest entry has nothing behind it');
        assert.strictEqual(nav.goForward(7), 'https://b.example');
    });

    test('restore clamps an out-of-range current index', () => {
        const nav = new NavigationHistory();
        nav.restoreTab(1, ['https://a.example', 'https://b.example'], 99);
        assert.strictEqual(nav.getCurrentUrl(1), 'https://b.example');
    });

    test('restore keeps entry titles for the history dropdown', () => {
        const nav = new NavigationHistory();
        nav.restoreTab(2, [{ url: 'https://a.example', title: 'Alpha' }, { url: 'https://b.example', title: 'Beta' }], 1);
        const titles = nav.getHistory(2).entries.map(e => e.title);
        assert.deepStrictEqual(titles, ['Alpha', 'Beta']);
    });

    test('a new entry after going back truncates the forward branch', () => {
        const nav = new NavigationHistory();
        nav.restoreTab(3, ['https://a.example', 'https://b.example', 'https://c.example'], 2);
        nav.goBack(3);
        nav.addEntry(3, 'https://d.example');
        assert.strictEqual(nav.canGoForward(3), false);
        assert.strictEqual(nav.getCurrentUrl(3), 'https://d.example');
    });

    // ── Back/forward: native bfcache fast-path vs loadURL fallback ────────────────
    const navMixin = require(path.join(root, 'features/tabs/navigation'));
    function navStub(nativeEntries, nativeActive) {
        // A tab whose webContents records whether native history or loadURL was used.
        const calls = { loadURL: null, nativeBack: 0, nativeForward: 0 };
        let active = nativeActive;
        const nav = {
            getActiveIndex: () => active,
            length: () => nativeEntries.length,
            getEntryAtIndex: (i) => nativeEntries[i] ? { url: nativeEntries[i] } : undefined,
            canGoBack: () => active > 0,
            canGoForward: () => active < nativeEntries.length - 1,
            goBack: () => { calls.nativeBack++; active--; },
            goForward: () => { calls.nativeForward++; active++; },
        };
        const tab = {
            setNavigatingProgrammatically: () => { },
            webContents: { navigationHistory: nav, loadURL: (u) => { calls.loadURL = u; } },
        };
        const history = new NavigationHistory();
        history.initializeTab(1, 'https://a.example/');
        history.addEntry(1, 'https://b.example/');
        history.addEntry(1, 'https://c.example/'); // tree now at C
        const tabs = tabsWith({ 1: { view: tab } }, {
            navigationHistory: history,
            _loadBlank: () => { },
            sendNavigationUpdate: () => { },
        });
        return { tabs, tab, calls };
    }
    test('back restores from the native cache when histories agree', () => {
        // Native history mirrors the tree [A,B,C], active at C.
        const { tabs, calls } = navStub(['https://a.example/', 'https://b.example/', 'https://c.example/'], 2);
        navMixin.goBack.call(tabs, 1);
        assert.strictEqual(calls.nativeBack, 1, 'used native goBack');
        assert.strictEqual(calls.loadURL, null, 'did not reload');
        assert.strictEqual(tabs.tab(1).url, 'https://b.example/', 'landed on the right url');
    });
    test('back falls back to loadURL when native history diverges', () => {
        // Restored-tab shape: native history holds only the current entry.
        const { tabs, calls } = navStub(['https://c.example/'], 0);
        navMixin.goBack.call(tabs, 1);
        assert.strictEqual(calls.nativeBack, 0, 'did not use native goBack');
        assert.strictEqual(calls.loadURL, 'https://b.example/', 'reloaded the correct url');
        assert.strictEqual(tabs.tab(1).url, 'https://b.example/', 'landed on the right url');
    });
    test('forward restores from the native cache when histories agree', () => {
        const { tabs, calls } = navStub(['https://a.example/', 'https://b.example/', 'https://c.example/'], 2);
        navMixin.goBack.call(tabs, 1); // → B (native)
        navMixin.goForward.call(tabs, 1); // → C (native)
        assert.strictEqual(calls.nativeForward, 1, 'used native goForward');
        assert.strictEqual(tabs.tab(1).url, 'https://c.example/', 'landed on the right url');
    });

    // ── Tab history: pages a web app pushes are their own steps ─────────────────
    test('tab history: a #fragment push is its own entry; a redirect-like change still folds', () => {
        const h = new NavigationHistory();
        h.initializeTab(1, 'newtab');
        h.addEntry(1, 'https://app.example/p');
        h.addEntry(1, 'https://app.example/p#a', { exact: true });
        h.addEntry(1, 'https://app.example/p#b', { exact: true });
        assert.deepStrictEqual(h.getHistory(1).entries.map(e => e.data),
            ['newtab', 'https://app.example/p', 'https://app.example/p#a', 'https://app.example/p#b']);
        assert.strictEqual(h.goBack(1), 'https://app.example/p#a');
        // Without `exact` (a full navigation), the old folding still applies.
        const g = new NavigationHistory();
        g.initializeTab(2, 'newtab');
        g.addEntry(2, 'https://site.example/');
        g.addEntry(2, 'https://site.example/index.html');
        assert.strictEqual(g.getHistory(2).entries.length, 2);
    });
};
