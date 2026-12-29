// tab folders in the strip: their headers, menu, dragging, and which tabs go under them
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createFolders = function createFolders(ctx) {
        const {
            tabBar, tabsContainer, folderState, activeTab, reportTabOrder, sideTabs, spacesUi, ctxMenu, strip,
            indicators,
        } = ctx;
        const { stripOrder: stripOrderLib, inlineRename } = window.Northstar;
        const FOLDER_DEFS =
            '<defs><linearGradient id="fg" x1="0" y1="0" x2="0" y2="1">' +
            '<stop offset="0" stop-color="var(--folder-sheen)"/>' +
            '<stop offset="1" stop-color="var(--folder-fill)"/></linearGradient></defs>';
        const FOLDER_SVG_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">';
        const FOLDER_GLYPH = {
            closed: FOLDER_SVG_OPEN + FOLDER_DEFS + '<path fill="url(#fg)" stroke="none" fill-rule="evenodd" d="M2.05 5.62Q2.05 3.62 4.05 3.62L7.18 3.62Q8.86 3.62 9.9 4.93L9.9 4.93Q10.95 6.24 12.63 6.24L19.95 6.24Q21.95 6.24 21.95 8.24L21.95 18.37Q21.95 20.37 19.95 20.37L4.05 20.37Q2.05 20.37 2.05 18.37Z"/><path d="M2.05 5.62Q2.05 3.62 4.05 3.62L7.18 3.62Q8.86 3.62 9.9 4.93L9.9 4.93Q10.95 6.24 12.63 6.24L19.95 6.24Q21.95 6.24 21.95 8.24L21.95 18.37Q21.95 20.37 19.95 20.37L4.05 20.37Q2.05 20.37 2.05 18.37Z"/></svg>',
            open: FOLDER_SVG_OPEN + FOLDER_DEFS + '<path fill="url(#fg)" stroke="none" fill-rule="evenodd" d="M5.1 19.33Q3.1 19.33 3.56 17.38L4.73 12.38Q5.19 10.43 7.19 10.43L18.9 10.43Q20.9 10.43 20.44 12.38L19.27 17.38Q18.81 19.33 16.81 19.33Z"/><path d="M5.1 19.33Q3.1 19.33 3.56 17.38L4.73 12.38Q5.19 10.43 7.19 10.43L18.9 10.43Q20.9 10.43 20.44 12.38L19.27 17.38Q18.81 19.33 16.81 19.33ZM5.19 10.43L5.19 5.99Q5.19 4.15 7.03 4.15L7.18 4.15Q8.86 4.15 9.9 5.46L9.9 5.46Q10.95 6.77 12.63 6.77L19.07 6.77Q20.9 6.77 20.9 8.6L20.9 10.43"/></svg>',
        };
        function setFolderIcon(el, f) {
            if (f.icon) { el.innerHTML = ''; el.textContent = f.icon; return; }
            el.textContent = '';
            el.innerHTML = f.collapsed ? FOLDER_GLYPH.closed : FOLDER_GLYPH.open;
        }
        function makeFolderHeader(f) {
            const h = document.createElement('div');
            h.className = 'folder-header';
            h.dataset.folder = f.id;
            h.tabIndex = 0;
            h.setAttribute('role', 'button');
            h.setAttribute('aria-expanded', String(!f.collapsed));
            h.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    window.folders.toggle(f.id);
                }
                else if (e.key === 'F2') {
                    e.preventDefault();
                    inlineRename.folder(h, f.id);
                }
            });
            h.innerHTML = '<span class="folder-icon">📁</span><span class="folder-name"></span><span class="folder-count" aria-hidden="true"></span><button class="folder-del" title="Ungroup (keeps the tabs)" aria-label="Ungroup folder, keeping its tabs"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg></button>';
            h.addEventListener('click', (e) => {
                if (h.classList.contains('renaming') || e.target.closest('.folder-del')) return;
                if (h.dataset.suppressClick) return; // a drag just ended here
                window.folders.toggle(f.id);
            });
            h.addEventListener('dblclick', (e) => { e.preventDefault(); inlineRename.folder(h, f.id); });
            h.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); showFolderMenu(e.clientX, e.clientY, f.id); });
            // a small threshold so a click still toggles the folder
            h.addEventListener('pointerdown', (e) => {
                if (e.button !== 0 || h.classList.contains('renaming') || e.target.closest('.folder-del')) return;
                const startY = e.clientY, startX = e.clientX;
                const original = folderState.folders.map(x => x.id);
                let dragging = false;
                // hold over another folder to nest it, drop between folders to reorder
                // kept by id, a re-render would lose the element
                let nestId = null, nestTimer = null, nestOverId = null;
                let lastX = e.clientX, lastY = e.clientY;
                const vertical = sideTabs();
                const clearNest = () => {
                    nestId = null; nestOverId = null;
                    clearTimeout(nestTimer); nestTimer = null;
                    tabsContainer.querySelectorAll('.folder-header.drop-target').forEach(x => x.classList.remove('drop-target'));
                };
                const onMove = (ev) => {
                    lastX = ev.clientX; lastY = ev.clientY;
                    if (!dragging) {
                        // works for the top strip and the sidebar
                        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
                        dragging = true;
                        h.classList.add('folder-dragging');
                        document.documentElement.classList.add('tab-dragging');
                    }
                    const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('.folder-header');
                    const overId = (over && over.dataset.folder !== f.id) ? over.dataset.folder : null;
                    if (overId) {
                        if (overId !== nestOverId) {
                            clearNest();
                            nestOverId = overId;
                            nestTimer = setTimeout(() => {
                                nestId = overId;
                                document.querySelector(`.folder-header[data-folder="${CSS.escape(overId)}"]`)?.classList.add('drop-target');
                            }, 400);
                        }
                    }
                    else clearNest();
                };
                const finish = (commit) => {
                    document.removeEventListener('pointermove', onMove);
                    document.removeEventListener('pointerup', onUp);
                    document.removeEventListener('keydown', onKey, true);
                    document.documentElement.classList.remove('tab-dragging');
                    h.classList.remove('folder-dragging');
                    const nestTarget = (commit && dragging && nestId && nestId !== f.id) ? nestId : null;
                    clearNest();
                    if (!dragging) return;
                    if (commit && nestTarget) {
                        try { window.folders.reparent(f.id, nestTarget); }
                        catch (e) { window.northstarLog?.debug('renderer', 'reparent: ' + e); }
                    }
                    else if (commit) {
                        const sibs = [...tabsContainer.querySelectorAll('.folder-header')]
                            .filter(el => el.dataset.folder !== f.id);
                        let beforeId = null;
                        for (const el of sibs) {
                            const r = el.getBoundingClientRect();
                            const mid = vertical ? r.top + r.height / 2 : r.left + r.width / 2;
                            if ((vertical ? lastY : lastX) < mid) { beforeId = el.dataset.folder; break; }
                        }
                        const ids = folderState.folders.map(x => x.id).filter(id => id !== f.id);
                        ids.splice(beforeId ? ids.indexOf(beforeId) : ids.length, 0, f.id);
                        if (ids.join() !== original.join()) window.folders.reorder(ids);
                    }
                    // a click fires after the drag, ignore it
                    h.dataset.suppressClick = '1';
                    setTimeout(() => { delete h.dataset.suppressClick; }, 0);
                };
                const onUp = () => finish(true);
                const onKey = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); finish(false); } };
                document.addEventListener('pointermove', onMove);
                document.addEventListener('pointerup', onUp);
                document.addEventListener('keydown', onKey, true);
            });
            h.querySelector('.folder-del').addEventListener('click', (e) => { e.stopPropagation(); window.folders.remove(f.id); });
            return h;
        }
        function showFolderMenu(x, y, id) {
            const spaceRows = spacesUi.list()
                .filter(p => String(p.id) !== String(spacesUi.active()))
                .map(p => [p.name, () => window.folders.move(id, p.id), '', p.emoji ? { icon: p.emoji } : { glyph: 'spaces' }]);
            // includes nested folders
            const folderAndChildren = (fid) => [fid, ...folderState.folders.filter(f => f.parent === fid).flatMap(f => folderAndChildren(f.id))];
            const tree = folderAndChildren(id);
            const members = [...folderState.assign].filter(([, fid]) => tree.includes(fid)).map(([i]) => i);
            const removeAll = () => {
                for (const i of members) { try { window.tab.remove(i); } catch (e) { window.northstarLog?.debug('renderer', 'delete folder: ' + e); } }
                for (const fid of tree) window.folders.remove(fid);
            };
            ctxMenu.open(x, y, [
                ['Rename folder…', () => { const h = tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(id)}"]`); if (h) inlineRename.folder(h, id); }],
                ['Change icon…', () => { const h = tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(id)}"]`); const r = h ? h.getBoundingClientRect() : { right: x, top: y }; ctxMenu.pickEmoji(r.right + 4, r.top, (e) => window.folders.icon(id, e)); }],
                ['sep'],
                ['New subfolder…', async () => {
                    const sub = await window.folders.create('New Folder', id);
                    if (sub) setTimeout(() => {
                        const h = tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(sub)}"]`);
                        if (h) inlineRename.folder(h, sub);
                    }, 160);
                }],
                ['Unload all tabs', () => { for (const i of members) window.tab.unload(i); },
                    '', { disabled: !members.some(i => i !== activeTab()) }],
                ['sep'],
                ...(spaceRows.length ? [['Change space', spaceRows], ['sep']] : []),
                ['Ungroup (keep tabs)', () => window.folders.remove(id)],
                // closes every tab in it, so ask first
                ['Delete folder', members.length ? [
                    [`Close ${members.length} ${members.length === 1 ? 'tab' : 'tabs'} and delete`, removeAll, 'danger'],
                ] : removeAll],
            ]);
        }
        async function newFolderInline() {
            let id = null;
            try { id = await window.folders.create('New Folder'); } catch (e) { window.northstarLog?.debug('renderer', 'newFolderInline: ' + e); }
            if (id) setTimeout(() => { const h = tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(id)}"]`); if (h) inlineRename.folder(h, id); }, 140);
        }
        function layoutFolders() {
            if (!tabsContainer) return;
            const folders = folderState.folders;
            const validIds = new Set(folders.map(f => f.id));
            tabsContainer.querySelectorAll('.folder-header').forEach(h => { if (!validIds.has(h.dataset.folder)) h.remove(); });
            tabsContainer.querySelectorAll('.tab-button.in-folder').forEach(b => b.classList.remove('in-folder', 'folder-collapsed'));
            const pinned = [...tabsContainer.querySelectorAll('.tab-button.pinned')];
            const normal = [...tabsContainer.querySelectorAll('.tab-button:not(.pinned)')];
            const grouped = new Set();
            // appending moves the existing nodes, nothing gets recreated
            const frag = document.createDocumentFragment();
            for (const btn of pinned) frag.appendChild(btn);
            const membersOf = stripOrderLib.bucketByFolder(normal, folderState.assign);
            const childrenByParent = stripOrderLib.childrenByParent(folders);
            let walkedAnyFolder = false;
            // parents first, so each child ends up right under its parent
            const walk = (parentId, depth, hidden) => {
                for (const f of childrenByParent.get(parentId) || []) {
                    walkedAnyFolder = true;
                    let header = tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(f.id)}"]`) || makeFolderHeader(f);
                    header.classList.toggle('collapsed', !!f.collapsed);
                    header.classList.toggle('folder-collapsed', hidden);
                    header.style.setProperty('--depth', String(depth));
                    setFolderIcon(header.querySelector('.folder-icon'), f);
                    if (!header.classList.contains('renaming')) header.querySelector('.folder-name').textContent = f.name || 'Folder';
                    frag.appendChild(header);
                    let count = 0;
                    let anyActive = false;
                    let lastShown = null;
                    for (const btn of membersOf.get(f.id) || []) {
                        btn.classList.add('in-folder');
                        btn.classList.remove('folder-last');
                        btn.style.setProperty('--depth', String(depth + 1));
                        if (hidden || f.collapsed) btn.classList.add('folder-collapsed');
                        if (btn.classList.contains('active')) anyActive = true;
                        frag.appendChild(btn);
                        grouped.add(btn);
                        // only counts tabs you can actually see in it
                        if (!btn.classList.contains('ws-hidden') && !btn.classList.contains('is-essential')) {
                            count++;
                            lastShown = btn;
                        }
                    }
                    // CSS can't do this, :last-child also counts hidden tabs
                    lastShown?.classList.add('folder-last');
                    header.classList.toggle('has-open-members', !!lastShown && !f.collapsed && !hidden);
                    // top strip only, for when the active tab is in this folder
                    header.classList.toggle('has-active-member', anyActive);
                    const countEl = header.querySelector('.folder-count');
                    if (countEl) {
                        countEl.textContent = count ? String(count) : '';
                        countEl.classList.toggle('hidden', !count);
                    }
                    walk(f.id, depth + 1, hidden || !!f.collapsed);
                }
            };
            walk(null, 0, false);
            // the headers are new, so their speaker icons have to be drawn again
            if (walkedAnyFolder) queueMicrotask(indicators.syncFolderSound);
            const actions = document.getElementById('tab-actions');
            if (actions) {
                // can't be inside #tabs-container, it would scroll away
                const spacer = document.getElementById('tab-drag-spacer');
                const before = sideTabs() ? spacer.nextElementSibling : spacer;
                if (before !== actions && actions.nextElementSibling !== before)
                    tabBar.insertBefore(actions, before);
                // a line between what you keep and what's just open
                const kept = folders.length > 0 || pinned.length > 0;
                const rule = tabsContainer.querySelector('.run-divider');
                if (sideTabs() && kept && normal.some(b => !grouped.has(b)))
                    frag.appendChild(rule || Object.assign(document.createElement('div'), { className: 'run-divider' }));
                else rule?.remove();
            }
            for (const btn of normal) if (!grouped.has(btn)) frag.appendChild(btn);
            tabsContainer.appendChild(frag);
            reportTabOrder();
            // this changes which tabs are compact, so all widths have to be worked out again
            strip.updateWidths();
            setTimeout(strip.updateScrollShadows, 20);
        }
        return { layout: layoutFolders, newInline: newFolderInline };
    };
})(window);
