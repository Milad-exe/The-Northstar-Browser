// the extension icons in the toolbar, their popups and side panels
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createExtensionButtons = function createExtensionButtons(ctx) {
        const { settings } = ctx;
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
        function init() {
            initExtActionsGap();
            initExtensions();
        }
        return { init };
    };
})(window);
