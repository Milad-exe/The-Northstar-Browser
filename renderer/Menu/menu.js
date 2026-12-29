"use strict";
// IIFE: compiled as a classic <script>; the wrapper keeps this page's
// top-level names out of the shared global scope.
(() => {
    document.addEventListener('DOMContentLoaded', async () => {
        try {
            window.Northstar.i18n.init(window.northstarI18n?.getSync() || (window.northstarSettings?.getSync() || {}).i18n || {});
            window.Northstar.i18n.apply(document);
        }
        catch (e) { window.northstarLog?.debug('menu', 'i18n: ' + e); }
        const api = window.electronAPI;
        const isMac = api.platform === 'darwin';
        // Shortcut hints in the ONE format every menu uses (U1-1):
        // renderer/lib/keys.js formatAccelerator — Ctrl+Shift+N / ⇧⌘N.
        const formatShortcut = (accelerator) => window.Northstar.keys.formatAccelerator(accelerator, isMac ? 'darwin' : 'win32');
        const close = async () => { try {
            await api.closeMenu();
        }
        catch (e) { window.northstarLog?.debug('menu', 'close: ' + e); } };
        // ── Commands ───────────────────────────────────────────────────────────
        // A row names its command (data-command); its label, keys, tick and
        // whether it can be used come from features/commands.js, as in every menu.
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
        // Recently closed: the app menu hands over to a list menu beside this
        // row. It has a chevron, so it opens on hover as a submenu does (a
        // short dwell, so a pointer passing over it doesn't fire), or on click.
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
        // ── Zoom (menu stays open so you can adjust repeatedly) ──────────────────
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
        setZoom('get'); // reflect the active tab's current zoom
        // A menu you can only click is half a menu: arrows move, Enter runs,
        // Escape closes, and the first row is focused so the keyboard has
        // somewhere to start.
        document.querySelectorAll('.menu-row').forEach(r => r.setAttribute('role', 'menuitem'));
        // No focusFirst: a mouse-opened menu should not pre-highlight its first row.
        window.Northstar?.keys?.rows(document, { selector: '.menu-row, #zoom-reset', onEscape: close });
        // Tell main the card's real height so the overlay is sized to it and the
        // menu never scrolls. Measured after layout; re-measured if a webfont
        // reflows the rows.
        // Report the WHOLE document height (card + the body's own padding), not
        // just the card — sizing the overlay to only the card left the body's 4px
        // top/bottom padding overflowing the view, which showed as a scrollbar.
        // The menu must never scroll: it opens at its full height.
        // Measure the CARD, not documentElement.scrollHeight: html/body are
        // height:100% with overflow clipped, so scrollHeight only ever reported
        // the view's own (first-guess) height — a card taller than that stayed
        // clipped, its last row cut off (U1-3). The card plus its inset on both
        // sides (main adds the shadow's margin), rounded UP so fractional
        // display scaling never shaves a pixel.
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
        // Rows added or relabelled later (a language change, extension items)
        // re-report too.
        try { new ResizeObserver(reportHeight).observe(container); } catch (e) { window.northstarLog?.debug('menu', 'ResizeObserver: ' + e); }
        // Left/Right work the zoom row from its single stop, the way a slider
        // row behaves in a native menu.
        document.getElementById('zoom-reset').addEventListener('keydown', (e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')
                return;
            e.preventDefault();
            e.stopPropagation();
            setZoom(e.key === 'ArrowLeft' ? 'out' : 'in');
        });
    });
})();
