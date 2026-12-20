'use strict';
// The command bar in tab search (Ctrl+Shift+A): typed words find commands as
// well as tabs, and every command it offers has a handler in a real window.
module.exports = ({ test, assert, root, path }) => {
    const util = require(path.join(root, 'renderer/lib/util'));
    const commands = require(path.join(root, 'features/commands'));
    const Shortcuts = require(path.join(root, 'features/shortcuts'));

    const actions = [
        { id: 'toggleSplit', label: 'Split view', keywords: 'side by side', accelerator: 'CmdOrCtrl+Shift+E' },
        { id: 'toggleReader', label: 'Reader mode', keywords: 'article' },
        { id: 'newPrivateTab', label: 'New private tab', keywords: 'incognito' },
    ];

    test('commandRows: nothing until you type, then every word must match', () => {
        assert.deepStrictEqual(util.commandRows('', actions), []);
        assert.deepStrictEqual(util.commandRows('   ', actions), []);
        assert.deepStrictEqual(util.commandRows('split', actions).map(r => r.id), ['toggleSplit']);
        assert.deepStrictEqual(util.commandRows('view spl', actions).map(r => r.id), ['toggleSplit']);
        assert.deepStrictEqual(util.commandRows('side', actions).map(r => r.id), ['toggleSplit'], 'keywords count');
        assert.deepStrictEqual(util.commandRows('split reader', actions), [], 'all words, not any');
    });

    test('commandRows: label-start matches rank first; rows are cmd kind with the hint', () => {
        const rows = util.commandRows('i', [
            { id: 'a', label: 'Picture in picture' },
            { id: 'b', label: 'Incognito' },
        ]);
        assert.strictEqual(rows[0].id, 'b');
        const [r] = util.commandRows('split', actions);
        assert.strictEqual(r.kind, 'cmd');
        assert.strictEqual(r.title, 'Split view');
        assert.strictEqual(r.accelerator, 'CmdOrCtrl+Shift+E');
        assert.strictEqual(util.commandRows('e', actions, 1).length, 1, 'limit holds');
    });

    test('every command-bar entry has a shortcut handler and a unique id', () => {
        const sut = new Shortcuts({ on() { } }, {}, null);
        const handlers = sut.commandHandlers();
        const ids = commands.PALETTE.map(([id]) => id);
        assert.strictEqual(new Set(ids).size, ids.length, 'no duplicate ids');
        for (const id of ids)
            assert.strictEqual(typeof handlers[id], 'function', `handler for ${id}`);
        const shown = commands.paletteActions('win32');
        assert.ok(shown.find(a => a.id === 'toggleSplit').accelerator, 'bound commands carry their key');
    });
};
