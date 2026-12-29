"use strict";
(() => {
    document.addEventListener('DOMContentLoaded', async () => {
        try {
            window.Northstar.i18n.init(window.northstarI18n?.getSync() || (window.northstarSettings?.getSync() || {}).i18n || {});
            window.Northstar.i18n.apply(document);
        }
        catch (e) { window.northstarLog?.debug('menu', 'i18n: ' + e); }
        const api = window.electronAPI;
        const isMac = api.platform === 'darwin';
        const formatShortcut = (accelerator) => window.Northstar.keys.formatAccelerator(accelerator, isMac ? 'darwin' : 'win32');
        const close = async () => { try {
            await api.closeMenu();
        }
        catch (e) { window.northstarLog?.debug('menu', 'close: ' + e); } };
        const rows = [...document.querySelectorAll('.menu-row[data-command]')];
        const found = api.describe(rows.map(r => r.dataset.command)) || {};
        for (const row of rows) {
            const c = found[row.dataset.command];
            if (!c)
                continue;
            row.querySelector('.row-title').textContent = c.label;
            const keys = row.querySelector('.sc');
            if (keys)
                keys.textContent = c.accelerator ? formatShortcut(c.accelerator) : '';
            row.querySelector('.check')?.classList.toggle('visible', !!c.checked);
            row.disabled = !c.enabled;
            row.addEventListener('click', async () => {
                try { await api.run(c.id); }
                catch (e) { window.northstarLog?.debug('menu', c.id + ': ' + e); }
                await close();
            });
        }
        // opens after a short hover like a submenu, or on click
        const recentRow = document.getElementById('btn-recently-closed');
        let recentTimer = 0, recentOpened = false;
        const openRecent = async () => {
            clearTimeout(recentTimer);
            if (recentOpened || !recentRow) return;
            recentOpened = true;
            const r = recentRow.getBoundingClientRect();
            try { await api.openRecentlyClosed({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }); }
            catch (err) { window.northstarLog?.debug('menu', 'recently closed: ' + err); }
        };
        recentRow?.addEventListener('click', openRecent);
        recentRow?.addEventListener('mouseenter', () => { clearTimeout(recentTimer); recentTimer = setTimeout(openRecent, 300); });
        recentRow?.addEventListener('mouseleave', () => clearTimeout(recentTimer));
        const zoomLevel = document.getElementById('zoom-level');
        const setZoom = async (dir) => {
            try {
                const pct = await api.zoom(dir);
                if (typeof pct === 'number')
                    zoomLevel.textContent = pct + '%';
            }
            catch (e) { window.northstarLog?.debug('menu', 'setZoom: ' + e); }
        };
        document.getElementById('zoom-out').addEventListener('click', () => setZoom('out'));
        document.getElementById('zoom-in').addEventListener('click', () => setZoom('in'));
        document.getElementById('zoom-reset').addEventListener('click', () => setZoom('reset'));
        setZoom('get'); // only asks for the current zoom
        document.querySelectorAll('.menu-row').forEach(r => r.setAttribute('role', 'menuitem'));
        // no focusFirst, a menu opened with the mouse shouldn't have a row highlighted
        window.Northstar?.keys?.rows(document, { selector: '.menu-row, #zoom-reset', onEscape: close });
        // main sizes the view to this, so the menu never has to scroll
        // measure the card, scrollHeight only returns the view's current height
        // rounded up, display scaling can cut off a pixel
        const container = document.querySelector('.container');
        const reportHeight = () => {
            try {
                const inset = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--panel-inset')) || 0;
                api.reportHeight?.(Math.ceil(container.getBoundingClientRect().height + inset * 2));
            }
            catch (e) { window.northstarLog?.debug('menu', 'reportHeight: ' + e); }
        };
        requestAnimationFrame(reportHeight);
        try { document.fonts?.ready?.then(reportHeight); } catch (e) { window.northstarLog?.debug('menu', 'fonts: ' + e); }
        // rows can change later too, e.g. with the language
        try { new ResizeObserver(reportHeight).observe(container); } catch (e) { window.northstarLog?.debug('menu', 'ResizeObserver: ' + e); }
        document.getElementById('zoom-reset').addEventListener('keydown', (e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')
                return;
            e.preventDefault();
            e.stopPropagation();
            setZoom(e.key === 'ArrowLeft' ? 'out' : 'in');
        });
    });
})();
