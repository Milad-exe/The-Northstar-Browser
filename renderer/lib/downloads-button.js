// there are two buttons, one in the toolbar and one at the bottom of the sidebar, and the
// panel opens at the visible one
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createDownloadsButton = function createDownloadsButton(ctx) {
        function init() {
            const btns = ['downloads-btn', 'sb-downloads']
                .map(id => document.getElementById(id)).filter(Boolean);
            if (!btns.length || !window.downloads)
                return;
            let panelOpen = false;
            // only a panel that opened by itself closes again (after 5 s), one you opened stays
            let autoCloseArmed = false;
            let autoCloseTimer = null;
            let pointerOverButton = false;
            let panelHovered = false;
            const seen = new Set(); // ids we know, a new one opens the panel
            // never auto-close with a screen reader on
            let a11yOn = false;
            try { a11yOn = !!window.downloads.a11y?.(); }
            catch (e) { a11yOn = false; }
            const AUTO_CLOSE_MS = 5000;
            const visibleBtn = () => btns.find(b => b.offsetParent !== null) || btns[0];
            // the button is hidden until the first download, so use the menu button
            const panelAnchor = () => {
                const btn = visibleBtn();
                const el = btn && btn.offsetParent !== null ? btn : (document.getElementById('menu-btn') || btn);
                const r = el.getBoundingClientRect();
                return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
            };
            // spins when one of the downloads has no content-length
            function ringFor(b, prog) {
                if (!prog.length) {
                    b.classList.remove('dl-active', 'dl-indeterminate');
                    b.style.removeProperty('--dl-progress');
                    return;
                }
                const indeterminate = prog.some(i => !(i.totalBytes > 0));
                b.classList.add('dl-active');
                b.classList.toggle('dl-indeterminate', indeterminate);
                if (!indeterminate) {
                    const recv = prog.reduce((s, i) => s + (i.receivedBytes || 0), 0);
                    const tot = prog.reduce((s, i) => s + (i.totalBytes || 0), 0);
                    b.style.setProperty('--dl-progress', tot ? Math.min(1, recv / tot) : 0);
                }
            }
            function syncButton(items) {
                const prog = items.filter(i => i.state === 'progressing');
                for (const b of btns) {
                    b.classList.toggle('hidden', items.length === 0);
                    b.classList.toggle('downloading', prog.length > 0);
                    b.title = prog.length > 0 ? `Downloads — ${prog.length} in progress` : 'Downloads';
                    ringFor(b, prog);
                }
            }
            function armAutoClose() {
                clearTimeout(autoCloseTimer);
                // wait until the pointer has left the button and the panel
                if (!autoCloseArmed || a11yOn || pointerOverButton || panelHovered)
                    return;
                autoCloseTimer = setTimeout(() => {
                    if (panelOpen && autoCloseArmed)
                        window.downloads.closePanel();
                }, AUTO_CLOSE_MS);
            }
            async function togglePanel({ auto = false, stay = false } = {}) {
                const open = await window.downloads.togglePanel(panelAnchor(), { auto, stay });
                panelOpen = open;
                for (const b of btns) {
                    b.classList.toggle('active', open);
                    if (open)
                        b.classList.remove('has-new');
                }
                autoCloseArmed = open && auto;
                if (open)
                    armAutoClose();
                else
                    clearTimeout(autoCloseTimer);
            }
            // stays open until you close it. with no downloads yet the panel says so
            async function openManual() {
                await togglePanel({ stay: true });
            }
            async function openPartial() {
                if (btns.every(b => b.classList.contains('hidden')))
                    return;
                if (panelOpen) { autoCloseArmed = true; armAutoClose(); return; }
                await togglePanel({ auto: true });
            }
            for (const b of btns) {
                b.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (panelOpen) { window.downloads.closePanel(); return; }
                    togglePanel({ auto: false });
                });
                b.addEventListener('mouseenter', () => { pointerOverButton = true; clearTimeout(autoCloseTimer); });
                b.addEventListener('mouseleave', () => { pointerOverButton = false; armAutoClose(); });
            }
            window.downloads.onShortcut?.(() => openManual());
            // the panel is its own view, so it has to report hovering itself
            window.downloads.onPanelHover?.((hovered) => {
                panelHovered = !!hovered;
                if (panelHovered)
                    clearTimeout(autoCloseTimer);
                else
                    armAutoClose();
            });
            window.downloads.onPanelClosed(() => {
                panelOpen = false;
                autoCloseArmed = false;
                clearTimeout(autoCloseTimer);
                for (const b of btns)
                    b.classList.remove('active');
            });
            window.downloads.onChanged(async (item) => {
                const items = await window.downloads.getAll();
                syncButton(items);
                if (item && item.state === 'completed' && !panelOpen)
                    for (const b of btns)
                        b.classList.add('has-new');
                if (item && item.state === 'progressing' && !seen.has(item.id)) {
                    seen.add(item.id);
                    openPartial();
                }
            });
            // downloads from before this window opened
            window.downloads.getAll().then((items) => {
                for (const it of items) seen.add(it.id); // don't open the panel for these
                syncButton(items);
            }).catch(() => { });
        }
        return { init };
    };
})(typeof window !== 'undefined' ? window : globalThis);
