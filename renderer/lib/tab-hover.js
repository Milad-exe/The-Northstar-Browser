// the hover card for tabs and Essentials, and the small label for everything else
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createTabHover = function createTabHover(ctx) {
        const { tabs, tabUrls, tabPrivate, tabBar, isPrivateWindow, activeTab } = ctx;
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
                    active: index === activeTab(),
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
        return { initCard: initTabHoverCard, initLabel: initHoverLabel };
    };
})(window);
