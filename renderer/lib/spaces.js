/**
 * Browser chrome — spaces: the toolbar's space button, the sidebar's name
 * header and row of avatars, and the list each of them opens. It knows which
 * space this window shows and which there are; the rest of the chrome asks here.
 *
 * Classic script, no bundler: it registers a factory on `window.Northstar` that
 * renderer.js calls before its init sequence (invariant 2); `init()` runs in it.
 *
 * `ctx` (from renderer.js):
 *   showSpaceTabs()              show the active space's tabs, hide the rest
 *   openCtxMenu(x, y, rows)
 *   commandHint(id)              a command's shortcut, for a menu row
 *   commandRows(ids)             a command's own menu rows
 *   spaceContextMenu(x, y, id)   a space's own menu
 *   newFolderInline()
 *   dialog                       { edit(id), create() }: renderer/lib/space-dialog.js
 */
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createSpaces = function createSpaces(ctx) {
        const { showSpaceTabs, openCtxMenu, commandHint, commandRows, spaceContextMenu, newFolderInline, dialog } = ctx;
        let active = '1';
        let spaces = []; // menus need the list without awaiting

        // The foot row holds every space, so it runs out of width. Long-press
        // expands it into a wrapping reorder grid (drag to set the order) and
        // scrolling over the row switches spaces — both as upstream does.
        function initSpaceRowGestures() {
            const row = document.getElementById('sb-workspaces');
            if (!row) return;
            let pressTimer = null;
            const armDrag = (on) => {
                for (const b of row.querySelectorAll('.sb-ws'))
                    b.draggable = on;
            };
            row.addEventListener('pointerdown', () => {
                clearTimeout(pressTimer);
                pressTimer = setTimeout(() => {
                    row.classList.add('reordering');
                    armDrag(true);
                }, 450);
            });
            for (const ev of ['pointerup', 'pointerleave', 'pointercancel'])
                row.addEventListener(ev, () => clearTimeout(pressTimer));
            // Click-away leaves the reorder grid.
            document.addEventListener('pointerdown', (e) => {
                if (row.classList.contains('reordering') && !row.contains(e.target)) {
                    row.classList.remove('reordering');
                    armDrag(false);
                }
            }, true);
            let wheelLock = 0;
            row.addEventListener('wheel', (e) => {
                e.preventDefault();
                const now = Date.now();
                if (now - wheelLock < 320) return;
                wheelLock = now;
                const ids = spaces.map(p => p.id);
                const at = ids.indexOf(String(active));
                if (at < 0 || ids.length < 2) return;
                const next = ids[(at + (e.deltaY > 0 ? 1 : -1) + ids.length) % ids.length];
                window.profiles.switch(next);
            }, { passive: false });
            // Drag to reorder while the grid is open.
            let dragId = null;
            row.addEventListener('dragstart', (e) => {
                const b = e.target.closest('.sb-ws');
                if (!b || !row.classList.contains('reordering')) return;
                dragId = b.dataset.space;
                e.dataTransfer.effectAllowed = 'move';
            });
            row.addEventListener('dragover', (e) => {
                if (!dragId) return;
                e.preventDefault();
                const over = e.target.closest('.sb-ws');
                const dragged = row.querySelector(`.sb-ws[data-space="${CSS.escape(dragId)}"]`);
                if (!over || !dragged || over === dragged) return;
                const rect = over.getBoundingClientRect();
                row.insertBefore(dragged, (e.clientX < rect.left + rect.width / 2) ? over : over.nextSibling);
            });
            row.addEventListener('drop', (e) => {
                e.preventDefault();
                if (!dragId) return;
                dragId = null;
                window.profiles.reorder([...row.querySelectorAll('.sb-ws')].map(b => b.dataset.space));
            });
        }

        /* The foot's space row shows AS MANY AS FIT, then how many it could
           not. It used to be a horizontal scroller with its scrollbar hidden,
           which meant that with nine spaces you saw four and reached the rest
           by dragging a 162px strip sideways with no scrollbar to grab — the
           worst way to do the thing the row exists for.

           The overflow chip opens the same list the space pill in the head
           opens, so every space is one click away instead of an unknown amount
           of scrolling. The ACTIVE space is always in the visible set, even if
           it would not have fitted, because the row's first job is showing
           where you are. */
        function fitSpaceRow(row, openList) {
            if (!row)
                return;
            const chip = row.querySelector('.sb-ws-more');
            const avatars = [...row.querySelectorAll('.sb-ws')];
            if (!avatars.length)
                return;
            // Measure with everything shown, or a previous run's hiding sticks.
            for (const a of avatars) a.style.display = '';
            if (chip) chip.style.display = 'none';
            const room = row.clientWidth;
            const GAP = 4;
            // Each avatar's own width: the active one is a wide pill with its
            // name, the rest are icons. Sizing every slot like the first (the
            // pill) hid a space that had room and showed a "+1" in its place.
            const widths = avatars.map(a => a.getBoundingClientRect().width);
            if (!room || !widths.some(Boolean))
                return;
            const total = widths.reduce((s, x) => s + x, 0) + GAP * (widths.length - 1);
            if (total <= room) {
                row.classList.remove('has-more');
                return;
            }
            // The active space always shows; the others fill what is left in
            // their order, leaving a slot for the chip.
            const icon = Math.min(...widths.filter(Boolean));
            const activeIdx = Math.max(0, avatars.findIndex(a => a.classList.contains('active')));
            const isVisible = new Set([activeIdx]);
            let used = widths[activeIdx] + GAP + icon;
            avatars.forEach((_, i) => {
                if (i === activeIdx || used + widths[i] + GAP > room) return;
                isVisible.add(i);
                used += widths[i] + GAP;
            });
            avatars.forEach((a, i) => { a.style.display = isVisible.has(i) ? '' : 'none'; });
            const hidden = avatars.length - isVisible.size;
            if (chip) {
                chip.style.display = '';
                chip.textContent = '+' + hidden;
                chip.title = hidden + (hidden === 1 ? ' more space' : ' more spaces');
                chip.onclick = (e) => { e.stopPropagation(); openList(chip); };
            }
            row.classList.add('has-more');
        }

        /* Re-fit when the row's width changes. Without this the row kept
           whatever count it computed on the last render, so dragging the
           sidebar narrower left three avatars in an 84px row — overflowing a
           container with overflow:hidden, which clips them away and reads as
           the foot losing its contents. The scroller this replaced had a
           ResizeObserver; dropping it was the regression. */
        function watchSpaceRow(row, openList) {
            if (!row || row.dataset.fitBound)
                return;
            row.dataset.fitBound = '1';
            try {
                new ResizeObserver(() => fitSpaceRow(row, openList)).observe(row);
            }
            catch (e) { window.northstarLog?.debug('renderer', 'watchSpaceRow: ' + e); }
        }

        function paintButton(current) {
            const btn = document.getElementById('profile-btn');
            const badge = document.getElementById('profile-badge');
            if (badge) {
                badge.classList.toggle('has-emoji', !!current.emoji);
                badge.classList.toggle('is-dot', !current.emoji);
                if (current.emoji && window.Northstar?.spaceGlyphs)
                    window.Northstar.spaceGlyphs.render(badge, current.emoji);
                else
                    badge.textContent = current.emoji || (current.name || 'P').charAt(0);
                badge.style.setProperty('--pf-color', current.color || '');
            }
            if (btn) {
                btn.title = `Space: ${current.name}`;
                btn.style.setProperty('--pf-color', current.color || ''); // the chip's tint
                const name = document.getElementById('profile-name');
                if (name) name.textContent = current.name || '';
            }
        }
        function paintHeader(current) {
            const header = document.getElementById('space-header');
            if (header) {
                const nameEl = document.getElementById('space-name');
                if (nameEl)
                    nameEl.textContent = current.name || 'Space';
                const badgeEl = document.getElementById('space-badge');
                if (badgeEl) {
                    badgeEl.classList.toggle('has-emoji', !!current.emoji);
                    badgeEl.classList.toggle('is-dot', !current.emoji);
                    if (window.Northstar?.spaceGlyphs)
                        window.Northstar.spaceGlyphs.render(badgeEl, current.emoji || '');
                    else
                        badgeEl.textContent = current.emoji || '';
                    badgeEl.style.setProperty('--pf-color', current.color || '');
                }
                header.title = current.name || 'Space';
            }
        }
        /** Avatar row: one per workspace, active one labelled. */
        function paintRow() {
            const wsRow = document.getElementById('sb-workspaces');
            if (!wsRow)
                return;
            /* Keep the "+N" chip: innerHTML = '' would delete it and
               fitSpaceRow would then have nothing to show the overflow
               with. It is re-appended after the avatars below. */
            const moreChip = wsRow.querySelector('.sb-ws-more');
            wsRow.innerHTML = '';
            for (const p of spaces) {
                const b = document.createElement('button');
                b.className = 'sb-ws' + (p.id === active ? ' active' : '');
                b.dataset.space = p.id;
                /* NOT draggable by default. It was unconditionally
                   draggable, so any click that moved a pixel started an
                   HTML5 drag — ghost image and all — on a control whose
                   job is to switch spaces. Dragging is armed only while
                   the long-press reorder grid is open (see
                   initSpaceRowGestures), which is the only time it means
                   anything. */
                b.draggable = false;
                b.title = p.name; // native hover label (survives foot overflow-scroll)
                // Every space keeps its emoji; inactive ones are greyed
                // out (CSS) rather than reduced to a dot.
                const avatar = document.createElement('span');
                avatar.className = 'profile-badge' + (p.emoji ? ' has-emoji' : ' is-dot');
                avatar.style.setProperty('--pf-color', p.color || '');
                // The emoji is drawn as its line icon (space-glyphs.js),
                // so the switcher wears the same ink as the gear beside it.
                if (p.emoji) {
                    if (window.Northstar?.spaceGlyphs) window.Northstar.spaceGlyphs.render(avatar, p.emoji);
                    else avatar.textContent = p.emoji;
                }
                b.appendChild(avatar);
                const name = document.createElement('span');
                name.className = 'sb-ws-name';
                name.textContent = p.name || '';
                b.appendChild(name);
                b.setAttribute('aria-label', p.name || 'Space');
                if (p.id === active) b.setAttribute('aria-current', 'true');
                b.addEventListener('click', () => { if (p.id !== active) window.profiles.switch(p.id); });
                b.addEventListener('dblclick', (e) => { e.preventDefault(); dialog.edit(p.id); });
                b.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    spaceContextMenu(e.clientX, e.clientY, p.id);
                });
                wsRow.appendChild(b);
            }
            if (moreChip)
                wsRow.appendChild(moreChip);
            // Fit after layout — clientWidth is 0 until the row is laid out.
            const openList = (chip) => openSpaceList(chip, false);
            requestAnimationFrame(() => fitSpaceRow(wsRow, openList));
            watchSpaceRow(wsRow, openList);
        }
        async function refresh() {
            let current = null, all = [];
            try { current = await window.profiles.current(); }
            catch (e) { window.northstarLog?.debug('renderer', 'refresh: ' + e); }
            try { all = (await window.profiles.list()) || []; }
            catch (e) { window.northstarLog?.debug('renderer', 'refresh: ' + e); }
            spaces = all;
            if (current) {
                // Restored tabs are tagged and filtered before this resolves, so
                // they get measured against the default workspace and all end up
                // hidden. Re-filter once the real one is known.
                const wsChanged = active !== current.id;
                active = current.id;
                if (wsChanged) showSpaceTabs();
                paintButton(current);
                paintHeader(current);
            }
            paintRow();
        }
        // The space pill at the top of the rail: switch spaces, or make one.
        // The same list the foot avatars offer, but named — which is what
        // you want when you have more spaces than you can recognise by icon.
        /* Every space, as a list. The head pill opens it downwards; the
           foot's "+N" overflow chip opens the same list upwards, so the two
           places that switch spaces answer identically. */
        function openSpaceList(btn, below = true) {
            const r = btn.getBoundingClientRect();
            const rows = [];
            for (const p of spaces) {
                // The active space carries a trailing check ICON (the
                // overlay draws it), not a "  ✓" glued onto the name.
                // Emoji in the icon column, the space's number as its
                // Ctrl+Alt+N switch shortcut (P2-6) for the first nine.
                const n = spaces.indexOf(p) + 1;
                rows.push([p.name,
                    () => { if (p.id !== active) window.profiles.switch(p.id); },
                    '', { checked: p.id === active, icon: p.emoji || '', accelerator: (n >= 1 && n <= 9 && p.id !== active) ? commandHint('selectSpace' + n) : undefined }]);
            }
            if (rows.length)
                rows.push(['sep']);
            rows.push(['Edit space…', () => dialog.edit(active)]);
            rows.push(['New space…', () => dialog.create()]);
            openCtxMenu(r.left, below ? r.bottom + 4 : r.top - 8, rows);
        }

        function init() {
            const btn = document.getElementById('profile-btn');
            initSpaceRowGestures();
            refresh();
            try { window.profiles.onChanged(refresh); }
            catch (e) { window.northstarLog?.debug('renderer', 'refresh: ' + e); }
            try { window.profiles.onForceSwitch((id) => window.profiles.switch(id)); }
            catch (e) { window.northstarLog?.debug('renderer', 'refresh: ' + e); }
            try {
                window.profiles.onSwitched((id) => {
                    active = String(id);
                    showSpaceTabs();
                    refresh();
                    // Essentials + bookmark bar reload via their own change events,
                    // which main re-emits on switch (they're per-workspace now).
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'refresh: ' + e); }
            // The toolbar's space button (top strip) is THE space switcher now
            // that the name header is hidden: it opens the same list the header
            // did — names, icons, Ctrl+Alt+N hints, rename, new space — and
            // right-click gives the space's own menu, as the foot avatar does.
            // (It used to open an older native-style "Workspace" menu.)
            if (btn) {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    btn.setAttribute('aria-expanded', 'true');
                    openSpaceList(btn, true);
                });
                btn.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    spaceContextMenu(e.clientX, e.clientY, active);
                });
            }
            document.getElementById('space-header')?.addEventListener('click', (e) => {
                const btn = e.currentTarget;
                btn.setAttribute('aria-expanded', 'true');
                openSpaceList(btn, true);
            });
            // Ctrl+Shift+M (P2-7): main routes the space-switcher shortcut here.
            try {
                window.profiles.onOpenSwitcher?.(() => {
                    // The space header is hidden, so anchor to the space icon
                    // that IS on screen: the toolbar's space button (top strip)
                    // or the active avatar in the sidebar's foot, which opens
                    // its menu upward.
                    const isVisible = (el) => !!el && el.getClientRects().length > 0;
                    const top = document.getElementById('profile-btn');
                    const foot = document.querySelector('#sb-workspaces .sb-ws.active') || document.getElementById('sb-workspaces');
                    const btn = isVisible(top) ? top : (isVisible(foot) ? foot : null);
                    if (btn) {
                        btn.setAttribute('aria-expanded', 'true');
                        openSpaceList(btn, btn === top);
                    }
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'onOpenSwitcher: ' + e); }
            // Right-click it and you get what you get on the space's avatar in
            // the foot — the pill is the space, so both surfaces of it answer
            // the same way.
            document.getElementById('space-header')?.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                spaceContextMenu(e.clientX, e.clientY, active);
            });
            // The foot "+" opens a menu rather than creating a space outright —
            // it's the create-anything affordance in the reference.
            document.getElementById('sb-add-ws')?.addEventListener('click', async (e) => {
                const r = e.currentTarget.getBoundingClientRect();
                const cmd = await commandRows(['newTab']);
                openCtxMenu(r.left, r.top - 8, [
                    ['New space…', () => dialog.create()],
                    ['New folder', () => newFolderInline()],
                    ['sep'],
                    cmd('newTab'),
                ]);
            });
            document.getElementById('sb-settings')?.addEventListener('click', () => {
                window.electronAPI.openSettingsTab();
            });
            // The sidebar-foot downloads button (#sb-downloads) is wired by
            // renderer/lib/downloads-button.js alongside the toolbar one. Keeping both in
            // one owner is what lets the auto-open / 5 s auto-close / progress ring
            // behave identically whichever button the layout is showing (P1-4).
        }

        return { init, active: () => active, list: () => spaces };
    };
})(window);
