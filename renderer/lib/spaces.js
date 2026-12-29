// the space button, the space name and icons in the sidebar, and their menus
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createSpaces = function createSpaces(ctx) {
        const { showSpaceTabs, openCtxMenu, commandHint, commandRows, spaceContextMenu, newFolderInline, dialog } = ctx;
        let active = '1';
        let spaces = []; // cached, menus need it right away

        // long press opens a grid you can reorder, scrolling over the row switches spaces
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

        // shows as many as fit plus a "+N" button for the rest
        // the active space is always shown
        function fitSpaceRow(row, openList) {
            if (!row)
                return;
            const chip = row.querySelector('.sb-ws-more');
            const avatars = [...row.querySelectorAll('.sb-ws')];
            if (!avatars.length)
                return;
            // show all of them first, some may still be hidden from last time
            for (const a of avatars) a.style.display = '';
            if (chip) chip.style.display = 'none';
            const room = row.clientWidth;
            const GAP = 4;
            // measure each one, the active one is wider since it shows the name
            const widths = avatars.map(a => a.getBoundingClientRect().width);
            if (!room || !widths.some(Boolean))
                return;
            const total = widths.reduce((s, x) => s + x, 0) + GAP * (widths.length - 1);
            if (total <= room) {
                row.classList.remove('has-more');
                return;
            }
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

        // fit again when the sidebar is resized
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
                btn.style.setProperty('--pf-color', current.color || '');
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
        function paintRow() {
            const wsRow = document.getElementById('sb-workspaces');
            if (!wsRow)
                return;
            // innerHTML = '' would remove the "+N" button, so keep it and add it back below
            const moreChip = wsRow.querySelector('.sb-ws-more');
            wsRow.innerHTML = '';
            for (const p of spaces) {
                const b = document.createElement('button');
                b.className = 'sb-ws' + (p.id === active ? ' active' : '');
                b.dataset.space = p.id;
                // only while the reorder grid is open, otherwise a sloppy click starts a drag
                b.draggable = false;
                b.title = p.name;
                const avatar = document.createElement('span');
                avatar.className = 'profile-badge' + (p.emoji ? ' has-emoji' : ' is-dot');
                avatar.style.setProperty('--pf-color', p.color || '');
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
            // has no width until it has been laid out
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
                // restored tabs were filtered before we knew the real space, so filter again
                const wsChanged = active !== current.id;
                active = current.id;
                if (wsChanged) showSpaceTabs();
                paintButton(current);
                paintHeader(current);
            }
            paintRow();
        }
        // below = false opens it upwards, for the "+N" button at the bottom
        function openSpaceList(btn, below = true) {
            const r = btn.getBoundingClientRect();
            const rows = [];
            for (const p of spaces) {
                // the first nine have a Ctrl+Alt+N shortcut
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
                    // main sends their change events after a switch
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'refresh: ' + e); }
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
            // Ctrl+Shift+M
            try {
                window.profiles.onOpenSwitcher?.(() => {
                    // open it at whichever space icon is visible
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
            document.getElementById('space-header')?.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                spaceContextMenu(e.clientX, e.clientY, active);
            });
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
        }

        return { init, active: () => active, list: () => spaces };
    };
})(window);
