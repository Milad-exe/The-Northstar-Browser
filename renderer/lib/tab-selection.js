// several tabs selected at once, with Ctrl+click or Shift+click
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createTabSelection = function createTabSelection(ctx) {
        const { tabs } = ctx;
        const selectedTabs = new Set();
        let lastClickedTab = null;
        function paintSelection() {
            for (const [idx, btn] of tabs)
                btn.classList.toggle('multi-selected', selectedTabs.has(idx));
        }
        function clearSelection() {
            if (!selectedTabs.size) return;
            selectedTabs.clear();
            paintSelection();
        }
        function selectAllTabs() {
            selectedTabs.clear();
            for (const b of document.querySelectorAll('#tabs-container .tab-button:not(.ws-hidden)'))
                selectedTabs.add(parseInt(b.dataset.index));
            paintSelection();
        }
        // falls back to just this tab if nothing is selected
        function selectionFor(idx) {
            return selectedTabs.size > 1 && selectedTabs.has(idx) ? [...selectedTabs] : [idx];
        }
        function toggle(idx) {
            if (selectedTabs.has(idx)) selectedTabs.delete(idx);
            else selectedTabs.add(idx);
            lastClickedTab = idx;
            paintSelection();
        }
        // false if there's nothing to extend from
        function extendTo(idx) {
            if (lastClickedTab === null) return false;
            const order = [...document.querySelectorAll('#tabs-container .tab-button:not(.ws-hidden)')]
                .map(b => parseInt(b.dataset.index));
            const a = order.indexOf(lastClickedTab), b = order.indexOf(idx);
            if (a < 0 || b < 0) return false;
            selectedTabs.clear();
            for (const i of order.slice(Math.min(a, b), Math.max(a, b) + 1)) selectedTabs.add(i);
            paintSelection();
            return true;
        }
        function startFrom(idx) {
            clearSelection();
            lastClickedTab = idx;
        }
        return { clear: clearSelection, selectAll: selectAllTabs, forTab: selectionFor, toggle, extendTo, startFrom };
    };
})(window);
