// dragging a tab: reorder, put it in a folder, split the view or move it to another window
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createTabDrag = function createTabDrag(ctx) {
        const { tabUrls, tabBar, tabsContainer, folderState, folders, stripOrder, sideTabs } = ctx;
        // ms. at 420 almost every reorder ended up opening a split view
        const SPLIT_DWELL_MS = 1200;
        const TEAR_MARGIN = 34;
        let activeTabDrag = null; // { cancel } while dragging a tab

        function getDragAfterElement(container, coord, pinned = false) {
            // pinned tabs only reorder among themselves
            // coord: x in the top strip, y in the sidebar
            const sel = pinned ? '.tab-button.pinned:not(.dragging)'
                : '.tab-button:not(.pinned):not(.dragging)';
            const vertical = sideTabs();
            return [...container.querySelectorAll(sel)].reduce((closest, child) => {
                const r = child.getBoundingClientRect();
                const offset = vertical ? coord - r.top - r.height / 2 : coord - r.left - r.width / 2;
                return (offset < 0 && offset > closest.offset) ? { offset, element: child } : closest;
            }, { offset: Number.NEGATIVE_INFINITY }).element;
        }
        // right under an open folder's header, or between two of its tabs
        // after its last tab doesn't count, otherwise you couldn't drag a tab out
        function folderAtSlot(btn) {
            const isVisible = (el) => el && el.offsetParent !== null;
            const step = (el, dir) => {
                let s = dir < 0 ? el.previousElementSibling : el.nextElementSibling;
                while (s && (!isVisible(s) || s === btn)) s = dir < 0 ? s.previousElementSibling : s.nextElementSibling;
                return s;
            };
            const folderOf = (el) => {
                if (!el) return null;
                if (el.classList.contains('folder-header')) return el.dataset.folder;
                if (el.classList.contains('in-folder')) return folderState.assign.get(+el.dataset.index) || null;
                return null;
            };
            const prev = step(btn, -1), next = step(btn, 1);
            if (prev?.classList.contains('folder-header'))
                return prev.classList.contains('collapsed') ? null : prev.dataset.folder;
            const f = folderOf(prev);
            return f && folderOf(next) === f ? f : null;
        }
        function placeDraggedTab(btn, x) {
            const pinned = btn.classList.contains('pinned');
            const after = getDragAfterElement(tabsContainer, x, pinned);
            if (pinned) {
                const firstUnpinned = [...tabsContainer.querySelectorAll('.tab-button')]
                    .find(b => b !== btn && !b.classList.contains('pinned'));
                tabsContainer.insertBefore(btn, after ?? firstUnpinned ?? null);
            }
            else if (after == null) {
                tabsContainer.appendChild(btn);
            }
            else {
                tabsContainer.insertBefore(btn, after);
            }
        }
        // so a tab can get from one end of a long strip to the other
        let edgeScrollDir = 0;
        let edgeScrollTimer = null;
        function edgeAutoScroll(x, y = null) {
            const r = tabsContainer.getBoundingClientRect();
            const vertical = sideTabs();
            const c = vertical ? (y ?? x) : x;
            const dir = vertical
                ? (c < r.top + 24 ? -1 : (c > r.bottom - 24 ? 1 : 0))
                : (c < r.left + 24 ? -1 : (c > r.right - 24 ? 1 : 0));
            if (dir === edgeScrollDir)
                return;
            edgeScrollDir = dir;
            clearInterval(edgeScrollTimer);
            edgeScrollTimer = null;
            if (dir)
                edgeScrollTimer = setInterval(() => {
                    if (sideTabs())
                        tabsContainer.scrollTop += dir * 12;
                    else
                        tabsContainer.scrollLeft += dir * 12;
                }, 16);
        }
        function stopEdgeScroll() {
            edgeScrollDir = 0;
            clearInterval(edgeScrollTimer);
            edgeScrollTimer = null;
        }
        // nothing moves until the button is released: inside the strip it reorders, outside it
        // moves to another window or opens a new one
        // Escape puts everything back
        function start(btn, index, e, pinnedGlance) {
            const idxNum = parseInt(index);
            const startX = e.clientX, startY = e.clientY;
            let mode = 'idle'; // 'idle' or 'drag'
            let outside = false; // pointer is outside the strip
            let savedOrder = null; // DOM order at the start, for cancelling
            let dropFolder = undefined; // folder under the cursor, null = none, undefined = not tracked yet
            let splitTarget = null;
            let frozen = false; // paused while the pointer rests
            let previewOrder = null; // the order from before the pause
            let lastMoveAt = Date.now(), lastPX = e.clientX, lastPY = e.clientY;
            let dwellTimer = null;
            let springId = null, springTimer = null; // opens a collapsed folder you hold over
            const clearSplitTarget = () => {
                splitTarget = null;
                tabsContainer.querySelectorAll('.tab-button.split-target')
                    .forEach(b => b.classList.remove('split-target'));
            };
            const restoreOrder = () => {
                if (!savedOrder)
                    return;
                // the tab may have been closed mid-drag, don't add it back
                for (const el of savedOrder)
                    if (el.isConnected)
                        tabsContainer.appendChild(el);
            };
            // the dragged tab is always under the cursor, so there's nothing to hit-test while moving
            // once it stops the real order comes back and the tab below can be split with
            const onDwell = () => {
                if (mode !== 'drag' || outside || Date.now() - lastMoveAt < SPLIT_DWELL_MS)
                    return;
                if (!frozen) {
                    frozen = true;
                    // a drop w/o a split still has to land here
                    previewOrder = [...tabsContainer.querySelectorAll('.tab-button')];
                    restoreOrder();
                }
                const over = document.elementFromPoint(lastPX, lastPY)?.closest?.('.tab-button');
                const idx = (over && over !== btn && !over.classList.contains('ws-hidden'))
                    ? parseInt(over.dataset.index) : null;
                if (idx === splitTarget)
                    return;
                clearSplitTarget();
                if (idx !== null) {
                    splitTarget = idx;
                    over.classList.add('split-target');
                }
            };
            const onMove = (ev) => {
                if (mode === 'drag' && Math.hypot(ev.clientX - lastPX, ev.clientY - lastPY) > 3) {
                    lastMoveAt = Date.now();
                    if (frozen || splitTarget !== null) {
                        frozen = false;
                        previewOrder = null;
                        clearSplitTarget();
                    }
                }
                lastPX = ev.clientX;
                lastPY = ev.clientY;
                if (mode === 'idle' && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 5) {
                    mode = 'drag';
                    savedOrder = [...tabsContainer.querySelectorAll('.tab-button')];
                    btn.classList.add('dragging');
                    document.documentElement.classList.add('tab-dragging'); // stops text selection
                    // main raises the window under the cursor and shows the split drop zones
                    window.dragdrop.dragTrack?.(true, idxNum);
                    activeTabDrag = { cancel: () => finish(false, true) };
                    dwellTimer = setInterval(onDwell, 90);
                }
                if (mode !== 'drag')
                    return;
                const barR = tabBar.getBoundingClientRect();
                const out = ev.clientY < barR.top - TEAR_MARGIN || ev.clientY > barR.bottom + TEAR_MARGIN
                    || ev.clientX < -TEAR_MARGIN || ev.clientX > window.innerWidth + TEAR_MARGIN;
                if (out !== outside) {
                    outside = out;
                    btn.classList.toggle('drag-outside', out);
                }
                if (out) {
                    stopEdgeScroll();
                    clearSplitTarget();
                    return;
                }
                edgeAutoScroll(ev.clientX, ev.clientY);
                placeDraggedTab(btn, sideTabs() ? ev.clientY : ev.clientX);
                // the dragged tab has pointer-events: none, so this finds what's under it
                if (!btn.classList.contains('pinned')) {
                    const el = document.elementFromPoint(ev.clientX, ev.clientY);
                    const folderHeader = el?.closest?.('.folder-header');
                    const memberTab = el?.closest?.('.tab-button.in-folder');
                    dropFolder = folderHeader ? folderHeader.dataset.folder
                        : (memberTab && memberTab !== btn) ? (folderState.assign.get(+memberTab.dataset.index) || null)
                        : folderAtSlot(btn);
                    tabsContainer.querySelectorAll('.folder-header.drop-target').forEach(h => h.classList.remove('drop-target'));
                    if (dropFolder) tabsContainer.querySelector(`.folder-header[data-folder="${CSS.escape(dropFolder)}"]`)?.classList.add('drop-target');
                    // hold over a collapsed folder to open it
                    const overFolder = folderHeader?.dataset.folder || null;
                    if (overFolder !== springId) {
                        springId = overFolder;
                        clearTimeout(springTimer); springTimer = null;
                        const f = overFolder && folderState.folders.find(x => x.id === overFolder);
                        if (f && f.collapsed)
                            springTimer = setTimeout(() => {
                                if (springId === overFolder) window.folders.toggle(overFolder);
                            }, 550);
                    }
                }
            };
            const cleanup = () => {
                document.removeEventListener('pointermove', onMove);
                document.removeEventListener('pointerup', onUp);
                document.removeEventListener('pointercancel', onCancel);
                document.removeEventListener('keydown', onKey, true);
                document.documentElement.classList.remove('tab-dragging');
                btn.classList.remove('dragging', 'drag-outside');
                clearSplitTarget();
                clearInterval(dwellTimer);
                clearTimeout(springTimer);
                stopEdgeScroll();
                activeTabDrag = null;
                window.dragdrop.dragTrack?.(false);
            };
            // handled = dropped somewhere else already, e.g. on the page to split
            const finish = async (drop, handled) => {
                const wasMode = mode, wasOutside = outside, wasSplit = splitTarget;
                cleanup();
                if (handled) {
                    if (wasMode === 'drag')
                        restoreOrder();
                    return;
                }
                if (wasMode === 'drag' && wasSplit !== null && drop) {
                    restoreOrder(); // a split doesn't reorder
                    window.tabsUI.split(wasSplit, 'right');
                    return;
                }
                if (wasMode !== 'drag') {
                    if (pinnedGlance) {
                        const u = tabUrls.get(parseInt(index)) || await window.tab.getTabUrl(index);
                        if (u) { try { window.glance.open(u); } catch (e) { window.northstarLog?.debug('renderer', 'finish: ' + e); } }
                    }
                    return;
                }
                if (!drop) {
                    restoreOrder();
                    return;
                }
                if (!wasOutside) {
                    // released while it was paused, so use the order from before
                    if (previewOrder) {
                        for (const el of previewOrder)
                            if (el.isConnected) tabsContainer.appendChild(el);
                        previewOrder = null;
                    }
                    tabsContainer.querySelectorAll('.folder-header.drop-target').forEach(h => h.classList.remove('drop-target'));
                    // update the folder first, otherwise the tab jumps back in and out again
                    const idxN = parseInt(index);
                    const cur = folderState.assign.get(idxN) || null;
                    const next = dropFolder === undefined ? cur : (dropFolder || null);
                    if (cur !== next) {
                        if (next) folderState.assign.set(idxN, next);
                        else folderState.assign.delete(idxN);
                    }
                    folders.layout();
                    const ordered = stripOrder();
                    if (ordered.length)
                        window.tab.reorder(ordered);
                    if (cur !== next) { try { window.folders.assign(idxN, next); } catch (e) { window.northstarLog?.debug('renderer', 'finish: ' + e); } }
                    return;
                }
                // main decides: split, move to another window or open a new one
                const res = await window.dragdrop.drop(index);
                if (res === 'none' || res === 'window-moved' || res === 'split')
                    restoreOrder();
            };
            const onUp = () => finish(true);
            const onCancel = () => finish(false);
            const onKey = (ev) => { if (ev.key === 'Escape') {
                ev.stopPropagation();
                finish(false);
            } };
            document.addEventListener('pointermove', onMove);
            document.addEventListener('pointerup', onUp);
            document.addEventListener('pointercancel', onCancel);
            document.addEventListener('keydown', onKey, true);
        }
        return { start, cancel: () => activeTabDrag?.cancel() };
    };
})(window);
