// the right-click menu for the empty part of the tab list
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createStripMenu = function createStripMenu(ctx) {
        const { tabBar, tabsContainer, commandRows, ctxMenu, folders, selection, spacesUi, spaceMenu } = ctx;
        function init() {
            // right-click on the empty part of the tab list
            let frameClickAt = -1000;
            const emptyAreaMenu = async (e) => {
                if (e.target.closest('.tab-button') || e.target.closest('.folder-header')
                    || e.target.closest('.sidebar-foot') || e.target.closest('#space-header')
                    || e.target.closest('.essential-tile'))
                    return;
                e.preventDefault(); e.stopPropagation();
                // same click, already handled in onChromeContextMenu
                if (!e.fromFrame && performance.now() - frameClickAt < 150)
                    return;
                const { clientX, clientY, fromFrame } = e;
                const menuCommands = await commandRows(['toggleCompact', 'toggleTabBarSide', 'newTab', 'reopenClosedTab', 'reload',
                    'bookmarkPage', 'bookmarkAllTabs', 'minimize', 'closeWindow']);
                const rows = [];
                // compact only exists in the sidebar layout
                if (document.documentElement.dataset.tabbar !== 'top')
                    rows.push(menuCommands('toggleCompact'));
                rows.push(menuCommands('toggleTabBarSide'));
                rows.push(
                    menuCommands('newTab'),
                    ['New folder', folders.newInline],
                    menuCommands('reopenClosedTab'),
                    ['sep'],
                    // these two only act on the current tab
                    ['Select all tabs', () => selection.selectAll()],
                    menuCommands('reload'),
                    menuCommands('bookmarkPage'),
                    menuCommands('bookmarkAllTabs'),
                    ['sep'],
                    // only changes this space
                    ['Customize look…', () => spaceMenu.openThemePanel(spacesUi.active()), '', { glyph: 'palette' }],
                );
                // the window's own menu can't open here, so add its items
                if (fromFrame && window.windowControls && window.windowControls.platform !== 'darwin') {
                    const maxed = await window.windowControls.isMaximized();
                    rows.push(['sep'],
                        menuCommands('minimize'),
                        [maxed ? 'Restore' : 'Maximize', () => window.windowControls.maximize()],
                        menuCommands('closeWindow'));
                }
                ctxMenu.open(clientX, clientY, rows);
            };
            tabsContainer.addEventListener('contextmenu', emptyAreaMenu);
            // in the sidebar the empty space below the tabs is this spacer
            document.getElementById('tab-drag-spacer')?.addEventListener('contextmenu', emptyAreaMenu);
            // covers the gaps around the list too, otherwise a right-click there does nothing
            tabBar?.addEventListener('contextmenu', emptyAreaMenu);
            // on Windows a right-click on a drag region goes to the window frame,
            // so main sends the position
            // the page gets its own event for the same click a moment later
            window.electronAPI.onChromeContextMenu?.((p) => {
                frameClickAt = performance.now();
                const x = Math.round(p?.x || 0), y = Math.round(p?.y || 0);
                const target = document.elementFromPoint(x, y) || document.body;
                emptyAreaMenu({ clientX: x, clientY: y, target, fromFrame: true, preventDefault() { }, stopPropagation() { } });
            });
        }
        return { init };
    };
})(window);
