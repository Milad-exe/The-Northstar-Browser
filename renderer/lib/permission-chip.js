// the permission icon in the address bar, waits for an answer or shows what you picked
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createPermissionChip = function createPermissionChip(ctx) {
        const { activeTab, translate } = ctx;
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
                const state = byTab.get(activeTab());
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
                        collapseTimer = setTimeout(() => { byTab.delete(activeTab()); render(); }, 260);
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
                if (d.tab === activeTab()) render();
            });
            el.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus where it was
            el.addEventListener('click', () => { if (byTab.get(activeTab())?.state === 'parked') api.click(); });
            window.tab.onTabSwitched(() => setTimeout(render, 0));
            window.tab.onTabRemoved?.((_e, d) => { if (d && d.index != null) byTab.delete(d.index); });
        }
        return { init: initPermissionChip };
    };
})(window);
