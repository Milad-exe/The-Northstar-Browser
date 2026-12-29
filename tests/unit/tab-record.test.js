'use strict';
// The tab record (features/tabs/tab-record.js) and moving tabs between windows
// (features/tab-move.js): what comes along, and what may never happen.
module.exports = ({ test, assert, root, path, fs, tabsWith }) => {
    const record = require(path.join(root, 'features/tabs/tab-record'));
    const move = require(path.join(root, 'features/tab-move'));
    const lock = require(path.join(root, 'features/space-lock'));
    const NavigationHistory = require(path.join(root, 'features/navigation-history'));

    /** A window's tabs, with the parts of Tabs a record touches. */
    const window = (over = {}) => {
        const t = tabsWith({}, {
            spaceId: '1', isPrivateWindow: false, activeTabIndex: -1, next: 1, sent: [], closed: [], split: null,
            tabOrder: [], folders: [], navigationHistory: new NavigationHistory(),
            tidier: { seen: new Map(), seenAt(i) { return this.seen.get(i) ?? null; } },
            autoReload: { secs: new Map(), get(i) { return this.secs.get(i) || 0; }, set(i, s) { this.secs.set(i, s); } },
            mainWindow: { webContents: { send: (ch, p) => t.sent.push([ch, p]) } },
            computeDisplayTitleFor: (i) => t.tab(i).view.lazyTitle,
            sendTabUpdate() {}, sendNavigationUpdate() {}, sendMediaIndicators() {}, broadcastFolders() {},
            _essentialHomeOfTab: () => null,
            _add(kind, { after = null, priv = false, container = null, space = t.spaceId, url = 'newtab' }) {
                const i = t.next++;
                let muted = false;
                record.add(t, i, { kind, privateSession: priv ? { id: i } : null,
                    webContents: { isDestroyed: () => false, isAudioMuted: () => muted, setAudioMuted: (v) => { muted = v; } } },
                    { url, workspace: space, private: !!priv, container });
                const at = after === -1 ? 0 : after == null ? t.tabOrder.length : t.tabOrder.indexOf(after) + 1;
                t.tabOrder.splice(at, 0, i);
                // As createTab: a tab opened beside one in a folder joins it.
                if (after > 0) t.updateTab(i, { folder: t.tab(after).folder });
                t.navigationHistory.initializeTab(i, url);
                return i;
            },
            createTab(after, activate, priv, container) {
                const i = t._add('normal', { after, priv: priv || t.isPrivateWindow, container });
                if (activate) t.activeTabIndex = i;
                return i;
            },
            createLazyTab: (url, title, pinned, priv, _a, _e, container, space) => t._add('lazy', { priv, container, space, url }),
            createTabWithPage: (_f, type, _t, o) => t._add('page:' + type, { after: o.insertAfter, url: type }),
            loadUrl(i, url) { t.updateTab(i, { url }); t.navigationHistory.addEntry(i, url); },
            loadEntry(i, url) { t.updateTab(i, { url }); },
            releasePage(i) { const { view } = t.tab(i); record.forget(t, i); return { view }; },
            adoptPage({ view }, r, after) {
                const i = t._add('live', { after, priv: r.private, container: r.container, url: r.url });
                t.updateTab(i, { view });
                return t.activeTabIndex = i;
            },
            removeTab(i, { closed = true } = {}) { if (closed) t.closed.push(i); t.wiped = t.tab(i).view.privateSession; record.forget(t, i); },
            splitWithActive(i, zone) { t.split = [i, zone]; },
            ...over,
        });
        return t;
    };
    /** A tab with every detail set. */
    const full = (t, extra = {}) => {
        const i = t._add('normal', { url: 'https://b.example/', ...extra });
        t.navigationHistory.restoreTab(i, [{ url: 'https://a.example/', title: 'A' }, { url: 'https://b.example/', title: 'B' }, { url: 'https://c.example/', title: 'C' }], 1);
        t.tab(i).view.lazyTitle = 'B';
        t.folders.push({ id: 'f1', name: 'Work', workspace: '1' });
        t.updateTab(i, { pinned: true, home: 'https://home.example/', label: 'Mine', icon: 'star', folder: 'f1', scroll: 400 });
        t.tidier.seen.set(i, 123);
        t.tab(i).view.webContents.setAudioMuted(true); t.autoReload.set(i, 60);
        return i;
    };
    /** What a tab has, in the terms of the agreed table. */
    const has = (t, i) => ({
        history: t.navigationHistory.getHistory(i).entries.length === 3 && t.navigationHistory.getCurrentUrl(i) === 'https://b.example/',
        scroll: t.tab(i).scroll === 400,
        own: t.tab(i).pinned && t.tab(i).home === 'https://home.example/' && t.tab(i).label === 'Mine' && t.tab(i).icon === 'star',
        folder: t.tab(i).folder === 'f1',
        muted: t.tab(i).view.webContents.isAudioMuted(),
    });

    test('tab record: what comes along when a tab is moved, duplicated, reopened or restored', () => {
        const t = window();
        const src = full(t);
        const r = record.capture(t, src);
        const other = window({ folders: [{ id: 'f1', name: 'Other', workspace: '1' }] });
        const base = { history: true, scroll: true };
        const moving = full(t);
        assert.deepStrictEqual(has(other, record.open(other, r, { as: 'move', livePage: t.releasePage(moving) })), { ...base, own: true, folder: false, muted: true });
        assert.deepStrictEqual(has(t, record.open(t, r, { as: 'duplicate', after: src })), { ...base, own: false, folder: true, muted: false });
        assert.deepStrictEqual(has(t, record.open(t, r, { as: 'reopen' })), { ...base, own: true, folder: true, muted: false });
        const back = record.open(t, r, { as: 'restore' });
        assert.deepStrictEqual(has(t, back), { ...base, own: true, folder: true, muted: false });
        assert.strictEqual(t.tab(back).view.kind, 'lazy', 'a restored tab loads when you go to it');
        assert.strictEqual(t.tidier.seen.get(back), 123);
        assert.throws(() => record.open(t, r, { as: 'moved' }), /unknown reason/);
        assert.throws(() => record.open(t, r, { as: 'move' }), /brings its page/);
    });

    test('tab record: a pinned tab is drawn pinned, once, however it comes back', () => {
        for (const as of ['move', 'reopen', 'restore']) {
            const t = window();
            const src = full(t);
            const r = record.capture(t, src);
            const i = record.open(t, r, { as, livePage: as === 'move' ? t.releasePage(src) : null });
            assert.deepStrictEqual(t.sent.filter(([ch]) => ch === 'pin-tab'), [['pin-tab', { index: i }]], as);
        }
    });

    test('tab record: reopening leaves a folder that is gone, and its neighbour\'s', () => {
        const t = window();
        const r = { ...record.capture(t, full(t)), folder: 'deleted' };
        const beside = t._add('normal', { url: 'https://n.example/' });
        t.updateTab(beside, { folder: 'f1' });
        assert.strictEqual(t.tab(record.open(t, r, { as: 'reopen', after: beside })).folder, null);
    });

    test('tab record: page tabs open as page tabs, without a history that could load a site in them', () => {
        const t = window();
        const i = t._add('page:settings', { url: 'settings/privacy' });
        t.tab(i).view.pageType = 'settings';
        const r = { ...record.capture(t, i), history: [{ url: 'https://a.example/' }, { url: 'settings/privacy' }], historyIndex: 1 };
        const n = record.open(t, r, { as: 'reopen' });
        assert.strictEqual(t.tab(n).view.kind, 'page:settings');
        assert.strictEqual(t.navigationHistory.canGoBack(n), false);
        assert.strictEqual(t.tab(record.open(t, { ...r, url: 'home', page: null }, { as: 'reopen' })).view.kind, 'normal');
    });

    test('tab record: the session row has no live-only fields, caps history, and sends an Essential home', () => {
        const t = window();
        const i = full(t);
        const row = record.sessionRow(t, i);
        assert.deepStrictEqual(Object.keys(row).sort(), ['container', 'folder', 'history', 'historyIndex', 'home', 'icon', 'label', 'pinned', 'scroll', 'seen', 'title', 'url', 'workspace']);
        assert.strictEqual('history' in record.sessionRow(t, i, { keepHistory: false }), false);
        const many = Array.from({ length: 60 }, (_, n) => ({ url: `https://a.example/${n}` }));
        t.navigationHistory.restoreTab(i, many, 58);
        const long = record.sessionRow(t, i);
        assert.strictEqual(long.history.length, record.MAX_SAVED_HISTORY);
        assert.strictEqual(long.history[long.historyIndex].url, 'https://a.example/58');
        t._essentialHomeOfTab = () => 'https://essential.example/';
        const ess = record.sessionRow(t, i);
        assert.deepStrictEqual([ess.url, ess.scroll, 'history' in ess], ['https://essential.example/', 0, false]);
    });

    test('tab record: forget leaves nothing of the tab behind', () => {
        const t = window();
        const i = full(t);
        record.forget(t, i);
        const left = Object.entries(t).filter(([k, v]) => (v instanceof Map || v instanceof Set) && v.has(i)).map(([k]) => k);
        assert.deepStrictEqual([left, t.tabOrder], [[], []]);
    });

    // ── Moving between windows ──────────────────────────────────────────────
    /** Run `fn` with a profiles module that knows spaces 1–3; 3 is locked. */
    const withSpaces = (fn) => {
        const stub = { getSpace: (id) => (['1', '2', '3'].includes(String(id)) ? { id, name: 'S' + id, locked: String(id) === '3' } : null) };
        const id = require.resolve(path.join(root, 'features/spaces'));
        const was = require.cache[id];
        require.cache[id] = { id, filename: id, loaded: true, exports: stub };
        lock._reset({ spacesStub: stub });
        const put = () => { if (was) require.cache[id] = was; else delete require.cache[id]; lock._setVerifier(null); lock._reset(); };
        let r;
        try { r = fn(); }
        catch (e) { put(); throw e; }
        return r?.then ? r.finally(put) : put();
    };
    const recordOf = (t) => ({ tabs: t, spaceId: t.spaceId, window: { focus() {}, moveTop() {}, isDestroyed: () => false } });
    const windowManager = {
        switchSpace(windowRecord, id) {
            windowRecord.spaceId = windowRecord.tabs.spaceId = id;
            if (!windowRecord.tabs.tabOrder.some(i => windowRecord.tabs.tab(i).workspace === id)) windowRecord.tabs._add('normal', { url: 'home' });
        },
    };

    test('moving a tab: private and normal windows never exchange tabs', () => withSpaces(() => {
        const normal = window(), secret = window({ isPrivateWindow: true });
        const a = normal._add('normal', { url: 'https://a.example/' }), b = secret._add('normal', { url: 'https://b.example/', priv: true });
        assert.strictEqual(move.moveTab(windowManager, recordOf(normal), a, recordOf(secret)), false);
        assert.strictEqual(move.moveTab(windowManager, recordOf(secret), b, recordOf(normal)), false);
        assert.deepStrictEqual([normal.tabOrder, secret.tabOrder], [[a], [b]], 'both stay where they were');
    }));

    test('moving a tab: a private tab stays private and keeps its live session', () => withSpaces(() => {
        const from = window(), to = window();
        const i = from._add('normal', { url: 'https://a.example/', priv: true });
        const { view } = from.tab(i);
        assert.strictEqual(move.moveTab(windowManager, recordOf(from), i, recordOf(to)), true);
        const n = to.activeTabIndex;
        assert.deepStrictEqual([to.tab(n).private, to.tab(n).view === view, !!view.privateSession], [true, true, true]);
        assert.deepStrictEqual([from.closed, from.wiped], [[], undefined], 'moved, so never closed');
    }));

    test('moving a tab: it lands where it was dropped, splits there, and was never closed', () => withSpaces(() => {
        const from = window(), to = window();
        const i = from._add('normal', { url: 'https://a.example/' });
        const one = to._add('normal', { url: 'https://1.example/' }), two = to._add('normal', { url: 'https://2.example/' });
        to.activeTabIndex = two;
        move.moveTab(windowManager, recordOf(from), i, recordOf(to), { after: one, zone: 'left' });
        assert.deepStrictEqual(to.tabOrder.map(x => to.tab(x).url), ['https://1.example/', 'https://a.example/', 'https://2.example/']);
        assert.deepStrictEqual([to.split, from.closed, from.tabOrder], [[two, 'left'], [], []]);
    }));

    test('moving a tab: a window showing another space goes to the tab\'s, without a stray new tab', () => withSpaces(() => {
        const from = window({ spaceId: '2' }), to = window();
        const i = from._add('normal', { url: 'https://a.example/' });
        const one = to._add('normal', { url: 'https://1.example/' });
        to.activeTabIndex = one;
        const windowRecord = recordOf(to);
        move.moveTab(windowManager, recordOf(from), i, windowRecord, { after: one, zone: 'left' });
        assert.strictEqual(windowRecord.spaceId, '2');
        assert.deepStrictEqual(to.tabOrder.map(x => [to.tab(x).url, to.tab(x).workspace]), [['https://1.example/', '1'], ['https://a.example/', '2']]);
        assert.strictEqual(to.split, null, 'the page it was dropped beside is no longer showing');
    }));

    test('tearing a tab off: its own space, private for a private tab; it stays put until the window is ready', () => withSpaces(() => {
        const from = window({ spaceId: '2' });
        const i = from._add('normal', { url: 'https://a.example/', priv: true });
        const { view } = from.tab(i);
        const b = { x: 1, y: 2, width: 800, height: 600 };
        assert.throws(() => move.tearOff({ createWindow() { throw new Error('no window'); } }, recordOf(from), i, b));
        let opts = null;
        const windowManager = { createWindow: (_w, _h, o) => { opts = o; return { window: { setBounds() {}, focus() {} } }; } };
        assert.ok(move.tearOff(windowManager, recordOf(from), i, b));
        assert.deepStrictEqual([opts.private, opts.space, from.tab(i).view], [true, '2', view]);
        const to = window({ spaceId: '2', isPrivateWindow: true });
        assert.strictEqual(opts.takeTab(to), true);
        assert.strictEqual(to.tab(to.activeTabIndex).view, view, 'the very same page');
        assert.deepStrictEqual([from.tabOrder, from.closed, from.wiped], [[], [], undefined]);
        assert.strictEqual(opts.takeTab(window()), false, 'the tab had already gone');
    }));

    test('a page that is closing, unloading or filling the screen stays in its window', () => withSpaces(() => {
        const from = window(), to = window();
        const i = from._add('normal', { url: 'https://a.example/' });
        from.activeTabIndex = i;
        const { view } = from.tab(i);
        const refused = () => move.moveTab({}, recordOf(from), i, recordOf(to)) === false && move.tearOff({}, recordOf(from), i, {}) === null;
        for (const flag of ['_unloading', '_askingClose']) {
            view[flag] = true;
            assert.ok(refused(), flag);
            view[flag] = false;
        }
        from.isHtmlFullScreen = true;
        assert.ok(refused(), 'full screen');
        assert.deepStrictEqual([from.tabOrder, to.tabOrder], [[i], []]);
    }));

    test('a window lets go of every listener it put on a page', () => {
        const EventEmitter = require('events');
        const { hooksOf } = require(path.join(root, 'features/tabs/live-page'));
        const webContents = Object.assign(new EventEmitter(), { ipc: new EventEmitter() });
        const view = { webContents }, heard = [];
        webContents.on('title', () => heard.push('page\'s own'));
        const watch = (who) => {
            hooksOf(view).on('title', () => heard.push(who));
            hooksOf(view).once('gone', () => heard.push(who));
            hooksOf(view).ipc('pong', () => heard.push(who));
        };
        const ring = () => { heard.length = 0; webContents.emit('title'); webContents.emit('gone'); webContents.ipc.emit('pong'); return heard.join(); };
        watch('old');
        hooksOf(view).onRelease(() => heard.push('released'));
        hooksOf(view).onRelease(() => { throw new Error('one failing must not keep the rest'); });
        hooksOf(view).release();
        assert.deepStrictEqual(heard, ['released']);
        watch('new');
        assert.strictEqual(ring(), 'page\'s own,new,new,new');
        hooksOf(view).release();
        assert.strictEqual(ring(), 'page\'s own');
    });

    // A listener put straight on the page would stay behind when its tab moves.
    test('tab listeners go through hooksOf, so a page can change windows', () => {
        for (const f of ['features/tabs/listeners.js', 'features/tabs/page-tint.js', 'features/tabs.js']) {
            const src = fs.readFileSync(path.join(root, f), 'utf8');
            assert.deepStrictEqual(src.match(/\b(tab|view)\.webContents(\.ipc)?\.(on|once)\(.*/g), null, f);
        }
    });

    test('a closed tab stays closed, and a misspelt detail is refused', () => {
        const t = window();
        const i = t._add('normal', { url: 'https://a.example/' });
        record.forget(t, i);
        t.updateTab(i, { url: 'https://late.example/' }); // a page event after the close
        assert.strictEqual(t.tab(i), undefined);
        const j = t._add('normal', {});
        assert.throws(() => t.updateTab(j, { lable: 'x' }), TypeError);
    });

    // Each detail once had a list of its own (tabs.tabMap, tabs.tabUrls, …).
    // They are gone, and `tabs?.tabMap?.get(i)` would fail without a word.
    test('no code uses the old per-tab lists', () => {
        const old = /\b(tabMap|tabUrls|tabProfiles|tabContainers|privateTabs|pinnedTabs|pinnedHome|tabLabels|tabIcons|tabFolders|tabScroll|tabLastActive|readerMode|readerArticles|readerOriginal|tabSearchFrom)\b/;
        const files = ['main.js', ...['features', 'ipc'].flatMap(d => fs.readdirSync(path.join(root, d), { recursive: true }).map(f => path.join(d, f)))]
            .filter(f => f.endsWith('.js'));
        assert.ok(files.length > 100, 'looked at the code');
        assert.deepStrictEqual(files.filter(f => old.test(fs.readFileSync(path.join(root, f), 'utf8'))), []);
    });

    test('recently closed does not name a locked space\'s tabs until it is opened', () => withSpaces(() => {
        const rc = require(path.join(root, 'features/recently-closed'));
        const before = rc._closedWindows.splice(0);
        try {
            const windowRecord = { tabs: { closedTabHistory: [{ url: 'https://secret.example/', title: 'Secret', workspace: '3', closedAt: 1 }] } };
            const row = (title, workspace) => ({ url: 'https://x.example/', title, workspace });
            rc.addWindow({ profile: '3', tabs: [row('Hidden', '3')] });
            rc.addWindow({ profile: '1', tabs: [row('Hidden too', '3'), row('Open', '1')] });
            const labels = () => rc.template(windowRecord, null).map(x => x.label || '').join('|');
            assert.ok(!/Secret|Hidden/.test(labels()), labels());
            assert.ok(/Open/.test(labels()));
            assert.strictEqual(rc.template(windowRecord, null)[0].enabled, true, 'the shortcut still works, and asks');
            lock._unlocked.add('3');
            assert.ok(/Secret/.test(labels()) && /Hidden/.test(labels()));
        }
        finally { rc._closedWindows.splice(0, Infinity, ...before); }
    }));

    // Last: it settles later, holding the stand-in profiles until then.
    test('going to a locked space asks first; a refusal changes nothing', () => withSpaces(async () => {
        const windowRecord = recordOf(window());
        let retried = 0;
        lock._setVerifier(async () => false);
        assert.strictEqual(move.enterSpace(windowManager, windowRecord, '3', () => retried++), null);
        await new Promise(r => setTimeout(r, 20));
        assert.deepStrictEqual([retried, windowRecord.spaceId], [0, '1']);
        lock._setVerifier(async () => true);
        assert.strictEqual(move.enterSpace(windowManager, windowRecord, '3', () => retried++), null);
        await new Promise(r => setTimeout(r, 20));
        assert.strictEqual(retried, 1);
        assert.strictEqual(move.enterSpace(windowManager, windowRecord, '3').switched, true);
        assert.strictEqual(move.enterSpace(windowManager, windowRecord, 'gone').switched, false, 'a deleted space leaves you where you are');
    }));
};
