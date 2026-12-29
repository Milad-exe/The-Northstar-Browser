// the button for local pages, shows how many console errors there are
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createDevChip = function createDevChip(ctx) {
        const { activeTab, addressBar, ctxMenu, commandHint } = ctx;
        const devErrors = new Map(); // tabIndex -> console errors since the page loaded
        function updateDevChip() {
            const chip = document.getElementById('dev-chip');
            if (!chip)
                return;
            const dev = !!window.Northstar?.util?.devHost?.(addressBar.url());
            chip.classList.toggle('hidden', !dev);
            const n = devErrors.get(activeTab()) || 0;
            const count = chip.querySelector('.dev-chip-count');
            count.textContent = n > 99 ? '99+' : String(n);
            count.classList.toggle('hidden', !n);
            chip.setAttribute('aria-label', n ? `Developer tools · ${n} console error${n === 1 ? '' : 's'}` : 'Developer tools for this local page');
        }
        function initDevChip() {
            const chip = document.getElementById('dev-chip');
            chip?.addEventListener('click', () => {
                const r = chip.getBoundingClientRect();
                const i = activeTab();
                const devAction = (a) => () => window.tab.devAction?.(i, a);
                const n = devErrors.get(i) || 0;
                ctxMenu.open(Math.round(r.left), Math.round(r.bottom + 4), [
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
                if (Number(index) === activeTab())
                    updateDevChip();
            });
        }
        return { init: initDevChip, update: updateDevChip };
    };
})(window);
