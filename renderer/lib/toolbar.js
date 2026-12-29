// back, forward, reload, new tab, the menu button and the page buttons next to the address bar
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createToolbar = function createToolbar(ctx) {
        const { tabUrls, tabLoading, activeTab, addressBar, settings, releaseFocusToPage, translate } = ctx;
        const backBtn = document.getElementById('back-btn');
        const forwardBtn = document.getElementById('forward-btn');
        const reloadBtn = document.getElementById('reload-btn');
        const menuBtn = document.getElementById('menu-btn');
        const addBtn = document.getElementById('new-tab-btn');

        function initNavButtons() {
            setupNavButton(backBtn, () => window.tab.goBack(activeTab()), 'back');
            setupNavButton(forwardBtn, () => window.tab.goForward(activeTab()), 'forward');
            reloadBtn.addEventListener('click', () => {
                if (tabLoading.has(activeTab()))
                    window.tab.stop(activeTab());
                else
                    window.tab.reload(activeTab());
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
        function setupNavButton(btn, action, which) {
            let pressTimer = null;
            let menuShown = false;
            // middle or Ctrl/Cmd+click opens that page in a new tab
            // preventDefault stops the autoscroll
            const openInNewTab = () => { if (!btn.disabled) window.tab.openHistoryInNewTab(activeTab(), which); };
            btn.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
            btn.addEventListener('auxclick', (e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                openInNewTab();
            });
            const showHistoryMenu = () => {
                const r = btn.getBoundingClientRect();
                window.tab.showNavHistoryMenu(activeTab(), Math.round(r.left), Math.round(r.bottom + 2));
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
        function updateReloadButton() {
            const loading = tabLoading.has(activeTab());
            reloadBtn.classList.toggle('loading', loading);
            reloadBtn.title = loading ? 'Stop' : 'Reload';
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
            const url = String(tabUrls.get(activeTab()) || '');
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
        function initReaderAndPip() {
            const readerBtn = document.getElementById('reader-btn');
            const pipBtn = document.getElementById('pip-btn');
            if (readerBtn && window.reader) {
                readerBtn.addEventListener('click', (e) => {
                    window.reader.toggle(activeTab());
                    releaseFocusToPage(e.currentTarget);
                });
                window.reader.onState((d) => {
                    if (!d || d.index !== activeTab())
                        return;
                    readerBtn.classList.toggle('hidden', !(d.available || d.active));
                    readerBtn.classList.toggle('active', !!d.active);
                    readerBtn.title = d.active ? translate('chrome.readerExit', 'Exit reader view') : translate('chrome.reader', 'Reader view');
                });
                window.reader.onFailed((d) => {
                    if (!d || d.index !== activeTab())
                        return;
                    readerBtn.title = 'No article found on this page';
                    setTimeout(() => { readerBtn.title = translate('chrome.reader', 'Reader view'); }, 1600);
                });
            }
            if (pipBtn && window.pip) {
                pipBtn.addEventListener('click', () => window.pip.toggle(activeTab()));
                window.pip.onMediaState((d) => {
                    if (!d || d.index !== activeTab())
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
        function init() {
            initNavButtons();
            initPageActions();
            initMenu();
            initUtilityBarConfig();
            initReaderAndPip();
        }
        return { init, updateNavigationButtons, updateReloadButton };
    };
})(window);
