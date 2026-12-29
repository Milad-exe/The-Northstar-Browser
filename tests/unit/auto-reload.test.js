'use strict';
// "Reload every…" (features/tabs/auto-reload.js): offered intervals only,
// one timer per tab, and a tick never throws away unsaved input.
module.exports = ({ test, assert, root, path, tabsWith }) => {
    const { AutoReloader, CHOICES } = require(path.join(root, 'features/tabs/auto-reload'));
    const fakeTab = (extra = {}) => {
        const tab = { reloads: 0, webContents: { isDestroyed: () => false, reload() { tab.reloads++; } }, ...extra };
        return tab;
    };

    test('auto-reload: only offered intervals, one per tab, off clears it', () => {
        const tabs = tabsWith({ 1: { view: fakeTab() } });
        const r = new AutoReloader(tabs);
        assert.ok(CHOICES.includes(60));
        assert.strictEqual(r.set(1, 7), 0, 'not an offered interval');
        assert.strictEqual(r.set(2, 60), 0, 'no such tab');
        assert.strictEqual(r.set(1, 60), 60);
        assert.strictEqual(r.get(1), 60);
        assert.strictEqual(r.set(1, 300), 300);
        assert.strictEqual(r.timers.size, 1, 'replaced, not stacked');
        r.set(1, 0);
        assert.strictEqual(r.get(1), 0);
        assert.strictEqual(r.timers.size, 0);
    });

    test('auto-reload: a tick skips dirty, asleep and unloaded tabs and forgets closed ones', () => {
        const live = fakeTab();
        const tabs = tabsWith({ 1: { view: live }, 2: { view: fakeTab({ dirty: true }) }, 3: { view: fakeTab({ slept: true }) }, 4: { view: fakeTab({ lazyLoaded: false }) } });
        const r = new AutoReloader(tabs);
        assert.strictEqual(r.tick(1), true);
        assert.strictEqual(live.reloads, 1);
        for (const i of [2, 3, 4])
            assert.strictEqual(r.tick(i), false, `tab ${i} skipped`);
        r.set(1, 30);
        tabs.records.delete(1);
        assert.strictEqual(r.tick(1), false);
        assert.strictEqual(r.get(1), 0, 'closed tab forgotten');
        r.clearAll();
    });
};
