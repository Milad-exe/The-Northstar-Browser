'use strict';
/** Essentials. */
module.exports = ({ test, assert, root, path, tabsWith }) => {
    const { add: addTab } = require(path.join(root, 'features/tabs/tab-record'));

    // ── Essentials ───────────────────────────────────────────────────────────────
    // An Essential IS a tab: the tile is the tab's only representation, so every
    // one of these is a way the tile and the tab can come apart. The methods take
    // no Electron (they are a mixin over the Tabs instance), so a hand-made `this`
    // is enough to pin what clicking a tile does.
    const essentialRules = require(path.join(root, 'features/tabs/essential-rules'));
    const essentialsMixin = require(path.join(root, 'features/tabs/essentials'));
    // The stored Essentials are read lazily through features/profiles; stub it so
    // these never touch (or invent) a profiles.json on disk.
    let STORED_ESSENTIALS = [];
    const id = require.resolve(path.join(root, 'features/profiles'));
    const realProfiles = require.cache[id];
    {
        require.cache[id] = {
            id, filename: id, loaded: true,
            exports: { essentials: () => STORED_ESSENTIALS.map(e => ({ ...e, home: e.home || e.url })) },
        };
    }
    function fakeTabs(profileId = '1') {
        const t = tabsWith({}, {
            profileId,
            activeTabIndex: -1,
            _next: 1,
            tabOrder: [],
            loads: [],
            shown: [],
            sent: [],
            mainWindow: { webContents: { send: (ch, payload) => t.sent.push({ ch, payload }) } },
            createTab() {
                const i = t._next++;
                addTab(t, i, {}, { workspace: t.profileId });   // createTab opens a BLANK tab
                t.tabOrder.push(i);
                t.activeTabIndex = i;
                return i;
            },
            openInContainer(url, container) {
                const i = t.createTab();
                t.container = container;
                t.loadUrl(i, url);
                return i;
            },
            loadUrl(i, url) { t.loads.push([i, url]); t.updateTab(i, { url }); },
            showTab(i) { t.shown.push(i); t.activeTabIndex = i; },
            // A tab that already exists — a restored one, or one the user opened.
            seed(url, space = profileId) {
                const i = t.createTab();
                t.updateTab(i, { workspace: space, url });
                t.loads.length = 0;
                return i;
            },
        });
        return Object.assign(t, essentialsMixin);
    }
    const KEY = 'https://mail.example.com/inbox|';
    const HOME = 'https://mail.example.com/inbox';

    test('clicking an Essential with no tab opens its page, not a blank tab', () => {
        const t = fakeTabs();
        const idx = t.openEssential(KEY, HOME);
        assert.strictEqual(typeof idx, 'number', 'it lands in a tab');
        assert.deepStrictEqual(t.loads, [[idx, HOME]], 'the new tab is taken to the Essential\'s page');
        assert.strictEqual(t.essentialTabIndex(KEY), idx, 'the tile owns it');
    });

    test('clicking the Essential you are already in takes it back to its page', () => {
        const t = fakeTabs();
        const idx = t.openEssential(KEY, HOME);
        t.updateTab(idx, { url: 'https://mail.example.com/message/9' });
        t.loads.length = 0;
        t.openEssential(KEY, HOME);
        assert.deepStrictEqual(t.loads, [[idx, HOME]], 'the second click is "take me back"');
    });

    test('clicking an Essential you are not in lands you in it, wherever it got to', () => {
        const t = fakeTabs();
        const idx = t.openEssential(KEY, HOME);
        t.updateTab(idx, { url: 'https://mail.example.com/message/9' });
        const other = t.createTab();
        t.loads.length = 0;
        assert.strictEqual(t.openEssential(KEY, HOME), idx);
        assert.deepStrictEqual(t.loads, [], 'it keeps the page you had browsed to');
        assert.strictEqual(t.activeTabIndex, idx);
        assert.notStrictEqual(other, idx);
    });

    test('an Essential adopts the tab already on its page instead of opening a second copy', () => {
        const t = fakeTabs();
        const open = t.seed(HOME);
        assert.strictEqual(t.openEssential(KEY, HOME), open);
        assert.strictEqual(t.records.size, 1, 'no second copy of a page that was already there');
    });

    test('an Essential bound to a container opens ITS page in THAT container', () => {
        const t = fakeTabs();
        const idx = t.openEssential(`${HOME}|work`, HOME, 'work');
        assert.deepStrictEqual(t.loads, [[idx, HOME]], 'the url is the url, not the container id');
        assert.strictEqual(t.container, 'work');
    });

    test('an Essential owns one tab PER SPACE — the tile is global, its tab is not', () => {
        const t = fakeTabs('1');
        const first = t.openEssential(KEY, HOME);
        t.profileId = '2';
        const second = t.openEssential(KEY, HOME);
        assert.notStrictEqual(second, first, 'space 2 gets its own tab');
        t.profileId = '1';
        assert.strictEqual(t.essentialTabIndex(KEY), first, 'and space 1 still has its own');
    });

    test('an Essential never adopts a tab from another space, or a private one', () => {
        const t = fakeTabs('1');
        t.seed(HOME, '2');
        const priv = t.seed(HOME, '1');
        t.updateTab(priv, { private: true });
        const idx = t.openEssential(KEY, HOME);
        assert.strictEqual(t.loads.length, 1, 'it opened its own tab');
        assert.strictEqual(idx, t.essentialTabIndex(KEY));
    });

    test('closing an Essential\'s tab hands the tile back its "no tab" state', () => {
        const t = fakeTabs();
        const idx = t.openEssential(KEY, HOME);
        t.records.delete(idx);
        t._forgetEssentialTab(idx);
        assert.strictEqual(t.essentialTabIndex(KEY), null);
    });

    test('removing an Essential gives its tab back to the strip', () => {
        const t = fakeTabs();
        const idx = t.openEssential(KEY, HOME);
        assert.strictEqual(t.unbindEssential(KEY), true);
        assert.strictEqual(t.essentialTabIndex(KEY), null, 'nothing claims the tab');
        assert.ok(t.records.has(idx), 'and the tab itself is left open');
    });

    test('a restored tab finds its tile again rather than being left orphaned', () => {
        STORED_ESSENTIALS = [{ url: HOME, title: 'Mail', profile: null }];
        try {
            const t = fakeTabs();
            const restored = t.seed(HOME);
            t._rebindRestoredEssentials();
            assert.strictEqual(t.essentialTabIndex(KEY), restored);
            const live = t.sent.filter(m => m.ch === 'essential-tabs').pop();
            assert.deepStrictEqual(live.payload, [{ key: KEY, index: restored, active: true }]);
        }
        finally { STORED_ESSENTIALS = []; }
    });

    test('an Essential\'s tab is written to the session at its own page', () => {
        STORED_ESSENTIALS = [{ url: HOME, title: 'Mail', profile: null, home: 'https://mail.example.com/' }];
        try {
            const t = fakeTabs();
            const idx = t.openEssential(KEY, 'https://mail.example.com/');
            t.updateTab(idx, { url: 'https://mail.example.com/message/9' });
            // What buildSerializableState() writes instead of the live url.
            assert.strictEqual(t._essentialHomeOfTab(idx), 'https://mail.example.com/');
        }
        finally { STORED_ESSENTIALS = []; }
    });

    test('an Essential stays on its site: off-site links peek, its own do not', () => {
        const R = essentialRules;
        assert.strictEqual(R.shouldPeek(HOME, HOME, 'https://mail.example.com/message/9'), false);
        assert.strictEqual(R.shouldPeek(HOME, HOME, 'https://m.example.com/x'), false, 'subdomains are the same place');
        assert.strictEqual(R.shouldPeek(HOME, HOME, 'https://news.example.org/story'), true);
        assert.strictEqual(R.shouldPeek(HOME, HOME, 'mailto:someone@example.org'), false, 'only http(s) is peekable');
        assert.strictEqual(R.shouldPeek(HOME, 'https://news.example.org/story', 'https://other.example.net/'),
            false, 'a tab sent elsewhere deliberately is left alone');
        assert.strictEqual(R.shouldPeek(HOME, HOME, 'https://accounts.google.com/o/oauth2/auth?client_id=1'),
            false, 'a sign-in hand-off has to be allowed to leave and come back');
    });

    test('an Essential\'s binding key survives a url with a pipe in it', () => {
        const R = essentialRules;
        const key = R.identity('https://e.example/a|b', null);
        assert.strictEqual(R.urlOfIdentity(key), 'https://e.example/a|b');
        assert.strictEqual(R.keyOfBinding(R.bindingKey('3', key)), key);
    });

    // The stub is for the tests above only.
    if (realProfiles)
        require.cache[id] = realProfiles;
    else
        delete require.cache[id];
};
