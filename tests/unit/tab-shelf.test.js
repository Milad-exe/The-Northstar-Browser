'use strict';
// The tab shelf (features/tab-shelf.js), auto-archive (features/tabs/archive.js)
// and the rows tab search shows for them (renderer/lib/util.js shelfRows).
module.exports = ({ test, assert, root, path, fs, electronStub, tabsWith }) => {
    const os = require('os');
    const util = require(path.join(root, 'renderer/lib/util'));
    const { TabArchiver, HOURS } = require(path.join(root, 'features/tabs/archive'));

    // The shelf writes to userData: point it at a throwaway folder first.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-shelf-test-'));
    const savedGetPath = electronStub.app.getPath;
    electronStub.app.getPath = () => dir;
    const shelf = require(path.join(root, 'features/tab-shelf'));
    shelf.list(); // resolve the store's path now, while it points at `dir`
    electronStub.app.getPath = savedGetPath;

    test('shelf: archive keeps one row per page, newest first, web pages only', () => {
        shelf._reset();
        assert.strictEqual(shelf.archive({ url: 'file:///x' }), null);
        shelf.archive({ url: 'https://a.com/', title: 'A' }, 1);
        shelf.archive({ url: 'https://b.com/', title: 'B' }, 2);
        shelf.archive({ url: 'https://a.com/', title: 'A again' }, 3);
        const { archive } = shelf.list();
        assert.deepStrictEqual(archive.map(a => a.title), ['A again', 'B']);
        const taken = shelf.take(archive[0].id);
        assert.strictEqual(taken.url, 'https://a.com/');
        assert.strictEqual(shelf.list().archive.length, 1);
        assert.strictEqual(shelf.take('nope'), null);
    });

    test('shelf: a saved session keeps its web tabs in order; empty saves nothing', () => {
        shelf._reset();
        assert.strictEqual(shelf.saveSession('x', [{ url: 'northstar://settings' }]), null);
        const s = shelf.saveSession('  Uni  ', [{ url: 'https://a/', title: 'A' }, { url: 'about:blank' }, { url: 'https://b/', title: 'B' }]);
        assert.strictEqual(s.name, 'Uni');
        assert.deepStrictEqual(s.tabs.map(tabs => tabs.url), ['https://a/', 'https://b/']);
        assert.strictEqual(shelf.find(s.id).name, 'Uni');
    });

    test('shelf: spaceTabs lists the active space\'s web tabs, skipping private ones', () => {
        const windowRecord = {
            shortcuts: { _orderedTabIndexes: () => [3, 1, 2] },
            tabs: tabsWith({
                1: { url: 'https://one/', view: { lazyTitle: 'One' } },
                2: { url: 'https://secret/', private: true },
                3: { url: 'home' },
            }),
        };
        assert.deepStrictEqual(shelf.spaceTabs(windowRecord), [{ url: 'https://one/', title: 'One' }]);
    });

    // A stub Tabs for the archiver: tab 1 is idle and eligible unless a test
    // says otherwise (`one`: its record's details).
    const stubTabs = (over = {}, one = {}) => {
        const removed = [];
        const tabs = tabsWith({
            1: { url: 'https://old.com/', lastActive: 0, view: { lazyTitle: 'Old' }, ...one },
            9: { url: 'https://active.com/', lastActive: 0 },
        }, {
            mainWindow: { isDestroyed: () => false },
            persistence: { get: (k) => (k === 'tabArchiveHours' ? 12 : undefined) },
            activeTabIndex: 9,
            spaceId: '1',
            splitPair: null,
            essentialKeyOfTab: () => null,
            removeTab(i) { removed.push(i); this.records.delete(i); },
            removed,
            ...over,
        });
        return tabs;
    };
    const fakeShelf = () => {
        const items = [];
        return { items, archive: (e) => { items.push(e); return { id: String(items.length) }; }, take: () => null };
    };

    test('auto-archive: closes idle tabs onto the shelf; off by default', () => {
        assert.deepStrictEqual([...HOURS], [0, 12, 24, 168]);
        const now = 100 * 3600_000;
        const tabs = stubTabs();
        const s = fakeShelf();
        assert.deepStrictEqual(new TabArchiver(tabs, s).scan(now), [1], 'idle tab archived, active kept');
        assert.deepStrictEqual(s.items, [{ url: 'https://old.com/', title: 'Old', space: '1' }]);
        const off = stubTabs({ persistence: { get: () => undefined } });
        assert.deepStrictEqual(new TabArchiver(off, fakeShelf()).scan(now), [], 'off unless chosen');
    });

    test('auto-archive: never takes pinned, essential, private, split, recent, noisy or dirty tabs', () => {
        const now = 100 * 3600_000;
        const cases = {
            pinned: [{}, { pinned: true }],
            essential: [{ essentialKeyOfTab: (i) => (i === 1 ? 'k' : null) }],
            private: [{}, { private: true }],
            privateWindow: [{ isPrivateWindow: true }],
            split: [{ splitPair: [1, 9] }],
            recent: [{}, { lastActive: now - 3600_000 }],
            internal: [{}, { url: 'settings' }],
            audible: [{}, { view: { lastAudibleAt: now - 60_000 } }],
            dirty: [{}, { view: { dirty: true } }],
            erroring: [{ essentialKeyOfTab: () => { throw new Error('x'); } }],
        };
        for (const [name, over] of Object.entries(cases))
            assert.deepStrictEqual(new TabArchiver(stubTabs(...over), fakeShelf()).scan(now), [], name);
    });

    test('shelfRows: sessions and archived tabs once you type; "session" lists sessions', () => {
        const data = {
            sessions: [{ id: 's1', name: 'Uni · Dec 18', at: 1, tabs: [{ url: 'https://moodle/', title: 'Moodle' }] }],
            archive: [{ id: 'a1', url: 'https://news.com/x', title: 'Big story', at: 2 }],
        };
        assert.deepStrictEqual(util.shelfRows('', data), []);
        assert.deepStrictEqual(util.shelfRows('sess', data).map(r => r.id), ['s1']);
        assert.deepStrictEqual(util.shelfRows('moodle', data).map(r => r.kind), ['session']);
        assert.deepStrictEqual(util.shelfRows('story', data).map(r => r.kind), ['archived']);
        const [r] = util.shelfRows('uni', data);
        assert.strictEqual(r.count, 1);
        assert.strictEqual(util.timeAgo(1, 3 * 86400_000 + 1), '3 days ago');
    });
};
