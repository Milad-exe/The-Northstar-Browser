"use strict";
// IIFE keeps the top-level names out of the shared global scope
(() => {
    // the browser chrome. everything runs in one DOMContentLoaded callback that owns the state, the
    // init functions are hoisted and called at the top of it
    // i18n.t returns the key when a string is missing, so use the English text instead
    // has to stay up here, the init code uses it right away
    const translate = (key, fallback) => {
        try {
            const v = window.Northstar?.i18n?.t(key);
            return (v && v !== key) ? v : fallback;
        }
        catch (e) { return fallback; }
    };
    // without DOMPurify it falls back to plain text
    const sanitizeHtml = (typeof DOMPurify !== 'undefined')
        ? (html) => DOMPurify.sanitize(html, { FORCE_BODY: false })
        : (html) => { const d = document.createElement('div'); d.textContent = String(html); return d.innerHTML; };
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
        // ms. at 420 almost every reorder ended up opening a split view
        const SPLIT_DWELL_MS = 1200;
        let activeTabDrag = null; // { cancel } while dragging a tab
        let folderState = { folders: [], assign: new Map() };
        let tabUrls = new Map(); // tabIndex -> url
        let tabPrivate = new Map(); // tabIndex -> bool
        let tabLoading = new Set(); // tabIndexes
        // after closing a tab with the mouse the others keep their width until
        // the pointer leaves the strip
        // so the next close button ends up under the cursor. only for mouse closes
        let closingFreeze = false;
        function freezeTopStripClose() { if (!sideTabs()) closingFreeze = true; }
        // adds the closed tabs' width back as padding, otherwise a scrolled strip shifts and
        // the next button moves away
        let frozenPad = 0;
        // no enter animation for tabs created while the window starts up
        const chromeBootAt = Date.now();
        const prefersReducedMotion = () => {
            try { return matchMedia('(prefers-reduced-motion: reduce)').matches; }
            catch (e) { return false; }
        };
        function filterTabsBySpace() {
            for (const [idx, btn] of tabs) {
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
        // onSave only runs if the user confirms
        function promptForText(title, value, onSave) {
            const modal = document.getElementById('text-prompt');
            const input = document.getElementById('tp-input');
            const titleEl = document.getElementById('tp-title');
            if (!modal || !input)
                return;
            titleEl.textContent = title;
            input.value = value || '';
            modal.classList.remove('hidden');
            // the page is drawn above the chrome, so it has to get out of the way
            try { window.focusMode.overlayOpen(); }
            catch (e) { window.northstarLog?.debug('renderer', 'promptForText: ' + e); }
            // the page had the focus
            try { window.tabsUI.focusChrome(); }
            catch (e) { window.northstarLog?.debug('renderer', 'promptForText focus: ' + e); }
            input.focus();
            input.select();
            const close = () => {
                modal.classList.add('hidden');
                try { window.focusMode.overlayClose(); }
                catch (e) { window.northstarLog?.debug('renderer', 'promptForText: ' + e); }
                document.getElementById('tp-save').removeEventListener('click', save);
                document.getElementById('tp-cancel').removeEventListener('click', close);
                input.removeEventListener('keydown', onKey);
            };
            const save = () => { const v = input.value.trim(); close(); if (v) onSave(v); };
            const onKey = (e) => {
                if (e.key === 'Enter') { e.preventDefault(); save(); }
                if (e.key === 'Escape') { e.preventDefault(); close(); }
            };
            document.getElementById('tp-save').addEventListener('click', save);
            document.getElementById('tp-cancel').addEventListener('click', close);
            input.addEventListener('keydown', onKey);
        }
        const tabBar = document.getElementById('tab-bar');
        const tabsContainer = document.getElementById('tabs-container');
        const backBtn = document.getElementById('back-btn');
        const forwardBtn = document.getElementById('forward-btn');
        const reloadBtn = document.getElementById('reload-btn');
        const menuBtn = document.getElementById('menu-btn');
        const addBtn = document.getElementById('new-tab-btn');
        const tabDragSpacer = document.getElementById('tab-drag-spacer');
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
        const initBookmarkBar = bookmarks.init;
        const noticeBar = document.getElementById('notice-bar');
        const noticeText = document.getElementById('notice-text');
        const noticePrimary = document.getElementById('notice-primary');
        const noticeDismiss = document.getElementById('notice-dismiss');
        let noticeCurrent = null;

        function hideNotice(remember) {
            if (remember && noticeCurrent?.id) {
                try { window.electronAPI.dismissNotice(noticeCurrent.id); }
                catch (e) { window.northstarLog?.debug('renderer', 'dismissNotice: ' + e); }
            }
            const back = noticeCurrent?.over;
            noticeCurrent = null;
            noticeBar?.classList.add('hidden');
            bookmarks.reportHeight();
            if (back) showNotice(back);
        }
        // dismissals are remembered by `id`, w/o an action it only gets a dismiss button
        function showNotice(n) {
            if (!noticeBar || !n || !n.text)
                return;
            // a `hold` notice stays until it's answered, the next one waits
            if (noticeCurrent?.hold && !n.forMs) {
                noticeCurrent.over = n;
                return;
            }
            // forMs: goes away by itself and brings back the one it covered
            if (n.forMs) {
                n.over = noticeCurrent?.forMs ? noticeCurrent.over : noticeCurrent;
                setTimeout(() => { if (noticeCurrent === n) hideNotice(false); }, n.forMs);
            }
            noticeCurrent = n;
            noticeText.textContent = n.text;
            noticeBar.classList.toggle('has-icon', !!n.icon);
            const hasAction = !!(n.action && typeof n.onAction === 'function');
            noticePrimary.textContent = n.action || '';
            noticePrimary.hidden = !hasAction;
            noticeBar.classList.remove('hidden');
            bookmarks.reportHeight();
        }
        noticePrimary?.addEventListener('click', () => {
            const n = noticeCurrent;
            // clicking the action counts as answered too
            hideNotice(true);
            try { n?.onAction?.(); }
            catch (e) { window.northstarLog?.debug('renderer', 'notice action: ' + e); }
        });
        noticeDismiss?.addEventListener('click', () => {
            const n = noticeCurrent;
            hideNotice(true);
            n?.onDismiss?.();
        });

        // fetched once at startup, a push could arrive before a later window is ready
        const translateNotice = (k, fallback) => {
            const v = window.Northstar?.i18n?.t(k);
            return (!v || v === k) ? fallback : v;
        };
        // the buttons are in a shadow root, so :empty matches even when there are some
        function initExtActionsGap() {
            const el = document.getElementById('ext-actions');
            if (!el)
                return;
            const sync = () => {
                const root = el.shadowRoot;
                // no shadow root yet, so assume there's something in it
                const count = root ? root.querySelectorAll('*').length : 1;
                el.classList.toggle('is-empty', count === 0);
            };
            sync();
            try {
                if (el.shadowRoot)
                    new MutationObserver(sync).observe(el.shadowRoot, { childList: true, subtree: true });
                else
                    setTimeout(initExtActionsGap, 600); // not upgraded yet
            }
            catch (e) { window.northstarLog?.debug('renderer', 'extActions: ' + e); }
        }

        // has no id on purpose, so it asks again next launch
        let updateNoticeShown = null;
        function applyUpdateState(s) {
            const ready = s?.status === 'ready';
            document.getElementById('menu-btn')?.classList.toggle('has-update', ready);
            if (ready && updateNoticeShown !== s.latest) {
                updateNoticeShown = s.latest;
                showNotice({
                    icon: true,
                    text: translateNotice('notice.updateReady', 'Northstar {v} is ready to install. Your tabs reopen after the relaunch.').replace('{v}', s.latest || ''),
                    action: translateNotice('notice.relaunch', 'Relaunch'),
                    onAction: () => window.electronAPI.installUpdate?.(),
                });
            }
        }
        function initNotices() {
            try {
                window.electronAPI.updateState?.().then(applyUpdateState).catch(() => { });
                window.electronAPI.onUpdateState?.(applyUpdateState);
            }
            catch (e) { window.northstarLog?.debug('renderer', 'update state: ' + e); }
            try {
                window.electronAPI.pendingNotices?.().then((list) => {
                    const n = (list || [])[0];
                    if (n?.id === 'reopen-tabs') {
                        const one = n.count === 1;
                        showNotice({
                            hold: true,
                            over: noticeCurrent,
                            text: (one ? translateNotice('notice.lostTab', 'Northstar closed unexpectedly. Reopen your tab?')
                                : translateNotice('notice.lostTabs', 'Northstar closed unexpectedly. Reopen your {count} tabs?')).replace('{count}', n.count),
                            action: one ? translateNotice('notice.reopenTab', 'Reopen tab') : translateNotice('notice.reopenTabs', 'Reopen tabs'),
                            onAction: () => window.electronAPI.answerLostTabs(true),
                            onDismiss: () => window.electronAPI.answerLostTabs(false),
                        });
                        return;
                    }
                    // private windows are throwaway, so don't ask there
                    if (n?.id === 'default-browser' && !isPrivateWindow) {
                        showNotice({
                            id: 'default-browser',
                            text: translateNotice('notice.defaultBrowser', 'Make Northstar your default browser?'),
                            action: translateNotice('notice.makeDefault', 'Make default'),
                            onAction: () => window.electronAPI.makeDefaultBrowser?.(),
                        });
                    }
                }).catch(() => { });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'initNotices: ' + e); }
            // explains why a tab just opened, no id since the next network is a new question
            try {
                window.electronAPI.onNotice?.((n) => {
                    if (!n) return;
                    showNotice({ text: n.text, action: n.action || '', onAction: n.onAction });
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'onNotice: ' + e); }
        }

        const updateBookmarkBtn = bookmarks.updateButton;
        const addressBar = window.Northstar.createAddressBar({
            els: {
                field: document.getElementById('searchBar'),
                box: document.querySelector('.omnibox'),
                icon: document.getElementById('omni-icon'),
                display: document.getElementById('url-display'),
                ghost: document.getElementById('omni-ghost'),
                live: document.getElementById('omni-live'),
            },
            activeTab: () => activeTabIndex,
            isPrivate: () => isPrivateWindow || !!tabPrivate.get(activeTabIndex),
            openTabs: otherWebTabs,
            engines: () => ({ list: engineList, id: settings.searchEngine || 'google' }),
            suggestSearches: () => settings.searchSuggestions !== false,
            onUrl: updateDevChip,
        });
        const essentialsUi = window.Northstar.createEssentials({
            tabs,
            paintCachedFavicon,
            paintEssentialSound,
            openCtxMenu,
            openEmojiPicker,
            promptForText,
            addCurrentTab: addCurrentTabToEssentials,
        });
        const initEssentials = essentialsUi.init;
        const tidyUi = window.Northstar.createTidy({
            openCtxMenu,
            showNotice,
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
                layoutFolders();
            },
        });
        const spaceDialog = window.Northstar.createSpaceDialog({
            openCtxMenu,
            profilePickerRows,
            loginProfiles: () => _loginProfiles,
            setLoginProfiles: (list) => { _loginProfiles = list; },
            refreshContainers: () => refreshContainers(),
        });
        const spacesUi = window.Northstar.createSpaces({
            showSpaceTabs: filterTabsBySpace,
            openCtxMenu,
            commandHint,
            commandRows,
            spaceContextMenu,
            newFolderInline,
            dialog: spaceDialog,
        });
        const tabMenu = window.Northstar.createTabMenu({
            tabs,
            tabPrivate,
            folderState,
            tabsContainer,
            activeTab: () => activeTabIndex,
            splitPair: () => splitPair,
            isPrivateWindow: () => isPrivateWindow,
            containers: () => _containersCache,
            selectionFor,
            clearSelection,
            stripOrder,
            reportTabOrder,
            closeTabPage,
            startTabRename,
            startInlineEdit,
            tidyRows: tidyUi.rows,
            commandRows,
            openCtxMenu,
            openEmojiPicker,
            promptForText,
            text: translateNotice,
        });
        const initFocusModeAndPomodoro = window.Northstar.createFocusTimer({
            getPomSetting,
            releaseFocusToPage,
        }).init;
        const initDownloads = window.Northstar.createDownloadsButton({}).init;
        const initMenuBar = window.Northstar.createMenuBar({
            reportChromeHeight: () => bookmarks.reportHeight(),
        }).init;
        initTabBarSide(); // has to run before anything measures the strip
        initTabBar();
        initWindowControls();
        initNavButtons();
        addressBar.init();
        initStrayDrops();
        initBookmarkBar();
        initFocusModeAndPomodoro();
        initPageActions();
        initDevChip();
        initAutoReloadCountdown();
        initNotices();
        initExtActionsGap();
        initMenu();
        initMenuBar();
        initDownloads();
        initExtensions();
        initUtilityBarConfig();
        initReaderAndPip();
        spacesUi.init();
        spaceDialog.init();
        initEssentials();
        tidyUi.init();
        initHoverLabel();
        initTabHoverCard();
        initPermissionChip();
        function initPermissionChip() {
            const el = document.getElementById('omni-perm');
            const api = window.permissionChip;
            const icons = window.Northstar?.permissionIcons;
            if (!el || !api || !icons) return;
            const iconEl = el.querySelector('.omni-perm-icon');
            const textEl = el.querySelector('.omni-perm-text');
            const byTab = new Map(); // tabIndex -> { state, iconType, allowed }
            let collapseTimer = null;
            const CONFIRM_MS = 2500;
            const label = (state) => {
                const name = translate('perm.n.' + state.iconType, icons.NOUNS[state.iconType] || icons.NOUNS.generic);
                const key = state.allowed ? 'perm.allowed' : 'perm.blocked';
                const fallback = icons.chipText(state.iconType, state.allowed);
                try {
                    const v = window.Northstar?.i18n?.t(key, { name });
                    return (v && v !== key) ? v : fallback;
                }
                catch { return fallback; }
            };
            function render() {
                clearTimeout(collapseTimer);
                const state = byTab.get(activeTabIndex);
                if (!state) {
                    el.hidden = true;
                    el.classList.remove('expanded', 'collapsing');
                    return;
                }
                el.hidden = false;
                el.dataset.state = state.state;
                iconEl.innerHTML = icons[state.iconType] || icons.generic;
                const waiting = state.state === 'pending' || state.state === 'parked';
                el.disabled = state.state !== 'parked';
                const what = translate('perm.n.' + state.iconType, icons.NOUNS[state.iconType] || icons.NOUNS.generic);
                el.setAttribute('aria-label', waiting ? translate('perm.waiting', what + ' request') : label(state));
                if (state.state === 'decided') {
                    textEl.textContent = label(state);
                    el.classList.remove('collapsing');
                    el.classList.add('expanded');
                    collapseTimer = setTimeout(() => {
                        el.classList.add('collapsing');
                        el.classList.remove('expanded');
                        // after the collapse animation
                        collapseTimer = setTimeout(() => { byTab.delete(activeTabIndex); render(); }, 260);
                    }, CONFIRM_MS);
                }
                else {
                    textEl.textContent = '';
                    el.classList.remove('expanded', 'collapsing');
                }
            }
            api.onUpdate((d) => {
                if (d.tab == null) return;
                if (d.state === 'clear') byTab.delete(d.tab);
                else byTab.set(d.tab, { state: d.state, iconType: d.iconType || 'generic', allowed: !!d.allowed });
                if (d.tab === activeTabIndex) render();
            });
            el.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus where it was
            el.addEventListener('click', () => { if (byTab.get(activeTabIndex)?.state === 'parked') api.click(); });
            window.tab.onTabSwitched(() => setTimeout(render, 0));
            window.tab.onTabRemoved?.((_e, d) => { if (d && d.index != null) byTab.delete(d.index); });
        }
        // waits --tooltip-delay for the first one, then shows right away while you move
        // along the strip (300 ms grace)
        // it's its own view so it can cover the page, see features/tab-hover-card.js
        function initTabHoverCard() {
            const api = window.tabHoverCard;
            const strip = document.getElementById('tabs-container');
            if (!api || !strip) return;
            const delay = () => parseInt(getComputedStyle(document.documentElement).getPropertyValue('--tooltip-delay'), 10) || 500;
            const GRACE = 300;
            let timer = null, current = null, open = false, hiddenAt = 0;
            const siteOf = (u) => {
                if (!/^https?:/i.test(u)) return '';
                try { return new URL(u).hostname.replace(/^www\./, ''); }
                catch { return ''; }
            };
            const stateOf = (btn, index) => {
                if (btn.classList.contains('crashed')) return 'crashed';
                const kind = btn.querySelector('.tab-indicator')?.dataset.kind;
                if (kind === 'camera' || kind === 'mic') return kind;
                if (btn.classList.contains('slept')) return 'slept';
                if (kind === 'muted' || kind === 'audio') return kind;
                if (!isPrivateWindow && tabPrivate.get(index)) return 'private';
                return null;
            };
            const showTile = (tile) => {
                // an Essential may not have a tab yet
                const index = tile.dataset.tabIndex ? Number(tile.dataset.tabIndex) : null;
                const r = tile.getBoundingClientRect();
                const side = document.documentElement.dataset.tabbar !== 'top';
                api.show({
                    index,
                    active: tile.classList.contains('is-active'),
                    title: tile.dataset.tip || '',
                    site: siteOf(tabUrls.get(index) || (tile.dataset.key || '').split('|')[0]),
                    state: tabs.has(index) ? stateOf(tabs.get(index), index) : null,
                    side,
                    // beside the sidebar, so it doesn't cover the other tiles
                    rect: { left: r.left, top: r.top, right: side ? tabBar.getBoundingClientRect().right : r.right, bottom: r.bottom },
                });
                open = true;
            };
            const show = (btn) => {
                if (!btn.isConnected || btn !== current) return;
                if (btn.classList.contains('essential-tile')) return showTile(btn);
                const index = parseInt(btn.dataset.index, 10);
                const url = String(tabUrls.get(index) || '');
                const r = btn.getBoundingClientRect();
                api.show({
                    index,
                    active: index === activeTabIndex,
                    title: btn.querySelector('.tab-title')?.textContent || '',
                    site: siteOf(url),
                    state: stateOf(btn, index),
                    side: document.documentElement.dataset.tabbar !== 'top',
                    rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
                });
                open = true;
            };
            const hide = () => {
                clearTimeout(timer);
                timer = null;
                current = null;
                if (open) {
                    open = false;
                    hiddenAt = Date.now();
                    api.hide();
                }
            };
            for (const host of [strip, document.getElementById('essentials')]) {
            host.addEventListener('mouseover', (e) => {
                const btn = e.target.closest('.tab-button, .essential-tile');
                if (!btn || btn === current || btn.classList.contains('dragging')) return;
                current = btn;
                clearTimeout(timer);
                if (open || Date.now() - hiddenAt < GRACE) show(btn);
                else timer = setTimeout(() => show(btn), delay());
            });
            host.addEventListener('mouseleave', hide);
            for (const ev of ['mousedown', 'wheel', 'dragstart', 'contextmenu'])
                host.addEventListener(ev, hide, { passive: true });
            }
            document.addEventListener('keydown', hide);
            window.addEventListener('blur', hide);
            window.tab.onTabRemoved?.(() => hide());
        }
        function initHoverLabel() {
            const hoverLabel = window.Northstar?.hoverLabel;
            if (!hoverLabel) return;
            const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
            hoverLabel.init({
                content(el) {
                    const tab = el.closest('#tabs-container .tab-button, .essential-tile');
                    // buttons inside a tab have their own label
                    if (!tab || el.classList.contains('ess-remove') || el.closest('.tab-close, .tab-indicator')) return undefined;
                    // only used when the hover card isn't available
                    if (window.tabHoverCard) return null;
                    const root = document.documentElement;
                    if (root.dataset.tabbar !== 'top' && root.dataset.compact !== 'on') return null;
                    const title = tab.querySelector('.tab-title')?.textContent || '';
                    const url = String(tabUrls.get(parseInt(tab.dataset.index, 10)) || '');
                    return [title, /^https?:/i.test(url) ? hostOf(url) : ''];
                },
                avoid: () => {
                    const r = document.getElementById('content-area')?.getBoundingClientRect();
                    return r && r.width && r.height ? r : null;
                },
                over: window.tabHoverCard && ((lines, r) => window.tabHoverCard.show({
                    label: true, title: lines[0], site: lines[1] || '',
                    rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
                })),
                overEnd: () => window.tabHoverCard?.hide(),
            });
        }
        function placeWindowControls() {
            const wc = document.getElementById('window-controls');
            if (!wc || !window.windowControls || window.windowControls.platform === 'darwin')
                return;
            const side = document.documentElement.dataset.tabbar !== 'top';
            const host = document.getElementById(side ? 'utility-bar' : 'tab-bar');
            if (host && wc.parentElement !== host)
                host.appendChild(wc);
        }
        function initWindowControls() {
            const container = document.getElementById('window-controls');
            if (!container || !window.windowControls)
                return;
            // macOS leaves room for the traffic lights, elsewhere our own buttons go top right
            document.documentElement.dataset.platform = window.windowControls.platform;
            if (window.windowControls.platform === 'darwin') {
                container.style.width = '72px'; // room for the traffic lights
                container.classList.add('wc-mac');
                return;
            }
            // Windows draws the caption buttons itself, so leave room for them
            if (window.windowControls.platform === 'win32') {
                container.classList.add('wc-native');
                placeWindowControls();
                return;
            }
            // only Linux gets our own buttons
            container.innerHTML = `
            <button class="wc-btn wc-minimize" id="wc-minimize" title="Minimize">
              <svg viewBox="0 0 10 1"><rect width="10" height="1" fill="currentColor"/></svg>
            </button>
            <button class="wc-btn wc-maximize" id="wc-maximize" title="Maximize">
              <svg viewBox="0 0 10 10" fill="none"><rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor"/></svg>
            </button>
            <button class="wc-btn wc-close" id="wc-close" title="Close">
              <svg viewBox="0 0 10 10"><line x1="0" y1="0" x2="10" y2="10" stroke="currentColor" stroke-width="1.2"/><line x1="10" y1="0" x2="0" y2="10" stroke="currentColor" stroke-width="1.2"/></svg>
            </button>`;
            container.classList.add('wc-win');
            document.getElementById('wc-close')?.addEventListener('click', () => window.windowControls.close());
            document.getElementById('wc-minimize')?.addEventListener('click', () => window.windowControls.minimize());
            document.getElementById('wc-maximize')?.addEventListener('click', () => window.windowControls.maximize());
            // lets the buttons reach the corner of the screen when maximized
            const markMaximized = (isMax) => { document.documentElement.dataset.maximized = isMax ? '1' : ''; };
            window.windowControls.isMaximized?.().then(markMaximized).catch((e) => window.northstarLog?.debug('renderer', 'isMaximized: ' + e));
            window.windowControls.onMaximizeChanged((isMax) => {
                markMaximized(isMax);
                const btn = document.getElementById('wc-maximize');
                if (!btn)
                    return;
                btn.title = isMax ? 'Restore' : 'Maximize';
                btn.innerHTML = isMax
                    ? `<svg viewBox="0 0 10 10" fill="none"><rect x="2" y="0" width="8" height="8" stroke="currentColor"/><rect x="0" y="2" width="8" height="8" stroke="currentColor" fill="var(--surface-container-lowest)"/></svg>`
                    : `<svg viewBox="0 0 10 10" fill="none"><rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor"/></svg>`;
            });
            placeWindowControls();
        }
        function initNavButtons() {
            setupNavButton(backBtn, () => window.tab.goBack(activeTabIndex), 'back');
            setupNavButton(forwardBtn, () => window.tab.goForward(activeTabIndex), 'forward');
            reloadBtn.addEventListener('click', () => {
                if (tabLoading.has(activeTabIndex))
                    window.tab.stop(activeTabIndex);
                else
                    window.tab.reload(activeTabIndex);
                releaseFocusToPage(reloadBtn);
            });
            addBtn.addEventListener('click', () => window.tab.newPage());
            // take the focus on pointerdown, otherwise the first click only focuses the chrome
            window.addEventListener('pointerdown', (e) => {
                try { window.tabsUI?.focusChrome?.(); }
                catch (err) { window.northstarLog?.debug('renderer', 'focusChrome: ' + err); }
                // the menu bar works on the address field (Edit > Paste etc.), so
                // clicking it can't blur the field
                if (!e.target.closest?.('.omnibox, #menu-bar'))
                    addressBar.leave();
            }, true);
        }
        // only removes the focus ring. don't focus the page here, the next click in the sidebar
        // would then only focus the chrome
        function releaseFocusToPage(btn) {
            try { btn?.blur(); }
            catch (e) { window.northstarLog?.debug('renderer', 'releaseFocusToPage: ' + e); }
        }
        function setupNavButton(btn, action, which) {
            let pressTimer = null;
            let menuShown = false;
            // middle or Ctrl/Cmd+click opens that page in a new tab
            // preventDefault stops the autoscroll
            const openInNewTab = () => { if (!btn.disabled) window.tab.openHistoryInNewTab(activeTabIndex, which); };
            btn.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
            btn.addEventListener('auxclick', (e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                openInNewTab();
            });
            const showHistoryMenu = () => {
                const r = btn.getBoundingClientRect();
                window.tab.showNavHistoryMenu(activeTabIndex, Math.round(r.left), Math.round(r.bottom + 2));
            };
            btn.addEventListener('mousedown', (e) => {
                if (e.button !== 0 || btn.disabled)
                    return;
                menuShown = false;
                clearTimeout(pressTimer);
                pressTimer = setTimeout(() => { menuShown = true; showHistoryMenu(); }, 400);
            });
            btn.addEventListener('mouseup', () => clearTimeout(pressTimer));
            btn.addEventListener('mouseleave', () => clearTimeout(pressTimer));
            btn.addEventListener('click', (e) => {
                if (menuShown) {
                    menuShown = false;
                    return;
                } // the long press already handled it
                if (e.ctrlKey || e.metaKey) {
                    openInNewTab();
                    return;
                }
                action();
                // otherwise the button keeps the focus and swallows the next key press
                releaseFocusToPage(btn);
            });
            btn.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                if (!btn.disabled)
                    showHistoryMenu();
            });
        }
        function updateNavigationButtons(canGoBack, canGoForward) {
            backBtn.disabled = !canGoBack;
            forwardBtn.disabled = !canGoForward;
            backBtn.style.opacity = canGoBack ? '1' : '0.5';
            forwardBtn.style.opacity = canGoForward ? '1' : '0.5';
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
        // handlers get no arguments, so the theme panel reads the click position from here
        // declared up here because the init code runs before anything further
        // down the file is initialized
        let lastCtxPoint = null;

        function openThemePanel(spaceId = null) {
            // open it at the cursor, the sidebar's edge can be far away
            let anchor = null;
            try {
                const p = lastCtxPoint;
                if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
                    const x = Math.round(p.x), y = Math.round(p.y);
                    anchor = { left: x, right: x, top: y, bottom: y };
                }
                else {
                    // not opened from a menu, so put it beside the sidebar
                    const rail = document.getElementById('tab-bar')?.getBoundingClientRect();
                    if (rail) {
                        const edge = Math.round(rail.right), mid = Math.round(rail.top + 40);
                        anchor = { left: edge, right: edge, top: mid, bottom: mid };
                    }
                }
            }
            catch (e) { window.northstarLog?.debug('renderer', 'openThemePanel: ' + e); }
            try { window.themePanel?.toggle(anchor, spaceId ? String(spaceId) : null); }
            catch (e) { window.northstarLog?.debug('renderer', 'openThemePanel: ' + e); }
        }

        function pageActionsState() {
            const isVisible = (id) => {
                const b = document.getElementById(id);
                return !!b && !b.classList.contains('hidden');
            };
            const available = [];
            if (isVisible('reader-btn')) available.push('reader');
            if (isVisible('pip-btn')) available.push('pip');
            // always on, the panel has its own empty state
            available.push('downloads');
            const url = String(tabUrls.get(activeTabIndex) || '');
            const internal = !/^https?:/i.test(url);
            let host = '';
            try { host = url && /^https?:/i.test(url) ? new URL(url).hostname.replace(/^www\./, '') : ''; }
            catch (e) { window.northstarLog?.debug('renderer', 'pageActionsState: ' + e); }
            return {
                available,
                bookmarked: !!document.getElementById('bookmark-btn')?.classList.contains('bookmarked'),
                focus: !!document.getElementById('focus-btn')?.classList.contains('active'),
                secure: /^https:/i.test(url),
                internal,
                host,
            };
        }

        function initPageActions() {
            const btn = document.getElementById('page-actions-btn');
            btn?.addEventListener('click', (e) => {
                const r = e.currentTarget.getBoundingClientRect();
                try {
                    window.pageActions?.toggle(
                        { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
                        pageActionsState());
                }
                catch (err) { window.northstarLog?.debug('renderer', 'pageActions: ' + err); }
            });
            try {
                window.pageActions?.onAction((action) => {
                    const target = {
                        reader: 'reader-btn', pip: 'pip-btn', downloads: 'downloads-btn',
                        bookmark: 'bookmark-btn', focus: 'focus-btn', extensions: 'extensions-btn',
                    }[action];
                    if (target) {
                        document.getElementById(target)?.click();
                        return;
                    }
                    if (action === 'site-info') {
                        document.getElementById('omni-icon')?.click();
                        return;
                    }
                    // copy-link is handled in ipc/page-actions.js
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'pageActions wiring: ' + e); }
        }

        const devErrors = new Map(); // tabIndex -> console errors since the page loaded
        function updateDevChip() {
            const chip = document.getElementById('dev-chip');
            if (!chip)
                return;
            const dev = !!window.Northstar?.util?.devHost?.(addressBar.url());
            chip.classList.toggle('hidden', !dev);
            const n = devErrors.get(activeTabIndex) || 0;
            const count = chip.querySelector('.dev-chip-count');
            count.textContent = n > 99 ? '99+' : String(n);
            count.classList.toggle('hidden', !n);
            chip.setAttribute('aria-label', n ? `Developer tools · ${n} console error${n === 1 ? '' : 's'}` : 'Developer tools for this local page');
        }
        const autoReloads = new Map(); // tabIndex -> time of the next reload (ms)
        let autoReloadClock = null;
        function paintAutoReload() {
            const now = Date.now();
            for (const [index, nextAt] of autoReloads) {
                const btn = tabs.get(index);
                if (!btn) { autoReloads.delete(index); continue; }
                let badge = btn.querySelector('.tab-reload-countdown');
                if (!badge) {
                    badge = document.createElement('span');
                    badge.className = 'tab-reload-countdown';
                    btn.insertBefore(badge, btn.querySelector('.tab-close'));
                }
                const s = Math.max(0, Math.ceil((nextAt - now) / 1000));
                badge.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
                badge.title = '';
                badge.setAttribute('aria-label', `Reloads in ${s} seconds`);
            }
            if (!autoReloads.size && autoReloadClock) {
                clearInterval(autoReloadClock);
                autoReloadClock = null;
            }
        }
        function initAutoReloadCountdown() {
            window.tab.onAutoReload?.(({ index, secs, nextAt }) => {
                index = Number(index);
                if (secs && nextAt)
                    autoReloads.set(index, nextAt);
                else {
                    autoReloads.delete(index);
                    tabs.get(index)?.querySelector('.tab-reload-countdown')?.remove();
                }
                paintAutoReload();
                if (autoReloads.size && !autoReloadClock)
                    autoReloadClock = setInterval(paintAutoReload, 1000);
            });
        }
        function initDevChip() {
            const chip = document.getElementById('dev-chip');
            chip?.addEventListener('click', () => {
                const r = chip.getBoundingClientRect();
                const i = activeTabIndex;
                const devAction = (a) => () => window.tab.devAction?.(i, a);
                const n = devErrors.get(i) || 0;
                openCtxMenu(Math.round(r.left), Math.round(r.bottom + 4), [
                    [n ? `Console · ${n} error${n === 1 ? '' : 's'}` : 'Console', devAction('console'), '', { glyph: 'code' }],
                    ['Developer tools', devAction('devtools'), '', { accelerator: commandHint('devTools'), glyph: 'code' }],
                    ['Hard reload', devAction('hard-reload'), '', { accelerator: commandHint('hardReload'), glyph: 'reload' }],
                    ['sep'],
                    ['Copy address', devAction('copy-url'), '', { glyph: 'duplicate' }],
                ]);
            });
            window.tab.onDevErrors?.(({ index, count }) => {
                if (count) devErrors.set(Number(index), count);
                else devErrors.delete(Number(index));
                if (Number(index) === activeTabIndex)
                    updateDevChip();
            });
        }
        // r=7 so the circumference is ~44, the CSS dasharray relies on it
        // rotate the wrapper and not the svg, Chromium animates an svg on the main thread
        const THROBBER_SVG = '<span class="tab-throbber" aria-hidden="true"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg></span>';
        function setTabLoading(index, loading, phase = 'loading') {
            if (loading)
                tabLoading.add(index);
            else
                tabLoading.delete(index);
            const btn = tabs.get(index);
            if (btn) {
                btn.classList.toggle('loading', !!loading);
                // 'waiting' until the server responds, then 'loading'
                btn.classList.toggle('waiting', !!loading && phase === 'waiting');
                // a reload brings back a sleeping or crashed tab
                if (loading)
                    btn.classList.remove('slept', 'crashed');
                let throbber = btn.querySelector('.tab-throbber');
                if (loading && !throbber) {
                    btn.insertAdjacentHTML('afterbegin', THROBBER_SVG);
                }
                else if (!loading && throbber) {
                    throbber.remove();
                }
            }
            if (index === activeTabIndex)
                updateReloadButton();
        }
        function updateReloadButton() {
            const loading = tabLoading.has(activeTabIndex);
            reloadBtn.classList.toggle('loading', loading);
            reloadBtn.title = loading ? 'Stop' : 'Reload';
        }
        function initTabBar() {
            // back to normal widths once the pointer leaves the strip
            tabBar.addEventListener('mouseleave', () => {
                if (!closingFreeze)
                    return;
                closingFreeze = false;
                frozenPad = 0;
                tabsContainer.style.paddingRight = '';
                tabBar.classList.add('relayout-anim');
                updateTabWidths(tabs.size);
                updateScrollShadows();
                // remove the class after the animation, otherwise resizing would animate too
                setTimeout(() => tabBar.classList.remove('relayout-anim'), 240);
            });
            // a tab dragged from another window is over the strip
            window.dragdrop.onMergeHover?.((v) => tabBar.classList.toggle('merge-target', !!v));
            // released over the page, so there was no pointerup here
            window.dragdrop.onDragEnded?.(() => { try { activeTabDrag?.cancel(); } catch (e) { window.northstarLog?.debug('renderer', 'initTabBar: ' + e); } });
            window.pinActiveTab = () => window.tab.pin(activeTabIndex);
            window.tab.onTabCreated((_e, data) => {
                tabPrivate.set(data.index, !!data.private);
                createTabButton(data.index, data.title, data.afterIndex ?? null, data.active !== false, !!data.private, !!data.container, data.workspace || '1', !!data.essential);
                if (data.url) {
                    tabUrls.set(data.index, data.url);
                    markHomeTab(data.index, data.url);
                }
                setTimeout(() => { updateTabWidths(data.totalTabs); updateScrollShadows(); }, 10);
            });
            window.tab.onMediaIndicator?.((_e, d) => updateTabIndicator(d.index, d));
            window.tab.onTabRemoved((_e, data) => {
                tabUrls.delete(data.index);
                tabPrivate.delete(data.index);
                tabLoading.delete(data.index);
                removeTabButton(data.index);
                addressBar.close();
                setTimeout(() => { updateTabWidths(data.totalTabs); updateScrollShadows(); }, 10);
            });
            const INTERNAL_ICONS = { settings: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.75\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path class=\"i-tint\" fill=\"currentColor\" stroke=\"none\" fill-opacity=\".22\" fill-rule=\"evenodd\" d=\"M8.89 6.61Q9.45 6.28 9.49 5.63L9.57 4.12Q9.68 2.12 11.68 2.12L12.32 2.12Q14.32 2.12 14.43 4.12L14.51 5.63Q14.55 6.28 15.12 6.61L15.12 6.61Q15.68 6.93 16.26 6.64L17.61 5.96Q19.4 5.06 20.4 6.79L20.72 7.33Q21.72 9.06 20.05 10.15L18.78 10.98Q18.23 11.34 18.23 12L18.23 12Q18.23 12.66 18.78 13.02L20.05 13.85Q21.72 14.94 20.72 16.67L20.4 17.21Q19.4 18.94 17.61 18.04L16.26 17.36Q15.68 17.07 15.12 17.4L15.12 17.4Q14.55 17.72 14.51 18.37L14.43 19.88Q14.32 21.88 12.32 21.88L11.68 21.88Q9.68 21.88 9.57 19.88L9.49 18.37Q9.45 17.72 8.89 17.4L8.89 17.4Q8.32 17.07 7.74 17.36L6.39 18.04Q4.6 18.94 3.6 17.21L3.28 16.67Q2.28 14.94 3.95 13.85L5.22 13.02Q5.77 12.66 5.77 12L5.77 12Q5.77 11.34 5.22 10.98L3.95 10.15Q2.28 9.06 3.28 7.33L3.6 6.79Q4.6 5.06 6.39 5.96L7.74 6.64Q8.32 6.93 8.89 6.61ZM8.87 12A3.13 3.13 0 1 1 15.13 12A3.13 3.13 0 1 1 8.87 12Z\"/><path d=\"M8.89 6.61Q9.45 6.28 9.49 5.63L9.57 4.12Q9.68 2.12 11.68 2.12L12.32 2.12Q14.32 2.12 14.43 4.12L14.51 5.63Q14.55 6.28 15.12 6.61L15.12 6.61Q15.68 6.93 16.26 6.64L17.61 5.96Q19.4 5.06 20.4 6.79L20.72 7.33Q21.72 9.06 20.05 10.15L18.78 10.98Q18.23 11.34 18.23 12L18.23 12Q18.23 12.66 18.78 13.02L20.05 13.85Q21.72 14.94 20.72 16.67L20.4 17.21Q19.4 18.94 17.61 18.04L16.26 17.36Q15.68 17.07 15.12 17.4L15.12 17.4Q14.55 17.72 14.51 18.37L14.43 19.88Q14.32 21.88 12.32 21.88L11.68 21.88Q9.68 21.88 9.57 19.88L9.49 18.37Q9.45 17.72 8.89 17.4L8.89 17.4Q8.32 17.07 7.74 17.36L6.39 18.04Q4.6 18.94 3.6 17.21L3.28 16.67Q2.28 14.94 3.95 13.85L5.22 13.02Q5.77 12.66 5.77 12L5.77 12Q5.77 11.34 5.22 10.98L3.95 10.15Q2.28 9.06 3.28 7.33L3.6 6.79Q4.6 5.06 6.39 5.96L7.74 6.64Q8.32 6.93 8.89 6.61ZM8.87 12a3.13 3.13 0 1 0 6.26 0a3.13 3.13 0 1 0 -6.26 0z\"/></svg>", history: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.75\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path class=\"i-tint\" fill=\"currentColor\" stroke=\"none\" fill-opacity=\".22\" fill-rule=\"evenodd\" d=\"M2.61 12a9.67 9.67 0 1 0 19.34 0a9.67 9.67 0 1 0 -19.34 0\"/><path d=\"M2.6 12A9.67 9.67 0 1 0 5.29 5.23M2.07 2.86L2.07 7.24Q2.07 8.24 3.07 8.24L7.44 8.24M11.74 6.63L11.74 11Q11.74 12 12.6 12.51L15.18 14.04\"/></svg>", bookmarks: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.75\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path class=\"i-tint\" fill=\"currentColor\" stroke=\"none\" fill-opacity=\".22\" fill-rule=\"evenodd\" d=\"M6.06 5.36Q6.06 3.36 8.06 3.36L15.94 3.36Q17.94 3.36 17.94 5.36L17.94 19.18Q17.94 21.18 16.39 19.91L13.55 17.59Q12 16.32 10.45 17.59L7.61 19.91Q6.06 21.18 6.06 19.18Z\"/><path d=\"M6.06 5.36Q6.06 3.36 8.06 3.36L15.94 3.36Q17.94 3.36 17.94 5.36L17.94 19.18Q17.94 21.18 16.39 19.91L13.55 17.59Q12 16.32 10.45 17.59L7.61 19.91Q6.06 21.18 6.06 19.18Z\"/></svg>" };
            const markHomeTab = (index, url) => {
                const btn = tabs.get(index);
                if (!btn)
                    return;
                btn.dataset.home = (url === 'home' || url === 'newtab') ? '1' : '';
                // our own pages have no favicon
                const page = String(url || '').split('/')[0];
                if (INTERNAL_ICONS[page]) {
                    const el = document.createElement('div');
                    el.className = 'tab-favicon internal';
                    el.innerHTML = INTERNAL_ICONS[page];
                    const cur = btn.querySelector('.tab-favicon');
                    if (cur) cur.replaceWith(el);
                    else btn.insertBefore(el, btn.firstChild);
                    btn.classList.add('has-favicon');
                }
                else {
                    const cur = btn.querySelector('.tab-favicon.internal');
                    if (cur) { cur.remove(); btn.classList.remove('has-favicon'); }
                }
            };
            window.tab.onTabSwitched((_e, data) => {
                activeTabIndex = data.index;
                if (data.url) {
                    tabUrls.set(data.index, data.url);
                    markHomeTab(data.index, data.url);
                }
                setActiveTab(data.index);
                updateReloadButton();
                applyPageTint();
                addressBar.show({ tab: data.index, url: data.url, title: tabTitles.get(data.index) });
                updateBookmarkBtn(data.url || '');
                tabs.get(data.index)?.scrollIntoView({ behavior: SMOOTH(), block: 'nearest', inline: 'nearest' });
                updateScrollShadows();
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
                    markHomeTab(data.index, data.url);
                }
                if (data.private !== undefined)
                    tabPrivate.set(data.index, !!data.private);
                tabTitles.set(data.index, data.title || '');
                if (data.index === activeTabIndex) {
                    addressBar.show({ tab: data.index, url: data.url, title: data.title });
                    updateBookmarkBtn(data.url || '');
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
                updateTabTitle(data.index, data.title || shownUrl, data.favicon);
                if (_b) _b.dataset.customLabel = data.hasCustomLabel ? '1' : '';
            });
            window.tab.onNavigationUpdated((_e, data) => {
                if (data.index === activeTabIndex)
                    updateNavigationButtons(data.canGoBack, data.canGoForward);
            });
            window.tab.onTabLoading((_e, data) => {
                setTabLoading(data.index, data.loading, data.phase);
            });
            // setTabLoading clears these
            window.tab.onTabSlept?.((_e, data) => tabs.get(data.index)?.classList.add('slept'));
            window.tab.onTabCrashed?.((_e, data) => tabs.get(data.index)?.classList.add('crashed'));
            try { window.tab.onIconChanged(({ index, icon }) => applyCustomTabIcon(Number(index), icon)); }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBar: ' + e); }
            window.tabsUI?.onPinTab((index) => {
                const btn = document.querySelector(`#tabs-container .tab-button[data-index="${index}"]`);
                if (!btn)
                    return;
                const isPinned = btn.classList.toggle('pinned');
                btn.dataset.pinned = isPinned ? '1' : '';
                // layoutFolders knows the full order, placing it by hand put
                // pinned tabs in the wrong spot
                layoutFolders();
                const ordered = stripOrder();
                if (ordered.length)
                    window.tab.reorder(ordered);
                updateTabWidths(tabs.size);
                updateScrollShadows();
                });
            try {
                window.tabsUI?.onSplitChanged((pair) => {
                    splitPair = (Array.isArray(pair) && pair.length === 2) ? pair.map(Number) : null;
                    applySplitMarks();
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBar: ' + e); }
            try {
                const applyFolders = (data) => {
                    folderState.folders = Array.isArray(data?.folders) ? data.folders : [];
                    folderState.assign = new Map((data?.assignments || []).map(([i, f]) => [Number(i), f]));
                    layoutFolders();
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
            // called from main (executeJavaScript) when a tab from another window is dropped
            // here, x = px from the left
            // returns the tab index to insert after, -1 = first, null = last
            window.__tabDropIndex = (x) => {
                // it lands on the top of the sidebar, where x means nothing
                if (sideTabs()) return null;
                const btns = [...tabsContainer.querySelectorAll('.tab-button')];
                if (!btns.length)
                    return null;
                let after = null; // null = before the first tab
                for (const b of btns) {
                    const r = b.getBoundingClientRect();
                    if (x >= r.left + r.width / 2)
                        after = b;
                    else
                        break;
                }
                // dropped tabs aren't pinned, so keep them after the pinned ones
                const lastPinned = btns.filter(b => b.classList.contains('pinned')).pop();
                if (lastPinned && (!after || after.classList.contains('pinned')))
                    after = lastPinned;
                if (!after)
                    return -1;
                return parseInt(after.dataset.index);
            };
            function dropUrls(dataTransfer) {
                const out = [];
                for (const f of (dataTransfer.files || [])) {
                    const p = window.urlUtils?.getPathForFile?.(f) || '';
                    if (p) out.push('file:///' + encodeURI(p.replace(/\\/g, '/').replace(/^\/+/, '')));
                }
                if (out.length) return out;
                const uriList = dataTransfer.getData('text/uri-list');
                const first = uriList && uriList.split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith('#'));
                if (first) return [addressBar.navigable(first)];
                const text = (dataTransfer.getData('text/plain') || '').trim();
                if (text && isNaN(text)) return [addressBar.navigable(text)];
                return [];
            }
            // middle of a tab = load into it, anywhere else = the gap between two tabs
            // a gap inside an open folder joins the folder
            const dropLine = document.createElement('div');
            dropLine.className = 'tab-drop-line';
            dropLine.setAttribute('aria-hidden', 'true');
            tabBar.appendChild(dropLine);
            let dropTargetBtn = null;
            const isShown = (el) => el.offsetParent !== null && !el.classList.contains('dragging');
            function dropSpot(e) {
                const side = sideTabs();
                const p = side ? e.clientY : e.clientX;
                const rows = [...tabsContainer.querySelectorAll('.tab-button, .folder-header')].filter(isShown);
                if (!rows.length) return { gap: true, after: null, folder: null, line: null };
                const startEdge = (r) => side ? r.top : r.left, endEdge = (r) => side ? r.bottom : r.right;
                for (const el of rows) {
                    if (!el.classList.contains('tab-button')) continue;
                    const r = el.getBoundingClientRect(), len = endEdge(r) - startEdge(r);
                    // middle half of a wide tab, middle third of a small one
                    const edge = len * (len < 48 ? 0.33 : 0.25);
                    if (p > startEdge(r) + edge && p < endEdge(r) - edge)
                        return { gap: false, tab: el };
                }
                let k = rows.findIndex(el => { const r = el.getBoundingClientRect(); return p < (startEdge(r) + endEdge(r)) / 2; });
                if (k === -1) k = rows.length;
                // a dropped tab isn't pinned
                while (k < rows.length && rows[k].classList.contains('pinned')) k++;
                const prevEl = rows[k - 1] || null, nextEl = rows[k] || null;
                // counts hidden tabs too, so a drop after a closed folder lands after its tabs
                let after = null;
                for (const b of tabsContainer.querySelectorAll('.tab-button')) {
                    if (nextEl && (b === nextEl || (b.compareDocumentPosition(nextEl) & Node.DOCUMENT_POSITION_PRECEDING))) break;
                    after = b;
                }
                const folderOf = (el) => el?.dataset.folder || (el && folderState.assign.get(+el.dataset.index)) || null;
                let folder = null;
                if (prevEl?.classList.contains('folder-header') && !prevEl.classList.contains('collapsed')) folder = prevEl.dataset.folder;
                else if (nextEl?.classList.contains('in-folder') && prevEl?.classList.contains('in-folder') && folderOf(nextEl) === folderOf(prevEl)) folder = folderOf(nextEl);
                const bar = tabBar.getBoundingClientRect();
                const pr = prevEl?.getBoundingClientRect(), nr = nextEl?.getBoundingClientRect();
                const at = pr && nr ? (endEdge(pr) + startEdge(nr)) / 2 : pr ? endEdge(pr) + 2 : startEdge(nr) - 2;
                // folder headers can be inset, so measure a normal row
                const ref = [nextEl, prevEl].find(el => el && el.classList.contains('tab-button') && !el.classList.contains('in-folder'))?.getBoundingClientRect() || nr || pr;
                const line = side
                    ? { x: ref.left - bar.left + 6, y: at - bar.top - 1, w: ref.width - 12, h: 2 }
                    : { x: at - bar.left - 1, y: ref.top - bar.top + 6, w: 2, h: ref.height - 12 };
                return { gap: true, after: after ? +after.dataset.index : -1, folder, line };
            }
            function paintDrop(spot) {
                if (dropTargetBtn && (spot?.gap !== false || spot.tab !== dropTargetBtn)) {
                    dropTargetBtn.classList.remove('drop-target'); dropTargetBtn = null;
                }
                if (spot && spot.gap === false) {
                    dropTargetBtn = spot.tab; dropTargetBtn.classList.add('drop-target');
                }
                const l = spot?.gap ? spot.line : null;
                dropLine.classList.toggle('on', !!l);
                if (l) {
                    dropLine.style.width = l.w + 'px'; dropLine.style.height = l.h + 'px';
                    dropLine.style.transform = `translate(${Math.round(l.x)}px, ${Math.round(l.y)}px)`;
                }
            }
            const clearDrop = () => paintDrop(null);
            const isExternal = (dataTransfer) => {
                const t = dataTransfer.types;
                return t.includes('Files') || t.includes('text/uri-list') || t.includes('text/plain') || t.includes('text/html');
            };
            tabBar.addEventListener('dragover', (e) => {
                // files and links only, tab dragging doesn't use HTML5 drag and drop
                if (!isExternal(e.dataTransfer)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                paintDrop(dropSpot(e));
            });
            tabBar.addEventListener('dragleave', (e) => {
                if (!e.relatedTarget || !tabBar.contains(e.relatedTarget)) clearDrop();
            });
            document.addEventListener('dragend', clearDrop);
            tabBar.addEventListener('drop', async (e) => {
                const dataTransfer = e.dataTransfer;
                const spot = dropSpot(e);
                clearDrop();
                // a plain number is one of our own drags, e.g. a bookmark
                const urls = dropUrls(dataTransfer);
                if (!urls.length) return;
                e.preventDefault();
                e.stopPropagation();
                if (spot.gap === false) {
                    const idx = +spot.tab.dataset.index;
                    window.tab.loadUrl(idx, urls[0]);
                    window.tab.switch(idx);
                    return;
                }
                let after = spot.after;
                for (let n = 0; n < urls.length; n++) {
                    const idx = await window.tab.openAt(urls[n], after, spot.folder, n === 0);
                    if (Number.isInteger(idx)) after = idx;
                }
            });
            const tabScrollLeft = document.getElementById('tab-scroll-left');
            const tabScrollRight = document.getElementById('tab-scroll-right');
            let scrollInterval = null;
            const scrollBy = (amt) => tabsContainer.scrollBy({ left: amt, behavior: SMOOTH() });
            const startScroll = (amt) => { scrollBy(amt); scrollInterval = setInterval(() => scrollBy(amt), 200); };
            const stopScroll = () => { clearInterval(scrollInterval); scrollInterval = null; };
            tabScrollLeft.addEventListener('mousedown', () => startScroll(-160));
            tabScrollRight.addEventListener('mousedown', () => startScroll(160));
            tabScrollLeft.addEventListener('click', () => scrollBy(-160));
            tabScrollRight.addEventListener('click', () => scrollBy(160));
            document.addEventListener('mouseup', stopScroll);
            // the top strip scrolls sideways, but the sidebar has to keep its normal scrolling
            tabsContainer.addEventListener('wheel', (e) => {
                if (document.documentElement.dataset.tabbar !== 'top')
                    return;
                e.preventDefault();
                tabsContainer.scrollBy({ left: e.deltaY !== 0 ? e.deltaY : e.deltaX, behavior: SMOOTH() });
            }, { passive: false });
            tabsContainer.addEventListener('scroll', updateScrollShadows);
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
                    ['New folder', newFolderInline],
                    menuCommands('reopenClosedTab'),
                    ['sep'],
                    // these two only act on the current tab
                    ['Select all tabs', () => selectAllTabs()],
                    menuCommands('reload'),
                    menuCommands('bookmarkPage'),
                    menuCommands('bookmarkAllTabs'),
                    ['sep'],
                    // only changes this space
                    ['Customize look…', () => openThemePanel(spacesUi.active()), '', { glyph: 'palette' }],
                );
                // the window's own menu can't open here, so add its items
                if (fromFrame && window.windowControls && window.windowControls.platform !== 'darwin') {
                    const maxed = await window.windowControls.isMaximized();
                    rows.push(['sep'],
                        menuCommands('minimize'),
                        [maxed ? 'Restore' : 'Maximize', () => window.windowControls.maximize()],
                        menuCommands('closeWindow'));
                }
                openCtxMenu(clientX, clientY, rows);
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
            window.addEventListener('resize', () => setTimeout(() => { updateTabWidths(tabs.size); updateScrollShadows(); }, 100));
            setTimeout(() => { if (tabs.size > 0) {
                updateTabWidths(tabs.size);
                updateScrollShadows();
            } }, 100);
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
        function initTabBarSide() {
            let mode = 'side', width = 256;
            try {
                const s = window.northstarSettings.getSync();
                mode = (s.tabBarSide ?? 'side');
                width = snapSidebar(Number(s.sidebarWidth) || 256);
            }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            document.documentElement.dataset.tabbar = mode === 'top' ? 'top' : 'side';
            placeWindowControls();
            applySidebarWidth(width);
            initSidebarResizer();
            try { window.tabsUI.onCloseMenus(() => { _closeCtxMenu?.(); }); }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            // on Windows a drag region eats the click that should close the menu
            try { window.tabsUI.onMenuCapture((on) => document.documentElement.classList.toggle('menu-capturing', on)); }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            try { window.tabsUI.onSidebarWidth((w) => applySidebarWidth(w)); }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            try {
                window.tabsUI.onTabBarSide((v) => {
                    const wasPeeking = document.documentElement.dataset.tabbar;
                    document.documentElement.dataset.tabbar = v === 'top' ? 'top' : 'side';
                    if (wasPeeking && wasPeeking !== document.documentElement.dataset.tabbar)
                        layoutFolders();
                    placeWindowControls();
                    updateTabWidths(tabs.size);
                    updateScrollShadows();
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            try {
                window.tabsUI.onCompact((on) => {
                    window.__compactOn = !!on;
                    document.documentElement.dataset.compact = on ? 'on' : '';
                    updateTabWidths(tabs.size);
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            try { initSidebarPeek(); }
            catch (e) { window.northstarLog?.debug('renderer', 'initSidebarPeek: ' + e); }
        }
        // compact mode: the sidebar slides in while the pointer is at the left edge
        // main moves the page and this animates the sidebar, main gets the duration and
        // easing so both stay in sync
        function initSidebarPeek() {
            const root = document.documentElement;
            if (!window.tabsUI?.peekSidebar)
                return;
            const edge = document.createElement('div');
            edge.id = 'compact-edge';
            edge.setAttribute('aria-hidden', 'true');
            document.body.appendChild(edge);
            const DWELL = 70; // ms, ignores a pointer that's just passing by
            let dwell = null, peeking = false, asking = false, animTimer = null;
            const token = (name) => getComputedStyle(root).getPropertyValue(name).trim();
            const tokenMs = (name) => {
                const v = token(name), n = parseFloat(v);
                return Number.isFinite(n) ? (v.endsWith('ms') ? n : n * 1000) : 0;
            };
            const motion = () => ({
                // --ease-decel covers most of the distance right away, on a slide
                // this big it looks like a jump
                open: { ms: tokenMs('--dur-3'), ease: token('--ease') },
                close: { ms: tokenMs('--dur-2'), ease: token('--ease-accel') },
            });
            const canPeek = () => root.dataset.compact === 'on' && root.dataset.tabbar !== 'top';
            edge.addEventListener('pointerenter', () => {
                if (!canPeek() || peeking || asking)
                    return;
                clearTimeout(dwell);
                dwell = setTimeout(async () => {
                    if (!canPeek() || peeking || !edge.matches(':hover'))
                        return;
                    asking = true;
                    try { await window.tabsUI.peekSidebar(motion()); }
                    catch (e) { window.northstarLog?.debug('renderer', 'peekSidebar: ' + e); }
                    asking = false;
                }, DWELL);
            });
            edge.addEventListener('pointerleave', () => clearTimeout(dwell));
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && peeking)
                    window.tabsUI.peekEnd();
            });
            window.tabsUI.onPeek((msg) => {
                const wasPeeking = peeking;
                peeking = !!msg?.on;
                clearTimeout(dwell);
                clearTimeout(animTimer);
                if (peeking) {
                    root.dataset.peek = 'on';
                    root.dataset.peekAnim = 'open';
                    root.dataset.compact = '';
                    updateTabWidths(tabs.size);
                    animTimer = setTimeout(() => { delete root.dataset.peekAnim; }, tokenMs('--dur-3'));
                    return;
                }
                if (!wasPeeking && !root.dataset.peek)
                    return;
                delete root.dataset.peek;
                // main switches the layout right away here, so no animation
                const ms = msg?.reason === 'compact toggled' ? 0 : tokenMs('--dur-2');
                const settle = () => {
                    delete root.dataset.peekAnim;
                    if (!root.dataset.peek && window.__compactOn !== false)
                        root.dataset.compact = 'on';
                    updateTabWidths(tabs.size);
                };
                if (!ms) {
                    settle();
                    return;
                }
                // the normal compact layout takes over once this is done
                root.dataset.peekAnim = 'close';
                animTimer = setTimeout(settle, ms);
            });
        }
        // shares its limits with main (renderer/lib/util.js), otherwise the sidebar and the
        // page stop at different widths
        function snapSidebar(px) {
            return Northstar.util.clampSidebarWidth(px, window.innerWidth);
        }
        function applySidebarWidth(w) {
            document.documentElement.style.setProperty('--sidebar-w', w + 'px');
        }
        function initSidebarResizer() {
            const handle = document.getElementById('sidebar-resizer');
            if (!handle)
                return;
            let dragging = false, raf = null, pending = 256, pointerId = null;
            const clamp = snapSidebar;
            handle.addEventListener('pointerdown', (e) => {
                if (sideTabs() === false)
                    return;
                dragging = true;
                pointerId = e.pointerId;
                handle.setPointerCapture(e.pointerId);
                document.documentElement.classList.add('sidebar-resizing');
                try { window.tabsUI.startSidebarResize(); } catch (e) { window.northstarLog?.debug('renderer', 'initSidebarResizer: ' + e); }
                e.preventDefault();
            });
            handle.addEventListener('pointermove', (e) => {
                if (!dragging)
                    return;
                pending = clamp(e.clientX);
                applySidebarWidth(pending);
                if (!raf)
                    raf = requestAnimationFrame(() => { raf = null; window.tabsUI.resizeSidebar(pending); });
            });
            // commit = false when main already ended the drag and saved the width
            const stop = (commit) => {
                if (!dragging)
                    return;
                dragging = false;
                try { if (pointerId != null) handle.releasePointerCapture(pointerId); } catch (e) { window.northstarLog?.debug('renderer', 'stop: ' + e); }
                document.documentElement.classList.remove('sidebar-resizing');
                if (commit)
                    window.tabsUI.commitSidebarWidth(pending);
            };
            handle.addEventListener('pointerup', () => stop(true));
            // don't end it on pointercancel or blur, both fire as soon as the
            // cursor crosses onto the page
            // main takes over from there and sends sidebar-resize-ended when it's done
            window.addEventListener('pointerup', () => stop(true));
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape') stop(true); });
            // released over the page
            try { window.tabsUI.onSidebarResizeEnded((w) => { pending = clamp(w); stop(false); }); } catch (e) { window.northstarLog?.debug('renderer', 'stop: ' + e); }
            // pointermove stops once the cursor is over the page, so main sends the width from there
            // also keeps other windows in sync
            try {
                window.tabsUI.onSidebarWidth((w) => {
                    const cw = clamp(w);
                    pending = cw;
                    applySidebarWidth(cw);
                });
            } catch (e) { window.northstarLog?.debug('renderer', 'onSidebarWidth: ' + e); }
        }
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
        let _lockAvailable = false;
        try { window.profiles.lockAvailable?.().then((v) => { _lockAvailable = !!v; }).catch(() => { }); }
        catch (e) { window.northstarLog?.debug('renderer', 'lock available: ' + e); }
        let _containersCache = [];
        // default one first
        let _loginProfiles = [{ id: 'default', name: 'Default', builtin: true, spaces: [] }];
        const refreshContainers = () => {
            window.containers?.listNamed().then((c) => { _containersCache = c || []; }).catch(() => { });
            window.containers?.profiles?.().then((p) => { if (Array.isArray(p) && p.length) _loginProfiles = p; }).catch(() => { });
        };
        try {
            refreshContainers();
            setTimeout(refreshContainers, 800);
            window.containers?.onChanged?.(refreshContainers);
        }
        catch (e) { window.northstarLog?.debug('renderer', 'refreshContainers: ' + e); }
        function profilePickerRows(currentId, onPick) {
            return [
                ..._loginProfiles.map(p => [p.name, () => onPick(p.id, p.name), '', { glyph: 'profile', checked: String(p.id) === String(currentId || 'default') }]),
                ['sep'],
                ['New profile…', () => promptForText('Name the new profile', '', async (name) => {
                    const trimmed = (name || '').trim();
                    if (!trimmed) return;
                    const c = await window.containers.createNamed(trimmed);
                    refreshContainers();
                    if (c?.id) onPick(c.id, c.name);
                }), '', { glyph: 'plus' }],
                ['Manage profiles…', () => window.electronAPI.openSettingsTab('profiles'), '', { glyph: 'settings' }],
            ];
        }
        function createTabButton(index, title, afterIndex = null, shouldActivate = true, isPrivate = false, isolated = false, space = '1', essential = false) {
            if (tabs.has(index))
                return;
            const btn = document.createElement('div');
            // hide an Essential's row right away, otherwise a "New tab" row flashes on every click
            btn.className = 'tab-button' + (essential ? ' is-essential' : '');
            btn.dataset.index = index;
            btn.dataset.ws = String(space);
            if (String(space) !== spacesUi.active())
                btn.classList.add('ws-hidden');
            btn.draggable = false; // uses pointer events, not HTML5 drag and drop
            // only the active tab is reachable with Tab, arrow keys do the rest
            btn.tabIndex = -1;
            btn.setAttribute('role', 'tab');
            btn.setAttribute('aria-label', title || `Tab ${index + 1}`);
            btn.setAttribute('aria-selected', 'false');
            // screen readers don't announce the close button inside a tab
            btn.setAttribute('aria-keyshortcuts', 'Delete');
            btn.setAttribute('aria-description', 'Press Delete to close');
            btn.addEventListener('keydown', (e) => {
                const NEXT = sideTabs() ? 'ArrowDown' : 'ArrowRight';
                const PREV = sideTabs() ? 'ArrowUp' : 'ArrowLeft';
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    window.tab.switch(parseInt(btn.dataset.index));
                }
                else if (e.key === 'Delete' || e.key === 'Backspace') {
                    e.preventDefault();
                    closeTabPage(btn, parseInt(btn.dataset.index));
                }
                else if (e.key === NEXT || e.key === PREV || e.key === 'Home' || e.key === 'End') {
                    e.preventDefault();
                    moveTabFocus(btn, e.key === NEXT ? 1 : e.key === PREV ? -1 : e.key);
                }
            });
            if (isPrivate)
                btn.dataset.private = 'true';
            if (isolated) {
                btn.dataset.container = 'true';
                btn.title = 'Separate login for this site';
            }
            const titleSpan = document.createElement('span');
            titleSpan.className = 'tab-title';
            // so Hebrew and Arabic titles get cut off at the right end
            titleSpan.dir = 'auto';
            titleSpan.textContent = title || `Tab ${index + 1}`;
            const closeBtn = document.createElement('button');
            closeBtn.className = 'tab-close';
            closeBtn.tabIndex = -1;
            closeBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
            closeBtn.setAttribute('aria-label', 'Close tab');
            // mousedown so the widths are frozen before the tab goes away
            closeBtn.addEventListener('mousedown', (e) => { if (e.button === 0) freezeTopStripClose(); });
            closeBtn.onclick = (e) => { e.stopPropagation(); closeTabPage(btn, parseInt(index)); };
            if (isPrivate) {
                const shield = document.createElement('span');
                shield.className = 'tab-private-icon';
                shield.title = 'Private tab';
                shield.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M12 2.17C14.27 3.79 16.97 4.82 19.99 5.09L19.99 11.89C19.99 16.97 16.86 20.32 12 21.83C7.14 20.32 4.01 16.97 4.01 11.89L4.01 5.09C7.03 4.82 9.73 3.79 12 2.17Z"/><path d="M12 2.17C14.27 3.79 16.97 4.82 19.99 5.09L19.99 11.89C19.99 16.97 16.86 20.32 12 21.83C7.14 20.32 4.01 16.97 4.01 11.89L4.01 5.09C7.03 4.82 9.73 3.79 12 2.17ZM8.65 11.89L9.84 13.08Q11.03 14.27 12.19 13.05L15.35 9.73"/></svg>';
                btn.appendChild(shield);
            }
            // the active tab's outline, it reaches past the tab into the toolbar
            const shape = document.createElement('span');
            shape.className = 'tab-shape';
            shape.setAttribute('aria-hidden', 'true');
            btn.append(shape, titleSpan, closeBtn);
            btn.addEventListener('mousedown', (e) => {
                if (e.button !== 1)
                    return;
                e.preventDefault();
            });
            btn.addEventListener('auxclick', (e) => {
                if (e.button !== 1)
                    return;
                e.preventDefault();
                e.stopPropagation();
                freezeTopStripClose();
                closeTabPage(btn, parseInt(index));
            });
            btn.addEventListener('dblclick', (e) => {
                if (e.target.closest('.tab-close')) return;
                e.preventDefault();
                startTabRename(btn, parseInt(index));
            });
            btn.addEventListener('contextmenu', (e) => {
                e.preventDefault(); e.stopPropagation();
                tabMenu.open(btn, parseInt(index), e);
            });
            // nothing moves until the button is released: inside the strip it reorders, outside it
            // moves to another window or opens a new one
            // Escape puts everything back
            const TEAR_MARGIN = 34;
            btn.addEventListener('pointerdown', (e) => {
                if (e.button !== 0 || e.target.closest('.tab-close'))
                    return;
                // switch on mousedown, so you always drag the tab you're looking at
                // pinned tiles open a Glance instead, that happens on release
                const idxNum = parseInt(index);
                if (e.metaKey || e.ctrlKey) {
                    if (selectedTabs.has(idxNum)) selectedTabs.delete(idxNum);
                    else selectedTabs.add(idxNum);
                    lastClickedTab = idxNum;
                    paintSelection();
                    return;
                }
                if (e.shiftKey && lastClickedTab !== null) {
                    const order = [...document.querySelectorAll('#tabs-container .tab-button:not(.ws-hidden)')]
                        .map(b => parseInt(b.dataset.index));
                    const a = order.indexOf(lastClickedTab), b2 = order.indexOf(idxNum);
                    if (a >= 0 && b2 >= 0) {
                        selectedTabs.clear();
                        for (const i of order.slice(Math.min(a, b2), Math.max(a, b2) + 1)) selectedTabs.add(i);
                        paintSelection();
                        return;
                    }
                }
                clearSelection();
                lastClickedTab = idxNum;
                const pinnedGlance = sideTabs() && btn.classList.contains('pinned');
                if (idxNum !== activeTabIndex && !pinnedGlance)
                    window.tab.switch(idxNum);
                const startX = e.clientX, startY = e.clientY;
                let mode = 'idle'; // 'idle' or 'drag'
                let outside = false; // pointer is outside the strip
                let savedOrder = null; // DOM order at the start, for cancelling
                let dropFolder = undefined; // folder under the cursor, null = none, undefined = not tracked yet
                let splitTarget = null;
                let frozen = false; // paused while the pointer rests
                let previewOrder = null; // the order from before the pause
                let lastMoveAt = Date.now(), lastPX = e.clientX, lastPY = e.clientY;
                let dwellTimer = null;
                let springId = null, springTimer = null; // opens a collapsed folder you hold over
                const clearSplitTarget = () => {
                    splitTarget = null;
                    tabsContainer.querySelectorAll('.tab-button.split-target')
                        .forEach(b => b.classList.remove('split-target'));
                };
                const restoreOrder = () => {
                    if (!savedOrder)
                        return;
                    // the tab may have been closed mid-drag, don't add it back
                    for (const el of savedOrder)
                        if (el.isConnected)
                            tabsContainer.appendChild(el);
                };
                // the dragged tab is always under the cursor, so there's nothing to hit-test while moving
                // once it stops the real order comes back and the tab below can be split with
                const onDwell = () => {
                    if (mode !== 'drag' || outside || Date.now() - lastMoveAt < SPLIT_DWELL_MS)
                        return;
                    if (!frozen) {
                        frozen = true;
                        // a drop w/o a split still has to land here
                        previewOrder = [...tabsContainer.querySelectorAll('.tab-button')];
                        restoreOrder();
                    }
                    const over = document.elementFromPoint(lastPX, lastPY)?.closest?.('.tab-button');
                    const idx = (over && over !== btn && !over.classList.contains('ws-hidden'))
                        ? parseInt(over.dataset.index) : null;
                    if (idx === splitTarget)
                        return;
                    clearSplitTarget();
                    if (idx !== null) {
                        splitTarget = idx;
                        over.classList.add('split-target');
                    }
                };
                const onMove = (ev) => {
                    if (mode === 'drag' && Math.hypot(ev.clientX - lastPX, ev.clientY - lastPY) > 3) {
                        lastMoveAt = Date.now();
                        if (frozen || splitTarget !== null) {
                            frozen = false;
                            previewOrder = null;
                            clearSplitTarget();
                        }
                    }
                    lastPX = ev.clientX;
                    lastPY = ev.clientY;
                    if (mode === 'idle' && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 5) {
                        mode = 'drag';
                        savedOrder = [...tabsContainer.querySelectorAll('.tab-button')];
                        btn.classList.add('dragging');
                        document.documentElement.classList.add('tab-dragging'); // stops text selection
                        // main raises the window under the cursor and shows the split drop zones
                        window.dragdrop.dragTrack?.(true, idxNum);
                        activeTabDrag = { cancel: () => finish(false, true) };
                        dwellTimer = setInterval(onDwell, 90);
                    }
                    if (mode !== 'drag')
                        return;
                    const barR = tabBar.getBoundingClientRect();
                    const out = ev.clientY < barR.top - TEAR_MARGIN || ev.clientY > barR.bottom + TEAR_MARGIN
                        || ev.clientX < -TEAR_MARGIN || ev.clientX > window.innerWidth + TEAR_MARGIN;
                    if (out !== outside) {
                        outside = out;
                        btn.classList.toggle('drag-outside', out);
                    }
                    if (out) {
                        stopEdgeScroll();
                        clearSplitTarget();
                        return;
                    }
                    edgeAutoScroll(ev.clientX, ev.clientY);
                    placeDraggedTab(btn, sideTabs() ? ev.clientY : ev.clientX);
                    // the dragged tab has pointer-events: none, so this finds what's under it
                    if (!btn.classList.contains('pinned')) {
                        const el = document.elementFromPoint(ev.clientX, ev.clientY);
                        const folderHeader = el?.closest?.('.folder-header');
                        const memberTab = el?.closest?.('.tab-button.in-folder');
                        dropFolder = folderHeader ? folderHeader.dataset.folder
                            : (memberTab && memberTab !== btn) ? (folderState.assign.get(+memberTab.dataset.index) || null)
                            : folderAtSlot(btn);
                        tabsContainer.querySelectorAll('.folder-header.drop-target').forEach(h => h.classList.remove('drop-target'));
                        if (dropFolder) tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(dropFolder)}"]`)?.classList.add('drop-target');
                        // hold over a collapsed folder to open it
                        const overFolder = folderHeader?.dataset.folder || null;
                        if (overFolder !== springId) {
                            springId = overFolder;
                            clearTimeout(springTimer); springTimer = null;
                            const f = overFolder && folderState.folders.find(x => x.id === overFolder);
                            if (f && f.collapsed)
                                springTimer = setTimeout(() => {
                                    if (springId === overFolder) window.folders.toggle(overFolder);
                                }, 550);
                        }
                    }
                };
                const cleanup = () => {
                    document.removeEventListener('pointermove', onMove);
                    document.removeEventListener('pointerup', onUp);
                    document.removeEventListener('pointercancel', onCancel);
                    document.removeEventListener('keydown', onKey, true);
                    document.documentElement.classList.remove('tab-dragging');
                    btn.classList.remove('dragging', 'drag-outside');
                    clearSplitTarget();
                    clearInterval(dwellTimer);
                    clearTimeout(springTimer);
                    stopEdgeScroll();
                    activeTabDrag = null;
                    window.dragdrop.dragTrack?.(false);
                };
                // handled = dropped somewhere else already, e.g. on the page to split
                const finish = async (drop, handled) => {
                    const wasMode = mode, wasOutside = outside, wasSplit = splitTarget;
                    cleanup();
                    if (handled) {
                        if (wasMode === 'drag')
                            restoreOrder();
                        return;
                    }
                    if (wasMode === 'drag' && wasSplit !== null && drop) {
                        restoreOrder(); // a split doesn't reorder
                        window.tabsUI.split(wasSplit, 'right');
                        return;
                    }
                    if (wasMode !== 'drag') {
                        if (pinnedGlance) {
                            const u = tabUrls.get(parseInt(index)) || await window.tab.getTabUrl(index);
                            if (u) { try { window.glance.open(u); } catch (e) { window.northstarLog?.debug('renderer', 'finish: ' + e); } }
                        }
                        return;
                    }
                    if (!drop) {
                        restoreOrder();
                        return;
                    }
                    if (!wasOutside) {
                        // released while it was paused, so use the order from before
                        if (previewOrder) {
                            for (const el of previewOrder)
                                if (el.isConnected) tabsContainer.appendChild(el);
                            previewOrder = null;
                        }
                        tabsContainer.querySelectorAll('.folder-header.drop-target').forEach(h => h.classList.remove('drop-target'));
                        // update the folder first, otherwise the tab jumps back in and out again
                        const idxN = parseInt(index);
                        const cur = folderState.assign.get(idxN) || null;
                        const next = dropFolder === undefined ? cur : (dropFolder || null);
                        if (cur !== next) {
                            if (next) folderState.assign.set(idxN, next);
                            else folderState.assign.delete(idxN);
                        }
                        layoutFolders();
                        const ordered = stripOrder();
                        if (ordered.length)
                            window.tab.reorder(ordered);
                        if (cur !== next) { try { window.folders.assign(idxN, next); } catch (e) { window.northstarLog?.debug('renderer', 'finish: ' + e); } }
                        return;
                    }
                    // main decides: split, move to another window or open a new one
                    const res = await window.dragdrop.drop(index);
                    if (res === 'none' || res === 'window-moved' || res === 'split')
                        restoreOrder();
                };
                const onUp = () => finish(true);
                const onCancel = () => finish(false);
                const onKey = (ev) => { if (ev.key === 'Escape') {
                    ev.stopPropagation();
                    finish(false);
                } };
                document.addEventListener('pointermove', onMove);
                document.addEventListener('pointerup', onUp);
                document.addEventListener('pointercancel', onCancel);
                document.addEventListener('keydown', onKey, true);
            });
            // afterIndex: -1 = first, null = last
            const afterBtn = (afterIndex !== null && afterIndex !== -1) ? tabs.get(afterIndex) : null;
            if (afterIndex === -1) {
                tabsContainer.insertBefore(btn, tabsContainer.firstChild);
            }
            else if (afterBtn) {
                tabsContainer.insertBefore(btn, afterBtn.nextSibling);
            }
            else {
                tabsContainer.appendChild(btn);
            }
            tabs.set(index, btn);
            layoutFolders(); // only call it once, it rebuilds the whole strip
            applySplitMarks();
            if (shouldActivate) {
                setActiveTab(index);
            }
            animateTabEnter(btn);
            updateScrollShadows();
        }
        // transform only, so the other tabs don't jump
        // two rAFs so the start state gets painted first
        function animateTabEnter(btn) {
            if (prefersReducedMotion() || Date.now() - chromeBootAt < 1200)
                return;
            btn.classList.add('tab-enter');
            requestAnimationFrame(() => requestAnimationFrame(() => {
                if (!btn.isConnected) { btn.classList.remove('tab-enter'); return; }
                btn.classList.add('tab-enter-active');
                btn.classList.remove('tab-enter');
                let done = false;
                const end = () => {
                    if (done) return;
                    done = true;
                    btn.classList.remove('tab-enter-active');
                    btn.removeEventListener('transitionend', end);
                };
                btn.addEventListener('transitionend', end);
                setTimeout(end, 400);
            }));
        }
        function animateTabLeave(btn, remove) {
            const side = sideTabs();
            const prop = side ? 'height' : 'width';
            const size = side ? btn.offsetHeight : btn.offsetWidth;
            btn.style[prop] = size + 'px';
            btn.style.transition =
                `${prop} var(--dur-2) var(--ease), opacity var(--dur-2) var(--ease)`;
            void btn.offsetWidth; // forces a layout, so it animates from the current size
            requestAnimationFrame(() => {
                btn.style[prop] = '0px';
                btn.style.opacity = '0';
                btn.style.margin = '0';
                btn.style.padding = '0';
                btn.style.minWidth = btn.style.minHeight = '0';
            });
            let done = false;
            const end = () => {
                if (done) return;
                done = true;
                btn.removeEventListener('transitionend', end);
                remove();
            };
            btn.addEventListener('transitionend', end);
            setTimeout(end, 400); // in case transitionend never fires
        }
        function removeTabButton(index) {
            const btn = tabs.get(index);
            if (!btn)
                return;
            // only the DOM node stays for the animation
            tabs.delete(index);
            if (closingFreeze && !sideTabs() && btn.isConnected) {
                const gap = parseFloat(getComputedStyle(tabsContainer).columnGap) || 0;
                frozenPad += btn.offsetWidth + gap;
                tabsContainer.style.paddingRight = frozenPad + 'px';
            }
            if (prefersReducedMotion()) {
                btn.remove();
                return;
            }
            btn.classList.add('leaving');
            animateTabLeave(btn, () => btn.remove());
        }
        function applySplitMarks() {
            for (const [idx, btn] of tabs)
                btn.classList.toggle('in-split', !!(splitPair && splitPair.includes(idx)));
        }
        function setActiveTab(index) {
            tabs.forEach(tab => {
                tab.classList.remove('active');
                tab.tabIndex = -1;
                tab.setAttribute('aria-selected', 'false');
            });
            const active = tabs.get(index);
            if (active) {
                active.classList.add('active');
                active.tabIndex = 0;
                active.setAttribute('aria-selected', 'true');
            }
            activeTabIndex = index;
            applySplitMarks();
            if (!sideTabs()) {
                const activeFolder = folderState.assign?.get(index);
                tabsContainer.querySelectorAll('.folder-header').forEach(h => {
                    h.classList.toggle('has-active-member', !!activeFolder && h.dataset.folder === activeFolder);
                });
            }
        }
        // step: 1, -1, 'Home' or 'End'. only moves the focus, Enter switches
        function moveTabFocus(from, step) {
            const visible = [...document.querySelectorAll('.tab-button')]
                .filter(el => el.offsetParent !== null);
            if (!visible.length)
                return;
            let next;
            if (step === 'Home')
                next = visible[0];
            else if (step === 'End')
                next = visible[visible.length - 1];
            else {
                const i = visible.indexOf(from);
                next = visible[(i + step + visible.length) % visible.length];
            }
            if (!next)
                return;
            for (const el of visible)
                el.tabIndex = -1;
            next.tabIndex = 0;
            next.focus();
        }
        const FOLDER_DEFS =
            '<defs><linearGradient id="fg" x1="0" y1="0" x2="0" y2="1">' +
            '<stop offset="0" stop-color="var(--folder-sheen)"/>' +
            '<stop offset="1" stop-color="var(--folder-fill)"/></linearGradient></defs>';
        const FOLDER_SVG_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">';
        const FOLDER_GLYPH = {
            closed: FOLDER_SVG_OPEN + FOLDER_DEFS + '<path fill="url(#fg)" stroke="none" fill-rule="evenodd" d="M2.05 5.62Q2.05 3.62 4.05 3.62L7.18 3.62Q8.86 3.62 9.9 4.93L9.9 4.93Q10.95 6.24 12.63 6.24L19.95 6.24Q21.95 6.24 21.95 8.24L21.95 18.37Q21.95 20.37 19.95 20.37L4.05 20.37Q2.05 20.37 2.05 18.37Z"/><path d="M2.05 5.62Q2.05 3.62 4.05 3.62L7.18 3.62Q8.86 3.62 9.9 4.93L9.9 4.93Q10.95 6.24 12.63 6.24L19.95 6.24Q21.95 6.24 21.95 8.24L21.95 18.37Q21.95 20.37 19.95 20.37L4.05 20.37Q2.05 20.37 2.05 18.37Z"/></svg>',
            open: FOLDER_SVG_OPEN + FOLDER_DEFS + '<path fill="url(#fg)" stroke="none" fill-rule="evenodd" d="M5.1 19.33Q3.1 19.33 3.56 17.38L4.73 12.38Q5.19 10.43 7.19 10.43L18.9 10.43Q20.9 10.43 20.44 12.38L19.27 17.38Q18.81 19.33 16.81 19.33Z"/><path d="M5.1 19.33Q3.1 19.33 3.56 17.38L4.73 12.38Q5.19 10.43 7.19 10.43L18.9 10.43Q20.9 10.43 20.44 12.38L19.27 17.38Q18.81 19.33 16.81 19.33ZM5.19 10.43L5.19 5.99Q5.19 4.15 7.03 4.15L7.18 4.15Q8.86 4.15 9.9 5.46L9.9 5.46Q10.95 6.77 12.63 6.77L19.07 6.77Q20.9 6.77 20.9 8.6L20.9 10.43"/></svg>',
        };
        function setFolderIcon(el, f) {
            if (f.icon) { el.innerHTML = ''; el.textContent = f.icon; return; }
            el.textContent = '';
            el.innerHTML = f.collapsed ? FOLDER_GLYPH.closed : FOLDER_GLYPH.open;
        }
        function makeFolderHeader(f) {
            const h = document.createElement('div');
            h.className = 'folder-header';
            h.dataset.folder = f.id;
            h.tabIndex = 0;
            h.setAttribute('role', 'button');
            h.setAttribute('aria-expanded', String(!f.collapsed));
            h.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    window.folders.toggle(f.id);
                }
                else if (e.key === 'F2') {
                    e.preventDefault();
                    startFolderRename(h, f.id);
                }
            });
            h.innerHTML = '<span class="folder-icon">📁</span><span class="folder-name"></span><span class="folder-count" aria-hidden="true"></span><button class="folder-del" title="Ungroup (keeps the tabs)" aria-label="Ungroup folder, keeping its tabs"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg></button>';
            h.addEventListener('click', (e) => {
                if (h.classList.contains('renaming') || e.target.closest('.folder-del')) return;
                if (h.dataset.suppressClick) return; // a drag just ended here
                window.folders.toggle(f.id);
            });
            h.addEventListener('dblclick', (e) => { e.preventDefault(); startFolderRename(h, f.id); });
            h.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); showFolderMenu(e.clientX, e.clientY, f.id); });
            // a small threshold so a click still toggles the folder
            h.addEventListener('pointerdown', (e) => {
                if (e.button !== 0 || h.classList.contains('renaming') || e.target.closest('.folder-del')) return;
                const startY = e.clientY, startX = e.clientX;
                const original = folderState.folders.map(x => x.id);
                let dragging = false;
                // hold over another folder to nest it, drop between folders to reorder
                // kept by id, a re-render would lose the element
                let nestId = null, nestTimer = null, nestOverId = null;
                let lastX = e.clientX, lastY = e.clientY;
                const vertical = sideTabs();
                const clearNest = () => {
                    nestId = null; nestOverId = null;
                    clearTimeout(nestTimer); nestTimer = null;
                    tabsContainer.querySelectorAll('.folder-header.drop-target').forEach(x => x.classList.remove('drop-target'));
                };
                const onMove = (ev) => {
                    lastX = ev.clientX; lastY = ev.clientY;
                    if (!dragging) {
                        // works for the top strip and the sidebar
                        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
                        dragging = true;
                        h.classList.add('folder-dragging');
                        document.documentElement.classList.add('tab-dragging');
                    }
                    const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('.folder-header');
                    const overId = (over && over.dataset.folder !== f.id) ? over.dataset.folder : null;
                    if (overId) {
                        if (overId !== nestOverId) {
                            clearNest();
                            nestOverId = overId;
                            nestTimer = setTimeout(() => {
                                nestId = overId;
                                document.querySelector(`.folder-header[data-folder="${CSS.escape(overId)}"]`)?.classList.add('drop-target');
                            }, 400);
                        }
                    }
                    else clearNest();
                };
                const finish = (commit) => {
                    document.removeEventListener('pointermove', onMove);
                    document.removeEventListener('pointerup', onUp);
                    document.removeEventListener('keydown', onKey, true);
                    document.documentElement.classList.remove('tab-dragging');
                    h.classList.remove('folder-dragging');
                    const nestTarget = (commit && dragging && nestId && nestId !== f.id) ? nestId : null;
                    clearNest();
                    if (!dragging) return;
                    if (commit && nestTarget) {
                        try { window.folders.reparent(f.id, nestTarget); }
                        catch (e) { window.northstarLog?.debug('renderer', 'reparent: ' + e); }
                    }
                    else if (commit) {
                        const sibs = [...tabsContainer.querySelectorAll('.folder-header')]
                            .filter(el => el.dataset.folder !== f.id);
                        let beforeId = null;
                        for (const el of sibs) {
                            const r = el.getBoundingClientRect();
                            const mid = vertical ? r.top + r.height / 2 : r.left + r.width / 2;
                            if ((vertical ? lastY : lastX) < mid) { beforeId = el.dataset.folder; break; }
                        }
                        const ids = folderState.folders.map(x => x.id).filter(id => id !== f.id);
                        ids.splice(beforeId ? ids.indexOf(beforeId) : ids.length, 0, f.id);
                        if (ids.join() !== original.join()) window.folders.reorder(ids);
                    }
                    // a click fires after the drag, ignore it
                    h.dataset.suppressClick = '1';
                    setTimeout(() => { delete h.dataset.suppressClick; }, 0);
                };
                const onUp = () => finish(true);
                const onKey = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); finish(false); } };
                document.addEventListener('pointermove', onMove);
                document.addEventListener('pointerup', onUp);
                document.addEventListener('keydown', onKey, true);
            });
            h.querySelector('.folder-del').addEventListener('click', (e) => { e.stopPropagation(); window.folders.remove(f.id); });
            return h;
        }
        // rows: [label, fn, className?] or ['sep']
        let _closeCtxMenu = null;
        let _ctxPending = null;
        try {
            window.ctxMenu?.onPicked((result) => {
                const fn = _ctxPending;
                _ctxPending = null;
                _closeCtxMenu = null;
                for (const el of document.querySelectorAll('#space-header, #profile-btn, #sb-workspaces, #sb-workspaces .sb-ws'))
                    if (el.getAttribute('aria-expanded') === 'true') el.setAttribute('aria-expanded', 'false');
                // a menu opened from the space dialog gives the focus back to it, so
                // Esc still closes the dialog
                // only if the dialog was already open, "New space…" opens it from fn() below
                const dlg = document.getElementById('profile-rename-modal');
                const fromDialog = !!dlg && !dlg.classList.contains('hidden');
                if (fn) fn(result);
                // closing the menu moves the focus first
                if (fromDialog) setTimeout(() => {
                    if (dlg.classList.contains('hidden')) return;
                    try { window.tabsUI.focusChrome(); }
                    catch (e) { window.northstarLog?.debug('renderer', 'space dialog refocus: ' + e); }
                    document.getElementById('prf-profile')?.focus();
                }, 60);
            });
        }
        catch (e) { window.northstarLog?.debug('renderer', 'onKey: ' + e); }
        // null when the new tab already shows it
        function northstarUrlFor(url) {
            if (!url || url === 'newtab') return null;
            if (/^(settings|history|bookmarks)(\/[a-z]+)?$/i.test(url)) return 'northstar://' + url;
            return /^[a-z]+:/i.test(url) ? url : null;
        }
        // names, shortcuts and icons come from features/commands.js
        // tab: defaults to the active one
        async function commandRows(ids, tab, surface) {
            const found = await window.commands.describe(ids, tab, surface);
            return (id) => {
                const { label, enabled, ...flags } = found[id];
                return [label, () => window.commands.run(id, tab), '', { ...flags, disabled: !enabled }];
            };
        }
        function openCtxMenu(x, y, rows) {
            lastCtxPoint = { x, y };
            const serialize = (rows) => rows.map((r) => {
                if (r[0] === 'sep') return { sep: true };
                const sub = Array.isArray(r[1]) ? r[1] : null;
                // r[3] = { checked, disabled, accelerator, icon (emoji), glyph (see menu-glyphs.js) }
                const f = r[3] || {};
                return {
                    label: r[0], cls: r[2] || '',
                    ...(f.checked ? { checked: true } : {}),
                    ...(f.disabled ? { disabled: true } : {}),
                    ...(typeof f.accelerator === 'string' ? { accelerator: f.accelerator } : {}),
                    ...(typeof f.icon === 'string' && f.icon ? { icon: f.icon } : {}),
                    ...(typeof f.glyph === 'string' && f.glyph ? { glyph: f.glyph } : {}),
                    ...(sub ? { sub: serialize(sub) } : {}),
                };
            });
            const resolve = (rows, path) => {
                let cur = rows;
                for (let i = 0; i < path.length; i++) {
                    const row = cur[path[i]];
                    if (!row) return null;
                    if (i === path.length - 1) return typeof row[1] === 'function' ? row[1] : null;
                    cur = Array.isArray(row[1]) ? row[1] : [];
                }
                return null;
            };
            _ctxPending = (result) => {
                if (!Array.isArray(result)) return;
                const fn = resolve(rows, result);
                if (fn) fn();
            };
            _closeCtxMenu = () => { _ctxPending = null; };
            try { window.ctxMenu.open({ kind: 'menu', x, y, rows: serialize(rows) }); }
            catch (e) { window.northstarLog?.debug('renderer', 'resolve: ' + e); }
        }
        function emojiSet() {
            return [
                ['📁', 'folder file'], ['📂', 'folder open file'], ['🗂️', 'folder tabs files'], ['🗃️', 'box files archive'],
                ['💼', 'work briefcase business job'], ['🏠', 'home house'], ['🏢', 'office building work'], ['🏦', 'bank money'],
                ['🎨', 'art design paint creative'], ['🚀', 'rocket launch ship space'], ['🎮', 'game gaming play'], ['🎧', 'music audio headphones'],
                ['📚', 'books study read library'], ['📖', 'book read'], ['💡', 'idea light bulb'], ['🔧', 'tools fix wrench settings'],
                ['🔨', 'hammer build tools'], ['⚙️', 'settings gear config'], ['🧪', 'science lab test experiment'], ['🔬', 'science microscope research'],
                ['🛒', 'shopping cart buy store'], ['💰', 'money finance cash bank'], ['💳', 'card payment money'], ['📈', 'chart growth stats finance'],
                ['📊', 'chart stats data'], ['✈️', 'travel plane flight'], ['🌍', 'world earth globe travel'], ['🗺️', 'map travel'],
                ['🏝️', 'island beach holiday travel'], ['🌙', 'moon night dark sleep'], ['☀️', 'sun day light'], ['🔥', 'fire hot trending'],
                ['🌈', 'rainbow pride color'], ['🍀', 'luck clover green'], ['🌸', 'flower blossom spring'], ['🌊', 'wave water sea ocean'],
                ['🌲', 'tree nature forest'], ['⭐', 'star favorite'], ['✨', 'sparkles magic new'], ['⚡', 'lightning fast power energy'],
                ['❄️', 'snow cold winter'], ['🐱', 'cat pet animal'], ['🐶', 'dog pet animal'], ['🦊', 'fox animal'],
                ['🐢', 'turtle animal slow'], ['🐝', 'bee animal busy'], ['🦉', 'owl animal night bird'], ['🐧', 'penguin animal bird'],
                ['🙂', 'face smile happy'], ['😎', 'cool face sunglasses'], ['🤓', 'nerd face study geek'], ['🥳', 'party face celebrate'],
                ['👤', 'person user profile'], ['👥', 'people users team group'], ['🧑‍💻', 'developer coding work person'], ['🫀', 'heart organ health'],
                ['❤️', 'heart love red'], ['💙', 'heart blue'], ['💚', 'heart green'], ['💜', 'heart purple'],
                ['🧡', 'heart orange'], ['🖤', 'heart black'], ['🎬', 'movie film video'], ['📺', 'tv video watch'],
                ['🎵', 'music note song'], ['🎸', 'guitar music'], ['⚽', 'football soccer sport'], ['🏀', 'basketball sport'],
                ['🏃', 'run sport fitness'], ['🧘', 'yoga calm meditate health'], ['🍕', 'pizza food'], ['🍔', 'burger food'],
                ['🍎', 'apple fruit food health'], ['☕', 'coffee drink cafe'], ['🍺', 'beer drink'], ['🎂', 'cake birthday'],
                ['🛰️', 'satellite space tech'], ['📷', 'camera photo'], ['🖥️', 'computer desktop work'], ['📱', 'phone mobile'],
                ['⌨️', 'keyboard typing work'], ['🖨️', 'printer office'], ['💾', 'save disk storage'], ['🗄️', 'archive cabinet files'],
                ['📝', 'note write notes'], ['📌', 'pin pinned'], ['🔖', 'bookmark tag'], ['🏷️', 'label tag'],
                ['🔒', 'lock private secure'], ['🔑', 'key password secure'], ['🛡️', 'shield security safe'], ['🕵️', 'private detective spy'],
                ['🎯', 'target goal focus'], ['🧭', 'compass explore navigate'], ['⏰', 'clock time alarm'], ['📅', 'calendar date'],
                ['✅', 'check done complete task'], ['📮', 'mail post inbox'], ['✉️', 'mail email message'], ['💬', 'chat message talk'],
            ];
        }
        // icons = true shows the line icons used for spaces, but still returns the icon's emoji key
        // since that's what gets saved
        function openEmojiPicker(x, y, onPick, allowNone, icons) {
            _ctxPending = (result) => {
                if (result && typeof result.emoji === 'string') onPick(result.emoji);
            };
            _closeCtxMenu = () => { _ctxPending = null; };
            const choices = icons && window.Northstar?.spaceGlyphs?.CHOICES;
            try { window.ctxMenu.open({ kind: 'emoji', x, y, emojis: choices ? choices.map(c => [...c]) : emojiSet(), icons: !!choices, allowNone: !!allowNone }); }
            catch (e) { window.northstarLog?.debug('renderer', 'openEmojiPicker: ' + e); }
        }
        // used by the space name at the top and the icons at the bottom
        function spaceContextMenu(x, y, id) {
            const p = spacesUi.list().find(s => String(s.id) === String(id));
            if (!p)
                return;
            const rows = [];
            if (p.id !== spacesUi.active())
                rows.push(['Switch to this space', () => window.profiles.switch(p.id), '', { glyph: 'switch' }], ['sep']);
            rows.push(
                ['Edit space…', () => spaceDialog.edit(p.id), '', { glyph: 'edit' }],
                ['Customize look…', () => openThemePanel(p.id), '', { glyph: 'palette' }],
                ['Unload space', () => window.tab.unloadWorkspace(p.id), '', { glyph: 'unload' }],
                // not for space 1, there has to be one you can always open
                ...(_lockAvailable && String(p.id) !== '1' ? [[p.locked ? 'Stop locking space' : 'Lock space',
                    () => window.profiles.setLocked?.(p.id, !p.locked), '', { glyph: p.locked ? 'lockOpen' : 'lock' }]] : []),
                // its open tabs switch too
                ['Profile', profilePickerRows(p.container, async (id) => {
                    await window.profiles.update(p.id, { container: id });
                    refreshContainers();
                }), '', { glyph: 'profile' }],
                ['sep'],
                // go to that space first, unless it's locked and stays that way
                ['New folder', async () => {
                    if (String(p.id) !== String(spacesUi.active())) await window.profiles.switch(p.id);
                    if (String((await window.profiles.current())?.id) === String(p.id)) newFolderInline();
                }, '', { glyph: 'folderPlus' }],
                ['New space…', () => spaceDialog.create(), '', { glyph: 'spaces' }],
                ...(spacesUi.list().length > 1 && String(p.id) !== '1' ? [['sep'], ['Delete space', [
                    [`Delete “${p.name}” and its data`, () => window.profiles.remove(p.id), 'danger'],
                ], '', { glyph: 'trash' }]] : []),
            );
            openCtxMenu(x, y, rows);
        }
        function showFolderMenu(x, y, id) {
            const spaceRows = spacesUi.list()
                .filter(p => String(p.id) !== String(spacesUi.active()))
                .map(p => [p.name, () => window.folders.move(id, p.id), '', p.emoji ? { icon: p.emoji } : { glyph: 'spaces' }]);
            // includes nested folders
            const folderAndChildren = (fid) => [fid, ...folderState.folders.filter(f => f.parent === fid).flatMap(f => folderAndChildren(f.id))];
            const tree = folderAndChildren(id);
            const members = [...folderState.assign].filter(([, fid]) => tree.includes(fid)).map(([i]) => i);
            const removeAll = () => {
                for (const i of members) { try { window.tab.remove(i); } catch (e) { window.northstarLog?.debug('renderer', 'delete folder: ' + e); } }
                for (const fid of tree) window.folders.remove(fid);
            };
            openCtxMenu(x, y, [
                ['Rename folder…', () => { const h = tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(id)}"]`); if (h) startFolderRename(h, id); }],
                ['Change icon…', () => { const h = tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(id)}"]`); const r = h ? h.getBoundingClientRect() : { right: x, top: y }; openEmojiPicker(r.right + 4, r.top, (e) => window.folders.icon(id, e)); }],
                ['sep'],
                ['New subfolder…', async () => {
                    const sub = await window.folders.create('New Folder', id);
                    if (sub) setTimeout(() => {
                        const h = tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(sub)}"]`);
                        if (h) startFolderRename(h, sub);
                    }, 160);
                }],
                ['Unload all tabs', () => { for (const i of members) window.tab.unload(i); },
                    '', { disabled: !members.some(i => i !== activeTabIndex) }],
                ['sep'],
                ...(spaceRows.length ? [['Change space', spaceRows], ['sep']] : []),
                ['Ungroup (keep tabs)', () => window.folders.remove(id)],
                // closes every tab in it, so ask first
                ['Delete folder', members.length ? [
                    [`Close ${members.length} ${members.length === 1 ? 'tab' : 'tabs'} and delete`, removeAll, 'danger'],
                ] : removeAll],
            ]);
        }
        async function newFolderInline() {
            let id = null;
            try { id = await window.folders.create('New Folder'); } catch (e) { window.northstarLog?.debug('renderer', 'newFolderInline: ' + e); }
            if (id) setTimeout(() => { const h = tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(id)}"]`); if (h) startFolderRename(h, id); }, 140);
        }
        // Enter or blur saves, Escape cancels
        function startInlineEdit(btn, initial, commit) {
            const label = btn.querySelector('.tab-title');
            if (!label || btn.classList.contains('renaming'))
                return;
            btn.classList.add('renaming');
            const input = document.createElement('input');
            input.className = 'folder-rename-input';
            input.value = initial || '';
            input.maxLength = 300;
            label.replaceWith(input);
            try { window.tabsUI.focusChrome(); } catch (e) { window.northstarLog?.debug('renderer', 'startInlineEdit: ' + e); }
            input.focus(); input.select();
            const done = (save) => {
                if (!btn.classList.contains('renaming'))
                    return;
                btn.classList.remove('renaming');
                const val = input.value;
                input.replaceWith(label);
                if (save) commit(val);
            };
            input.addEventListener('keydown', (e) => {
                e.stopPropagation();
                if (e.key === 'Enter') done(true);
                if (e.key === 'Escape') done(false);
            });
            input.addEventListener('blur', () => done(true));
        }
        function startTabRename(btn, idx) {
            const label = btn.querySelector('.tab-title');
            if (!label || btn.classList.contains('renaming'))
                return;
            btn.classList.add('renaming');
            const input = document.createElement('input');
            input.className = 'folder-rename-input';
            input.value = label.textContent;
            const before = input.value;
            input.maxLength = 60;
            label.replaceWith(input);
            try { window.tabsUI.focusChrome(); } catch (e) { window.northstarLog?.debug('renderer', 'startTabRename: ' + e); }
            input.focus(); input.select();
            const done = (save) => {
                if (!btn.classList.contains('renaming'))
                    return;
                btn.classList.remove('renaming');
                const val = input.value;
                input.replaceWith(label);
                // unchanged means it keeps following the page's title
                if (save && val !== before) window.tab.setLabel(idx, val);
            };
            input.addEventListener('keydown', (e) => {
                e.stopPropagation();
                if (e.key === 'Enter') done(true);
                if (e.key === 'Escape') done(false);
            });
            input.addEventListener('blur', () => done(true));
        }
        function startFolderRename(h, id) {
            const name = h.querySelector('.folder-name');
            if (!name || h.classList.contains('renaming')) return;
            h.classList.add('renaming');
            const cur = name.textContent;
            const input = document.createElement('input');
            input.className = 'folder-rename-input'; input.value = cur; input.maxLength = 40;
            name.replaceWith(input);
            // otherwise you see a caret but the keys go to the page
            try { window.tabsUI.focusChrome(); } catch (e) { window.northstarLog?.debug('renderer', 'startFolderRename: ' + e); }
            input.focus(); input.select();
            const done = (save) => {
                if (!h.classList.contains('renaming')) return;
                h.classList.remove('renaming');
                const span = document.createElement('span'); span.className = 'folder-name';
                const val = input.value.trim();
                span.textContent = (save && val) ? val : cur;
                input.replaceWith(span);
                if (save && val && val !== cur) window.folders.rename(id, val);
            };
            input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
            input.addEventListener('blur', () => done(true));
        }
        function layoutFolders() {
            if (!tabsContainer) return;
            const folders = folderState.folders;
            const validIds = new Set(folders.map(f => f.id));
            tabsContainer.querySelectorAll('.folder-header').forEach(h => { if (!validIds.has(h.dataset.folder)) h.remove(); });
            tabsContainer.querySelectorAll('.tab-button.in-folder').forEach(b => b.classList.remove('in-folder', 'folder-collapsed'));
            const pinned = [...tabsContainer.querySelectorAll('.tab-button.pinned')];
            const normal = [...tabsContainer.querySelectorAll('.tab-button:not(.pinned)')];
            const grouped = new Set();
            // appending moves the existing nodes, nothing gets recreated
            const frag = document.createDocumentFragment();
            for (const btn of pinned) frag.appendChild(btn);
            const membersOf = stripOrderLib.bucketByFolder(normal, folderState.assign);
            const childrenByParent = stripOrderLib.childrenByParent(folders);
            let walkedAnyFolder = false;
            // parents first, so each child ends up right under its parent
            const walk = (parentId, depth, hidden) => {
                for (const f of childrenByParent.get(parentId) || []) {
                    walkedAnyFolder = true;
                    let header = tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(f.id)}"]`) || makeFolderHeader(f);
                    header.classList.toggle('collapsed', !!f.collapsed);
                    header.classList.toggle('folder-collapsed', hidden);
                    header.style.setProperty('--depth', String(depth));
                    setFolderIcon(header.querySelector('.folder-icon'), f);
                    if (!header.classList.contains('renaming')) header.querySelector('.folder-name').textContent = f.name || 'Folder';
                    frag.appendChild(header);
                    let count = 0;
                    let anyActive = false;
                    let lastShown = null;
                    for (const btn of membersOf.get(f.id) || []) {
                        btn.classList.add('in-folder');
                        btn.classList.remove('folder-last');
                        btn.style.setProperty('--depth', String(depth + 1));
                        if (hidden || f.collapsed) btn.classList.add('folder-collapsed');
                        if (btn.classList.contains('active')) anyActive = true;
                        frag.appendChild(btn);
                        grouped.add(btn);
                        // only counts tabs you can actually see in it
                        if (!btn.classList.contains('ws-hidden') && !btn.classList.contains('is-essential')) {
                            count++;
                            lastShown = btn;
                        }
                    }
                    // CSS can't do this, :last-child also counts hidden tabs
                    lastShown?.classList.add('folder-last');
                    header.classList.toggle('has-open-members', !!lastShown && !f.collapsed && !hidden);
                    // top strip only, for when the active tab is in this folder
                    header.classList.toggle('has-active-member', anyActive);
                    const countEl = header.querySelector('.folder-count');
                    if (countEl) {
                        countEl.textContent = count ? String(count) : '';
                        countEl.classList.toggle('hidden', !count);
                    }
                    walk(f.id, depth + 1, hidden || !!f.collapsed);
                }
            };
            walk(null, 0, false);
            // the headers are new, so their speaker icons have to be drawn again
            if (walkedAnyFolder) queueMicrotask(syncFolderSound);
            const actions = document.getElementById('tab-actions');
            if (actions) {
                // can't be inside #tabs-container, it would scroll away
                const spacer = document.getElementById('tab-drag-spacer');
                const before = sideTabs() ? spacer.nextElementSibling : spacer;
                if (before !== actions && actions.nextElementSibling !== before)
                    tabBar.insertBefore(actions, before);
                // a line between what you keep and what's just open
                const kept = folders.length > 0 || pinned.length > 0;
                const rule = tabsContainer.querySelector('.run-divider');
                if (sideTabs() && kept && normal.some(b => !grouped.has(b)))
                    frag.appendChild(rule || Object.assign(document.createElement('div'), { className: 'run-divider' }));
                else rule?.remove();
            }
            for (const btn of normal) if (!grouped.has(btn)) frag.appendChild(btn);
            tabsContainer.appendChild(frag);
            reportTabOrder();
            // this changes which tabs are compact, so all widths have to be worked out again
            updateTabWidths(tabs.size);
            setTimeout(updateScrollShadows, 20);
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
        const INDICATOR_SVG = {
            audio: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M2.28 10.98Q2.28 8.98 4.28 8.98L4.6 8.98Q6.6 8.98 8.07 7.63L10.53 5.36Q12 4.01 12 6.01L12 17.99Q12 19.99 10.53 18.64L8.07 16.37Q6.6 15.02 4.6 15.02L4.28 15.02Q2.28 15.02 2.28 13.02Z"/><path d="M2.28 9.98Q2.28 8.98 3.28 8.98L5.6 8.98Q6.6 8.98 7.34 8.3L11.26 4.69Q12 4.01 12 5.01L12 18.99Q12 19.99 11.26 19.31L7.34 15.7Q6.6 15.02 5.6 15.02L3.28 15.02Q2.28 15.02 2.28 14.02ZM15.13 8.44A5.4 5.4 0 0 1 15.13 15.56M18.48 5.95A9.5 9.5 0 0 1 18.48 18.05"/></svg>',
            muted: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M2.28 10.98Q2.28 8.98 4.28 8.98L4.6 8.98Q6.6 8.98 8.07 7.63L10.53 5.36Q12 4.01 12 6.01L12 17.99Q12 19.99 10.53 18.64L8.07 16.37Q6.6 15.02 4.6 15.02L4.28 15.02Q2.28 15.02 2.28 13.02Z"/><path d="M2.28 9.98Q2.28 8.98 3.28 8.98L5.6 8.98Q6.6 8.98 7.34 8.3L11.26 4.69Q12 4.01 12 5.01L12 18.99Q12 19.99 11.26 19.31L7.34 15.7Q6.6 15.02 5.6 15.02L3.28 15.02Q2.28 15.02 2.28 14.02ZM15.78 8.98L21.72 15.02M21.72 8.98L15.78 15.02"/></svg>',
            mic: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M12 2.06A3.13 3.13 0 0 0 8.87 5.2L8.87 11.03A3.13 3.13 0 0 0 15.13 11.03L15.13 5.2A3.13 3.13 0 0 0 12 2.06Z"/><path d="M12 2.06A3.13 3.13 0 0 0 8.87 5.2L8.87 11.03A3.13 3.13 0 0 0 15.13 11.03L15.13 5.2A3.13 3.13 0 0 0 12 2.06ZM6.06 10.7L6.06 10.92A5.94 5.94 0 0 0 17.94 10.92L17.94 10.7M12 16.86L12 20.64M8 20.64L16 20.64"/></svg>',
            camera: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M2.28 8.06Q2.28 6.06 4.28 6.06L12.7 6.06Q14.7 6.06 14.7 8.06L14.7 15.94Q14.7 17.94 12.7 17.94L4.28 17.94Q2.28 17.94 2.28 15.94Z"/><path d="M2.28 8.06Q2.28 6.06 4.28 6.06L12.7 6.06Q14.7 6.06 14.7 8.06L14.7 15.94Q14.7 17.94 12.7 17.94L4.28 17.94Q2.28 17.94 2.28 15.94ZM14.7 10.16L19.45 7.39Q21.18 6.38 21.18 8.38L21.18 15.62Q21.18 17.62 19.45 16.61L14.7 13.84"/></svg>',
        };
        const INDICATOR_TITLE = {
            audio: 'Playing audio — click to mute',
            muted: 'Muted — click to unmute',
            mic: 'Using your microphone',
            camera: 'Using your camera',
        };
        function updateTabIndicator(index, d) {
            const btn = tabs.get(index);
            if (!btn)
                return;
            // the tab menu reads this, no other event has the muted flag
            btn.dataset.muted = d.muted ? '1' : '';
            let el = btn.querySelector('.tab-indicator');
            // recording beats audio, and a muted tab keeps its icon while something
            // plays so you can unmute it
            // stays through quiet parts, but only after it has been heard once
            btn._heard = !!d.audible || (!!btn._heard && !!d.playing);
            const kind = d.capture === 'camera' ? 'camera'
                : d.capture === 'mic' ? 'mic'
                    : d.muted && d.playing ? 'muted'
                        : btn._heard ? 'audio'
                            : null;
            btn.classList.toggle('has-indicator', !!kind);
            btn._indicator = kind;
            if (!kind) syncFolderSound();
            // an Essential's own row is hidden
            const tile = document.querySelector('.essential-tile[data-tab-index="' + index + '"]');
            if (tile) paintEssentialSound(tile, kind);
            if (!kind) {
                el?.remove();
                return;
            }
            if (!el) {
                el = document.createElement('span');
                el.className = 'tab-indicator';
                // click mutes the tab w/o switching to it
                el.addEventListener('click', (e) => {
                    if (el.dataset.kind !== 'audio' && el.dataset.kind !== 'muted')
                        return;
                    e.stopPropagation();
                    window.tab.toggleMute(index);
                });
                el.addEventListener('mousedown', (e) => e.stopPropagation());
                // before the close button, so all titles start at the same spot
                btn.insertBefore(el, btn.querySelector('.tab-close'));
            }
            if (el.dataset.kind !== kind) {
                el.dataset.kind = kind;
                el.innerHTML = INDICATOR_SVG[kind];
                el.classList.toggle('rec', kind === 'mic' || kind === 'camera');
                el.classList.toggle('clickable', kind === 'audio' || kind === 'muted');
                el.title = INDICATOR_TITLE[kind];
            }
            syncFolderSound();
        }
        // a collapsed folder shows the icon for its tabs, recording beats audio
        function syncFolderSound() {
            if (!tabsContainer || !folderState.assign)
                return;
            const kindByFolder = stripOrderLib.folderIndicators(folderState.assign, tabs);
            tabsContainer.querySelectorAll('.folder-header').forEach(h => {
                const kind = kindByFolder.get(h.dataset.folder) || null;
                let el = h.querySelector('.folder-sound');
                if (!kind) {
                    el?.remove();
                    return;
                }
                if (!el) {
                    el = document.createElement('span');
                    el.className = 'folder-sound';
                    el.setAttribute('aria-hidden', 'true');
                    h.insertBefore(el, h.querySelector('.folder-count'));
                }
                if (el.dataset.kind !== kind) {
                    el.dataset.kind = kind;
                    el.innerHTML = INDICATOR_SVG[kind];
                    el.classList.toggle('rec', kind === 'mic' || kind === 'camera');
                }
            });
        }
        // a pinned tab goes back to its home page and unloads, an Essential keeps its
        // tile, anything else closes
        // JS 'smooth' ignores prefers-reduced-motion
        function SMOOTH() {
            return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
        }
        function closeTabPage(btn, index) {
            if (btn?.classList.contains('pinned')) window.tab.closePinnedPage(index);
            else window.tab.remove(index);
        }
        // replaces the favicon while it plays, click mutes
        function paintEssentialSound(tile, kind) {
            let el = tile.querySelector('.ess-sound');
            tile.classList.toggle('has-sound', !!kind);
            tile.classList.toggle('is-muted', kind === 'muted');
            if (!kind) { el?.remove(); return; }
            if (!el) {
                el = document.createElement('button');
                el.type = 'button';
                el.className = 'ess-sound';
                el.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if ((el.dataset.kind === 'audio' || el.dataset.kind === 'muted') && tile.dataset.tabIndex)
                        window.tab.toggleMute(Number(tile.dataset.tabIndex));
                });
                tile.appendChild(el);
            }
            if (el.dataset.kind !== kind) {
                el.dataset.kind = kind;
                el.innerHTML = INDICATOR_SVG[kind];
                el.classList.toggle('rec', kind === 'mic' || kind === 'camera');
                el.setAttribute('aria-label', INDICATOR_TITLE[kind]);
            }
        }
        function updateTabTitle(index, title, faviconUrl) {
            const btn = tabs.get(index);
            if (!btn)
                return;
            const span = btn.querySelector('.tab-title');
            if (span) {
                span.textContent = title || `Tab ${index + 1}`;
                btn.title = span.textContent;
            }
            // an icon the user picked always wins
            if (btn.dataset.customIcon) {
                if (!btn.querySelector('.tab-favicon.custom-icon'))
                    applyCustomTabIcon(index, btn.dataset.customIcon);
                return;
            }
            let faviconEl = btn.querySelector('.tab-favicon');
            if (faviconUrl) {
                if (!faviconEl || faviconEl.tagName !== 'IMG') {
                    const img = document.createElement('img');
                    img.className = 'tab-favicon';
                    if (faviconEl)
                        faviconEl.replaceWith(img);
                    else
                        btn.insertBefore(img, span);
                    faviconEl = img;
                }
                // one page can send a lot of url-updated events
                if (faviconEl.dataset.srcKey !== faviconUrl) {
                    faviconEl.dataset.srcKey = faviconUrl;
                    delete faviconEl.dataset.faviconRetried;
                    faviconEl.alt = '';
                    // an image can hang w/o ever firing onerror, so give up after a
                    // while and let main fetch it
                    const guard = setTimeout(() => {
                        if (faviconEl.tagName === 'IMG' && !faviconEl.dataset.faviconRetried && !faviconEl.complete) {
                            onFaviconError(index, faviconEl, faviconUrl);
                        }
                    }, 3000);
                    faviconEl.onload = () => { clearTimeout(guard); markFaviconResolved(index); };
                    faviconEl.onerror = () => { clearTimeout(guard); onFaviconError(index, faviconEl, faviconUrl); };
                    faviconEl.src = faviconUrl;
                }
            }
            // our own pages keep their icon
            else if (faviconEl && !faviconEl.classList.contains('internal')) {
                faviconEl.remove();
                btn.classList.remove('has-favicon');
            }
        }
        async function addCurrentTabToEssentials() {
            const index = activeTabIndex, url = await window.tab.getTabUrl(index);
            if (!/^https?:/i.test(url || '') || tabPrivate.get(index)) {
                showNotice({ text: translateNotice('chrome.addEssentialFirst', 'Open a site first, then add it to Essentials.') });
                return;
            }
            const title = tabs.get(index)?.querySelector('.tab-title')?.textContent || '';
            const ok = await window.essentials.add(url, title, null);
            if (!ok) showNotice({ text: translateNotice('chrome.addEssentialDone', 'This site is already in Essentials.') });
        }
        // shows the icon while the page is still loading, slow sites can take 20 s+ to finish
        function markFaviconResolved(index) {
            tabs.get(index)?.classList.add('has-favicon');
            essentialsUi.refreshIcon(index);
        }
        // on Windows the file:// chrome sometimes can't load a remote favicon, so have main fetch it
        async function onFaviconError(index, el, url) {
            if (!el || !url || el.dataset.faviconRetried)
                return setFaviconFallback(index, el);
            el.dataset.faviconRetried = '1';
            let dataUrl = '';
            try {
                dataUrl = await window.tab.fetchFavicon?.(url);
            }
            catch (e) { window.northstarLog?.debug('renderer', 'onFaviconError: ' + e); }
            if (dataUrl && el.isConnected) {
                el.onload = () => markFaviconResolved(index);
                el.onerror = () => setFaviconFallback(index, el); // shouldn't happen with a data: url
                el.src = dataUrl;
            }
            else {
                setFaviconFallback(index, el);
            }
        }
        function applyCustomTabIcon(index, icon) {
            const btn = tabs.get(index);
            if (!btn) return;
            const cur = btn.querySelector('.tab-favicon');
            if (!icon) {
                // otherwise the tab keeps the old emoji
                btn.dataset.customIcon = '';
                setFaviconFallback(index, cur);
                return;
            }
            btn.dataset.customIcon = icon;
            const div = document.createElement('div');
            div.className = 'tab-favicon default custom-icon';
            div.textContent = icon;
            if (cur) cur.replaceWith(div);
            else btn.insertBefore(div, btn.querySelector('.tab-title'));
            btn.classList.add('has-favicon');
        }
        function setFaviconFallback(index, el) {
            const div = document.createElement('div');
            div.className = 'tab-favicon default globe';
            div.setAttribute('aria-hidden', 'true');
            const custom = tabs.get(index)?.dataset.customIcon;
            if (custom) return applyCustomTabIcon(index, custom);
            if (el && el.isConnected)
                el.replaceWith(div);
            else {
                const b = tabs.get(index);
                b?.querySelector('.tab-favicon')?.replaceWith(div);
            }
            tabs.get(index)?.classList.add('has-favicon');
        }
        function updateTabWidths(_total) {
            const count = tabs.size;
            if (!count)
                return;
            // the sidebar only uses CSS, so clear the widths from the top strip
            if (sideTabs()) {
                for (const t of tabs.values()) {
                    t.style.width = t.style.minWidth = t.style.maxWidth = '';
                    t.style.flex = '';
                }
                tabsContainer.style.overflowX = '';
                return;
            }
            if (closingFreeze)
                return;
            requestAnimationFrame(() => {
                // the layout may have changed since this was scheduled
                // compact widths would leave tabs w/o a title in the sidebar
                if (sideTabs())
                    return;
                // px always kept free for dragging the window
                // the container's own width depends on its tabs, so use container + spacer
                const DRAG_RESERVE = 46;
                const avail = tabsContainer.offsetWidth + (tabDragSpacer?.offsetWidth || 0);
                const barW = Math.max(200, (avail || tabBar.offsetWidth) - DRAG_RESERVE);
                const PINNED_W = 38;
                const MIN_W = 44;    // only fits the favicon
                const NARROW_W = 72; // no room for a title below this
                const COMFY_W = 200;
                // skip tabs that aren't drawn: Essentials and other spaces
                const allTabs = [...tabs.values()].filter(t => !t.classList.contains('is-essential') && !t.classList.contains('ws-hidden'));
                const isCompact = t => t.classList.contains('pinned') || t.classList.contains('in-folder');
                const compact = allTabs.filter(isCompact);
                const unpinned = allTabs.filter(t => !isCompact(t));
                compact.forEach(t => Object.assign(t.style, { width: `${PINNED_W}px`, minWidth: `${PINNED_W}px`, maxWidth: `${PINNED_W}px`, flex: '0 0 auto' }));
                if (!unpinned.length) {
                    tabBar.classList.add('only-pinned');
                    tabsContainer.style.overflowX = 'hidden';
                    return;
                }
                tabBar.classList.remove('only-pinned');
                // a collapsed folder's tabs take no room
                const shownCompact = compact.filter(t => !t.classList.contains('folder-collapsed')).length;
                // w/o the gaps and padding a full strip overflows by a few px per tab
                const cs = getComputedStyle(tabsContainer);
                const gap = parseFloat(cs.columnGap) || 0;
                const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
                const rows = shownCompact + unpinned.length;
                const remaining = barW - shownCompact * PINNED_W - pad - gap * Math.max(0, rows - 1);
                const ideal = Math.floor(Math.max(0, remaining) / unpinned.length);
                // tabs shrink evenly down to MIN_W, after that the strip scrolls
                const finalW = Math.max(MIN_W, Math.min(COMFY_W, ideal));
                tabsContainer.style.overflowX = ideal < MIN_W ? 'auto' : 'hidden';
                tabBar.classList.toggle('narrow-tabs', finalW < NARROW_W);
                unpinned.forEach(t => Object.assign(t.style, { width: `${finalW}px`, minWidth: `${finalW}px`, maxWidth: `${finalW}px`, flex: '0 0 auto' }));
            });
        }
        function updateScrollShadows() {
            if (!tabsContainer)
                return;
            tabBar.classList.toggle('list-scrolled', sideTabs() && tabsContainer.scrollTop > 0);
            if (sideTabs()) {
                tabBar.classList.remove('scrollable-left', 'scrollable-right');
                return;
            }
            const max = tabsContainer.scrollWidth - tabsContainer.clientWidth;
            const left = tabsContainer.scrollLeft;
            tabBar.classList.toggle('scrollable-left', left > 2);
            tabBar.classList.toggle('scrollable-right', max - left > 2);
        }
        function getDragAfterElement(container, coord, pinned = false) {
            // pinned tabs only reorder among themselves
            // coord: x in the top strip, y in the sidebar
            const sel = pinned ? '.tab-button.pinned:not(.dragging)'
                : '.tab-button:not(.pinned):not(.dragging)';
            const vertical = sideTabs();
            return [...container.querySelectorAll(sel)].reduce((closest, child) => {
                const r = child.getBoundingClientRect();
                const offset = vertical ? coord - r.top - r.height / 2 : coord - r.left - r.width / 2;
                return (offset < 0 && offset > closest.offset) ? { offset, element: child } : closest;
            }, { offset: Number.NEGATIVE_INFINITY }).element;
        }
        // right under an open folder's header, or between two of its tabs
        // after its last tab doesn't count, otherwise you couldn't drag a tab out
        function folderAtSlot(btn) {
            const isVisible = (el) => el && el.offsetParent !== null;
            const step = (el, dir) => {
                let s = dir < 0 ? el.previousElementSibling : el.nextElementSibling;
                while (s && (!isVisible(s) || s === btn)) s = dir < 0 ? s.previousElementSibling : s.nextElementSibling;
                return s;
            };
            const folderOf = (el) => {
                if (!el) return null;
                if (el.classList.contains('folder-header')) return el.dataset.folder;
                if (el.classList.contains('in-folder')) return folderState.assign.get(+el.dataset.index) || null;
                return null;
            };
            const prev = step(btn, -1), next = step(btn, 1);
            if (prev?.classList.contains('folder-header'))
                return prev.classList.contains('collapsed') ? null : prev.dataset.folder;
            const f = folderOf(prev);
            return f && folderOf(next) === f ? f : null;
        }
        function placeDraggedTab(btn, x) {
            const pinned = btn.classList.contains('pinned');
            const after = getDragAfterElement(tabsContainer, x, pinned);
            if (pinned) {
                const firstUnpinned = [...tabsContainer.querySelectorAll('.tab-button')]
                    .find(b => b !== btn && !b.classList.contains('pinned'));
                tabsContainer.insertBefore(btn, after ?? firstUnpinned ?? null);
            }
            else if (after == null) {
                tabsContainer.appendChild(btn);
            }
            else {
                tabsContainer.insertBefore(btn, after);
            }
        }
        // so a tab can get from one end of a long strip to the other
        let edgeScrollDir = 0;
        let edgeScrollTimer = null;
        function edgeAutoScroll(x, y = null) {
            const r = tabsContainer.getBoundingClientRect();
            const vertical = sideTabs();
            const c = vertical ? (y ?? x) : x;
            const dir = vertical
                ? (c < r.top + 24 ? -1 : (c > r.bottom - 24 ? 1 : 0))
                : (c < r.left + 24 ? -1 : (c > r.right - 24 ? 1 : 0));
            if (dir === edgeScrollDir)
                return;
            edgeScrollDir = dir;
            clearInterval(edgeScrollTimer);
            edgeScrollTimer = null;
            if (dir)
                edgeScrollTimer = setInterval(() => {
                    if (sideTabs())
                        tabsContainer.scrollTop += dir * 12;
                    else
                        tabsContainer.scrollLeft += dir * 12;
                }, 16);
        }
        function stopEdgeScroll() {
            edgeScrollDir = 0;
            clearInterval(edgeScrollTimer);
            edgeScrollTimer = null;
        }
        function applyUtilityBarConfig(config) {
            // has to be inside the function, the init code runs before consts down here are initialized
            const UTILITY_BAR_ITEMS = {
                extensions: 'extensions-btn',
                downloads: 'downloads-btn',
                bookmark: 'bookmark-btn',
                reader: 'reader-btn',
                pip: 'pip-btn',
                focus: 'focus-btn',
                pomodoro: 'pomodoro-pill',
            };
            const conf = config || {};
            for (const [key, id] of Object.entries(UTILITY_BAR_ITEMS)) {
                const el = document.getElementById(id);
                if (el)
                    el.classList.toggle('user-hidden', conf[key] === false);
            }
        }
        function initUtilityBarConfig() {
            applyUtilityBarConfig(settings.utilityBar);
            if (window.northstarSettings?.onUtilityBarChanged) {
                window.northstarSettings.onUtilityBarChanged((config) => {
                    settings.utilityBar = config;
                    applyUtilityBarConfig(config);
                });
            }
        }
        function initExtensions() {
            const btn = document.getElementById('extensions-btn');
            if (!btn || !window.extensionsUI)
                return;
            const actionList = () => document.querySelector('browser-action-list');
            function applyPinned(map) {
                const list = actionList();
                const root = list && list.shadowRoot;
                if (!root)
                    return;
                let style = root.getElementById('northstar-pin-style');
                if (!style) {
                    style = document.createElement('style');
                    style.id = 'northstar-pin-style';
                    root.appendChild(style);
                }
                const unpinned = Object.keys(map || {}).filter(id => map[id] === false);
                // anchors the popups under the toolbar, otherwise they open in the corner of the window
                style.textContent = ':host{position:relative}\n' + unpinned.map(id => `#${CSS.escape(id)}{position:absolute;left:0;top:0;visibility:hidden;pointer-events:none;}`).join('\n');
            }
            let pinnedMap = (settings.extPinned || {});
            // the element upgrades late, so keep trying until it has a shadow root
            const pinInit = setInterval(() => {
                const list = actionList();
                if (!list || !list.shadowRoot)
                    return;
                clearInterval(pinInit);
                applyPinned(pinnedMap);
                new MutationObserver(() => {
                    if (!list.shadowRoot.getElementById('northstar-pin-style'))
                        applyPinned(pinnedMap);
                }).observe(list.shadowRoot, { childList: true });
            }, 250);
            window.extensionsUI.onPinnedChanged((map) => {
                pinnedMap = map || {};
                applyPinned(pinnedMap);
            });
            let sidePanelIds = new Set();
            const refreshSidePanelIds = (ids) => { sidePanelIds = new Set(ids || []); };
            if (window.extensionsUI.sidePanelBehavior)
                window.extensionsUI.sidePanelBehavior().then(refreshSidePanelIds).catch(() => { });
            if (window.extensionsUI.onSidePanelBehavior)
                window.extensionsUI.onSidePanelBehavior(refreshSidePanelIds);
            // capture, so this runs before the library's own listener
            const extIdFromEvent = (e) => {
                const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
                for (const n of path) {
                    if (n && n.id && sidePanelIds.has(n.id))
                        return n.id;
                }
                return null;
            };
            document.addEventListener('click', (e) => {
                if (!sidePanelIds.size)
                    return;
                const list = actionList();
                if (!list || !e.composedPath || !e.composedPath().includes(list))
                    return;
                const id = extIdFromEvent(e);
                if (!id)
                    return;
                e.preventDefault();
                e.stopPropagation();
                window.extensionsUI.openSidePanel(id);
            }, true);
            // clicks the real button so the popup is anchored to the toolbar
            window.extensionsUI.onActivate((id) => {
                if (sidePanelIds.has(id)) {
                    window.extensionsUI.openSidePanel(id);
                    return;
                }
                const list = actionList();
                const node = list && list.shadowRoot && list.shadowRoot.getElementById(id);
                if (node)
                    node.click();
            });
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const r = btn.getBoundingClientRect();
                const open = await window.extensionsUI.togglePanel({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
                btn.classList.toggle('active', open);
            });
            window.extensionsUI.onPanelClosed(() => btn.classList.remove('active'));
            // except clicks on the buttons themselves, those open one
            window.addEventListener('click', (e) => {
                const insideActionStrip = typeof e.composedPath === 'function' &&
                    e.composedPath().some((n) => n && n.tagName === 'BROWSER-ACTION-LIST');
                if (!insideActionStrip)
                    window.extensionsUI.closeActionPopup();
            });
            if (window.contentInteraction) {
                window.contentInteraction.onClicked(() => {
                    window.extensionsUI.closeActionPopup();
                });
            }
        }
        function initReaderAndPip() {
            const readerBtn = document.getElementById('reader-btn');
            const pipBtn = document.getElementById('pip-btn');
            if (readerBtn && window.reader) {
                readerBtn.addEventListener('click', (e) => {
                    window.reader.toggle(activeTabIndex);
                    releaseFocusToPage(e.currentTarget);
                });
                window.reader.onState((d) => {
                    if (!d || d.index !== activeTabIndex)
                        return;
                    readerBtn.classList.toggle('hidden', !(d.available || d.active));
                    readerBtn.classList.toggle('active', !!d.active);
                    readerBtn.title = d.active ? translate('chrome.readerExit', 'Exit reader view') : translate('chrome.reader', 'Reader view');
                });
                window.reader.onFailed((d) => {
                    if (!d || d.index !== activeTabIndex)
                        return;
                    readerBtn.title = 'No article found on this page';
                    setTimeout(() => { readerBtn.title = translate('chrome.reader', 'Reader view'); }, 1600);
                });
            }
            if (pipBtn && window.pip) {
                pipBtn.addEventListener('click', () => window.pip.toggle(activeTabIndex));
                window.pip.onMediaState((d) => {
                    if (!d || d.index !== activeTabIndex)
                        return;
                    pipBtn.classList.toggle('hidden', !d.playing);
                });
            }
            // main sends the right state again right after
            window.tab.onTabSwitched(() => {
                readerBtn?.classList.add('hidden');
                readerBtn?.classList.remove('active');
                pipBtn?.classList.add('hidden');
            });
        }
        function initMenu() {
            menuBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                let anchor = null;
                try {
                    const r = menuBtn.getBoundingClientRect();
                    anchor = { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
                }
                catch (err) { window.northstarLog?.debug('renderer', 'menu anchor: ' + err); }
                window.menu.open(anchor);
            });
        }
    });
})();
