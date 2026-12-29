"use strict";
// IIFE: compiled as a classic <script>; the wrapper keeps this page's
// top-level names out of the shared global scope.
//
// Management panel: each row pins/unpins the extension to the toolbar,
// toggles it, opens options, or removes it. Extensions are RUN by clicking
// their pinned toolbar icon — the row itself never activates, so aiming for a
// control can't accidentally open a popup. The footer links to the Web Store.
(() => {
    const translate = (key, fallback) => {
        try { const v = window.Northstar?.i18n?.t(key); return (v && v !== key) ? v : fallback; }
        catch (e) { return fallback; }
    };
    try {
        window.Northstar.i18n.init(window.northstarI18n?.getSync() || (window.northstarSettings?.getSync() || {}).i18n || {});
        window.Northstar.i18n.apply(document);
    }
    catch (e) { window.northstarLog?.debug('extpanel', 'i18n: ' + e); }
    const listEl = document.getElementById('list');
    const PIN_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M9.68 2.05L14.32 2.05A2.16 2.16 0 0 1 16.48 4.21L16.48 6.21C16.48 7.18 14.54 7.07 14.54 8.26L14.54 9.34C14.54 11.28 18.64 11.61 18.64 13.77L18.64 14.99Q18.64 16.2 17.43 16.2L6.58 16.2Q5.36 16.2 5.36 14.99L5.36 13.77C5.36 11.61 9.46 11.28 9.46 9.34L9.46 8.26C9.46 7.07 7.52 7.18 7.52 6.21L7.52 4.21A2.16 2.16 0 0 1 9.68 2.05Z"/><path d="M12 16.2L12 21.17M9.68 2.05L14.32 2.05A2.16 2.16 0 0 1 16.48 4.21L16.48 6.21C16.48 7.18 14.54 7.07 14.54 8.26L14.54 9.34C14.54 11.28 18.64 11.61 18.64 13.77L18.64 15.2Q18.64 16.2 17.64 16.2L6.36 16.2Q5.36 16.2 5.36 15.2L5.36 13.77C5.36 11.61 9.46 11.28 9.46 9.34L9.46 8.26C9.46 7.07 7.52 7.18 7.52 6.21L7.52 4.21A2.16 2.16 0 0 1 9.68 2.05Z"/></svg>`;
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            window.extPanel.close();
        }
    });
    function render(items) {
        listEl.textContent = '';
        if (!items || items.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'surface-empty';
            const t = document.createElement('div');
            t.className = 'empty-title';
            t.textContent = translate('ext.empty', 'No extensions yet');
            const h = document.createElement('div');
            h.className = 'empty-hint';
            h.textContent = translate('ext.emptyHint', 'Installed extensions are managed here.');
            empty.append(t, h);
            listEl.appendChild(empty);
            return;
        }
        for (const ext of items) {
            const row = document.createElement('div');
            row.className = 'surface-row ext-row';
            row.title = ext.description || ext.name;
            const icon = document.createElement('div');
            icon.className = 'ext-icon';
            if (ext.icon) {
                const img = document.createElement('img');
                img.src = ext.icon;
                img.className = 'ext-icon-img';
                if (!ext.enabled)
                    img.style.filter = 'grayscale(1) opacity(0.5)';
                icon.appendChild(img);
            }
            else {
                icon.classList.add('ext-icon-blank');
            }
            row.appendChild(icon);
            const meta = document.createElement('div');
            meta.className = 'ext-meta';
            const name = document.createElement('div');
            name.className = 'ext-name' + (ext.enabled ? '' : ' is-off');
            name.textContent = ext.name;
            const versionEl = document.createElement('div');
            versionEl.className = 'ext-sub';
            // Waiting for a restart says only that: after the version it was
            // cut off in the narrow row, and it is what the user needs to know.
            versionEl.textContent = ext.pending
                ? translate('ext.pending', 'Runs after a restart')
                : 'v' + (ext.version || '?')
                    + (ext.enabled ? '' : ' · off')
                    + (ext.pinned ? '' : ' · unpinned');
            meta.appendChild(name);
            meta.appendChild(versionEl);
            row.appendChild(meta);
            const control = (el, handler) => {
                el.addEventListener('click', (e) => { e.stopPropagation(); handler(); });
                return el;
            };
            // Pin / unpin — a real 26px button so it's an easy, unambiguous target.
            const pinBtn = document.createElement('button');
            pinBtn.className = 'surface-icon-btn ext-pin' + (ext.pinned ? ' is-pinned' : '');
            pinBtn.title = ext.pinned ? translate('ext.unpin', 'Pinned to the toolbar — click to unpin') : translate('ext.pin', 'Pin to the toolbar');
            pinBtn.innerHTML = PIN_SVG;
            control(pinBtn, () => window.extPanel.setPinned(ext.id, !ext.pinned));
            row.appendChild(pinBtn);
            if (ext.optionsUrl && ext.enabled) {
                const opts = document.createElement('button');
                opts.className = 'surface-icon-btn';
                opts.title = translate('ext.options', 'Extension options');
                opts.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M8.89 6.61Q9.45 6.28 9.49 5.63L9.57 4.12Q9.68 2.12 11.68 2.12L12.32 2.12Q14.32 2.12 14.43 4.12L14.51 5.63Q14.55 6.28 15.12 6.61L15.12 6.61Q15.68 6.93 16.26 6.64L17.61 5.96Q19.4 5.06 20.4 6.79L20.72 7.33Q21.72 9.06 20.05 10.15L18.78 10.98Q18.23 11.34 18.23 12L18.23 12Q18.23 12.66 18.78 13.02L20.05 13.85Q21.72 14.94 20.72 16.67L20.4 17.21Q19.4 18.94 17.61 18.04L16.26 17.36Q15.68 17.07 15.12 17.4L15.12 17.4Q14.55 17.72 14.51 18.37L14.43 19.88Q14.32 21.88 12.32 21.88L11.68 21.88Q9.68 21.88 9.57 19.88L9.49 18.37Q9.45 17.72 8.89 17.4L8.89 17.4Q8.32 17.07 7.74 17.36L6.39 18.04Q4.6 18.94 3.6 17.21L3.28 16.67Q2.28 14.94 3.95 13.85L5.22 13.02Q5.77 12.66 5.77 12L5.77 12Q5.77 11.34 5.22 10.98L3.95 10.15Q2.28 9.06 3.28 7.33L3.6 6.79Q4.6 5.06 6.39 5.96L7.74 6.64Q8.32 6.93 8.89 6.61ZM8.87 12A3.13 3.13 0 1 1 15.13 12A3.13 3.13 0 1 1 8.87 12Z"/><path d="M8.89 6.61Q9.45 6.28 9.49 5.63L9.57 4.12Q9.68 2.12 11.68 2.12L12.32 2.12Q14.32 2.12 14.43 4.12L14.51 5.63Q14.55 6.28 15.12 6.61L15.12 6.61Q15.68 6.93 16.26 6.64L17.61 5.96Q19.4 5.06 20.4 6.79L20.72 7.33Q21.72 9.06 20.05 10.15L18.78 10.98Q18.23 11.34 18.23 12L18.23 12Q18.23 12.66 18.78 13.02L20.05 13.85Q21.72 14.94 20.72 16.67L20.4 17.21Q19.4 18.94 17.61 18.04L16.26 17.36Q15.68 17.07 15.12 17.4L15.12 17.4Q14.55 17.72 14.51 18.37L14.43 19.88Q14.32 21.88 12.32 21.88L11.68 21.88Q9.68 21.88 9.57 19.88L9.49 18.37Q9.45 17.72 8.89 17.4L8.89 17.4Q8.32 17.07 7.74 17.36L6.39 18.04Q4.6 18.94 3.6 17.21L3.28 16.67Q2.28 14.94 3.95 13.85L5.22 13.02Q5.77 12.66 5.77 12L5.77 12Q5.77 11.34 5.22 10.98L3.95 10.15Q2.28 9.06 3.28 7.33L3.6 6.79Q4.6 5.06 6.39 5.96L7.74 6.64Q8.32 6.93 8.89 6.61ZM8.87 12a3.13 3.13 0 1 0 6.26 0a3.13 3.13 0 1 0 -6.26 0z"/></svg>';
                control(opts, () => window.extPanel.openOptions(ext.id));
                row.appendChild(opts);
            }
            // The shared switch (ui.css), so an extension's on/off looks and
            // behaves like every other switch in the browser — and unlike the
            // <div> it replaces, the keyboard can reach and announce it.
            const toggle = document.createElement('label');
            toggle.className = 'toggle';
            toggle.title = ext.enabled ? translate('ext.disable', 'Disable') : translate('ext.enable', 'Enable');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = !!ext.enabled;
            box.setAttribute('aria-label', ext.name);
            const track = document.createElement('span');
            track.className = 'switch-track';
            toggle.append(box, track);
            box.addEventListener('change', async () => {
                await window.extPanel.setEnabled(ext.id, box.checked);
                refresh();
            });
            row.appendChild(toggle);
            const rm = document.createElement('button');
            rm.className = 'surface-icon-btn ext-remove';
            rm.title = translate('ext.remove', 'Remove extension');
            rm.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
            control(rm, async () => { await window.extPanel.remove(ext.id); refresh(); });
            row.appendChild(rm);
            listEl.appendChild(row);
        }
    }
    // DevTools-panel extensions have no DevTools frontend to live in, so their
    // panels are listed here and open in the side panel instead.
    function renderDevtools(panels) {
        if (!panels || !panels.length)
            return;
        const head = document.createElement('div');
        head.className = 'surface-label';
        head.textContent = translate('ext.devtoolsPanels', 'DevTools panels');
        listEl.appendChild(head);
        for (const p of panels) {
            const row = document.createElement('button');
            row.className = 'surface-row dt-row';
            row.title = `Open “${p.title}” from ${p.extensionName || p.extensionId}`;
            const meta = document.createElement('div');
            meta.className = 'ext-meta';
            const name = document.createElement('div');
            name.className = 'ext-name';
            name.textContent = p.title;
            const sub = document.createElement('div');
            sub.className = 'ext-sub';
            sub.textContent = p.extensionName || p.extensionId;
            meta.appendChild(name);
            meta.appendChild(sub);
            row.appendChild(meta);
            const arrow = document.createElement('span');
            arrow.className = 'ext-arrow';
            arrow.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8.22 5.52L15.02 11.35Q15.78 12 15.02 12.65L8.22 18.48"/></svg>';
            row.appendChild(arrow);
            row.addEventListener('click', () => {
                window.extPanel.openDevtoolsPanel(p.id);
                window.extPanel.close();
            });
            listEl.appendChild(row);
        }
    }
    // The panel's height is decided by main BEFORE this content exists, from a
    // fixed per-row estimate — which clipped the last row as soon as rows of
    // different heights (the DevTools section) appeared. Measure what actually
    // rendered and let main resize to fit.
    function syncHeight() {
        try {
            const panel = document.getElementById('panel');
            const list = document.getElementById('list');
            if (!panel || !list || !window.extPanel.setHeight)
                return;
            // #panel is h-screen + overflow-hidden, so its own scrollHeight can
            // never exceed the current view height — measuring it just reports
            // back the size we already have. #list is the scrolling element, so
            // the height we want is the chrome around it plus its full content.
            const chromeH = panel.clientHeight - list.clientHeight;
            window.extPanel.setHeight(Math.ceil(chromeH + list.scrollHeight));
        }
        catch (e) { window.northstarLog?.debug('panel', 'syncHeight: ' + e); }
    }
    // render() clears the list, so the devtools section is always appended after
    // it — never on its own.
    async function appendDevtools() {
        try {
            renderDevtools(await window.extPanel.devtoolsPanels());
        }
        catch (e) { window.northstarLog?.debug('panel', 'appendDevtools: ' + e); }
        syncHeight();
    }
    async function refresh() {
        try {
            render(await window.extPanel.list());
        }
        catch (e) { window.northstarLog?.debug('panel', 'refresh: ' + e); }
        await appendDevtools();
    }
    window.extPanel.onData((items) => { render(items); appendDevtools(); });
    document.getElementById('close-btn').addEventListener('click', () => window.extPanel.close());
    document.getElementById('store-link').addEventListener('click', (e) => {
        e.preventDefault();
        window.extPanel.openStore();
        window.extPanel.close();
    });
    // Rows here are not activatable — the controls inside them are — so Tab
    // walks the controls and only Escape is wired at the panel level.
    window.Northstar?.keys?.rows(document, { selector: '.dt-row, #store-link', typeahead: false });
    refresh();
})();
// Overlay enter/exit motion (P1-6): fade the card in on show, play the close
// fade on hide then let main hide the view. No-ops cleanly if the bits are
// missing (card stays visible), and collapses under reduced motion.
(function () {
    try {
        var card = document.getElementById('panel');
        var surfaceAnim = window.Northstar && window.Northstar.surfaceAnim;
        if (card && surfaceAnim && window.overlayAnim) {
            window.overlayAnim.onEnter(function () { surfaceAnim.enterCard(card); });
            window.overlayAnim.onLeave(function () { surfaceAnim.exitCard(card, function () { window.overlayAnim.leaveDone(); }); });
        }
    }
    catch (e) { /* animation is non-essential */ }
})();
