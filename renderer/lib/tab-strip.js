// how wide the tabs are, and scrolling the strip
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createTabStrip = function createTabStrip(ctx) {
        const { tabs, tabBar, tabsContainer, sideTabs } = ctx;
        const tabDragSpacer = document.getElementById('tab-drag-spacer');
        // after closing a tab with the mouse the others keep their width until
        // the pointer leaves the strip
        // so the next close button ends up under the cursor. only for mouse closes
        let closingFreeze = false;
        function freezeTopStripClose() { if (!sideTabs()) closingFreeze = true; }
        // adds the closed tabs' width back as padding, otherwise a scrolled strip shifts and
        // the next button moves away
        let frozenPad = 0;
        // call it before the tab is removed
        function keepRoomFor(btn) {
            if (closingFreeze && !sideTabs() && btn.isConnected) {
                const gap = parseFloat(getComputedStyle(tabsContainer).columnGap) || 0;
                frozenPad += btn.offsetWidth + gap;
                tabsContainer.style.paddingRight = frozenPad + 'px';
            }
        }
        function updateTabWidths() {
            const count = tabs.size;
            if (!count)
                return;
            // the sidebar only uses CSS, so clear the widths from the top strip
            if (sideTabs()) {
                for (const t of tabs.values()) {
                    t.style.width = t.style.minWidth = t.style.maxWidth = '';
                    t.style.flex = '';
                }
                tabsContainer.style.overflowX = '';
                return;
            }
            if (closingFreeze)
                return;
            requestAnimationFrame(() => {
                // the layout may have changed since this was scheduled
                // compact widths would leave tabs w/o a title in the sidebar
                if (sideTabs())
                    return;
                // px always kept free for dragging the window
                // the container's own width depends on its tabs, so use container + spacer
                const DRAG_RESERVE = 46;
                const avail = tabsContainer.offsetWidth + (tabDragSpacer?.offsetWidth || 0);
                const barW = Math.max(200, (avail || tabBar.offsetWidth) - DRAG_RESERVE);
                const PINNED_W = 38;
                const MIN_W = 44;    // only fits the favicon
                const NARROW_W = 72; // no room for a title below this
                const COMFY_W = 200;
                // skip tabs that aren't drawn: Essentials and other spaces
                const allTabs = [...tabs.values()].filter(t => !t.classList.contains('is-essential') && !t.classList.contains('ws-hidden'));
                const isCompact = t => t.classList.contains('pinned') || t.classList.contains('in-folder');
                const compact = allTabs.filter(isCompact);
                const unpinned = allTabs.filter(t => !isCompact(t));
                compact.forEach(t => Object.assign(t.style, { width: `${PINNED_W}px`, minWidth: `${PINNED_W}px`, maxWidth: `${PINNED_W}px`, flex: '0 0 auto' }));
                if (!unpinned.length) {
                    tabBar.classList.add('only-pinned');
                    tabsContainer.style.overflowX = 'hidden';
                    return;
                }
                tabBar.classList.remove('only-pinned');
                // a collapsed folder's tabs take no room
                const shownCompact = compact.filter(t => !t.classList.contains('folder-collapsed')).length;
                // w/o the gaps and padding a full strip overflows by a few px per tab
                const cs = getComputedStyle(tabsContainer);
                const gap = parseFloat(cs.columnGap) || 0;
                const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
                const rows = shownCompact + unpinned.length;
                const remaining = barW - shownCompact * PINNED_W - pad - gap * Math.max(0, rows - 1);
                const ideal = Math.floor(Math.max(0, remaining) / unpinned.length);
                // tabs shrink evenly down to MIN_W, after that the strip scrolls
                const finalW = Math.max(MIN_W, Math.min(COMFY_W, ideal));
                tabsContainer.style.overflowX = ideal < MIN_W ? 'auto' : 'hidden';
                tabBar.classList.toggle('narrow-tabs', finalW < NARROW_W);
                unpinned.forEach(t => Object.assign(t.style, { width: `${finalW}px`, minWidth: `${finalW}px`, maxWidth: `${finalW}px`, flex: '0 0 auto' }));
            });
        }
        function updateScrollShadows() {
            if (!tabsContainer)
                return;
            tabBar.classList.toggle('list-scrolled', sideTabs() && tabsContainer.scrollTop > 0);
            if (sideTabs()) {
                tabBar.classList.remove('scrollable-left', 'scrollable-right');
                return;
            }
            const max = tabsContainer.scrollWidth - tabsContainer.clientWidth;
            const left = tabsContainer.scrollLeft;
            tabBar.classList.toggle('scrollable-left', left > 2);
            tabBar.classList.toggle('scrollable-right', max - left > 2);
        }
        // JS 'smooth' ignores prefers-reduced-motion
        function scrollBehavior() {
            return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
        }
        function init() {
            // back to normal widths once the pointer leaves the strip
            tabBar.addEventListener('mouseleave', () => {
                if (!closingFreeze)
                    return;
                closingFreeze = false;
                frozenPad = 0;
                tabsContainer.style.paddingRight = '';
                tabBar.classList.add('relayout-anim');
                updateTabWidths();
                updateScrollShadows();
                // remove the class after the animation, otherwise resizing would animate too
                setTimeout(() => tabBar.classList.remove('relayout-anim'), 240);
            });
            const tabScrollLeft = document.getElementById('tab-scroll-left');
            const tabScrollRight = document.getElementById('tab-scroll-right');
            let scrollInterval = null;
            const scrollBy = (amt) => tabsContainer.scrollBy({ left: amt, behavior: scrollBehavior() });
            const startScroll = (amt) => { scrollBy(amt); scrollInterval = setInterval(() => scrollBy(amt), 200); };
            const stopScroll = () => { clearInterval(scrollInterval); scrollInterval = null; };
            tabScrollLeft.addEventListener('mousedown', () => startScroll(-160));
            tabScrollRight.addEventListener('mousedown', () => startScroll(160));
            tabScrollLeft.addEventListener('click', () => scrollBy(-160));
            tabScrollRight.addEventListener('click', () => scrollBy(160));
            document.addEventListener('mouseup', stopScroll);
            // the top strip scrolls sideways, but the sidebar has to keep its normal scrolling
            tabsContainer.addEventListener('wheel', (e) => {
                if (document.documentElement.dataset.tabbar !== 'top')
                    return;
                e.preventDefault();
                tabsContainer.scrollBy({ left: e.deltaY !== 0 ? e.deltaY : e.deltaX, behavior: scrollBehavior() });
            }, { passive: false });
            tabsContainer.addEventListener('scroll', updateScrollShadows);
            window.addEventListener('resize', () => setTimeout(() => { updateTabWidths(); updateScrollShadows(); }, 100));
            setTimeout(() => { if (tabs.size > 0) {
                updateTabWidths();
                updateScrollShadows();
            } }, 100);
        }
        return {
            init,
            updateWidths: updateTabWidths,
            updateScrollShadows,
            freezeWidths: freezeTopStripClose,
            keepRoomFor,
            scrollBehavior,
        };
    };
})(window);
