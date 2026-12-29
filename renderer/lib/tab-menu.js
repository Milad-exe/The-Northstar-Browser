/**
 * Browser chrome — a tab's right-click menu: its rows, its submenus and what
 * each one does.
 *
 * Classic script, no bundler: it registers a factory on `window.Northstar` that
 * renderer.js calls before its init sequence (invariant 2).
 *
 * `ctx` (from renderer.js):
 *   tabs, tabPrivate, folderState   the chrome's maps (never replaced)
 *   tabsContainer                   the strip's element
 *   activeTab(), splitPair(), isPrivateWindow(), containers()   the values now
 *   selectionFor(idx), clearSelection()
 *   stripOrder(), reportTabOrder()  the strip's order, and telling main of it
 *   closeTabPage(btn, idx)
 *   startTabRename(btn, idx), startInlineEdit(btn, value, commit)
 *   tidyRows()                      the Tidy rows
 *   commandRows, openCtxMenu, openEmojiPicker, promptForText
 *   text(key, fallback)
 */
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createTabMenu = function createTabMenu(ctx) {
        const {
            tabs, tabPrivate, folderState, tabsContainer, activeTab, splitPair, isPrivateWindow, containers,
            selectionFor, clearSelection, stripOrder, reportTabOrder, closeTabPage, startTabRename, startInlineEdit,
            tidyRows: getTidyRows, commandRows, openCtxMenu, openEmojiPicker, promptForText, text,
        } = ctx;
        const tabUrl = (idx) => window.tab.getTabUrl(idx);

        // Reload every ▸ — session-only periodic reload (features/tabs/auto-reload.js).
        async function reloadRows(idx) {
            let reloadSecs = 0;
            try { reloadSecs = (await window.tab.getAutoReload?.(idx)) || 0; }
            catch (err) { reloadSecs = 0; }
            return [[0, 'Off'], [30, '30 seconds'], [60, '1 minute'], [300, '5 minutes'], [900, '15 minutes']]
                .map(([secs, label]) => [label, () => window.tab.setAutoReload?.(idx, secs), '', { checked: reloadSecs === secs }]);
        }
        // Move to ▸ — folders, position, a window of its own.
        function moveRows(btn, idx, e, { isPinned, onTop }) {
            const curFolder = folderState.assign.get(idx) || null;
            const moveSub = [];
            if (!isPinned) {
                for (const f of folderState.folders.filter(f => f.id !== curFolder))
                    moveSub.push([f.name || 'Folder', () => window.folders.assign(idx, f.id), '', { glyph: 'folder' }]);
                if (curFolder) moveSub.push(['Remove from folder', () => window.folders.assign(idx, null)]);
                if (moveSub.length) moveSub.push(['sep']);
                // The ends of the list it is in: its folder's, or the loose tabs'.
                moveSub.push(
                    [onTop ? 'Move to start' : 'Move to top', () => {
                        const first = [...tabsContainer.querySelectorAll('.tab-button:not(.pinned)')]
                            .find(b => (folderState.assign.get(+b.dataset.index) || null) === curFolder);
                        if (first && first !== btn) tabsContainer.insertBefore(btn, first);
                        window.tab.reorder(stripOrder());
                        reportTabOrder();
                    }],
                    [onTop ? 'Move to end' : 'Move to bottom', () => {
                        tabsContainer.appendChild(btn);
                        window.tab.reorder(stripOrder());
                        reportTabOrder();
                    }],
                    ['sep'],
                );
            }
            // Not for a window's only tab: it would only swap one window for another.
            moveSub.push(['New window', () => window.dragdrop.detachToNewWindow(idx, e.screenX, e.screenY), '', { disabled: tabs.size < 2 }]);
            return moveSub;
        }
        // Open in ▸ — a container, or split view.
        function openRows(idx, { isWeb: isWebPage, isPrivate }) {
            const openInC = async (containerId) => {
                const url = await tabUrl(idx);
                if (/^https?:/i.test(url || '')) window.tab.openInContainer(containerId, url);
            };
            const openSub = isPrivate ? [] : containers().map(c => [c.name, () => openInC(c.id), '', { glyph: 'profile', disabled: !isWebPage }]);
            /* Always offer to make one — an empty flyout looked broken.
               Creating a container here opens the tab in it straight away. */
            if (!isPrivate) openSub.push(['New profile…', () => {
                promptForText('Name the new profile', '', async (name) => {
                    const trimmed = (name || '').trim();
                    if (!trimmed) return;
                    const c = await window.containers.createNamed(trimmed);
                    if (c?.id) openInC(c.id);
                });
            }, '', { disabled: !isWebPage }]);
            // Its own window + Start-menu shortcut (features/site-apps.js).
            if (!isPrivate)
                openSub.push(['sep'], ['App window', () => window.tab.installApp?.(idx), '', { glyph: 'open', disabled: !isWebPage }]);
            if (splitPair() && splitPair().includes(idx))
                openSub.push(['sep'], ['Close split view', () => window.tabsUI.closeSplit()]);
            else if (idx !== activeTab() && !isPrivate && !tabPrivate.get(activeTab()))
                openSub.push(['sep'], ['Split with the active tab', () => window.tabsUI.split(idx)]);
            // A divider with nothing above it is left out.
            return openSub[0]?.[0] === 'sep' ? openSub.slice(1) : openSub;
        }
        // Customise ▸ — label, icon, pinned home, unload.
        function customizeRows(btn, idx, e, isPinned) {
            return [
                ['Change label…', () => startTabRename(btn, idx)],
                ['Change icon…', () => openEmojiPicker(e.clientX, e.clientY,
                    (emo) => window.tab.setIcon(idx, emo), true)],
                ...(btn.dataset.customLabel ? [['Reset label', () => window.tab.setLabel(idx, '')]] : []),
                ...(btn.dataset.customIcon ? [['Reset icon', () => window.tab.setIcon(idx, '')]] : []),
                ...(isPinned ? [
                    ['sep'],
                    ['Edit pinned URL…', async () => {
                        const cur = await window.tab.getHome(idx);
                        startInlineEdit(btn, cur, (v) => window.tab.setHome(idx, v));
                    }],
                    ['Reset pinned tab', () => window.tab.resetPinned(idx)],
                ] : []),
                ['sep'],
                // Not a page that is on screen: it would go blank under you.
                ['Unload tab', () => window.tab.unload(idx), '', { disabled: idx === activeTab()
                    || !!(splitPair()?.includes(idx) && splitPair().includes(activeTab())) }],
            ];
        }
        // Pinned tabs are workspace-scoped; promoting one to an Essential
        // makes it global, so the pin is dropped with it. An essential's
        // row is normally display:none (it lives as a tile), but "Add" on
        // a tab that already is one would be a lie.
        function essentialRow(btn, idx, { isPinned, keepable }) {
            return btn.classList.contains('is-essential')
                ? ['Remove from Essentials', async () => {
                    const url = await tabUrl(idx);
                    if (/^https?:/i.test(url || '')) window.essentials.remove(url, null);
                }, '', { glyph: 'essential' }]
                : [isPinned ? 'Move to Essentials' : 'Add to Essentials', async () => {
                    const url = await tabUrl(idx);
                    const title = btn.querySelector('.tab-title')?.textContent || '';
                    if (!/^https?:/i.test(url || '')) return;
                    const ok = await window.essentials.add(url, title, null);
                    if (ok && isPinned) window.tab.pin(idx);
                }, '', { glyph: 'essential', disabled: !keepable }];
        }
        /** The menu for `btn` (tab `idx`), at the right-click `e`. */
        async function open(btn, idx, e) {
            const isPinned = btn.classList.contains('pinned');
            /* ui-polish U1-2: 19 top-level rows → 11, with submenus.
                 New tab
                 ── Reload · Duplicate · Pin · Mute
                 ── Add to essentials · Move to ▸ · Open in ▸ · Customise ▸
                 ── Close · Close others ▸
               Bookmark tab… is Ctrl+D / the star; Select all tabs stays on the
               tab-bar background menu and Ctrl/Shift-click. Hints show the
               shortcut for the same action (they act on the active tab). */
            const selection = selectionFor(idx);
            // Some rows are only for a website, and a private tab never leaves
            // anything behind (an Essential, an app, a page in a profile).
            const isWebPage = /^https?:/i.test(await tabUrl(idx).catch(() => '') || '');
            const isPrivate = isPrivateWindow() || !!tabPrivate.get(idx);
            const keepable = isWebPage && !isPrivate;
            const onTop = document.documentElement.dataset.tabbar === 'top';
            const tidyRows = await getTidyRows().catch(() => []);
            const reloadSub = await reloadRows(idx);
            const openSub = openRows(idx, { isWeb: isWebPage, isPrivate });
            let siteMuteRow = null;
            if (keepable && selection.length <= 1) {
                const on = !!(await window.tab.siteMuted?.(idx));
                siteMuteRow = [on ? 'Unmute site' : 'Always mute site', () => window.tab.setSiteMuted?.(idx, !on), '', { glyph: on ? 'unmute' : 'mute' }];
            }
            // Closed together: the tabs after this one, as they are drawn.
            const drawn = [...document.querySelectorAll('#tabs-container .tab-button:not(.ws-hidden):not(.pinned):not(.is-essential)')].map(b => +b.dataset.index);
            const after = drawn.includes(idx) ? drawn.slice(drawn.indexOf(idx) + 1) : isPinned ? drawn : [];
            const menuCommands = await commandRows(['newTab', 'reload', 'duplicateTab', 'togglePin', 'toggleMute', 'closeTab', 'closeOtherTabs'], idx, 'tabMenu');
            const rows = [
                menuCommands('newTab'),
                ['sep'],
                menuCommands('reload'),
                ['Reload every', reloadSub, '', { glyph: 'reload', disabled: !isWebPage }],
                // Right after this tab, with its history (Tabs.duplicateTab).
                menuCommands('duplicateTab'),
                menuCommands('togglePin'),
                menuCommands('toggleMute'),
                // Every tab on this site, now and later (features/site-mute.js).
                ...(siteMuteRow ? [siteMuteRow] : []),
                ['sep'],
                essentialRow(btn, idx, { isPinned, keepable }),
                ['Move to', moveRows(btn, idx, e, { isPinned, onTop }), '', { glyph: 'move' }],
                ...(openSub.length ? [['Open in', openSub, '', { glyph: 'open' }]] : []),
                ['Customize', customizeRows(btn, idx, e, isPinned), '', { glyph: 'edit' }],
                ['sep'],
                // Neutral, not red: a closed tab comes back with Ctrl+Shift+T.
                selection.length > 1
                    ? [`Close ${selection.length} tabs`,
                        () => { for (const i of selection) closeTabPage(tabs.get(i), i); clearSelection(); }, '', { glyph: 'close' }]
                    : menuCommands('closeTab'),
                ['Close others', [
                    [onTop ? 'Close tabs to the right' : 'Close tabs below',
                        () => { for (const i of after) window.tab.remove(i); }, '', { disabled: !after.length }],
                    menuCommands('closeOtherTabs'),
                ], '', { glyph: 'closeOthers' }],
                // The same choices as the sidebar heading's Tidy.
                ...(tidyRows.length ? [[text('tidy.menu', 'Tidy tabs'), tidyRows, '', { glyph: 'folder' }]] : []),
            ];
            openCtxMenu(e.clientX, e.clientY, rows);
        }
        return { open };
    };
})(window);
