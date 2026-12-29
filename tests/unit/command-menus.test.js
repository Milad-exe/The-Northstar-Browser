'use strict';
// A command in a menu (features/commands.js): what the row says, when it can be
// used, and that picking it does what the command's key does.
module.exports = ({ test, assert, root, path, tabsWith }) => {
    const fs = require('fs');
    const commands = require(path.join(root, 'features/commands'));
    const Shortcuts = require(path.join(root, 'features/shortcuts'));
    const organize = require(path.join(root, 'features/tabs/organize'));

    /** A window: tabs 1 (pinned), 2, 3 in space 1, tab 4 in space 2, tab 5 an
     *  Essential; 2 is on show. `did` collects what was done to them. */
    const windowWith = (more = {}) => {
        const did = [];
        const note = (what) => (...args) => { did.push([what, ...args].join(' ')); };
        const page = (muted = false) => ({ webContents: { isAudioMuted: () => muted, getURL: () => 'https://a.example/' } });
        const tabs = tabsWith({
            1: { url: 'https://a.example/', pinned: true, workspace: '1', view: page() },
            2: { url: 'https://b.example/', workspace: '1', view: page() },
            3: { url: 'https://c.example/', workspace: '1', view: page(true) },
            4: { url: 'https://d.example/', workspace: '2', view: page() },
            5: { url: 'https://e.example/', workspace: '1', view: page() },
        }, {
            activeTabIndex: 2, profileId: '1', closedTabHistory: [],
            navigationHistory: { canGoBack: (i) => i === 3, canGoForward: () => false },
            persistence: { get: (k) => ({ bookmarkBarVisible: true, tabBarSide: 'top' }[k]) },
            tabsInWorkspace(space) { return [...this.records.keys()].filter((i) => this.tab(i).workspace === space); },
            essentialKeyOfTab: (i) => (i === 5 ? 'e|' : null),
            otherTabs: organize.otherTabs,
            askToClose(i, proceed) { did.push('ask ' + i); proceed(); },
            removeTab: note('remove'), closePinnedPage: note('closePinnedPage'), showTab: note('show'),
            pinTab: note('pin'), muteTab: note('mute'), duplicateTab(i) { did.push('duplicate ' + i); return 9; },
            goBack: note('back'), openInternalPage: note('open'), reopenClosedTab: note('reopen'),
            ...more,
        });
        const sent = [];
        const window = { on() { }, isDestroyed: () => true, webContents: { send: (c) => sent.push(c) } };
        tabs.shortcuts = new Shortcuts(window, tabs, null);
        return { tabs, did, sent };
    };

    test('every command in the list has a name, and every one a menu shows can run', () => {
        const { tabs } = windowWith();
        const handlers = tabs.shortcuts.commandHandlers();
        const shownOnly = new Set(['inspectElement', 'undo', 'redo', 'cut', 'copy', 'paste', 'pasteAsPlainText', 'selectAll', 'emoji']);
        for (const id of commands.commandIds()) {
            for (const surface of [undefined, 'tabMenu', 'pageMenu'])
                assert.ok(/^[A-Z]/.test(commands.describe(id, { surface }).label), `${id} has no name`);
            assert.strictEqual(typeof handlers[id] === 'function', !shownOnly.has(id), id);
        }
        for (const id of Object.keys(handlers))
            assert.ok(commands.commandIds().includes(id), `${id} is not in the list`);
        for (const [, id] of commands.KEY_BINDINGS)
            assert.ok(commands.commandIds().includes(id), `${id} has a key but is not in the list`);
        assert.throws(() => commands.describe('nope'), /no such command/);
    });

    test('the main menu names real commands and writes no label or key of its own', () => {
        const html = fs.readFileSync(path.join(root, 'renderer/Menu/index.html'), 'utf8');
        const ids = [...html.matchAll(/data-command="(\w+)"/g)].map((m) => m[1]);
        assert.strictEqual(ids.length, 13);
        for (const id of ids)
            assert.ok(commands.commandIds().includes(id), id);
        assert.ok(!/data-sc=/.test(html));
    });

    test('no menu writes a command\'s keys down again', () => {
        const files = ['features/recently-closed.js', 'features/app-menu.js', 'features/tab-context-menu.js', 'features/window-context-menu.js',
            'ipc/bookmarks.js', 'renderer/renderer.js', 'renderer/Menu/menu.js'];
        for (const f of files)
            assert.ok(!/['"](CmdOrCtrl|Ctrl|Cmd)\+(Shift\+|Alt\+)?\S+['"]/.test(fs.readFileSync(path.join(root, f), 'utf8')), f);
    });

    test('a row shows the state of the tab it is for, not the one on show', () => {
        const { tabs } = windowWith();
        const row = (id, tab, surface) => commands.describe(id, { tabs, tab, surface, platform: 'win32' });
        assert.strictEqual(row('togglePin', 1).label, 'Unpin tab');
        assert.strictEqual(row('togglePin').label, 'Pin tab');
        assert.strictEqual(row('togglePin', 1, 'tabMenu').label, 'Unpin');
        assert.strictEqual(row('togglePin', 1).glyph, 'unpin');
        assert.strictEqual(row('toggleMute', 3).label, 'Unmute tab');
        assert.strictEqual(row('back', 3).enabled, true);
        assert.strictEqual(row('back').enabled, false);
        assert.strictEqual(row('toggleBookmarkBar').checked, true);
        assert.strictEqual(row('toggleTabBarSide').label, 'Tabs on side');
        assert.strictEqual(row('reopenClosedTab').enabled, false, 'nothing closed yet');
        assert.strictEqual(row('closeTab', 2, 'tabMenu').label, 'Close');
        assert.strictEqual(row('closeTab', 2).accelerator, 'CmdOrCtrl+W');
        assert.strictEqual(commands.describe('back').enabled, true, 'with no window, a row has no state');
    });

    test('page rows are off on the browser\'s own pages, and with no tab at all', () => {
        const { tabs } = windowWith();
        tabs.updateTab(2, { url: 'settings' });
        const on = (id) => commands.describe(id, { tabs }).enabled;
        assert.deepStrictEqual(['savePage', 'viewSource', 'devTools', 'print', 'find'].map(on), [false, false, false, true, true]);
        tabs.activeTabIndex = -1;
        assert.deepStrictEqual(['print', 'find', 'closeTab', 'newTab'].map(on), [false, false, false, true]);
    });

    test('a state that cannot be read leaves the row usable', () => {
        const { tabs } = windowWith({ navigationHistory: { canGoBack() { throw new Error('closing'); } } });
        assert.strictEqual(commands.describe('back', { tabs }).enabled, true);
    });

    test('picking a row runs the command on its tab, as its key does on the active one', () => {
        const { tabs, did, sent } = windowWith();
        const pick = (id, tab) => commands.menuItem(id, { tabs, tab }).click();
        pick('togglePin', 3); pick('toggleMute', 3); pick('duplicateTab', 1); pick('back', 3);
        tabs.shortcuts.commandHandlers().togglePin();
        pick('toggleBookmarkBar');
        assert.deepStrictEqual(did, ['pin 3', 'mute 3', 'duplicate 1', 'back 3', 'pin 2']);
        assert.deepStrictEqual(sent, ['toggle-bookmark-bar']);
    });

    test('a tab that closed while its menu was open: nothing happens to any other', () => {
        const { tabs, did } = windowWith();
        assert.strictEqual(commands.run('closeTab', { tabs, tab: 77 }), false);
        assert.strictEqual(commands.run('closeTab', {}), false);
        assert.deepStrictEqual(did, []);
    });

    test('closing: a pinned tab keeps its place, any other goes, asking its page first', () => {
        const { tabs, did } = windowWith();
        commands.run('closeTab', { tabs, tab: 1 });
        commands.run('closeTab', { tabs, tab: 3 });
        assert.deepStrictEqual(did, ['closePinnedPage 1', 'ask 3', 'remove 3']);
        did.length = 0;
        tabs.activeTabIndex = 1;
        tabs.shortcuts.commandHandlers().closeTab();
        assert.deepStrictEqual(did, ['closePinnedPage 1'], 'Ctrl+W on it does the same');
    });

    test('Close other tabs leaves pinned tabs, Essentials and other spaces alone', () => {
        const { tabs, did } = windowWith();
        commands.run('closeOtherTabs', { tabs, tab: 3 });
        assert.deepStrictEqual(did, ['show 3', 'ask 2', 'remove 2']);
        assert.strictEqual(commands.describe('closeOtherTabs', { tabs, tab: 3 }).enabled, true);
        tabs.records.delete(3);
        assert.strictEqual(commands.describe('closeOtherTabs', { tabs, tab: 2 }).enabled, false, 'no others');
    });

    test('Settings, History and Bookmarks open once; a section goes to the open Settings', () => {
        const { tabs, did } = windowWith();
        commands.run('history', { tabs });
        assert.strictEqual(did.pop().trim(), 'open history');
        const ran = [];
        tabs.tab(3).view.pageType = 'settings';
        tabs.tab(3).view.webContents.executeJavaScript = async (js) => { ran.push(js); };
        commands.run('settings', { tabs });
        commands.run('passwords', { tabs });
        assert.deepStrictEqual(did, ['show 3', 'show 3']);
        assert.deepStrictEqual(ran, ['location.hash = "passwords"']);
    });

    test('your own keys show in every menu at once', () => {
        const { tabs } = windowWith();
        commands.setOverrides({ reopenClosedTab: ['Alt+Z'], history: [] });
        try {
            const recent = require(path.join(root, 'features/recently-closed')).template({ tabs })[0];
            assert.strictEqual(recent.accelerator, 'Alt+Z');
            assert.strictEqual(commands.describe('history', { tabs }).accelerator, undefined, 'a command with no key shows none');
        }
        finally { commands.setOverrides({}); }
    });
};
