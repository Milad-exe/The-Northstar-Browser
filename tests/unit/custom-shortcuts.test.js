'use strict';
// Your own keys (features/commands.js setOverrides / shortcutSheet).
module.exports = ({ test, assert, root, path }) => {
    const c = require(path.join(root, 'features/commands'));
    const reset = () => c.setOverrides({});
    test('custom shortcuts: a chosen key wins and the built-in row it took is dropped', () => {
        c.setOverrides({ taskManager: ['CmdOrCtrl+R'] });
        const b = c.bindingsFor('win32');
        assert.deepStrictEqual(b[0], { accelerator: 'CmdOrCtrl+R', command: 'taskManager' });
        assert.ok(!b.some((x) => x.command === 'reload' && x.accelerator === 'CmdOrCtrl+R'));
        assert.ok(b.some((x) => x.command === 'reload' && x.accelerator === 'F5'), 'its other key stays');
        assert.ok(!b.some((x) => x.command === 'taskManager' && x.accelerator === 'Shift+Escape'));
        assert.strictEqual(c.accelerator('taskManager', { platform: 'win32' }), 'CmdOrCtrl+R');
        reset();
    });
    test('custom shortcuts: an empty list unbinds; invalid input is dropped', () => {
        const kept = c.setOverrides({ reload: [], bogus: ['Ctrl+X'], find: ['A', 'Shift+B', 'CmdOrCtrl+Shift+F', 'Ctrl+Ctrl+F'], print: 'Ctrl+P' });
        assert.deepStrictEqual(kept, { reload: [], find: ['CmdOrCtrl+Shift+F'] });
        assert.ok(!c.bindingsFor('win32').some((x) => x.command === 'reload'));
        assert.strictEqual(c.accelerator('reload', { platform: 'win32' }), null);
        reset();
        assert.strictEqual(c.accelerator('reload', { platform: 'win32' }), 'CmdOrCtrl+R');
    });
    test('custom shortcuts: F-keys alone are allowed, letters need Ctrl/Cmd/Alt', () => {
        for (const ok of ['F7', 'Alt+K', 'CmdOrCtrl+Shift+9', 'Ctrl+Alt+Left'])
            assert.ok(c.validAccelerator(ok), ok);
        for (const bad of ['K', 'Shift+K', '', 'Hyper+K', 'CmdOrCtrl+'])
            assert.ok(!c.validAccelerator(bad), bad);
    });
    test('custom shortcuts: the sheet lists every bound and command-bar command, labelled', () => {
        const s = c.shortcutSheet('win32');
        const ids = new Set(s.map((r) => r.id));
        for (const [id] of c.PALETTE) assert.ok(ids.has(id), id);
        for (const [, id, f] of c.KEY_BINDINGS) if (!f || f === '!darwin' || f === 'win32') assert.ok(ids.has(id), id);
        assert.ok(s.every((r) => r.label && r.label !== r.id), 'every row has a label');
        assert.ok(s.every((r) => r.group !== 'Other'), 'every row has a group');
    });
};
