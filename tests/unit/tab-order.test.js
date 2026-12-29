'use strict';
/** Ctrl+Tab and Ctrl+1–9. */
module.exports = ({ test, assert, root, path, tabsWith }) => {
    // ── Tab cycling stays within the active space ────────────────────────────────
    // The window keeps every space's tabs alive in one set of records; cycling (Ctrl+Tab,
    // Ctrl+1–9) must never walk into another space's tabs — doing so switched the
    // whole window's context to a space you were not in.
    test('tab cycling never leaves the current space', () => {
        const Shortcuts = require(path.join(root, 'features/shortcuts'));
        // A fake tab manager with two spaces sharing one window, exposing the SAME
        // surface both the correct (tabsInWorkspace) and the old buggy
        // (tabOrder only) code read — so a regression to the unscoped filter fails
        // this test rather than passing silently.
        const shown = [];
        const tm = tabsWith({ 0: { workspace: '1' }, 1: { workspace: '1' }, 2: { workspace: '2' }, 3: { workspace: '2' } }, {
            profileId: '1',
            activeTabIndex: 0,
            tabOrder: [0, 1, 2, 3],
            tabsInWorkspace(id) {
                const key = String(id);
                return this.tabOrder.filter(i => this.tab(i)?.workspace === key);
            },
            showTab(i) { shown.push(i); this.activeTabIndex = i; },
        });
        const sut = Object.create(Shortcuts.prototype);
        sut.tabManager = tm;

        assert.deepStrictEqual(sut._orderedTabIndexes(), [0, 1], 'only space 1 tabs cycle');

        sut.switchToNextTab();                       // 0 -> 1
        assert.strictEqual(tm.activeTabIndex, 1);
        sut.switchToNextTab();                        // 1 -> wraps to 0, NOT into space 2
        assert.strictEqual(tm.activeTabIndex, 0);
        sut.switchToPreviousTab();                    // 0 -> wraps to 1
        assert.strictEqual(tm.activeTabIndex, 1);

        sut.switchToTabByNumber(3);                   // space 1 has 2 tabs → no-op
        assert.ok(!shown.includes(2) && !shown.includes(3), 'never activates another space’s tab');
    });

    // ── Ctrl+1–9 / Ctrl+Tab follow the order the sidebar DRAWS ──────────────────
    // Pinned tabs and folders are drawn first, which main's tabOrder doesn't know.
    // The renderer reports its drawn order (tabs.visualOrder); cycling must follow
    // it, still scoped to the space, with any unreported tab falling in after.
    test('tab shortcuts follow the drawn (visual) order', () => {
        const Shortcuts = require(path.join(root, 'features/shortcuts'));
        const shown = [];
        const tm = tabsWith({ 0: { workspace: '1' }, 1: { workspace: '1' }, 2: { workspace: '1' }, 3: { workspace: '2' }, 4: { workspace: '1' } }, {
            profileId: '1',
            activeTabIndex: 0,
            tabOrder: [0, 1, 2, 3, 4],
            visualOrder: [2, 3, 1, 0, 99],   // 3 is another space's, 99 is gone, 4 unreported
            tabsInWorkspace(id) {
                const key = String(id);
                return this.tabOrder.filter(i => this.tab(i)?.workspace === key);
            },
            showTab(i) { shown.push(i); this.activeTabIndex = i; },
        });
        const sut = Object.create(Shortcuts.prototype);
        sut.tabManager = tm;
        assert.deepStrictEqual(sut._orderedTabIndexes(), [2, 1, 0, 4]);
        sut.switchToTabByNumber(1);
        assert.strictEqual(tm.activeTabIndex, 2, 'Ctrl+1 is the top drawn tab');
        sut.switchToNextTab();
        assert.strictEqual(tm.activeTabIndex, 1, 'Ctrl+Tab walks down the drawn list');
    });
};
