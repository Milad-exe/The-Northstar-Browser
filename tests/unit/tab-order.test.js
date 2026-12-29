'use strict';
module.exports = ({ test, assert, root, path, tabsWith }) => {
    test('tab cycling never leaves the current space', () => {
        const Shortcuts = require(path.join(root, 'features/shortcuts'));
        // two spaces in one window, so it fails when a space's tabs aren't kept apart
        const shown = [];
        const tabs = tabsWith({ 0: { workspace: '1' }, 1: { workspace: '1' }, 2: { workspace: '2' }, 3: { workspace: '2' } }, {
            spaceId: '1',
            activeTabIndex: 0,
            tabOrder: [0, 1, 2, 3],
            tabsInSpace(id) {
                const key = String(id);
                return this.tabOrder.filter(i => this.tab(i)?.workspace === key);
            },
            showTab(i) { shown.push(i); this.activeTabIndex = i; },
        });
        const sut = Object.create(Shortcuts.prototype);
        sut.tabs = tabs;

        assert.deepStrictEqual(sut._orderedTabIndexes(), [0, 1], 'only space 1 tabs cycle');

        sut.switchToNextTab();                       // 0 -> 1
        assert.strictEqual(tabs.activeTabIndex, 1);
        sut.switchToNextTab();                        // back to 0, not into space 2
        assert.strictEqual(tabs.activeTabIndex, 0);
        sut.switchToPreviousTab();                    // 0 -> 1
        assert.strictEqual(tabs.activeTabIndex, 1);

        sut.switchToTabByNumber(3);                   // space 1 only has two tabs
        assert.ok(!shown.includes(2) && !shown.includes(3), 'never activates another space’s tab');
    });

    test('tab shortcuts follow the drawn (visual) order', () => {
        const Shortcuts = require(path.join(root, 'features/shortcuts'));
        const shown = [];
        const tabs = tabsWith({ 0: { workspace: '1' }, 1: { workspace: '1' }, 2: { workspace: '1' }, 3: { workspace: '2' }, 4: { workspace: '1' } }, {
            spaceId: '1',
            activeTabIndex: 0,
            tabOrder: [0, 1, 2, 3, 4],
            visualOrder: [2, 3, 1, 0, 99],   // 3 is in another space, 99 doesn't exist and 4 is missing
            tabsInSpace(id) {
                const key = String(id);
                return this.tabOrder.filter(i => this.tab(i)?.workspace === key);
            },
            showTab(i) { shown.push(i); this.activeTabIndex = i; },
        });
        const sut = Object.create(Shortcuts.prototype);
        sut.tabs = tabs;
        assert.deepStrictEqual(sut._orderedTabIndexes(), [2, 1, 0, 4]);
        sut.switchToTabByNumber(1);
        assert.strictEqual(tabs.activeTabIndex, 2, 'Ctrl+1 is the top drawn tab');
        sut.switchToNextTab();
        assert.strictEqual(tabs.activeTabIndex, 1, 'Ctrl+Tab walks down the drawn list');
    });
};
