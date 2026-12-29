'use strict';
// Rows that once did nothing, or did it in the wrong place: what a menu offers
// for what was clicked, and where a page opened from one ends up.
module.exports = ({ test, assert, root, path, tabsWith }) => {
    const PageMenu = require(path.join(root, 'features/tab-context-menu'));
    const organize = require(path.join(root, 'features/tabs/organize'));
    const navigation = require(path.join(root, 'features/tabs/navigation'));
    const stripOrder = require(path.join(root, 'renderer/lib/strip-order'));

    const pageView = (more = {}, url = 'https://a.example/') => ({
        webContents: { getURL: () => url, getZoomFactor: () => 1, isDestroyed: () => false, stop() { }, loadURL() { }, once() { } },
        ...more,
    });
    /** The labels of the page menu for a click described by `params`. */
    const labels = (view, params, more = {}) => {
        const tabs = tabsWith({ 1: { url: 'https://a.example/', view } }, { activeTabIndex: 1, ...more });
        return new PageMenu(view, { editFlags: {}, ...params }, tabs).getTemplate().filter((r) => r.label).map((r) => r.label);
    };
    const link = { linkURL: 'https://b.example/', linkText: 'B' };

    test('page menu: a link offers only what its address can do', () => {
        const web = labels(pageView(), link);
        for (const row of ['Open link in new tab', 'Glance at link', 'Open link beside this page', 'Copy clean link', 'Bookmark link'])
            assert.ok(web.includes(row), row);
        for (const linkURL of ['mailto:a@b.example', 'tel:123', 'javascript:void 0', 'file:///C:/x.txt', 'northstar://settings/']) {
            const rows = labels(pageView(), { ...link, linkURL });
            assert.ok(!rows.some((r) => /^(Open|Glance|Bookmark)/.test(r)), `${linkURL}: ${rows}`);
            assert.ok(rows.includes('Copy link address'), linkURL);
        }
        assert.ok(labels(pageView({}, 'file:///C:/index.html'), { ...link, linkURL: 'file:///C:/x.txt' }).includes('Open link in new tab'),
            'a file may link to a file');
        const image = { mediaType: 'image', srcURL: 'data:image/png;base64,AAAA' };
        assert.ok(!labels(pageView(), image).includes('Open image in new tab'));
        assert.ok(labels(pageView(), { ...image, srcURL: 'https://b.example/i.png' }).includes('Open image in new tab'));
    });

    test('page menu: a private page offers no way out of private, and a glance no split', () => {
        const rows = labels(pageView({ isPrivate: true }), link);
        assert.ok(rows.includes('Open link in new private window'));
        assert.ok(!rows.includes('Open link in new window') && !rows.includes('Open link beside this page'), String(rows));
        const tabs = tabsWith({ 1: { view: pageView() } }, { activeTabIndex: 1 });
        const glance = new PageMenu(pageView(), { editFlags: {}, ...link }, tabs).getTemplate().map((r) => r.label);
        assert.ok(glance.includes('Open link in new tab') && !glance.includes('Open link beside this page'));
    });

    test('a page opened from another is as private, and signed in, as that one', () => {
        const made = [], shown = [];
        const tabs = {
            openFromPage: navigation.openFromPage, openSource: navigation.openSource, showTab: (i) => shown.push(i),
            createLazyTab(url, title, pinned, isPrivate, after, eager, container) { made.push({ url, isPrivate, after, eager, container }); return 7; },
        };
        const from = (view) => { tabs.openFromPage(view, 'https://b.example/'); return made.pop(); };
        assert.deepStrictEqual(from(pageView({ isPrivate: true })), { url: 'https://b.example/', isPrivate: true, after: true, eager: true, container: null });
        assert.strictEqual(from(pageView({ containerId: 'work' })).container, 'work');
        assert.strictEqual(from(pageView()).isPrivate, false);
        tabs.openSource(pageView({ isPrivate: true }));
        assert.strictEqual(made[0].url, 'view-source:https://a.example/');
        assert.strictEqual(made[0].isPrivate, true);
        assert.deepStrictEqual(shown, [7]);
        tabs.openSource(pageView({}, 'northstar://settings/'));
        assert.strictEqual(made.length, 1, 'only a website has a source to show');
    });

    test('a click in an embedded frame of a zoomed page is found where it is', async () => {
        const main = { parent: null, executeJavaScript: async () => ({ x: 100, y: 50 }) };
        const frame = { parent: main, executeJavaScript: async () => ({ ok: true }) };
        const view = pageView();
        Object.assign(view.webContents, { mainFrame: main, getZoomFactor: () => 2 });
        const menu = new PageMenu(view, { editFlags: {} }, tabsWith({ 1: { view } }, { activeTabIndex: 1 }));
        const inFrame = await menu.clickedFrame({ x: 300, y: 200, frame });
        assert.strictEqual(inFrame.frame, frame);
        assert.deepStrictEqual(inFrame.at, { x: 50, y: 50, left: 100, top: 50 });
        assert.deepStrictEqual((await menu.clickedFrame({ x: 300, y: 200 })).at, { x: 150, y: 100, left: 0, top: 0 });
    });

    /** Folder f1 holds f2, which holds f3; tab 1 in f1, tab 2 in f3, tab 3 loose. */
    const foldersIn = (more = {}) => tabsWith({
        1: { folder: 'f1', workspace: '1', url: 'https://a.example/', view: pageView() },
        2: { folder: 'f3', workspace: '1', url: 'https://b.example/', view: pageView() },
        3: { workspace: '1', url: 'https://c.example/', view: pageView() },
    }, {
        ...organize, activeTabIndex: 3, profileId: '1', tabOrder: [1, 2, 3],
        folders: [{ id: 'f0', workspace: '1' }, { id: 'f1', parent: 'f0', workspace: '1' }, { id: 'f2', parent: 'f1', workspace: '1' }, { id: 'f3', parent: 'f2', workspace: '1' }],
        mainWindow: { webContents: { send() { } } }, sendTabUpdate() { }, computeDisplayTitleFor: () => '', ...more,
    });

    test('a folder moved to another space takes the folders inside it, and leaves the one around it', () => {
        const tabs = foldersIn();
        tabs.moveFolderToWorkspace('f1', '2');
        assert.deepStrictEqual(tabs.folders.map((f) => [f.id, f.workspace, f.parent]),
            [['f0', '1', undefined], ['f1', '2', undefined], ['f2', '2', 'f1'], ['f3', '2', 'f2']]);
        assert.deepStrictEqual([1, 2, 3].map((i) => tabs.tab(i).workspace), ['2', '2', '1']);
        // One already left behind by an older version is drawn, not lost.
        const drawn = stripOrder.childrenByParent([{ id: 'f2', parent: 'gone' }, { id: 'f3', parent: 'f2' }]);
        assert.deepStrictEqual([...drawn].map(([p, l]) => [p, l.map((f) => f.id)]), [[null, ['f2']], ['f2', ['f3']]]);
    });

    test('moving away the folder you are in, with nothing else open, leaves a new tab', () => {
        const opened = [];
        const tabs = foldersIn({ activeTabIndex: 1, openNewTabPage: () => opened.push('new tab') });
        tabs.updateTab(3, { workspace: '2' });
        tabs.moveFolderToWorkspace('f0', '2');
        assert.deepStrictEqual(opened, ['new tab']);
    });

    test('a page on screen is never unloaded: the tab you are on, or the other half of its split', () => {
        const tabs = foldersIn({ splitPair: [3, 1] });
        assert.strictEqual(tabs.unloadTab(3), false);
        assert.strictEqual(tabs.unloadTab(1), false);
        tabs.splitPair = [1, 2]; // a split you are not looking at
        assert.strictEqual(tabs.unloadTab(1), true);
    });

    test('closing several tabs wears the same icon whichever way the tabs run', () => {
        const { forLabel } = require(path.join(root, 'renderer/lib/menu-glyphs'));
        for (const label of ['Close tabs below', 'Close tabs to the right', 'Close all but this'])
            assert.strictEqual(forLabel(label), 'closeOthers', label);
    });

    test('the menu bar calls spaces spaces', () => {
        const names = require(path.join(root, 'features/app-menu')).barMenus().map((m) => m.label);
        assert.ok(names.includes('Spaces') && !names.includes('Profiles'), String(names));
    });
};
