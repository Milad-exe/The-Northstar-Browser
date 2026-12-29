/**
 * Browser chrome — the bookmark bar.
 *
 * Split out of renderer/renderer.js, which had grown to 4.4k lines in one
 * closure. Classic script, no bundler: it registers a factory on `window.Northstar`
 * that renderer.js calls with the handful of things it needs from the chrome's
 * shared state. Everything else — the bar's own DOM, its overflow dropdown, the
 * folder sub-panels and all the drag-and-drop — lives here.
 *
 * `ctx` (from renderer.js):
 *   bar, items, button the bookmark bar, its item row, and the ★ toolbar button
 *   currentUrl()       the address of the tab in view (read at call time)
 *   currentTitle()     its title
 *   activeTabIndex()   for "open in this tab"
 *   paintCachedFavicon, makeFolderIcon   shared chrome helpers
 *   onVisibilityChange(visible)          so the page view can be re-measured
 */
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    // Iconaut chevron-double-right.
    const MORE = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.25 5.52L12.05 11.35Q12.81 12 12.05 12.65L5.25 18.48M11.19 5.52L17.99 11.35Q18.75 12 17.99 12.65L11.19 18.48"/></svg>';
    root.Northstar.createBookmarkBar = function createBookmarkBar(ctx) {
        const bookmarkBar = ctx.bar;
        const bookmarkBarItems = ctx.items;
        const bookmarkBtn = ctx.button;
        const paintCachedFavicon = ctx.paintCachedFavicon;
        const makeFolderIcon = ctx.makeFolderIcon;
        // State that used to sit in renderer.js's shared block — it is only ever
        // touched from in here.
        let bookmarkBarVisible = !!ctx.initiallyVisible;
        let hasBookmarks = false;
        let renamingFolderId = null;
        let refreshSeq = 0;
        // Bookmark bar
        // ─────────────────────────────────────────────────────────────────────────
        // ── Folder bar click → floating folder WebContentsView ───────────────────
        async function openFolderPanel(btn, entry) {
            const rect = btn.getBoundingClientRect();
            try {
                await window.electronAPI.openFolderDropdown({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }, entry);
            }
            catch (e) { window.northstarLog?.debug('bookmark-bar', 'openFolderPanel: ' + e); }
        }
        // ── Drag and drop ─────────────────────────────────────────────────────────
        let dragSrcId = null;
        let dragSrcFolderId = null;
        let bmDragActive = false;
        let externDragId = null;
        let externLastTarget = null;
        // Spring-load state — folder opens after a hover delay during drag
        let springTimer = null;
        let springFolderId = null;
        let springOpen = false;
        function clearDragClasses() {
            document.querySelectorAll('.drag-into, .drop-before')
                .forEach(el => el.classList.remove('drag-into', 'drop-before'));
        }
        function clearSpring(closePanel = false) {
            if (springTimer) {
                clearTimeout(springTimer);
                springTimer = null;
            }
            springFolderId = null;
            if (closePanel && springOpen) {
                window.electronAPI.closeFolderDropdown();
                springOpen = false;
            }
        }
        // Prevent bookmark drags from bubbling to the tab bar's own dragover handler
        document.addEventListener('dragover', (e) => {
            if (!bmDragActive)
                return;
            if (!e.target.closest('#bookmark-bar'))
                e.stopPropagation();
        }, true);
        function makeDraggable(el, item, getAllFn) {
            el.draggable = true;
            el.addEventListener('dragstart', (e) => {
                dragSrcId = item.id;
                dragSrcFolderId = null;
                bmDragActive = true;
                el.classList.add('dragging');
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', item.id);
            });
            el.addEventListener('dragend', () => {
                dragSrcId = null;
                dragSrcFolderId = null;
                bmDragActive = false;
                el.classList.remove('dragging');
                clearDragClasses();
                clearSpring(true);
            });
            el.addEventListener('dragover', (e) => {
                if (!bmDragActive)
                    return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                clearDragClasses();
                if (item.type === 'folder') {
                    if (springOpen && springFolderId === item.id) {
                        el.classList.add('drag-into');
                    }
                    else {
                        el.classList.add('drop-before');
                        if (springFolderId !== item.id) {
                            clearSpring(false);
                            springFolderId = item.id;
                            springTimer = setTimeout(async () => {
                                springOpen = true;
                                el.classList.remove('drop-before');
                                el.classList.add('drag-into');
                                const rect = el.getBoundingClientRect();
                                try {
                                    await window.electronAPI.openFolderDropdown({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }, item, { dragging: true });
                                }
                                catch (e) { window.northstarLog?.debug('bookmark-bar', 'makeDraggable: ' + e); }
                            }, 500);
                        }
                    }
                }
                else {
                    el.classList.add('drop-before');
                }
            });
            el.addEventListener('dragleave', () => {
                clearDragClasses();
                if (item.type === 'folder' && springFolderId === item.id)
                    clearSpring(false);
            });
            el.addEventListener('drop', async (e) => {
                e.preventDefault();
                clearDragClasses();
                const wasSpringOpen = springOpen;
                clearSpring(true);
                if (!dragSrcId || dragSrcId === item.id)
                    return;
                if (dragSrcFolderId) {
                    await window.browserBookmarks.moveOutOfFolder(dragSrcId, dragSrcFolderId, item.id);
                }
                else if (item.type === 'folder' && wasSpringOpen) {
                    await window.browserBookmarks.moveIntoFolder(dragSrcId, item.id);
                }
                else {
                    const all = getAllFn();
                    const ids = all.map(b => b.id);
                    const from = ids.indexOf(dragSrcId);
                    const to = ids.indexOf(item.id);
                    if (from === -1 || to === -1)
                        return;
                    ids.splice(from, 1);
                    ids.splice(to, 0, dragSrcId);
                    await window.browserBookmarks.reorder(ids);
                }
            });
        }
        // ── Extern drag (from folder dropdown to bookmark bar) ────────────────────
        window.electronAPI.onExternBookmarkDragStart((id, folderId) => {
            dragSrcId = id;
            dragSrcFolderId = folderId;
            bmDragActive = true;
            externDragId = id;
            externLastTarget = null;
        });
        window.electronAPI.onExternBookmarkDragPosition((x, y) => {
            if (!externDragId)
                return;
            clearDragClasses();
            const el = document.elementFromPoint(x, y);
            const barItem = el?.closest('.bookmark-bar-item, .bookmark-bar-divider');
            if (barItem) {
                externLastTarget = barItem;
                barItem.classList.add(barItem.classList.contains('bookmark-bar-folder') ? 'drag-into' : 'drop-before');
            }
            else {
                externLastTarget = null;
            }
        });
        window.electronAPI.onExternBookmarkDragEnd(async () => {
            if (!externDragId)
                return;
            const srcId = dragSrcId, srcFolder = dragSrcFolderId, target = externLastTarget;
            dragSrcId = null;
            dragSrcFolderId = null;
            bmDragActive = false;
            externDragId = null;
            externLastTarget = null;
            clearDragClasses();
            clearSpring(true);
            if (!target || !srcId)
                return;
            const targetId = target.dataset.id;
            if (!targetId || targetId === srcId)
                return;
            // Target is a bar item
            if (target.classList.contains('bookmark-bar-folder')) {
                await window.browserBookmarks.moveIntoFolder(srcId, targetId);
            }
            else if (srcFolder) {
                await window.browserBookmarks.moveOutOfFolder(srcId, srcFolder, targetId);
            }
            else {
                const all = await window.browserBookmarks.getAll();
                const ids = all.map(b => b.id);
                const from = ids.indexOf(srcId), to = ids.indexOf(targetId);
                if (from !== -1 && to !== -1) {
                    ids.splice(from, 1);
                    ids.splice(to, 0, srcId);
                    await window.browserBookmarks.reorder(ids);
                }
            }
        });
        // ── Bar item builder ──────────────────────────────────────────────────────
        function makeBarElement(entry, bookmarks) {
            if (entry.type === 'divider') {
                const el = document.createElement('div');
                el.className = 'bookmark-bar-divider';
                el.dataset.id = entry.id;
                makeDraggable(el, entry, () => bookmarks);
                el.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    window.browserBookmarks.showBarContextMenu({ type: 'divider', id: entry.id });
                });
                return el;
            }
            const btn = document.createElement('button');
            btn.dataset.id = entry.id;
            if (entry.type === 'folder') {
                btn.className = 'bookmark-bar-item bookmark-bar-folder';
                btn.title = entry.title || 'Folder';
                btn.appendChild(makeFolderIcon('bookmark-folder-icon'));
                const label = document.createElement('span');
                label.className = 'bookmark-bar-label';
                label.textContent = entry.title || 'Folder';
                btn.appendChild(label);
                btn.insertAdjacentHTML('beforeend', '<svg class="bookmark-bar-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 9l7 7 7-7"/></svg>');
                btn.addEventListener('click', () => openFolderPanel(btn, entry));
            }
            else {
                btn.className = 'bookmark-bar-item';
                btn.title = entry.title || entry.url;
                const img = document.createElement('img');
                img.className = 'bookmark-bar-favicon';
                btn.appendChild(img);
                paintCachedFavicon(img, entry.url);
                const label = document.createElement('span');
                label.className = 'bookmark-bar-label';
                try {
                    label.textContent = entry.title || new URL(entry.url).hostname;
                }
                catch {
                    label.textContent = entry.url;
                }
                btn.appendChild(label);
                // NOTE: this listener used to sit behind a dangling `if
                // (entry.profile)` (the statement it guarded was deleted years
                // ago), so clicking an ordinary bookmark in the bar did nothing
                // at all — only container-tagged ones worked.
                btn.addEventListener('click', () => {
                    if (entry.profile)
                        window.tab.openInContainer(entry.profile, entry.url);
                    else
                        window.tab.loadUrl(ctx.activeTabIndex(), entry.url);
                });
                btn.addEventListener('auxclick', (e) => {
                    if (e.button !== 1)
                        return;
                    e.preventDefault();
                    window.browserBookmarks.openInNewTab(entry.url, false);
                });
            }
            btn.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                window.browserBookmarks.showBarContextMenu({ type: entry.type, id: entry.id, url: entry.url, title: entry.title });
            });
            makeDraggable(btn, entry, () => bookmarks);
            return btn;
        }
        // ── Bar render ────────────────────────────────────────────────────────────
        function reportChromeHeight() {
            const showBar = bookmarkBarVisible && hasBookmarks;
            bookmarkBar.classList.toggle('hidden', !showBar);
            // Measured, not hardcoded: this number offsets the page view, so a
            // constant that drifted from .bookmark-bar's height (30 here, 34 in
            // CSS, 28 in the docs) left the page sitting above its own card.
            let h = showBar ? Math.round(bookmarkBar.getBoundingClientRect().height) : 0;
            /* The notice bar shares this strip, so it shares the measurement.
               Reported from here because there is exactly ONE number the main
               process offsets the page by — a second reporter would race this
               one and whichever spoke last would win. renderer.js calls
               reportHeight() when a notice appears or goes. */
            const notice = document.getElementById('notice-bar');
            if (notice && !notice.classList.contains('hidden'))
                h += Math.round(notice.getBoundingClientRect().height);
            // (The Alt menu bar is not counted: it lies over the top row
            // rather than pushing the page down — styles.css .menu-bar.)
            window.electronAPI.reportChromeHeight(h);
        }
        reportChromeHeight();
        async function refreshBookmarkBar() {
            if (renamingFolderId)
                return;
            bookmarkBarItems.innerHTML = '';
            if (!bookmarkBarVisible) {
                hasBookmarks = false;
                reportChromeHeight();
                return;
            }
            const seq = ++refreshSeq;
            let bookmarks = [];
            try {
                bookmarks = await window.browserBookmarks.getAll();
            }
            catch (e) { window.northstarLog?.debug('bookmark-bar', 'refreshBookmarkBar: ' + e); }
            if (seq !== refreshSeq)
                return; // stale — a newer refresh started
            hasBookmarks = bookmarks.length > 0;
            reportChromeHeight();
            if (!hasBookmarks)
                return;
            const rendered = [];
            bookmarks.forEach(entry => {
                const el = makeBarElement(entry, bookmarks);
                bookmarkBarItems.appendChild(el);
                rendered.push({ el, entry });
            });
            // Overflow detection: hide items that don't fit and add a "» N" button
            requestAnimationFrame(() => {
                const barRight = bookmarkBarItems.getBoundingClientRect().right;
                const OVERFLOW_W = 40;
                const anyOverflow = rendered.some(r => r.el.getBoundingClientRect().right > barRight);
                if (!anyOverflow)
                    return;
                let overflowStart = -1;
                for (let i = 0; i < rendered.length; i++) {
                    if (rendered[i].el.getBoundingClientRect().right > barRight - OVERFLOW_W) {
                        overflowStart = i;
                        break;
                    }
                }
                if (overflowStart !== -1) {
                    for (let i = overflowStart; i < rendered.length; i++)
                        rendered[i].el.style.display = 'none';
                    const hidden = rendered.slice(overflowStart).map(r => r.entry);
                    const count = hidden.filter(e => e.type !== 'divider').length;
                    const more = document.createElement('button');
                    more.className = 'bookmark-bar-item bookmark-bar-more';
                    more.innerHTML = MORE;
                    more.append(String(count));
                    more.title = `${count} more`;
                    // Opened as a folder is, in its own view: anything drawn in
                    // this document sits beneath the page's native view. The id
                    // is ipc/folder-dropdown.js BAR_ROOT, the bar itself.
                    more.addEventListener('click', () => openFolderPanel(more, {
                        id: '__root__', title: window.Northstar?.i18n?.t('menu.bookmarks') || 'Bookmarks', children: hidden,
                    }));
                    bookmarkBarItems.appendChild(more);
                }
            });
        }
        // ── Bar context menu events ───────────────────────────────────────────────
        bookmarkBar.addEventListener('contextmenu', (e) => {
            if (e.target.closest('.bookmark-bar-item, .bookmark-bar-divider'))
                return;
            e.preventDefault();
            window.browserBookmarks.showBarContextMenu({ type: 'bar-bg' });
        });
        bookmarkBar.addEventListener('dragover', (e) => {
            if (!bmDragActive || !dragSrcFolderId)
                return;
            if (e.target.closest('.bookmark-bar-item, .bookmark-bar-divider'))
                return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
        });
        bookmarkBar.addEventListener('drop', async (e) => {
            if (!dragSrcId || !dragSrcFolderId)
                return;
            if (e.target.closest('.bookmark-bar-item, .bookmark-bar-divider'))
                return;
            e.preventDefault();
            await window.browserBookmarks.moveOutOfFolder(dragSrcId, dragSrcFolderId, null);
        });
        new ResizeObserver(() => { if (bookmarkBarVisible && hasBookmarks)
            refreshBookmarkBar(); })
            .observe(bookmarkBarItems);
        // ── Bookmark ★ button ─────────────────────────────────────────────────────
        async function updateBookmarkBtn(url) {
            if (!url || url === 'newtab' || url.startsWith('file://')) {
                bookmarkBtn.classList.remove('bookmarked');
                return;
            }
            try {
                const has = await window.browserBookmarks.has(url);
                bookmarkBtn.classList.toggle('bookmarked', has);
            }
            catch (e) { window.northstarLog?.debug('bookmark-bar', 'updateBookmarkBtn: ' + e); }
        }
        bookmarkBtn.addEventListener('click', async () => {
            if (!ctx.currentUrl() || ctx.currentUrl() === 'newtab' || ctx.currentUrl().startsWith('file://'))
                return;
            const rect = bookmarkBtn.getBoundingClientRect();
            let hasObj = false, bkmkTitle = ctx.currentTitle() || ctx.currentUrl(), bkmkId = null;
            try {
                const all = await window.browserBookmarks.getAll();
                const existing = all.find(b => b.type === 'bookmark' && b.url === ctx.currentUrl());
                if (existing) {
                    hasObj = true;
                    bkmkTitle = existing.title || existing.url;
                    bkmkId = existing.id;
                }
            }
            catch (e) { window.northstarLog?.debug('bookmark-bar', 'updateBookmarkBtn: ' + e); }
            await window.electronAPI.toggleBookmarkPrompt({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }, ctx.currentUrl(), bkmkTitle, hasObj, bkmkId);
        });
        // ── Bookmark bar event wiring ─────────────────────────────────────────────
        function initBookmarkBar() {
            window.electronAPI.onBookmarkAddPrompt(() => {
                if (!ctx.currentUrl() || ctx.currentUrl() === 'newtab' || ctx.currentUrl().startsWith('file://'))
                    return;
                const rect = bookmarkBtn.getBoundingClientRect();
                window.electronAPI.openBookmarkPrompt({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }, ctx.currentUrl(), ctx.currentTitle(), false, null);
            });
            window.electronAPI.onBookmarkEditPrompt(({ id, url, title }) => {
                const rect = bookmarkBtn.getBoundingClientRect();
                window.electronAPI.openBookmarkPrompt({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }, url, title, true, id);
            });
            window.electronAPI.onBookmarkFolderRename(({ id, title }) => {
                const rect = bookmarkBtn.getBoundingClientRect();
                window.electronAPI.openBookmarkPrompt({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }, null, title, true, id, 'folder-rename');
            });
            window.electronAPI.onBookmarkNewFolderPrompt(async () => {
                window.electronAPI.closeFolderDropdown();
                const id = await window.browserBookmarks.addFolder('New Folder');
                await refreshBookmarkBar();
                startInlineBarRename(id, 'New Folder');
            });
            window.electronAPI.onToggleBookmarkBar(() => {
                bookmarkBarVisible = !bookmarkBarVisible;
                window.northstarSettings.set('bookmarkBarVisible', bookmarkBarVisible);
                refreshBookmarkBar();
            });
            window.browserBookmarks.onChanged(() => { refreshBookmarkBar(); updateBookmarkBtn(ctx.currentUrl()); });
            window.electronAPI.onBookmarkPromptClosed(() => updateBookmarkBtn(ctx.currentUrl()));
            refreshBookmarkBar();
        }
        /** Inline rename for a folder label directly in the bookmark bar. */
        function startInlineBarRename(folderId, defaultName) {
            const btn = bookmarkBarItems.querySelector(`[data-id="${folderId}"]`);
            if (!btn)
                return;
            const label = btn.querySelector('.bookmark-bar-label');
            if (!label)
                return;
            renamingFolderId = folderId;
            label.style.display = 'none';
            const input = document.createElement('input');
            input.className = 'bookmark-bar-rename-input';
            input.value = defaultName || '';
            input.size = Math.max((defaultName || '').length, 8);
            btn.appendChild(input);
            btn.addEventListener('click', (e) => e.stopPropagation(), { capture: true, once: true });
            // The keyboard is with the page (the menu handed it back): without this
            // the name was typed into the page, and the bar waited on it for good.
            try { window.tabsUI.focusChrome(); } catch (e) { window.northstarLog?.debug('bookmark-bar', 'startInlineBarRename: ' + e); }
            // Now, not next frame: chrome that gets the keyboard with no field in
            // focus passes it straight on to the page (renderer.js).
            input.focus(); input.select();
            let done = false;
            async function commit() {
                if (done)
                    return;
                done = true;
                const name = input.value.trim() || 'New Folder';
                renamingFolderId = null;
                await window.browserBookmarks.updateById(folderId, { title: name });
            }
            function cancel() {
                if (done)
                    return;
                done = true;
                renamingFolderId = null;
                input.removeEventListener('blur', commit);
                refreshBookmarkBar();
            }
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    commit();
                }
                if (e.key === 'Escape') {
                    e.preventDefault();
                    cancel();
                }
            });
            input.addEventListener('blur', commit, { once: true });
        }
        return { init: initBookmarkBar, updateButton: updateBookmarkBtn, isVisible: () => bookmarkBarVisible, reportHeight: reportChromeHeight };
    };
})(typeof window !== 'undefined' ? window : globalThis);
