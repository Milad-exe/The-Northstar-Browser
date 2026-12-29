'use strict';
// Tidy (features/tabs/tidy.js): what it offers, what it never touches, and undo.
module.exports = ({ test, assert, root, path, tabsWith }) => {
    const { TabTidier, IDLE_MS } = require(path.join(root, 'features/tabs/tidy'));
    const rec = require(path.join(root, 'features/tabs/tab-record'));
    const { TabArchiver } = require(path.join(root, 'features/tabs/archive'));

    /** A stub Tabs holding `urls` in strip order as tabs 1, 2, …; the last is active. */
    const setup = (urls, over = {}) => {
        const now = Date.now();
        const ids = urls.map((_, i) => i + 1);
        const items = [];
        const t = tabsWith(Object.fromEntries(ids.map(i => [i, { url: urls[i - 1], lastActive: now, view: { lazyTitle: 'T' + i } }])), {
            profileId: '1', isPrivateWindow: false, activeTabIndex: ids.length, splitPair: null,
            tabOrder: ids, folders: [], closedTabHistory: [],
            navigationHistory: {
                restored: [], restoreTab(...a) { this.restored.push(a); },
                getHistory: () => ({ currentIndex: 1, entries: [{ index: 0, data: 'https://x/' }, { index: 1, data: 'https://y/' }] }),
            },
            sendTabUpdate() {},
            next: 100, seq: 1,
            essentialKeyOfTab: () => null,
            tabsInWorkspace(id) { return this.tabOrder.filter(i => this.tab(i).workspace === String(id)); },
            foldersForWorkspace(id) { return this.folders.filter(f => f.workspace === String(id)); },
            createFolder(name, workspace) { const id = 'f' + this.seq++; this.folders.push({ id, name, workspace }); return id; },
            deleteFolder(id) { this.folders = this.folders.filter(f => f.id !== id); },
            setTabFolder(i, id) { this.updateTab(i, { folder: id || null }); },
            computeDisplayTitleFor(i) { return this.tab(i).view.lazyTitle; },
            removeTab(i) {
                this.closedTabHistory.push({ url: this.tab(i).url });
                this.records.delete(i); this.tabOrder = this.tabOrder.filter(x => x !== i);
            },
            createLazyTab(url, title, _p, _priv, _after, _eager, container, ws) {
                const i = this.next++;
                rec.add(this, i, { lazyTitle: title }, { url, workspace: String(ws) });
                this.tabOrder.push(i);
                return i;
            },
            broadcastFolders() {}, saveStateDebounced() {},
            ...over,
        });
        t.archiver = new TabArchiver(t, {});
        const shelf = {
            items, archive: (e) => { const id = 's' + items.length; items.push({ id, ...e }); return { id }; },
            take: (id) => { items.splice(items.findIndex(e => e.id === id), 1); },
        };
        t.tidier = new TabTidier(t, shelf);
        return { t, tidy: t.tidier, shelf };
    };
    const urlsOf = (t) => t.tabOrder.map(i => t.tab(i).url);
    const age = (t, i) => t.updateTab(i, { lastActive: Date.now() - IDLE_MS - 1000 });

    test('tidy: duplicates keep the copy used last, the active tab and other logins', () => {
        const { t, tidy } = setup(['https://a.com/', 'https://a.com/', 'https://b.com/', 'https://b.com/']);
        t.updateTab(1, { lastActive: 5 }); t.updateTab(2, { lastActive: 9 });
        assert.deepStrictEqual(tidy.plan().duplicates, [1, 3]); // 2 is newer; 4 is on screen
        t.updateTab(1, { container: 'work' });
        assert.deepStrictEqual(tidy.plan().duplicates, [3], 'the same page signed in as someone else is not a duplicate');
    });

    test('tidy: never offers to close pinned, Essential, private, playing, half-filled or split tabs', () => {
        const cases = {
            pinned: (t) => t.updateTab(1, { pinned: true }),
            essential: (t) => { t.essentialKeyOfTab = (i) => (i === 1 ? 'k' : null); },
            private: (t) => t.updateTab(1, { private: true }),
            playing: (t) => { t.tab(1).view.hasPlayingMedia = true; },
            dirty: (t) => { t.tab(1).view.dirty = true; },
            split: (t) => { t.splitPair = [1, 2]; },
        };
        for (const [name, set] of Object.entries(cases)) {
            const { t, tidy } = setup(['https://a.com/', 'https://a.com/']);
            age(t, 1); set(t);
            const p = tidy.plan();
            assert.deepStrictEqual([p.duplicates, p.idle], [[], []], name);
        }
        const { tidy } = setup(['https://a.com/', 'https://a.com/'], { isPrivateWindow: true });
        assert.deepStrictEqual(tidy.summary(), { count: 0, duplicates: 0, idle: 0, sites: 0 });
    });

    test('tidy: idle counts from the last look, across a restart', () => {
        const { t, tidy } = setup(['https://a.com/', 'https://b.com/', 'https://c.com/']);
        assert.deepStrictEqual(tidy.plan().idle, []);
        tidy.seen.set(1, Date.now() - 3 * IDLE_MS); // restored, not opened since
        assert.deepStrictEqual(tidy.plan().idle, [1]);
    });

    test('tidy: groups a site from three pages, joins its folder, and never one folder round everything', () => {
        const g = ['https://www.g.com/1', 'https://g.com/2', 'https://g.com/3'];
        assert.deepStrictEqual(setup(g).tidy.plan().sites, []);
        assert.deepStrictEqual(setup([...g.slice(1), 'https://b.com/']).tidy.plan().sites, []);
        const { t, tidy } = setup([...g, 'https://b.com/']);
        assert.strictEqual(tidy.run('sites'), 3);
        assert.deepStrictEqual(t.folders.map(f => f.name), ['g.com']);
        const late = t.createLazyTab('https://g.com/4', '', 0, 0, 0, 0, null, '1');
        assert.deepStrictEqual(tidy.plan().sites, [{ name: 'g.com', tabs: [late], folder: 'f1' }]);
    });

    test('tidy: undo brings tabs back in place, with folder, history and age', () => {
        const { t, tidy, shelf } = setup(['https://a.com/', 'https://b.com/', 'https://c.com/']);
        t.folders.push({ id: 'f9', name: 'Kept', workspace: '1' });
        t.updateTab(1, { folder: 'f9', label: 'Mine' }); age(t, 1); age(t, 2);
        assert.strictEqual(tidy.run('idle'), 2);
        assert.deepStrictEqual([urlsOf(t), shelf.items.length], [['https://c.com/'], 2]);
        t.profileId = '2'; // looking at another space when you undo
        const order = tidy.undo();
        assert.deepStrictEqual(urlsOf(t), ['https://a.com/', 'https://b.com/', 'https://c.com/']);
        assert.deepStrictEqual(order, t.tabOrder);
        assert.strictEqual(t.tab(order[0]).folder, 'f9');
        assert.strictEqual(t.tab(order[0]).workspace, '1');
        assert.strictEqual(t.tab(order[0]).label, 'Mine');
        assert.strictEqual(t.navigationHistory.restored.length, 2);
        assert.deepStrictEqual([shelf.items.length, t.closedTabHistory.length], [0, 0], 'open again, so listed nowhere as closed');
        t.profileId = '1';
        assert.strictEqual(tidy.plan().idle.length, 2, 'still as old as they were');
        assert.strictEqual(tidy.undo(), null, 'once');
    });

    test('tidy: undoing a grouping leaves tabs you moved since alone', () => {
        const { t, tidy } = setup(['https://g.com/1', 'https://g.com/2', 'https://g.com/3', 'https://b.com/']);
        tidy.run('sites');
        t.folders.push({ id: 'mine', name: 'Mine', workspace: '1' });
        t.setTabFolder(2, 'mine');
        tidy.undo();
        assert.deepStrictEqual([...t.records].filter(([, r]) => r.folder).map(([i, r]) => [i, r.folder]), [[2, 'mine']]);
        assert.deepStrictEqual(t.folders.map(f => f.id), ['mine']);
    });
};
