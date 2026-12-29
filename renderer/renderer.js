"use strict";
// IIFE keeps the top-level names out of the shared global scope
(() => {
    // the browser chrome. holds the state every part shares, creates the parts (lib/) and starts them
    // i18n.t returns the key when a string is missing, so use the English text instead
    const translate = (key, fallback) => {
        try {
            const v = window.Northstar?.i18n?.t(key);
            return (v && v !== key) ? v : fallback;
        }
        catch (e) { return fallback; }
    };
    function paintCachedFavicon(imgEl, url) {
        let host = '';
        try {
            host = new URL(url).host;
        }
        catch (e) { window.northstarLog?.debug('renderer', 'paintCachedFavicon: ' + e); }
        if (!host || !window.tab?.cachedFavicon) {
            imgEl.remove();
            return;
        }
        window.tab.cachedFavicon(host).then((d) => {
            if (d)
                imgEl.src = d;
            else
                imgEl.remove();
        }).catch(() => imgEl.remove());
    }
    const FOLDER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M2.05 5.62Q2.05 3.62 4.05 3.62L7.18 3.62Q8.86 3.62 9.9 4.93L9.9 4.93Q10.95 6.24 12.63 6.24L19.95 6.24Q21.95 6.24 21.95 8.24L21.95 18.37Q21.95 20.37 19.95 20.37L4.05 20.37Q2.05 20.37 2.05 18.37Z"/><path d="M2.05 5.62Q2.05 3.62 4.05 3.62L7.18 3.62Q8.86 3.62 9.9 4.93L9.9 4.93Q10.95 6.24 12.63 6.24L19.95 6.24Q21.95 6.24 21.95 8.24L21.95 18.37Q21.95 20.37 19.95 20.37L4.05 20.37Q2.05 20.37 2.05 18.37Z"/></svg>';
    function makeFolderIcon(cls) {
        const span = document.createElement('span');
        span.className = cls || 'bookmark-folder-icon';
        span.innerHTML = FOLDER_SVG;
        return span;
    }
    document.addEventListener('DOMContentLoaded', () => {
        let tabs = new Map(); // tabIndex -> .tab-button
        let splitPair = null; // [indexA, indexB] while in split view
        let folderState = { folders: [], assign: new Map() };
        let tabUrls = new Map(); // tabIndex -> url
        let tabPrivate = new Map(); // tabIndex -> bool
        let tabLoading = new Set(); // tabIndexes
        function filterTabsBySpace() {
            for (const btn of tabs.values()) {
                const space = btn.dataset.ws || '1';
                btn.classList.toggle('ws-hidden', space !== spacesUi.active());
            }
        }
        let activeTabIndex = 0;
        const tabTitles = new Map(); // tabIndex -> page title
        const tabTints = new Map();  // tabIndex -> '#rrggbb', the page's color for the toolbar
        const stripOrderLib = window.Northstar.stripOrder;
        let settings = {};
        try {
            settings = window.northstarSettings.getSync() || {};
        }
        catch (e) { window.northstarLog?.debug('renderer', 'filterTabsByWorkspace: ' + e); }
        const i18n = window.Northstar.i18n;
        i18n.init(settings.i18n || {});
        i18n.apply(document);
        try {
            window.tabsUI?.onLanguageChanged?.((payload) => {
                i18n.init(payload);
                i18n.apply(document);
            });
        }
        catch (e) { window.northstarLog?.debug('renderer', 'language listener: ' + e); }
        try { window.tabsUI?.onSearchEngineChanged?.((id) => { settings.searchEngine = id; }); }
        catch (e) { window.northstarLog?.debug('renderer', 'search engine listener: ' + e); }
        // comes from main so the built-in list only lives in one place
        let engineList = Array.isArray(settings.engines) && settings.engines.length
            ? settings.engines
            : [{ id: 'google', name: 'Google', keyword: 'g', url: 'https://www.google.com/search?q=%s' }];
        try { window.tabsUI?.onSearchSuggestionsChanged?.((on) => { settings.searchSuggestions = on; }); }
        catch (e) { window.northstarLog?.debug('renderer', 'search suggestions listener: ' + e); }
        try { window.tabsUI?.onEnginesChanged?.((list) => { if (Array.isArray(list) && list.length) engineList = list; }); }
        catch (e) { window.northstarLog?.debug('renderer', 'engines listener: ' + e); }
        const getPomSetting = (key, def) => (typeof settings[key] === 'number' ? settings[key] : def);
        // undefined if the command has no shortcut
        const commandHint = (id) => settings.commandHints?.[id];
        try { window.northstarSettings?.onCommandHints?.((h) => { settings.commandHints = h; }); }
        catch (e) { window.northstarLog?.debug('renderer', 'command hints: ' + e); }
        let isPrivateWindow = false;
        try {
            isPrivateWindow = window.northstarPrivate?.isPrivateWindowSync?.() ?? false;
        }
        catch (e) { window.northstarLog?.debug('renderer', 'getPomSetting: ' + e); }
        if (isPrivateWindow) {
            document.documentElement.setAttribute('data-private-window', 'true');
        }
        window.northstarPrivate?.onSetPrivateWindow?.((v) => {
            if (v)
                document.documentElement.setAttribute('data-private-window', 'true');
            else
                document.documentElement.removeAttribute('data-private-window');
        });
        const tabBar = document.getElementById('tab-bar');
        const tabsContainer = document.getElementById('tabs-container');
        const bookmarkBtn = document.getElementById('bookmark-btn');
        const bookmarkBar = document.getElementById('bookmark-bar');
        const bookmarkBarItems = document.getElementById('bookmark-bar-items');
        const bookmarks = window.Northstar.createBookmarkBar({
            bar: bookmarkBar,
            items: bookmarkBarItems,
            button: bookmarkBtn,
            initiallyVisible: !!settings.bookmarkBarVisible,
            currentUrl: () => addressBar.url(),
            currentTitle: () => tabTitles.get(activeTabIndex) || '',
            activeTabIndex: () => activeTabIndex,
            paintCachedFavicon,
            makeFolderIcon,
        });
        const { promptForText, inlineRename } = window.Northstar;
        const activeTab = () => activeTabIndex;
        // a part can only use the ones created before it. for a later one, pass a function
        const ctxMenu = window.Northstar.createCtxMenu();
        const openCtxMenu = ctxMenu.open;
        const openEmojiPicker = ctxMenu.pickEmoji;
        const notices = window.Northstar.createNotices({ bookmarks, isPrivateWindow, translate });
        const addressBar = window.Northstar.createAddressBar({
            els: {
                field: document.getElementById('searchBar'),
                box: document.querySelector('.omnibox'),
                icon: document.getElementById('omni-icon'),
                display: document.getElementById('url-display'),
                ghost: document.getElementById('omni-ghost'),
                live: document.getElementById('omni-live'),
            },
            activeTab,
            isPrivate: () => isPrivateWindow || !!tabPrivate.get(activeTabIndex),
            openTabs: otherWebTabs,
            engines: () => ({ list: engineList, id: settings.searchEngine || 'google' }),
            suggestSearches: () => settings.searchSuggestions !== false,
            onUrl: () => devChip.update(),
        });
        const devChip = window.Northstar.createDevChip({ activeTab, addressBar, ctxMenu, commandHint });
        const toolbar = window.Northstar.createToolbar({
            tabUrls, tabLoading, activeTab, addressBar, settings, releaseFocusToPage, translate,
        });
        const extensionButtons = window.Northstar.createExtensionButtons({ settings });
        const windowControls = window.Northstar.createWindowControls();
        const permissionChip = window.Northstar.createPermissionChip({ activeTab, translate });
        const tabHover = window.Northstar.createTabHover({ tabs, tabUrls, tabPrivate, tabBar, isPrivateWindow, activeTab });
        const strip = window.Northstar.createTabStrip({ tabs, tabBar, tabsContainer, sideTabs });
        const indicators = window.Northstar.createTabIndicators({
            tabs, tabLoading, tabsContainer, folderState, activeTab, toolbar,
        });
        const essentialsUi = window.Northstar.createEssentials({
            tabs,
            paintCachedFavicon,
            paintEssentialSound: indicators.paintEssentialSound,
            openCtxMenu,
            openEmojiPicker,
            promptForText,
            addCurrentTab: addCurrentTabToEssentials,
        });
        const favicons = window.Northstar.createTabFavicons({ tabs, essentialsUi });
        const tidyUi = window.Northstar.createTidy({
            openCtxMenu,
            showNotice: notices.show,
            onFolders: (cb) => window.folders?.onChanged(cb),
            async setStripOrder(order) {
                // folders first, otherwise their tabs get laid out as loose ones
                const data = await window.folders.list();
                folderState.folders = data.folders;
                folderState.assign = new Map(data.assignments.map(([i, f]) => [Number(i), f]));
                for (const i of order) {
                    const btn = tabs.get(Number(i));
                    if (btn) tabsContainer.appendChild(btn);
                }
                folders.layout();
            },
        });
        const loginProfiles = window.Northstar.createLoginProfiles();
        const spaceDialog = window.Northstar.createSpaceDialog({
            openCtxMenu,
            profilePickerRows: loginProfiles.pickerRows,
            loginProfiles: loginProfiles.list,
            setLoginProfiles: loginProfiles.setList,
            refreshContainers: loginProfiles.refresh,
        });
        const spacesUi = window.Northstar.createSpaces({
            showSpaceTabs: filterTabsBySpace,
            openCtxMenu,
            commandHint,
            commandRows,
            spaceContextMenu: (x, y, id) => spaceMenu.open(x, y, id),
            newFolderInline: () => folders.newInline(),
            dialog: spaceDialog,
        });
        const folders = window.Northstar.createFolders({
            tabBar, tabsContainer, folderState, activeTab, reportTabOrder, sideTabs, spacesUi, ctxMenu, strip, indicators,
        });
        const spaceMenu = window.Northstar.createSpaceMenu({ spacesUi, spaceDialog, ctxMenu, loginProfiles, folders });
        const selection = window.Northstar.createTabSelection({ tabs });
        const drag = window.Northstar.createTabDrag({
            tabUrls, tabBar, tabsContainer, folderState, folders, stripOrder, sideTabs,
        });
        const tabButtons = window.Northstar.createTabButtons({
            tabs, tabsContainer, folderState, activeTab, sideTabs, spacesUi, folders, strip, selection, drag,
            setActiveIndex: (index) => { activeTabIndex = index; },
            splitPair: () => splitPair,
            openMenu: (btn, index, e) => tabMenu.open(btn, index, e),
        });
        const tabMenu = window.Northstar.createTabMenu({
            tabs,
            tabPrivate,
            folderState,
            tabsContainer,
            activeTab,
            splitPair: () => splitPair,
            isPrivateWindow: () => isPrivateWindow,
            containers: loginProfiles.containers,
            selectionFor: selection.forTab,
            clearSelection: selection.clear,
            stripOrder,
            reportTabOrder,
            closeTabPage: tabButtons.close,
            startTabRename: inlineRename.tab,
            startInlineEdit: inlineRename.edit,
            tidyRows: tidyUi.rows,
            commandRows,
            openCtxMenu,
            openEmojiPicker,
            promptForText,
            text: translate,
        });
        const stripDrop = window.Northstar.createStripDrop({ tabBar, tabsContainer, folderState, addressBar, sideTabs });
        const stripMenu = window.Northstar.createStripMenu({
            tabBar, tabsContainer, commandRows, ctxMenu, folders, selection, spacesUi, spaceMenu,
        });
        const sidebar = window.Northstar.createSidebar({ folders, strip, ctxMenu, windowControls, sideTabs });
        const focusTimer = window.Northstar.createFocusTimer({ getPomSetting, releaseFocusToPage });
        const downloadsButton = window.Northstar.createDownloadsButton({});
        const menuBar = window.Northstar.createMenuBar({ reportChromeHeight: () => bookmarks.reportHeight() });

        sidebar.init(); // has to run before anything measures the strip
        strip.init();
        initTabBar();
        stripDrop.init();
        stripMenu.init();
        windowControls.init();
        toolbar.init();
        addressBar.init();
        initStrayDrops();
        bookmarks.init();
        focusTimer.init();
        devChip.init();
        indicators.init();
        notices.init();
        extensionButtons.init();
        menuBar.init();
        downloadsButton.init();
        spacesUi.init();
        spaceDialog.init();
        essentialsUi.init();
        tidyUi.init();
        tabHover.initLabel();
        tabHover.initCard();
        permissionChip.init();
        spaceMenu.init();
        loginProfiles.init();

        // only removes the focus ring. don't focus the page here, the next click in the sidebar
        // would then only focus the chrome
        function releaseFocusToPage(btn) {
            try { btn?.blur(); }
            catch (e) { window.northstarLog?.debug('renderer', 'releaseFocusToPage: ' + e); }
        }
        // a file dropped on the chrome would navigate the chrome itself
        // only if nothing else took the drop
        function initStrayDrops() {
            document.addEventListener('dragover', (e) => {
                if (e.defaultPrevented) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'none';
            });
            document.addEventListener('drop', (e) => e.preventDefault());
        }
        // the page doesn't get its focus back after alt-tab, so do it here
        // unless a field in the chrome had it
        window.addEventListener('focus', () => {
            const ae = document.activeElement;
            const inField = !!(ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable));
            // keep the focus on a button you got to with the keyboard, only clicked ones give it back
            let keyboardFocused = false;
            try { keyboardFocused = !!(ae && ae !== document.body && ae.matches(':focus-visible')); }
            catch (e) { window.northstarLog?.debug('renderer', 'focus-visible check: ' + e); }
            if (!inField && !keyboardFocused) {
                try { window.tabsUI.focusPage(); }
                catch (e) { window.northstarLog?.debug('renderer', 'refocus page: ' + e); }
            }
        });
        // for the address bar's suggestions
        function otherWebTabs() {
            const out = [];
            tabs.forEach((btn, index) => {
                const url = tabUrls.get(index) || '';
                if (index === activeTabIndex || !url || url === 'newtab' || url === 'home' || url.startsWith('file://'))
                    return;
                out.push({ index, url, title: btn.querySelector('.tab-title')?.textContent || '' });
            });
            return out;
        }
        function initTabBar() {
            // a tab dragged from another window is over the strip
            window.dragdrop.onMergeHover?.((v) => tabBar.classList.toggle('merge-target', !!v));
            // released over the page, so there was no pointerup here
            window.dragdrop.onDragEnded?.(() => { try { drag.cancel(); } catch (e) { window.northstarLog?.debug('renderer', 'initTabBar: ' + e); } });
            window.pinActiveTab = () => window.tab.pin(activeTabIndex);
            window.tab.onTabCreated((_e, data) => {
                tabPrivate.set(data.index, !!data.private);
                tabButtons.create(data.index, data.title, data.afterIndex ?? null, data.active !== false, !!data.private, !!data.container, data.workspace || '1', !!data.essential);
                if (data.url) {
                    tabUrls.set(data.index, data.url);
                    favicons.markHomeTab(data.index, data.url);
                }
                setTimeout(() => { strip.updateWidths(); strip.updateScrollShadows(); }, 10);
            });
            window.tab.onMediaIndicator?.((_e, d) => indicators.update(d.index, d));
            window.tab.onTabRemoved((_e, data) => {
                tabUrls.delete(data.index);
                tabPrivate.delete(data.index);
                tabLoading.delete(data.index);
                tabButtons.remove(data.index);
                addressBar.close();
                setTimeout(() => { strip.updateWidths(); strip.updateScrollShadows(); }, 10);
            });
            window.tab.onTabSwitched((_e, data) => {
                activeTabIndex = data.index;
                if (data.url) {
                    tabUrls.set(data.index, data.url);
                    favicons.markHomeTab(data.index, data.url);
                }
                tabButtons.setActive(data.index);
                toolbar.updateReloadButton();
                applyPageTint();
                addressBar.show({ tab: data.index, url: data.url, title: tabTitles.get(data.index) });
                bookmarks.updateButton(data.url || '');
                tabs.get(data.index)?.scrollIntoView({ behavior: strip.scrollBehavior(), block: 'nearest', inline: 'nearest' });
                strip.updateScrollShadows();
                // private windows show it for the whole window instead
                if (!isPrivateWindow) {
                    if (tabPrivate.get(data.index)) {
                        document.documentElement.setAttribute('data-private-tab', 'true');
                    }
                    else {
                        document.documentElement.removeAttribute('data-private-tab');
                    }
                }
            });
            window.tab.onTabTint?.(({ index, color }) => {
                if (color) tabTints.set(index, color);
                else tabTints.delete(index);
                if (index === activeTabIndex) applyPageTint();
            });
            window.tab.onTabRemoved((_e, data) => {
                tabTints.delete(data.index);
                tabTitles.delete(data.index);
            });
            document.getElementById('tab-search-btn')?.addEventListener('click', () => window.tab.openSearch());
            window.tab.onUrlUpdated((_e, data) => {
                if (data.url) {
                    tabUrls.set(data.index, data.url);
                    favicons.markHomeTab(data.index, data.url);
                }
                if (data.private !== undefined)
                    tabPrivate.set(data.index, !!data.private);
                tabTitles.set(data.index, data.title || '');
                if (data.index === activeTabIndex) {
                    addressBar.show({ tab: data.index, url: data.url, title: data.title });
                    bookmarks.updateButton(data.url || '');
                    if (!isPrivateWindow) {
                        if (tabPrivate.get(data.index)) {
                            document.documentElement.setAttribute('data-private-tab', 'true');
                        }
                        else {
                            document.documentElement.removeAttribute('data-private-tab');
                        }
                    }
                }
                const _b = tabs.get(data.index);
                if (_b && data.icon !== undefined) _b.dataset.customIcon = data.icon || '';
                // no title yet, so show the site and not the full url
                const shownUrl = window.Northstar?.displayUrl ? window.Northstar.displayUrl(data.url) : data.url;
                favicons.updateTitle(data.index, data.title || shownUrl, data.favicon);
                if (_b) _b.dataset.customLabel = data.hasCustomLabel ? '1' : '';
            });
            window.tab.onNavigationUpdated((_e, data) => {
                if (data.index === activeTabIndex)
                    toolbar.updateNavigationButtons(data.canGoBack, data.canGoForward);
            });
            window.tab.onTabLoading((_e, data) => {
                indicators.setLoading(data.index, data.loading, data.phase);
            });
            // setLoading clears these
            window.tab.onTabSlept?.((_e, data) => tabs.get(data.index)?.classList.add('slept'));
            window.tab.onTabCrashed?.((_e, data) => tabs.get(data.index)?.classList.add('crashed'));
            try { window.tab.onIconChanged(({ index, icon }) => favicons.applyCustomIcon(Number(index), icon)); }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBar: ' + e); }
            window.tabsUI?.onPinTab((index) => {
                const btn = document.querySelector(`#tabs-container .tab-button[data-index="${index}"]`);
                if (!btn)
                    return;
                const isPinned = btn.classList.toggle('pinned');
                btn.dataset.pinned = isPinned ? '1' : '';
                // folders.layout knows the full order, placing it by hand put
                // pinned tabs in the wrong spot
                folders.layout();
                const ordered = stripOrder();
                if (ordered.length)
                    window.tab.reorder(ordered);
                strip.updateWidths();
                strip.updateScrollShadows();
                });
            try {
                window.tabsUI?.onSplitChanged((pair) => {
                    splitPair = (Array.isArray(pair) && pair.length === 2) ? pair.map(Number) : null;
                    tabButtons.applySplitMarks();
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBar: ' + e); }
            try {
                const applyFolders = (data) => {
                    folderState.folders = Array.isArray(data?.folders) ? data.folders : [];
                    folderState.assign = new Map((data?.assignments || []).map(([i, f]) => [Number(i), f]));
                    folders.layout();
                };
                window.folders?.onChanged(applyFolders);
                // its tabs move to the other space too, otherwise they'd stay visible here
                window.folders?.onTabsMoved(({ indices, workspace: space }) => {
                    for (const i of indices || []) {
                        const btn = tabs.get(Number(i));
                        if (btn) btn.dataset.ws = String(space);
                    }
                    filterTabsBySpace();
                });
                // the first fetch can come back empty while the session is still being
                // restored, so try again a bit later
                const pullFolders = () => window.folders?.list().then(applyFolders).catch(() => { });
                pullFolders();
                setTimeout(pullFolders, 600);
            }
            catch (e) { window.northstarLog?.debug('renderer', 'pullFolders: ' + e); }
        }
        // text is black or white, whichever is easier to read on the page's color
        function applyPageTint() {
            const style = document.documentElement.style;
            const color = tabTints.get(activeTabIndex);
            if (!color) {
                style.removeProperty('--tint');
                style.removeProperty('--tint-ink');
                return;
            }
            style.setProperty('--tint', color);
            style.setProperty('--tint-ink', window.Northstar.util.inkOn(color));
        }
        function sideTabs() { return document.documentElement.dataset.tabbar !== 'top'; }
        // names, shortcuts and icons come from features/commands.js
        // tab: defaults to the active one
        async function commandRows(ids, tab, surface) {
            const found = await window.commands.describe(ids, tab, surface);
            return (id) => {
                const { label, enabled, ...flags } = found[id];
                return [label, () => window.commands.run(id, tab), '', { ...flags, disabled: !enabled }];
            };
        }
        // the order on screen is the one that gets saved
        function stripOrder() {
            return stripOrderLib.drawnOrder(tabsContainer.querySelectorAll('.tab-button'));
        }
        // for Ctrl+1-9 and Ctrl+Tab, main's own order doesn't know about folders and pinned tabs
        function reportTabOrder() {
            try {
                window.tab.reportVisualOrder?.(stripOrder());
            }
            catch (e) { window.northstarLog?.debug('renderer', 'reportTabOrder: ' + e); }
        }
        async function addCurrentTabToEssentials() {
            const index = activeTabIndex, url = await window.tab.getTabUrl(index);
            if (!/^https?:/i.test(url || '') || tabPrivate.get(index)) {
                notices.show({ text: translate('chrome.addEssentialFirst', 'Open a site first, then add it to Essentials.') });
                return;
            }
            const title = tabs.get(index)?.querySelector('.tab-title')?.textContent || '';
            const ok = await window.essentials.add(url, title, null);
            if (!ok) notices.show({ text: translate('chrome.addEssentialDone', 'This site is already in Essentials.') });
        }
    });
})();
