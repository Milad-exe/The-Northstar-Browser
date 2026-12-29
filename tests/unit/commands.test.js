'use strict';
// Commands, key bindings and the shortcut matcher (Workstream E).
//  - The golden tables pin, per platform, every bound accelerator in its
//    registration order (the first match wins) and the hint every menu shows.
//  - The precompiled matcher (Shortcuts.findShortcut) is checked against a
//    frozen copy of the original string matcher over a corpus of keystrokes.
module.exports = ({ test, assert, root, path, tabsWith }) => {
    const Shortcuts = require(path.join(root, 'features/shortcuts'));
    const commands = require(path.join(root, 'features/commands'));

    /** Run `fn` with process.platform set to `platform`. */
    const onPlatform = (platform, fn) => {
        const real = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
        try { return fn(); }
        finally { Object.defineProperty(process, 'platform', real); }
    };
    /** A window's shortcut set as WindowManager builds it, on `platform`. */
    const shortcutsOn = (platform) => onPlatform(platform, () => {
        const sut = new Shortcuts({ on() { } }, {}, null);
        sut.registerAllShortcuts();
        return sut;
    });

    // ── E1: golden accelerator tables ────────────────────────────────────────
    const SHARED_HEAD = [
        'CmdOrCtrl+T', 'CmdOrCtrl+Alt+T', 'CmdOrCtrl+Alt+I', 'CmdOrCtrl+N', 'CmdOrCtrl+Shift+N',
        'CmdOrCtrl+Shift+P', 'CmdOrCtrl+W',
    ];
    const TABS_AND_SPACES = [
        'CmdOrCtrl+1', 'CmdOrCtrl+2', 'CmdOrCtrl+3', 'CmdOrCtrl+4', 'CmdOrCtrl+5',
        'CmdOrCtrl+6', 'CmdOrCtrl+7', 'CmdOrCtrl+8', 'CmdOrCtrl+9', 'CmdOrCtrl+Alt+1',
        'CmdOrCtrl+Alt+2', 'CmdOrCtrl+Alt+3', 'CmdOrCtrl+Alt+4', 'CmdOrCtrl+Alt+5',
        'CmdOrCtrl+Alt+6', 'CmdOrCtrl+Alt+7', 'CmdOrCtrl+Alt+8', 'CmdOrCtrl+Alt+9',
        'CmdOrCtrl+Alt+Up', 'CmdOrCtrl+Alt+Down', 'CmdOrCtrl+Shift+A', 'CmdOrCtrl+Shift+M',
        'CmdOrCtrl+Shift+Delete', 'CmdOrCtrl+Shift+E', 'CmdOrCtrl+Shift+L', 'Alt+Left', 'Alt+Right',
    ];
    const ADDRESS_AND_PAGE = [
        'CmdOrCtrl+Shift+R', 'Escape', 'CmdOrCtrl+K', 'CmdOrCtrl+L', 'CmdOrCtrl+E', 'F6', 'Shift+F6', 'Alt+D',
        'CmdOrCtrl+F', 'CmdOrCtrl+G', 'F3', 'CmdOrCtrl+Shift+G', 'Shift+F3', 'CmdOrCtrl+J',
        'CmdOrCtrl+P', 'CmdOrCtrl+U', 'CmdOrCtrl+S', 'CmdOrCtrl+Plus', 'CmdOrCtrl+-',
        'CmdOrCtrl+0', 'CmdOrCtrl+,',
    ];
    const BROWSER_UI = [
        'CmdOrCtrl+Shift+O', 'CmdOrCtrl+D', 'CmdOrCtrl+Shift+D', 'CmdOrCtrl+Shift+B',
        'CmdOrCtrl+\\', 'CmdOrCtrl+Shift+S', 'CmdOrCtrl+Shift+F', 'CmdOrCtrl+Alt+R',
        'Alt+Shift+R', 'CmdOrCtrl+Alt+P',
    ];
    const DEVELOPER = ['F12', 'CmdOrCtrl+Shift+I', 'CmdOrCtrl+Shift+J', 'CmdOrCtrl+Alt+Shift+J', 'Shift+Escape'];
    const WINDOWS_LINUX_MIDDLE = [
        'Ctrl+F4', 'Alt+Home', 'CmdOrCtrl+Shift+T', 'CmdOrCtrl+Shift+K', 'CmdOrCtrl+Tab',
        'CmdOrCtrl+Shift+Tab', 'Ctrl+PageDown', 'Ctrl+PageUp',
    ];
    const GOLDEN = {
        win32: [
            ...SHARED_HEAD, ...WINDOWS_LINUX_MIDDLE, ...TABS_AND_SPACES,
            'CmdOrCtrl+R', 'F5', ...ADDRESS_AND_PAGE, 'CmdOrCtrl+H', ...BROWSER_UI,
            'F10', 'Alt+F', 'Alt+E', 'CmdOrCtrl+M', 'F11', 'CmdOrCtrl+Shift+W', 'Alt+F4', ...DEVELOPER,
        ],
        linux: [
            ...SHARED_HEAD, ...WINDOWS_LINUX_MIDDLE, ...TABS_AND_SPACES,
            'CmdOrCtrl+R', 'F5', ...ADDRESS_AND_PAGE, 'CmdOrCtrl+H', ...BROWSER_UI,
            'Alt+F', 'Alt+E', 'CmdOrCtrl+M', 'F11', 'CmdOrCtrl+Shift+W', ...DEVELOPER,
        ],
        darwin: [
            ...SHARED_HEAD, 'Alt+Home', 'CmdOrCtrl+Shift+T', 'CmdOrCtrl+Shift+K', 'CmdOrCtrl+Tab',
            'CmdOrCtrl+Shift+Tab', ...TABS_AND_SPACES, 'Cmd+[', 'Cmd+Left', 'Cmd+]', 'Cmd+Right',
            'CmdOrCtrl+R', ...ADDRESS_AND_PAGE, 'CmdOrCtrl+Y', ...BROWSER_UI,
            'CmdOrCtrl+M', 'F11', 'Ctrl+Cmd+F', 'CmdOrCtrl+Shift+W', ...DEVELOPER,
            'CmdOrCtrl+Q', 'CmdOrCtrl+Shift+Q',
        ],
    };

    for (const platform of Object.keys(GOLDEN)) {
        test(`every window registers the golden accelerator list, in order (${platform})`, () => {
            assert.deepStrictEqual(shortcutsOn(platform).getRegisteredShortcuts(), GOLDEN[platform]);
        });
    }

    test('every bound command has a handler, and no platform binds a key twice', () => {
        const sut = Object.assign(Object.create(Shortcuts.prototype), { tabManager: {}, mainWindow: {} });
        const handlers = sut.commandHandlers();
        for (const platform of Object.keys(GOLDEN)) {
            const rows = commands.bindingsFor(platform);
            for (const { command } of rows)
                assert.strictEqual(typeof handlers[command], 'function', `${command} has a handler`);
            const keys = rows.map((r) => r.accelerator);
            assert.strictEqual(new Set(keys).size, keys.length, `${platform}: one row per key`);
        }
    });

    test('Ctrl+F4 and Ctrl+W run the same close-tab command', () => {
        const sut = shortcutsOn('win32');
        assert.strictEqual(sut.shortcuts.get('Ctrl+F4'), sut.shortcuts.get('CmdOrCtrl+W'));
    });

    // ── E1: the matcher's cases ──────────────────────────────────────────────
    const NONE = { meta: false, control: false, shift: false, alt: false };
    const CTRL = { ...NONE, control: true };
    const match = (input, accel) => Shortcuts.prototype.matchesAccelerator.call({}, input, accel);

    test('matchesAccelerator: named keys, aliases and exact modifiers', () => {
        onPlatform('win32', () => {
            assert.ok(match({ ...CTRL, key: 't' }, 'CmdOrCtrl+T'));
            assert.ok(match({ ...CTRL, key: 'T' }, 'CmdOrCtrl+T'), 'case-insensitive key');
            assert.ok(!match({ ...CTRL, shift: true, key: 'T' }, 'CmdOrCtrl+T'), 'Shift must not be held');
            assert.ok(match({ ...CTRL, shift: true, key: 'T' }, 'CmdOrCtrl+Shift+T'));
            assert.ok(!match({ ...NONE, meta: true, key: 't' }, 'CmdOrCtrl+T'), 'CmdOrCtrl is Ctrl off macOS');
            assert.ok(match({ ...NONE, alt: true, key: 'ArrowLeft' }, 'Alt+Left'));
            assert.ok(match({ ...CTRL, key: 'PageDown' }, 'Ctrl+PageDown'));
            assert.ok(match({ ...CTRL, alt: true, key: 'ArrowUp' }, 'CmdOrCtrl+Alt+Up'));
            assert.ok(match({ ...CTRL, key: 'Tab' }, 'CmdOrCtrl+Tab'));
            assert.ok(match({ ...NONE, key: 'Escape' }, 'Escape'));
            assert.ok(match({ ...NONE, key: 'F11' }, 'F11'));
            assert.ok(match({ ...NONE, shift: true, key: 'F3' }, 'Shift+F3'));
            assert.ok(match({ ...NONE, alt: true, key: 'Home' }, 'Alt+Home'));
            assert.ok(match({ ...CTRL, shift: true, key: 'Delete' }, 'CmdOrCtrl+Shift+Delete'));
            assert.ok(match({ ...CTRL, key: ' ' }, 'CmdOrCtrl+Space'));
            assert.ok(match({ ...CTRL, key: 'Enter' }, 'CmdOrCtrl+Return'));
            assert.ok(match({ ...CTRL, key: 'Enter' }, 'CmdOrCtrl+Enter'));
        });
        onPlatform('darwin', () => {
            assert.ok(match({ ...NONE, meta: true, key: 't' }, 'CmdOrCtrl+T'), 'CmdOrCtrl is Cmd on macOS');
            assert.ok(!match({ ...CTRL, key: 't' }, 'CmdOrCtrl+T'));
            assert.ok(match({ ...NONE, meta: true, control: true, key: 'f' }, 'Ctrl+Cmd+F'));
            assert.ok(match({ ...NONE, meta: true, key: '[' }, 'Cmd+['));
        });
    });

    test('matchesAccelerator: Plus and Minus ignore Shift; digits match by physical key', () => {
        onPlatform('win32', () => {
            assert.ok(match({ ...CTRL, key: '=' }, 'CmdOrCtrl+Plus'), 'Ctrl+= is zoom in');
            assert.ok(match({ ...CTRL, shift: true, key: '+' }, 'CmdOrCtrl+Plus'), 'Ctrl+Shift+= types +');
            assert.ok(match({ ...CTRL, key: '-' }, 'CmdOrCtrl+-'));
            assert.ok(match({ ...CTRL, shift: true, key: '_' }, 'CmdOrCtrl+Minus'), 'Minus typed as _');
            assert.ok(!match({ ...CTRL, shift: true, key: '_' }, 'CmdOrCtrl+-'), 'a literal - key wants no Shift');
            assert.ok(match({ ...CTRL, key: '1', code: 'Digit1' }, 'CmdOrCtrl+1'));
            assert.ok(match({ ...CTRL, shift: true, key: '&', code: 'Digit1' }, 'CmdOrCtrl+Shift+1'), 'AZERTY digit row');
            assert.ok(match({ ...CTRL, key: '&', code: 'Digit1' }, 'CmdOrCtrl+1'), 'AZERTY Ctrl+1');
            assert.ok(match({ ...CTRL, key: 'End', code: 'Numpad1' }, 'CmdOrCtrl+1'), 'numpad digit');
            assert.ok(!match({ ...CTRL, alt: true, key: '@', code: 'Digit2' }, 'CmdOrCtrl+Alt+2'),
                'AltGr+digit is a character, not Ctrl+Alt+digit');
            assert.ok(match({ ...CTRL, alt: true, key: '2', code: 'Digit2' }, 'CmdOrCtrl+Alt+2'));
        });
    });

    // ── E2: the precompiled matcher agrees with the original string matcher ──
    // A frozen copy of the matcher before E2, used as the oracle.
    function legacyMatches(input, accelerator) {
        const parts = accelerator.toLowerCase().split('+');
        const key = parts[parts.length - 1];
        const modifiers = parts.slice(0, -1);
        let keyMatches = input.key.toLowerCase() === key;
        if (!keyMatches) {
            const alias = { tab: ['Tab'], left: ['ArrowLeft'], right: ['ArrowRight'], up: ['ArrowUp'],
                down: ['ArrowDown'], pageup: ['PageUp'], pagedown: ['PageDown'], plus: ['+', '='],
                minus: ['-', '_'], space: [' '], return: ['Enter'], enter: ['Enter'], home: ['Home'],
                delete: ['Delete'] }[key];
            if (alias && alias.includes(input.key))
                keyMatches = true;
            else if (/^[0-9]$/.test(key) && input.key === key)
                keyMatches = true;
            else if (/^[0-9]$/.test(key) && !input.alt && (input.code === 'Digit' + key || input.code === 'Numpad' + key))
                keyMatches = true;
        }
        if (!keyMatches)
            return false;
        const mac = process.platform === 'darwin';
        const has = (m) => modifiers.includes(m);
        const wantsMeta = (has('cmdorctrl') && mac) || has('cmd');
        const wantsCtrl = (has('cmdorctrl') && !mac) || has('ctrl');
        const shiftOk = has('shift')
            ? input.shift === true
            : (input.shift === false || (key === 'plus' && (input.key === '+' || input.key === '=')) ||
                (key === 'minus' && input.key === '_'));
        return (wantsMeta ? input.meta === true : input.meta === false) &&
            (wantsCtrl ? input.control === true : input.control === false) &&
            shiftOk && (has('alt') ? input.alt === true : input.alt === false);
    }
    function keystrokeCorpus() {
        const keys = [];
        for (const c of 'abcdefghijklmnopqrstuvwxyz')
            keys.push({ key: c }, { key: c.toUpperCase() });
        for (let d = 0; d <= 9; d++)
            keys.push({ key: String(d), code: `Digit${d}` }, { key: String(d), code: `Numpad${d}` });
        keys.push({ key: '&', code: 'Digit1' }, { key: '@', code: 'Digit2' }, { key: 'End', code: 'Numpad1' });
        for (const k of ['+', '=', '-', '_', '\\', '|', ',', '<', '[', ']', '{', '}', '/', ' ', '?'])
            keys.push({ key: k });
        for (const k of ['Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown',
            'Home', 'End', 'Delete', 'Backspace', 'Enter', 'Escape', 'Alt', 'Control', 'Shift'])
            keys.push({ key: k });
        for (let f = 1; f <= 12; f++)
            keys.push({ key: `F${f}` });
        const inputs = [];
        for (let mask = 0; mask < 16; mask++) {
            const mods = { meta: !!(mask & 1), control: !!(mask & 2), shift: !!(mask & 4), alt: !!(mask & 8) };
            for (const k of keys)
                inputs.push({ type: 'keyDown', ...mods, ...k });
        }
        return inputs;
    }
    for (const platform of Object.keys(GOLDEN)) {
        test(`the precompiled matcher picks the same first match as the original (${platform})`, () => {
            const sut = shortcutsOn(platform);
            const registered = sut.getRegisteredShortcuts();
            let hits = 0;
            onPlatform(platform, () => {
                for (const input of keystrokeCorpus()) {
                    const expected = registered.find((a) => legacyMatches(input, a)) ?? null;
                    const actual = sut.findShortcut(input)?.accelerator ?? null;
                    assert.strictEqual(actual, expected, `${platform} ${JSON.stringify(input)}`);
                    if (expected)
                        hits++;
                    for (const a of registered)
                        assert.strictEqual(sut.matchesAccelerator(input, a), legacyMatches(input, a), `${a} ${JSON.stringify(input)}`);
                }
            });
            assert.ok(hits > registered.length / 2, 'the corpus exercises most bindings');
        });
    }

    test('re-registering a key keeps its place and takes the new callback', () => {
        const sut = new Shortcuts({ on() { } }, {}, null);
        const first = () => 'first';
        const second = () => 'second';
        sut.registerShortcut('CmdOrCtrl+Plus', first);
        sut.registerShortcut('CmdOrCtrl+=', () => 'later');
        sut.registerShortcut('CmdOrCtrl+Plus', second);
        const hit = onPlatform('win32', () => sut.findShortcut({ ...CTRL, key: '=' }));
        assert.strictEqual(hit.accelerator, 'CmdOrCtrl+Plus', 'the earlier registration still wins');
        assert.strictEqual(hit.callback, second);
        sut.unregisterAllShortcuts();
        assert.strictEqual(onPlatform('win32', () => sut.findShortcut({ ...CTRL, key: '=' })), null);
    });

    test('handleInput runs the first match and lets a false return through to the page', () => {
        const sut = new Shortcuts({ on() { } }, {}, null);
        const calls = [];
        sut.registerShortcut('Escape', () => { calls.push('esc'); return false; });
        sut.registerShortcut('CmdOrCtrl+R', () => { calls.push('reload'); });
        let prevented = 0;
        const event = { preventDefault: () => { prevented++; } };
        onPlatform('linux', () => {
            sut.handleInput(event, { type: 'keyDown', ...NONE, key: 'Escape' });
            sut.handleInput(event, { type: 'keyDown', ...CTRL, key: 'r' });
            sut.handleInput(event, { type: 'keyUp', ...CTRL, key: 'r' });
            sut.handleInput(event, { type: 'keyDown', ...CTRL, key: 'q' });
        });
        assert.deepStrictEqual(calls, ['esc', 'reload']);
        assert.strictEqual(prevented, 1, 'only the shortcut that did not return false is consumed');
    });

    // The engine crashes the whole browser when a brand-new tab's load is
    // cancelled from inside the key press that asked for it.
    test('Esc and reload act on the tab only after the key press is over', async () => {
        const calls = [];
        let loading = true;
        const wc = { isLoading: () => loading, isDestroyed: () => false, stop: () => calls.push('stop') };
        const tabs = tabsWith({ 4: { view: { webContents: wc } } }, { activeTabIndex: 4, reload: (i, o) => calls.push(`reload ${i}${o?.ignoreCache ? ' hard' : ''}`) });
        const sut = new Shortcuts({ on() { } }, tabs, null);
        const run = sut.commandHandlers();
        assert.notStrictEqual(run.stop(), false, 'a loading page: Esc is used up');
        assert.notStrictEqual(run.reload(), false);
        assert.notStrictEqual(run.hardReload(), false);
        assert.deepStrictEqual(calls, [], 'nothing runs during the key press');
        tabs.activeTabIndex = 9; // the tab the key was pressed in, not the one after
        await new Promise((r) => setTimeout(r, 20));
        assert.deepStrictEqual(calls, ['stop', 'reload 4', 'reload 4 hard']);
        loading = false;
        assert.strictEqual(run.stop(), false, 'nothing loading: Esc goes to the page');
    });

    // ── E3: menus show the same accelerator text, from the command table ─────
    const flatten = (items, out = []) => {
        for (const item of items) {
            if (item.accelerator !== undefined)
                out.push(`${item.label} ${item.accelerator}`);
            if (Array.isArray(item.submenu))
                flatten(item.submenu, out);
        }
        return out;
    };
    /** Load a menu module fresh on `platform` (app-menu reads it at load). */
    const freshOn = (platform, rel) => onPlatform(platform, () => {
        const file = require.resolve(path.join(root, rel));
        const saved = require.cache[file];
        delete require.cache[file];
        try { return require(file); }
        finally { require.cache[file] = saved; }
    });
    const appMenuHints = (platform) => onPlatform(platform, () => flatten(freshOn(platform, 'features/app-menu').build()));
    const pageMenuHints = (platform) => onPlatform(platform, () => {
        const TabContextMenu = freshOn(platform, 'features/tab-context-menu');
        const tab = { _readerable: true, webContents: { getURL: () => 'https://example.com/', navigationHistory: { canGoBack: () => false, canGoForward: () => false }, session: {} } };
        const tabs = tabsWith({ 0: { view: tab } }, { navigationHistory: { canGoBack: () => false, canGoForward: () => false }, persistence: { get: () => 'google' } });
        const editable = { isEditable: true, editFlags: {}, selectionText: '', mediaType: 'none', x: 0, y: 0 };
        const selection = { isEditable: false, editFlags: {}, selectionText: 'hello', mediaType: 'none', x: 0, y: 0 };
        // The page rows (Back, Reload, Print…) come only with a click on the
        // page itself, not on a field or a selection (Chrome's menus).
        const page = { isEditable: false, editFlags: {}, selectionText: '', mediaType: 'none', x: 0, y: 0 };
        return [editable, selection, page].flatMap((params) => flatten(new TabContextMenu(tab, params, tabs).getTemplate()));
    });

    const APP_MENU_WINDOWS = [
        'New tab CmdOrCtrl+T', 'New window CmdOrCtrl+N', 'New private window CmdOrCtrl+Shift+N',
        'Reopen closed tab CmdOrCtrl+Shift+T', 'Close tab CmdOrCtrl+W', 'Print… CmdOrCtrl+P',
        'Undo CmdOrCtrl+Z', 'Redo CmdOrCtrl+Y', 'Cut CmdOrCtrl+X', 'Copy CmdOrCtrl+C',
        'Paste CmdOrCtrl+V', 'Select all CmdOrCtrl+A', 'Find in page CmdOrCtrl+F',
        'Reload CmdOrCtrl+R', 'Zoom in CmdOrCtrl+Plus', 'Zoom out CmdOrCtrl+-',
        'Reset zoom CmdOrCtrl+0', 'Full screen F11', 'Back Alt+Left', 'Forward Alt+Right',
        'History CmdOrCtrl+H', 'Bookmarks CmdOrCtrl+Shift+O',
        'Bookmark bar CmdOrCtrl+Shift+B', 'Settings CmdOrCtrl+,',
        'Task manager Shift+Escape', 'Developer tools CmdOrCtrl+Shift+I',
    ];
    const APP_MENU_MAC = [
        'New tab CmdOrCtrl+T', 'New window CmdOrCtrl+N', 'New private window CmdOrCtrl+Shift+N',
        'Reopen closed tab CmdOrCtrl+Shift+T', 'Close tab CmdOrCtrl+W', 'Print… CmdOrCtrl+P',
        'Reload CmdOrCtrl+R', 'Zoom in CmdOrCtrl+Plus', 'Zoom out CmdOrCtrl+-',
        'Reset zoom CmdOrCtrl+0', 'Full screen Ctrl+Cmd+F', 'Back Cmd+Left',
        'Forward Cmd+Right', 'History Cmd+Y', 'Bookmarks CmdOrCtrl+Shift+O',
        'Bookmark bar CmdOrCtrl+Shift+B', 'Tab 1 CmdOrCtrl+1', 'Tab 2 CmdOrCtrl+2',
        'Tab 3 CmdOrCtrl+3', 'Tab 4 CmdOrCtrl+4', 'Tab 5 CmdOrCtrl+5', 'Tab 6 CmdOrCtrl+6',
        'Tab 7 CmdOrCtrl+7', 'Tab 8 CmdOrCtrl+8', 'Next tab Ctrl+Tab',
        'Previous tab Ctrl+Shift+Tab', 'Settings CmdOrCtrl+,', 'Task manager Shift+Escape', 'Developer tools Cmd+Alt+I',
    ];
    const pageRows = (back, forward) => [
        `Back ${back}`, `Forward ${forward}`, 'Reload CmdOrCtrl+R', 'Save page as… CmdOrCtrl+S',
        'Print… CmdOrCtrl+P', 'Open in reader view CmdOrCtrl+Alt+R', 'View page source CmdOrCtrl+U',
        'Inspect element CmdOrCtrl+Shift+I',
    ];
    const editRows = (redo) => [
        'Undo CmdOrCtrl+Z', `Redo ${redo}`, 'Cut CmdOrCtrl+X', 'Copy CmdOrCtrl+C', 'Paste CmdOrCtrl+V',
        'Paste as plain text CmdOrCtrl+Shift+V', 'Select all CmdOrCtrl+A',
    ];
    const INSPECT = 'Inspect element CmdOrCtrl+Shift+I';
    const PAGE_MENU = {
        win32: ['Emoji Super+.', ...editRows('CmdOrCtrl+Y'), INSPECT,
            'Copy CmdOrCtrl+C', INSPECT, ...pageRows('Alt+Left', 'Alt+Right')],
        linux: [...editRows('CmdOrCtrl+Y'), INSPECT,
            'Copy CmdOrCtrl+C', INSPECT, ...pageRows('Alt+Left', 'Alt+Right')],
        darwin: ['Emoji Ctrl+Cmd+Space', ...editRows('CmdOrCtrl+Shift+Z'), INSPECT,
            'Copy CmdOrCtrl+C', INSPECT, ...pageRows('Cmd+[', 'Cmd+]')],
    };

    test('the menu bar shows the same accelerator text on every platform', () => {
        assert.deepStrictEqual(appMenuHints('win32'), APP_MENU_WINDOWS);
        assert.deepStrictEqual(appMenuHints('linux'), APP_MENU_WINDOWS);
        assert.deepStrictEqual(appMenuHints('darwin'), APP_MENU_MAC);
    });

    test('the page menu shows the same accelerator text on every platform', () => {
        for (const platform of Object.keys(PAGE_MENU))
            assert.deepStrictEqual(pageMenuHints(platform), PAGE_MENU[platform], platform);
    });

    test('a hint falls back to the first bound key; unknown commands have none', () => {
        assert.strictEqual(commands.accelerator('reload', { platform: 'win32' }), 'CmdOrCtrl+R');
        assert.strictEqual(commands.accelerator('history', { platform: 'linux' }), 'CmdOrCtrl+H');
        assert.strictEqual(commands.accelerator('back', { platform: 'darwin' }), 'Cmd+Left');
        assert.strictEqual(commands.accelerator('back', { platform: 'darwin', surface: 'pageMenu' }), 'Cmd+[');
        assert.strictEqual(commands.accelerator('back', { platform: 'win32', surface: 'pageMenu' }), 'Alt+Left');
        assert.strictEqual(commands.accelerator('quit', { platform: 'win32' }), null, 'quit is bound on macOS only');
        assert.strictEqual(commands.accelerator('no-such-command'), null);
    });
};
