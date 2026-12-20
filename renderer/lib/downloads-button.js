/**
 * Browser chrome — the downloads buttons and their panel.
 *
 * One owner for BOTH download buttons: the toolbar one (top mode) and the
 * sidebar-foot one (side mode, the default). Whichever the layout shows is
 * where the panel anchors (P1-4).
 *
 * Split out of renderer/renderer.js. Classic script, no bundler: it registers
 * a factory on `window.Northstar` that renderer.js calls before its init
 * sequence (CLAUDE.md invariant 2); `init()` runs in that sequence. It needs
 * nothing from the chrome's shared state, so `ctx` is empty.
 */
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createDownloadsButton = function createDownloadsButton(ctx) {
        function init() {
            // One owner for BOTH download buttons — the toolbar one (top mode) and
            // the sidebar-foot one (side mode, the default). Whichever the layout
            // shows is where the panel anchors (P1-4).
            const btns = ['downloads-btn', 'sb-downloads']
                .map(id => document.getElementById(id)).filter(Boolean);
            if (!btns.length || !window.downloads)
                return;
            let panelOpen = false;
            // A partial panel (auto-opened by a new download) closes itself after
            // 5 s; a full panel (opened by a click / Ctrl+J) never does.
            let autoCloseArmed = false;
            let autoCloseTimer = null;
            let pointerOverButton = false;
            let panelHovered = false;
            const seen = new Set(); // download ids seen → a new id means "auto-open"
            // A screen reader must never have the panel yanked out from under it
            // (Chrome's rule for any accessibility mode). Read once at startup.
            let a11yOn = false;
            try { a11yOn = !!window.downloads.a11y?.(); }
            catch (e) { a11yOn = false; }
            const AUTO_CLOSE_MS = 5000;
            const visibleBtn = () => btns.find(b => b.offsetParent !== null) || btns[0];
            // Before the first download the button is hidden (zero rect), so
            // Ctrl+J anchors the panel to the menu button instead.
            const panelAnchor = () => {
                const btn = visibleBtn();
                const el = btn && btn.offsetParent !== null ? btn : (document.getElementById('menu-btn') || btn);
                const r = el.getBoundingClientRect();
                return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
            };
            // Progress ring: determinate from aggregate bytes, indeterminate (a
            // spinning arc) when any in-flight item has no content-length.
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
                // Never while a screen reader is on, or while the pointer is over a
                // button or the panel — the partial panel waits for you to leave.
                if (!autoCloseArmed || a11yOn || pointerOverButton || panelHovered)
                    return;
                autoCloseTimer = setTimeout(() => {
                    if (panelOpen && autoCloseArmed)
                        window.downloads.closePanel();
                }, AUTO_CLOSE_MS);
            }
            async function togglePanel({ auto = false } = {}) {
                const open = await window.downloads.togglePanel(panelAnchor());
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
            // A click / Ctrl+J opens full mode (all session downloads), which never
            // auto-closes. The button is hidden until the first download.
            // Ctrl+J opens it even before the first download — the panel says
            // "No downloads yet" — rather than the key silently doing nothing.
            async function openManual() {
                if (panelOpen && !autoCloseArmed)
                    return; // already up in full mode → the click is a toggle-close handled below
                await togglePanel({ auto: false });
            }
            // A new download pops the partial panel and starts the 5 s countdown.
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
            // The panel view reports its own hover (it is a separate WebContentsView,
            // so the chrome can't see the pointer enter it) — pauses the countdown.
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
                // Pulse ends → mark completion so the user notices the finished file
                if (item && item.state === 'completed' && !panelOpen)
                    for (const b of btns)
                        b.classList.add('has-new');
                // A newly-started download opens the partial panel within this tick,
                // right after syncButton reveals the button (P1-4, box 28).
                if (item && item.state === 'progressing' && !seen.has(item.id)) {
                    seen.add(item.id);
                    openPartial();
                }
            });
            // Close the panel on clicks outside either button (chrome or page).
            window.addEventListener('click', (e) => {
                if (panelOpen && !btns.some(b => b.contains(e.target)))
                    window.downloads.closePanel();
            });
            if (window.contentInteraction) {
                window.contentInteraction.onClicked(() => { if (panelOpen)
                    window.downloads.closePanel(); });
            }
            // Restore button state for downloads started earlier in the session.
            window.downloads.getAll().then((items) => {
                for (const it of items) seen.add(it.id); // don't auto-open on restore
                syncButton(items);
            }).catch(() => { });
        }
        return { init };
    };
})(typeof window !== 'undefined' ? window : globalThis);
