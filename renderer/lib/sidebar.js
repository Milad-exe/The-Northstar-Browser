// tabs on the side or on top, the width of the sidebar, and how it slides in when compact
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createSidebar = function createSidebar(ctx) {
        const { folders, strip, ctxMenu, windowControls, sideTabs } = ctx;
        function initTabBarSide() {
            let mode = 'side', width = 256;
            try {
                const s = window.northstarSettings.getSync();
                mode = (s.tabBarSide ?? 'side');
                width = snapSidebar(Number(s.sidebarWidth) || 256);
            }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            document.documentElement.dataset.tabbar = mode === 'top' ? 'top' : 'side';
            windowControls.place();
            applySidebarWidth(width);
            initSidebarResizer();
            try { window.tabsUI.onCloseMenus(ctxMenu.close); }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            // on Windows a drag region eats the click that should close the menu
            try { window.tabsUI.onMenuCapture((on) => document.documentElement.classList.toggle('menu-capturing', on)); }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            try { window.tabsUI.onSidebarWidth((w) => applySidebarWidth(w)); }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            try {
                window.tabsUI.onTabBarSide((v) => {
                    const wasPeeking = document.documentElement.dataset.tabbar;
                    document.documentElement.dataset.tabbar = v === 'top' ? 'top' : 'side';
                    if (wasPeeking && wasPeeking !== document.documentElement.dataset.tabbar)
                        folders.layout();
                    windowControls.place();
                    strip.updateWidths();
                    strip.updateScrollShadows();
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            try {
                window.tabsUI.onCompact((on) => {
                    window.__compactOn = !!on;
                    document.documentElement.dataset.compact = on ? 'on' : '';
                    strip.updateWidths();
                });
            }
            catch (e) { window.northstarLog?.debug('renderer', 'initTabBarSide: ' + e); }
            try { initSidebarPeek(); }
            catch (e) { window.northstarLog?.debug('renderer', 'initSidebarPeek: ' + e); }
        }
        // compact mode: the sidebar slides in while the pointer is at the left edge
        // main moves the page and this animates the sidebar, main gets the duration and
        // easing so both stay in sync
        function initSidebarPeek() {
            const root = document.documentElement;
            if (!window.tabsUI?.peekSidebar)
                return;
            const edge = document.createElement('div');
            edge.id = 'compact-edge';
            edge.setAttribute('aria-hidden', 'true');
            document.body.appendChild(edge);
            const DWELL = 70; // ms, ignores a pointer that's just passing by
            let dwell = null, peeking = false, asking = false, animTimer = null;
            const token = (name) => getComputedStyle(root).getPropertyValue(name).trim();
            const tokenMs = (name) => {
                const v = token(name), n = parseFloat(v);
                return Number.isFinite(n) ? (v.endsWith('ms') ? n : n * 1000) : 0;
            };
            const motion = () => ({
                // --ease-decel covers most of the distance right away, on a slide
                // this big it looks like a jump
                open: { ms: tokenMs('--dur-3'), ease: token('--ease') },
                close: { ms: tokenMs('--dur-2'), ease: token('--ease-accel') },
            });
            const canPeek = () => root.dataset.compact === 'on' && root.dataset.tabbar !== 'top';
            edge.addEventListener('pointerenter', () => {
                if (!canPeek() || peeking || asking)
                    return;
                clearTimeout(dwell);
                dwell = setTimeout(async () => {
                    if (!canPeek() || peeking || !edge.matches(':hover'))
                        return;
                    asking = true;
                    try { await window.tabsUI.peekSidebar(motion()); }
                    catch (e) { window.northstarLog?.debug('renderer', 'peekSidebar: ' + e); }
                    asking = false;
                }, DWELL);
            });
            edge.addEventListener('pointerleave', () => clearTimeout(dwell));
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && peeking)
                    window.tabsUI.peekEnd();
            });
            window.tabsUI.onPeek((msg) => {
                const wasPeeking = peeking;
                peeking = !!msg?.on;
                clearTimeout(dwell);
                clearTimeout(animTimer);
                if (peeking) {
                    root.dataset.peek = 'on';
                    root.dataset.peekAnim = 'open';
                    root.dataset.compact = '';
                    strip.updateWidths();
                    animTimer = setTimeout(() => { delete root.dataset.peekAnim; }, tokenMs('--dur-3'));
                    return;
                }
                if (!wasPeeking && !root.dataset.peek)
                    return;
                delete root.dataset.peek;
                // main switches the layout right away here, so no animation
                const ms = msg?.reason === 'compact toggled' ? 0 : tokenMs('--dur-2');
                const settle = () => {
                    delete root.dataset.peekAnim;
                    if (!root.dataset.peek && window.__compactOn !== false)
                        root.dataset.compact = 'on';
                    strip.updateWidths();
                };
                if (!ms) {
                    settle();
                    return;
                }
                // the normal compact layout takes over once this is done
                root.dataset.peekAnim = 'close';
                animTimer = setTimeout(settle, ms);
            });
        }
        // shares its limits with main (renderer/lib/util.js), otherwise the sidebar and the
        // page stop at different widths
        function snapSidebar(px) {
            return window.Northstar.util.clampSidebarWidth(px, window.innerWidth);
        }
        function applySidebarWidth(w) {
            document.documentElement.style.setProperty('--sidebar-w', w + 'px');
        }
        function initSidebarResizer() {
            const handle = document.getElementById('sidebar-resizer');
            if (!handle)
                return;
            let dragging = false, raf = null, pending = 256, pointerId = null;
            const clamp = snapSidebar;
            handle.addEventListener('pointerdown', (e) => {
                if (sideTabs() === false)
                    return;
                dragging = true;
                pointerId = e.pointerId;
                handle.setPointerCapture(e.pointerId);
                document.documentElement.classList.add('sidebar-resizing');
                try { window.tabsUI.startSidebarResize(); } catch (e) { window.northstarLog?.debug('renderer', 'initSidebarResizer: ' + e); }
                e.preventDefault();
            });
            handle.addEventListener('pointermove', (e) => {
                if (!dragging)
                    return;
                pending = clamp(e.clientX);
                applySidebarWidth(pending);
                if (!raf)
                    raf = requestAnimationFrame(() => { raf = null; window.tabsUI.resizeSidebar(pending); });
            });
            // commit = false when main already ended the drag and saved the width
            const stop = (commit) => {
                if (!dragging)
                    return;
                dragging = false;
                try { if (pointerId != null) handle.releasePointerCapture(pointerId); } catch (e) { window.northstarLog?.debug('renderer', 'stop: ' + e); }
                document.documentElement.classList.remove('sidebar-resizing');
                if (commit)
                    window.tabsUI.commitSidebarWidth(pending);
            };
            handle.addEventListener('pointerup', () => stop(true));
            // don't end it on pointercancel or blur, both fire as soon as the
            // cursor crosses onto the page
            // main takes over from there and sends sidebar-resize-ended when it's done
            window.addEventListener('pointerup', () => stop(true));
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape') stop(true); });
            // released over the page
            try { window.tabsUI.onSidebarResizeEnded((w) => { pending = clamp(w); stop(false); }); } catch (e) { window.northstarLog?.debug('renderer', 'stop: ' + e); }
            // pointermove stops once the cursor is over the page, so main sends the width from there
            // also keeps other windows in sync
            try {
                window.tabsUI.onSidebarWidth((w) => {
                    const cw = clamp(w);
                    pending = cw;
                    applySidebarWidth(cw);
                });
            } catch (e) { window.northstarLog?.debug('renderer', 'onSidebarWidth: ' + e); }
        }
        return { init: initTabBarSide };
    };
})(window);
