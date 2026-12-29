// the tabs themselves: creating, closing, focus and which one is active
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createTabButtons = function createTabButtons(ctx) {
        const {
            tabs, tabsContainer, folderState, activeTab, setActiveIndex, splitPair, sideTabs, spacesUi, folders,
            strip, selection, drag, openMenu,
        } = ctx;
        const { inlineRename } = window.Northstar;
        // no enter animation for tabs created while the window starts up
        const chromeBootAt = Date.now();
        const prefersReducedMotion = () => {
            try { return matchMedia('(prefers-reduced-motion: reduce)').matches; }
            catch (e) { return false; }
        };

        function createTabButton(index, title, afterIndex = null, shouldActivate = true, isPrivate = false, isolated = false, space = '1', essential = false) {
            if (tabs.has(index))
                return;
            const btn = document.createElement('div');
            // hide an Essential's row right away, otherwise a "New tab" row flashes on every click
            btn.className = 'tab-button' + (essential ? ' is-essential' : '');
            btn.dataset.index = index;
            btn.dataset.ws = String(space);
            if (String(space) !== spacesUi.active())
                btn.classList.add('ws-hidden');
            btn.draggable = false; // uses pointer events, not HTML5 drag and drop
            // only the active tab is reachable with Tab, arrow keys do the rest
            btn.tabIndex = -1;
            btn.setAttribute('role', 'tab');
            btn.setAttribute('aria-label', title || `Tab ${index + 1}`);
            btn.setAttribute('aria-selected', 'false');
            // screen readers don't announce the close button inside a tab
            btn.setAttribute('aria-keyshortcuts', 'Delete');
            btn.setAttribute('aria-description', 'Press Delete to close');
            btn.addEventListener('keydown', (e) => {
                const NEXT = sideTabs() ? 'ArrowDown' : 'ArrowRight';
                const PREV = sideTabs() ? 'ArrowUp' : 'ArrowLeft';
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    window.tab.switch(parseInt(btn.dataset.index));
                }
                else if (e.key === 'Delete' || e.key === 'Backspace') {
                    e.preventDefault();
                    closeTabPage(btn, parseInt(btn.dataset.index));
                }
                else if (e.key === NEXT || e.key === PREV || e.key === 'Home' || e.key === 'End') {
                    e.preventDefault();
                    moveTabFocus(btn, e.key === NEXT ? 1 : e.key === PREV ? -1 : e.key);
                }
            });
            if (isPrivate)
                btn.dataset.private = 'true';
            if (isolated) {
                btn.dataset.container = 'true';
                btn.title = 'Separate login for this site';
            }
            const titleSpan = document.createElement('span');
            titleSpan.className = 'tab-title';
            // so Hebrew and Arabic titles get cut off at the right end
            titleSpan.dir = 'auto';
            titleSpan.textContent = title || `Tab ${index + 1}`;
            const closeBtn = document.createElement('button');
            closeBtn.className = 'tab-close';
            closeBtn.tabIndex = -1;
            closeBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
            closeBtn.setAttribute('aria-label', 'Close tab');
            // mousedown so the widths are frozen before the tab goes away
            closeBtn.addEventListener('mousedown', (e) => { if (e.button === 0) strip.freezeWidths(); });
            closeBtn.onclick = (e) => { e.stopPropagation(); closeTabPage(btn, parseInt(index)); };
            if (isPrivate) {
                const shield = document.createElement('span');
                shield.className = 'tab-private-icon';
                shield.title = 'Private tab';
                shield.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M12 2.17C14.27 3.79 16.97 4.82 19.99 5.09L19.99 11.89C19.99 16.97 16.86 20.32 12 21.83C7.14 20.32 4.01 16.97 4.01 11.89L4.01 5.09C7.03 4.82 9.73 3.79 12 2.17Z"/><path d="M12 2.17C14.27 3.79 16.97 4.82 19.99 5.09L19.99 11.89C19.99 16.97 16.86 20.32 12 21.83C7.14 20.32 4.01 16.97 4.01 11.89L4.01 5.09C7.03 4.82 9.73 3.79 12 2.17ZM8.65 11.89L9.84 13.08Q11.03 14.27 12.19 13.05L15.35 9.73"/></svg>';
                btn.appendChild(shield);
            }
            // the active tab's outline, it reaches past the tab into the toolbar
            const shape = document.createElement('span');
            shape.className = 'tab-shape';
            shape.setAttribute('aria-hidden', 'true');
            btn.append(shape, titleSpan, closeBtn);
            btn.addEventListener('mousedown', (e) => {
                if (e.button !== 1)
                    return;
                e.preventDefault();
            });
            btn.addEventListener('auxclick', (e) => {
                if (e.button !== 1)
                    return;
                e.preventDefault();
                e.stopPropagation();
                strip.freezeWidths();
                closeTabPage(btn, parseInt(index));
            });
            btn.addEventListener('dblclick', (e) => {
                if (e.target.closest('.tab-close')) return;
                e.preventDefault();
                inlineRename.tab(btn, parseInt(index));
            });
            btn.addEventListener('contextmenu', (e) => {
                e.preventDefault(); e.stopPropagation();
                openMenu(btn, parseInt(index), e);
            });
            btn.addEventListener('pointerdown', (e) => {
                if (e.button !== 0 || e.target.closest('.tab-close'))
                    return;
                const idxNum = parseInt(index);
                if (e.metaKey || e.ctrlKey) {
                    selection.toggle(idxNum);
                    return;
                }
                if (e.shiftKey && selection.extendTo(idxNum))
                    return;
                selection.startFrom(idxNum);
                // switch on mousedown, so you always drag the tab you're looking at
                // pinned tiles open a Glance instead, that happens on release
                const pinnedGlance = sideTabs() && btn.classList.contains('pinned');
                if (idxNum !== activeTab() && !pinnedGlance)
                    window.tab.switch(idxNum);
                drag.start(btn, index, e, pinnedGlance);
            });
            // afterIndex: -1 = first, null = last
            const afterBtn = (afterIndex !== null && afterIndex !== -1) ? tabs.get(afterIndex) : null;
            if (afterIndex === -1) {
                tabsContainer.insertBefore(btn, tabsContainer.firstChild);
            }
            else if (afterBtn) {
                tabsContainer.insertBefore(btn, afterBtn.nextSibling);
            }
            else {
                tabsContainer.appendChild(btn);
            }
            tabs.set(index, btn);
            folders.layout(); // only call it once, it rebuilds the whole strip
            applySplitMarks();
            if (shouldActivate) {
                setActiveTab(index);
            }
            animateTabEnter(btn);
            strip.updateScrollShadows();
        }
        // transform only, so the other tabs don't jump
        // two rAFs so the start state gets painted first
        function animateTabEnter(btn) {
            if (prefersReducedMotion() || Date.now() - chromeBootAt < 1200)
                return;
            btn.classList.add('tab-enter');
            requestAnimationFrame(() => requestAnimationFrame(() => {
                if (!btn.isConnected) { btn.classList.remove('tab-enter'); return; }
                btn.classList.add('tab-enter-active');
                btn.classList.remove('tab-enter');
                let done = false;
                const end = () => {
                    if (done) return;
                    done = true;
                    btn.classList.remove('tab-enter-active');
                    btn.removeEventListener('transitionend', end);
                };
                btn.addEventListener('transitionend', end);
                setTimeout(end, 400);
            }));
        }
        function animateTabLeave(btn, remove) {
            const side = sideTabs();
            const prop = side ? 'height' : 'width';
            const size = side ? btn.offsetHeight : btn.offsetWidth;
            btn.style[prop] = size + 'px';
            btn.style.transition =
                `${prop} var(--dur-2) var(--ease), opacity var(--dur-2) var(--ease)`;
            void btn.offsetWidth; // forces a layout, so it animates from the current size
            requestAnimationFrame(() => {
                btn.style[prop] = '0px';
                btn.style.opacity = '0';
                btn.style.margin = '0';
                btn.style.padding = '0';
                btn.style.minWidth = btn.style.minHeight = '0';
            });
            let done = false;
            const end = () => {
                if (done) return;
                done = true;
                btn.removeEventListener('transitionend', end);
                remove();
            };
            btn.addEventListener('transitionend', end);
            setTimeout(end, 400); // in case transitionend never fires
        }
        function removeTabButton(index) {
            const btn = tabs.get(index);
            if (!btn)
                return;
            // only the DOM node stays for the animation
            tabs.delete(index);
            strip.keepRoomFor(btn);
            if (prefersReducedMotion()) {
                btn.remove();
                return;
            }
            btn.classList.add('leaving');
            animateTabLeave(btn, () => btn.remove());
        }
        function applySplitMarks() {
            for (const [idx, btn] of tabs)
                btn.classList.toggle('in-split', !!splitPair()?.includes(idx));
        }
        function setActiveTab(index) {
            tabs.forEach(tab => {
                tab.classList.remove('active');
                tab.tabIndex = -1;
                tab.setAttribute('aria-selected', 'false');
            });
            const active = tabs.get(index);
            if (active) {
                active.classList.add('active');
                active.tabIndex = 0;
                active.setAttribute('aria-selected', 'true');
            }
            setActiveIndex(index);
            applySplitMarks();
            if (!sideTabs()) {
                const activeFolder = folderState.assign?.get(index);
                tabsContainer.querySelectorAll('.folder-header').forEach(h => {
                    h.classList.toggle('has-active-member', !!activeFolder && h.dataset.folder === activeFolder);
                });
            }
        }
        // step: 1, -1, 'Home' or 'End'. only moves the focus, Enter switches
        function moveTabFocus(from, step) {
            const visible = [...document.querySelectorAll('.tab-button')]
                .filter(el => el.offsetParent !== null);
            if (!visible.length)
                return;
            let next;
            if (step === 'Home')
                next = visible[0];
            else if (step === 'End')
                next = visible[visible.length - 1];
            else {
                const i = visible.indexOf(from);
                next = visible[(i + step + visible.length) % visible.length];
            }
            if (!next)
                return;
            for (const el of visible)
                el.tabIndex = -1;
            next.tabIndex = 0;
            next.focus();
        }
        // a pinned tab goes back to its home page and unloads, an Essential keeps its
        // tile, anything else closes
        function closeTabPage(btn, index) {
            if (btn?.classList.contains('pinned')) window.tab.closePinnedPage(index);
            else window.tab.remove(index);
        }
        return {
            create: createTabButton,
            remove: removeTabButton,
            setActive: setActiveTab,
            applySplitMarks,
            close: closeTabPage,
        };
    };
})(window);
