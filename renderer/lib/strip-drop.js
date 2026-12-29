// dropping links and files on the tabs
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createStripDrop = function createStripDrop(ctx) {
        const { tabBar, tabsContainer, folderState, addressBar, sideTabs } = ctx;
        function init() {
            // called from main (executeJavaScript) when a tab from another window is dropped
            // here, x = px from the left
            // returns the tab index to insert after, -1 = first, null = last
            window.__tabDropIndex = (x) => {
                // it lands on the top of the sidebar, where x means nothing
                if (sideTabs()) return null;
                const btns = [...tabsContainer.querySelectorAll('.tab-button')];
                if (!btns.length)
                    return null;
                let after = null; // null = before the first tab
                for (const b of btns) {
                    const r = b.getBoundingClientRect();
                    if (x >= r.left + r.width / 2)
                        after = b;
                    else
                        break;
                }
                // dropped tabs aren't pinned, so keep them after the pinned ones
                const lastPinned = btns.filter(b => b.classList.contains('pinned')).pop();
                if (lastPinned && (!after || after.classList.contains('pinned')))
                    after = lastPinned;
                if (!after)
                    return -1;
                return parseInt(after.dataset.index);
            };
            function dropUrls(dataTransfer) {
                const out = [];
                for (const f of (dataTransfer.files || [])) {
                    const p = window.urlUtils?.getPathForFile?.(f) || '';
                    if (p) out.push('file:///' + encodeURI(p.replace(/\\/g, '/').replace(/^\/+/, '')));
                }
                if (out.length) return out;
                const uriList = dataTransfer.getData('text/uri-list');
                const first = uriList && uriList.split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith('#'));
                if (first) return [addressBar.navigable(first)];
                const text = (dataTransfer.getData('text/plain') || '').trim();
                if (text && isNaN(text)) return [addressBar.navigable(text)];
                return [];
            }
            // middle of a tab = load into it, anywhere else = the gap between two tabs
            // a gap inside an open folder joins the folder
            const dropLine = document.createElement('div');
            dropLine.className = 'tab-drop-line';
            dropLine.setAttribute('aria-hidden', 'true');
            tabBar.appendChild(dropLine);
            let dropTargetBtn = null;
            const isShown = (el) => el.offsetParent !== null && !el.classList.contains('dragging');
            function dropSpot(e) {
                const side = sideTabs();
                const p = side ? e.clientY : e.clientX;
                const rows = [...tabsContainer.querySelectorAll('.tab-button, .folder-header')].filter(isShown);
                if (!rows.length) return { gap: true, after: null, folder: null, line: null };
                const startEdge = (r) => side ? r.top : r.left, endEdge = (r) => side ? r.bottom : r.right;
                for (const el of rows) {
                    if (!el.classList.contains('tab-button')) continue;
                    const r = el.getBoundingClientRect(), len = endEdge(r) - startEdge(r);
                    // middle half of a wide tab, middle third of a small one
                    const edge = len * (len < 48 ? 0.33 : 0.25);
                    if (p > startEdge(r) + edge && p < endEdge(r) - edge)
                        return { gap: false, tab: el };
                }
                let k = rows.findIndex(el => { const r = el.getBoundingClientRect(); return p < (startEdge(r) + endEdge(r)) / 2; });
                if (k === -1) k = rows.length;
                // a dropped tab isn't pinned
                while (k < rows.length && rows[k].classList.contains('pinned')) k++;
                const prevEl = rows[k - 1] || null, nextEl = rows[k] || null;
                // counts hidden tabs too, so a drop after a closed folder lands after its tabs
                let after = null;
                for (const b of tabsContainer.querySelectorAll('.tab-button')) {
                    if (nextEl && (b === nextEl || (b.compareDocumentPosition(nextEl) & Node.DOCUMENT_POSITION_PRECEDING))) break;
                    after = b;
                }
                const folderOf = (el) => el?.dataset.folder || (el && folderState.assign.get(+el.dataset.index)) || null;
                let folder = null;
                if (prevEl?.classList.contains('folder-header') && !prevEl.classList.contains('collapsed')) folder = prevEl.dataset.folder;
                else if (nextEl?.classList.contains('in-folder') && prevEl?.classList.contains('in-folder') && folderOf(nextEl) === folderOf(prevEl)) folder = folderOf(nextEl);
                const bar = tabBar.getBoundingClientRect();
                const pr = prevEl?.getBoundingClientRect(), nr = nextEl?.getBoundingClientRect();
                const at = pr && nr ? (endEdge(pr) + startEdge(nr)) / 2 : pr ? endEdge(pr) + 2 : startEdge(nr) - 2;
                // folder headers can be inset, so measure a normal row
                const ref = [nextEl, prevEl].find(el => el && el.classList.contains('tab-button') && !el.classList.contains('in-folder'))?.getBoundingClientRect() || nr || pr;
                const line = side
                    ? { x: ref.left - bar.left + 6, y: at - bar.top - 1, w: ref.width - 12, h: 2 }
                    : { x: at - bar.left - 1, y: ref.top - bar.top + 6, w: 2, h: ref.height - 12 };
                return { gap: true, after: after ? +after.dataset.index : -1, folder, line };
            }
            function paintDrop(spot) {
                if (dropTargetBtn && (spot?.gap !== false || spot.tab !== dropTargetBtn)) {
                    dropTargetBtn.classList.remove('drop-target'); dropTargetBtn = null;
                }
                if (spot && spot.gap === false) {
                    dropTargetBtn = spot.tab; dropTargetBtn.classList.add('drop-target');
                }
                const l = spot?.gap ? spot.line : null;
                dropLine.classList.toggle('on', !!l);
                if (l) {
                    dropLine.style.width = l.w + 'px'; dropLine.style.height = l.h + 'px';
                    dropLine.style.transform = `translate(${Math.round(l.x)}px, ${Math.round(l.y)}px)`;
                }
            }
            const clearDrop = () => paintDrop(null);
            const isExternal = (dataTransfer) => {
                const t = dataTransfer.types;
                return t.includes('Files') || t.includes('text/uri-list') || t.includes('text/plain') || t.includes('text/html');
            };
            tabBar.addEventListener('dragover', (e) => {
                // files and links only, tab dragging doesn't use HTML5 drag and drop
                if (!isExternal(e.dataTransfer)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                paintDrop(dropSpot(e));
            });
            tabBar.addEventListener('dragleave', (e) => {
                if (!e.relatedTarget || !tabBar.contains(e.relatedTarget)) clearDrop();
            });
            document.addEventListener('dragend', clearDrop);
            tabBar.addEventListener('drop', async (e) => {
                const dataTransfer = e.dataTransfer;
                const spot = dropSpot(e);
                clearDrop();
                // a plain number is one of our own drags, e.g. a bookmark
                const urls = dropUrls(dataTransfer);
                if (!urls.length) return;
                e.preventDefault();
                e.stopPropagation();
                if (spot.gap === false) {
                    const idx = +spot.tab.dataset.index;
                    window.tab.loadUrl(idx, urls[0]);
                    window.tab.switch(idx);
                    return;
                }
                let after = spot.after;
                for (let n = 0; n < urls.length; n++) {
                    const idx = await window.tab.openAt(urls[n], after, spot.folder, n === 0);
                    if (Number.isInteger(idx)) after = idx;
                }
            });
        }
        return { init };
    };
})(window);
