'use strict';
// Which tabs, windows and sessions extensions reach (features/extensions.js).
const EventEmitter = require('events');

module.exports = ({ test, assert, root, path, tabsWith }) => {
    test('a closed window takes its pages with it and is not saved again', async () => {
        const saved = [], ended = [];
        const Tabs = require(path.join(root, 'features/tabs'));
        const tabs = Object.assign(Object.create(Tabs.prototype), tabsWith({ 1: {}, 2: {} }));
        tabs.persistence = { saveWindowState: () => saved.push(1), get: () => true, getPersistMode: () => true };
        tabs.buildSerializableState = () => ({});
        tabs.destroyTab = (view) => ended.push(view);
        tabs.saveStateDebounced();
        tabs.windowClosed();
        tabs.saveStateDebounced();
        await new Promise(r => setTimeout(r, 260));
        assert.deepStrictEqual([ended.length, saved.length], [2, 0]);
    });

    const { constructor: Extensions } = require(path.join(root, 'features/extensions'));
    const page = (session = null) => ({ session });
    const tab = (more = {}) => ({ view: { webContents: page(more.session), pageType: more.pageType }, private: !!more.private, container: more.container || null });
    function window(tabs, { isPrivateWindow = false, active = 1 } = {}) {
        const records = new Map(tabs.map((t, i) => [i + 1, t]));
        const win = { id: Math.random(), webContents: {} };
        return { window: win, tabs: { records, mainWindow: win, isPrivateWindow, activeTabIndex: active, tab: (i) => records.get(i) } };
    }
    function setup(...windows) {
        const x = new Extensions();
        x.windowManager = { getAllWindows: () => windows, getMostRecentlyFocusedWindow: () => windows[0], getPrimaryWindow: () => windows[0] };
        return x;
    }
    function session(...loaded) {
        const exts = new Map(loaded.map(e => [e.id, e])), calls = [];
        const extensions = Object.assign(new EventEmitter(), {
            getAllExtensions: () => [...exts.values()],
            removeExtension: (id) => { calls.push('-' + id); exts.delete(id); },
            loadExtension: async (p) => { calls.push('+' + p); await null; exts.set(p[0], { id: p[0], path: p }); },
        });
        return { extensions, calls, paths: () => [...exts.values()].map(e => e.path) };
    }

    test('extensions never work in a private window, even one in front', () => {
        const secret = window([tab({ private: true })], { isPrivateWindow: true }), normal = window([tab()]);
        assert.strictEqual(setup(secret, normal)._activeWindow(), normal);
        assert.strictEqual(setup(secret)._activeWindow(), null);
        assert.strictEqual(setup(secret, normal)._buttonTarget(secret.window.webContents), null);
    });

    test('a toolbar button is about the page in front, or about none', () => {
        const main = {}, work = {}, mine = tab({ session: work });
        const windowRecord = window([mine, tab({ private: true }), tab({ pageType: 'settings' })]);
        const x = setup(windowRecord);
        x.session = main;
        x.hosts.set(main, 'main').set(work, 'work');
        const target = (active) => { windowRecord.tabs.activeTabIndex = active; const { page: p, library } = x._buttonTarget(windowRecord.window.webContents); return [p, library]; };
        assert.deepStrictEqual(target(1), [mine.view.webContents, 'work']);
        assert.deepStrictEqual(target(2), [null, 'main']);
        assert.deepStrictEqual(target(3), [null, 'main']);
    });

    test('every session hears what a window shows, and only its own page', () => {
        const main = {}, work = {}, mine = tab({ session: work }), windowRecord = window([mine]), told = [];
        const x = setup(windowRecord);
        for (const [name, s] of [['main', main], ['work', work]])
            x.hosts.set(s, { show: (win, p) => told.push([name, win === windowRecord.window, p]) });
        x.tabShown(windowRecord.tabs);
        assert.deepStrictEqual(told, [['main', true, null], ['work', true, mine.view.webContents]]);
        told.length = 0;
        x.tabShown({ ...windowRecord.tabs, isPrivateWindow: true });
        assert.deepStrictEqual(told, []);
    });

    test('a session gets each installed extension once, and its new version instead of the old', async () => {
        const x = setup(), s = session();
        x._readPendingRemoval = () => ['c'];
        await Promise.all([x._loadInto(s, { id: 'a', path: 'a1' }), x._loadInto(s, { id: 'a', path: 'a1' })]);
        await x._loadInto(s, { id: 'a', path: 'a1' });
        assert.deepStrictEqual(s.calls, ['+a1']);
        await x._loadInto(s, { id: 'a', path: 'a2' });
        assert.deepStrictEqual(s.calls, ['+a1', '-a', '+a2']);
        x.disabled.b = { path: 'b1' };
        await x._loadInto(s, { id: 'b', path: 'b1' });
        await x._loadInto(s, { id: 'c', path: 'c1' });
        assert.deepStrictEqual(s.paths(), ['a2'], 'not one that is off or being removed');
    });
};
