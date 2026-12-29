/**
 * IPC handlers — the sidebar and the chrome around the page.
 *
 * Covers: sidebar resize (driven from the OS cursor once the pointer crosses
 * onto the page view), compact mode and its edge peek, chrome context-menu
 * dismissal over the page, and moving keyboard focus between chrome and page.
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const log = require('../features/log');
const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager, screen }) {
    const { windowOf, forWindow } = senderLookup(windowManager);
    // ── Sidebar resize ────────────────────────────────────────────────────────
    // The page is a native view layered over the chrome. While the cursor is over
    // the sidebar the renderer drives the drag (pointermove → sidebar:resize); the
    // moment it crosses onto the page view the renderer goes deaf, so we ALSO drive
    // the drag from the page view's own input-event stream. The page stays visible
    // and resizes live under the cursor, and mouseUp there ends the drag (the
    // renderer is told via 'sidebar-resize-ended' since its pointerup never fires).
    // Drag below RAIL_SNAP collapses to an icon-only rail (RAIL_W); otherwise the
    // width is clamped to a comfortable [MIN_W, MAX_W]. The 56..180 band never
    // persists, so the divider snaps between rail and expanded (flat).
    // Measured off the reference: the sidebar spans ~9.5% of the window at its
    // minimum and ~29.6% at its maximum, so the clamps scale with the window
    // rather than sitting at fixed pixels. Absolute floors keep it usable on a
    // very narrow window.
    // No icon-rail collapse: dragging narrow stops at the minimum with labels
    // intact, rather than snapping to an icons-only strip.
    // The clamp itself lives in renderer/lib/util.js, so the drag in the chrome
    // and this side (which takes over once the pointer is over the page view)
    // cannot drift apart — they did, and the sidebar kept shrinking on screen
    // after the page had stopped moving.
    const { clampSidebarWidth } = require('../renderer/lib/util');
    const winWidthOf = (windowRecord) => {
        try { return windowRecord?.window?.getContentBounds?.().width || 0; }
        catch (e) { log.debug('tabs', 'winWidthOf', e); return 0; }
    };
    const clampWidth = (w, windowRecord) => clampSidebarWidth(w, winWidthOf(windowRecord));
    function applyWidthLive(windowRecord, width) {
        const tabs = windowRecord.tabs;
        if (width === tabs.sidebarWidth) return;
        tabs.sidebarWidth = width;
        try { tabs.resizeAllTabs(); } catch (e) { log.debug('tabs', 'applyWidthLive', e); }
        try { windowRecord.window.webContents.send('sidebar-width-changed', width); } catch (e) { log.debug('tabs', 'applyWidthLive', e); }
    }
    // A width change forces Chromium to relayout the whole document synchronously
    // on the CPU — a wontfix limitation (electron #3615) that no throttle escapes,
    // so a heavy page (Wikipedia) stutters when resized live. For those we HIDE the
    // page for the duration of the drag (applyWidthBlank): the sidebar still resizes
    // live over a blank card, and the one costly relayout happens once, on release,
    // when the view is shown again. Light (internal) pages keep the live resize.
    function applyWidthBlank(windowRecord, width) {
        const tabs = windowRecord.tabs;
        if (width === tabs.sidebarWidth) return;
        tabs.sidebarWidth = width;
        // No page setBounds — the view is hidden. Only the chrome sidebar tracks
        // the cursor live; endResize resizes + reveals the page.
        try { windowRecord.window.webContents.send('sidebar-width-changed', width); } catch (e) { log.debug('tabs', 'applyWidthBlank', e); }
    }
    function endResize(windowRecord, width) {
        const tabs = windowRecord?.tabs;
        if (!tabs || !tabs._sidebarResizing) return;
        tabs._sidebarResizing = false;
        if (tabs._sidebarPoll) { clearInterval(tabs._sidebarPoll); tabs._sidebarPoll = null; }
        if (tabs._sidebarPollSafety) { clearTimeout(tabs._sidebarPollSafety); tabs._sidebarPollSafety = null; }
        if (tabs._sidebarInput) {
            const { wc, chromeWc, onInput } = tabs._sidebarInput;
            try { if (wc && !wc.isDestroyed()) wc.removeListener('input-event', onInput); } catch (e) { log.debug('tabs', 'endResize', e); }
            try { if (chromeWc && !chromeWc.isDestroyed()) chromeWc.removeListener('input-event', onInput); } catch (e) { log.debug('tabs', 'endResize', e); }
            tabs._sidebarInput = null;
        }
        // Trust the LIVE width the cursor poll kept in t.sidebarWidth, not the
        // `width` a caller passes: the renderer's commit sends its own `pending`,
        // which is stale because its pointermove never fired over the page view —
        // using it would snap the sidebar back to where the drag started.
        const final = clampWidth(tabs.sidebarWidth, windowRecord);
        try { windowManager.persistence.set('sidebarWidth', final); } catch (e) { log.debug('tabs', 'endResize', e); }
        // Width is a global setting — apply to every window so they stay in sync.
        for (const w of windowManager.windows.values()) {
            try {
                w.tabs.sidebarWidth = final;
                w.tabs.resizeAllTabs();
                w.window.webContents.send('sidebar-width-changed', final);
                // Release may have landed on the page view, so the renderer's own
                // pointerup never fired — force it to drop its drag state.
                w.window.webContents.send('sidebar-resize-ended', final);
            }
            catch (e) { log.debug('tabs', 'endResize', e); }
        }
        // Reveal a page that was blanked for the drag — resizeAllTabs above already
        // set its true width, so it comes back correctly sized (one relayout).
        if (tabs._sidebarBlankTab) {
            const blanked = tabs._sidebarBlankTab;
            tabs._sidebarBlankTab = null;
            try { if (blanked.webContents && !blanked.webContents.isDestroyed()) blanked.setVisible(true); }
            catch (e) { log.debug('tabs', 'endResize reveal', e); }
        }
    }
    ipcMain.handle('sidebar:resize-start', (_e) => {
        const windowRecord = windowOf(_e);
        const tabs = windowRecord?.tabs;
        if (!tabs) return;
        tabs._sidebarResizing = true;
        // Hide the active page for the drag and snap on release, rather than
        // relayout it on every frame (which stutters on a heavy page — Chromium
        // relayouts synchronously, a wontfix limitation; see applyWidthBlank). Done
        // for EVERY tab regardless of weight: the blank-then-snap is uniform and
        // never risks a laggy live resize, and predicting "heavy" reliably isn't
        // possible (DOM node count is a poor proxy for relayout cost).
        tabs._sidebarBlankTab = null;
        try {
            const tab0 = tabs.tab(tabs.activeTabIndex)?.view;
            if (tab0 && tab0.webContents && !tab0.webContents.isDestroyed()) {
                tab0.setVisible(false);
                tabs._sidebarBlankTab = tab0;
            }
        }
        catch (e) { log.debug('tabs', 'resize-start blank', e); }
        // The chrome and the page are separate native views. Once the cursor
        // crosses the sidebar↔page seam mid-drag, NEITHER the renderer's
        // pointermove NOR the page view's input-event is delivered to us (the OS
        // routes the moves to whichever native view is under the cursor, or to
        // neither) — which is why the drag silently did nothing. So drive the
        // resize from the OS cursor directly: view-agnostic and always correct.
        // The new width is simply the cursor's x within the window content.
        if (tabs._sidebarPoll) clearInterval(tabs._sidebarPoll);
        // ENDING the drag is the hard part. The release can land on the page's
        // native view, so NEITHER the renderer's pointerup NOR the page view's
        // mouseUp is guaranteed to reach us (same reason the moves don't). The
        // reliable signal is the cursor itself going still: once the drag has
        // moved, half a second of no movement means the button is up and the
        // event was missed. That, plus the fast-path events below, ends it.
        let lastX = null, lastMoveAt = Date.now(), movedOnce = false;
        const IDLE_MS = 480;
        // Full 60Hz for cursor tracking. When the page is blanked (heavy) the tick
        // only moves the chrome sidebar (cheap); a light page resizes live.
        const tick = () => {
            if (!tabs._sidebarResizing) return;
            try {
                const pt = screen.getCursorScreenPoint();
                if (lastX === null || pt.x !== lastX) { lastX = pt.x; lastMoveAt = Date.now(); movedOnce = true; }
                else if (movedOnce && Date.now() - lastMoveAt > IDLE_MS) { endResize(windowRecord, tabs.sidebarWidth); return; }
                const cb = windowRecord.window.getContentBounds();
                const w = clampWidth(pt.x - cb.x, windowRecord);
                tabs._sidebarBlankTab ? applyWidthBlank(windowRecord, w) : applyWidthLive(windowRecord, w);
            }
            catch (e) { log.debug('tabs', 'resize poll', e); }
        };
        tabs._sidebarPoll = setInterval(tick, 16);
        // Hard safety net: only reached if the drag never moved at all (a
        // press-and-hold with no motion), since any motion arms the idle-end.
        tabs._sidebarPollSafety = setTimeout(() => { if (tabs._sidebarResizing) endResize(windowRecord, tabs.sidebarWidth); }, 8000);
        // Fast-path ends: the page view's mouseUp AND the chrome window's own
        // input-event (the drag began on the chrome, so with mouse capture the
        // release may come back to it) — whichever reaches us first wins; the
        // idle-detector above is the backstop when neither does.
        // ONLY mouseUp ends it. NOT mouseLeave: the chrome view fires mouseLeave
        // the instant the cursor crosses the sidebar→page seam mid-drag — which
        // is the very crossing this poll exists to survive — so ending on it
        // killed every rightward drag on contact with the page ("dragging does
        // nothing"). The release is fully covered without it (chrome mouseUp,
        // page-view mouseUp, and the 480ms idle backstop).
        const endOnUp = (_ev, input) => {
            if (!tabs._sidebarResizing) return;
            if (input.type === 'mouseUp') endResize(windowRecord, tabs.sidebarWidth);
        };
        const wc = tabs.tab(tabs.activeTabIndex)?.view?.webContents;
        const chromeWc = windowRecord.window.webContents;
        tabs._sidebarInput = { wc: wc || null, chromeWc, onInput: endOnUp };
        try { if (wc) wc.on('input-event', endOnUp); } catch (e) { log.debug('tabs', 'onInput', e); }
        try { chromeWc.on('input-event', endOnUp); } catch (e) { log.debug('tabs', 'onInput chrome', e); }
    });
    ipcMain.handle('sidebar:resize', (_e, w) => {
        // The renderer drives the drag while the cursor is over the sidebar (the
        // main-process poll takes over once it crosses onto the page). This path
        // must honour the SAME blank-vs-live decision as the poll, or a heavy page
        // resizes live here — laggy, and the view stays shown — before the poll
        // ever runs (the exact "Wikipedia still laggy / shows the view" bug).
        const windowRecord = windowOf(_e);
        const tabs = windowRecord?.tabs;
        if (!tabs?._sidebarResizing) return;
        const width = clampWidth(w, windowRecord);
        tabs._sidebarBlankTab ? applyWidthBlank(windowRecord, width) : applyWidthLive(windowRecord, width);
    });
    ipcMain.handle('sidebar:resize-commit', (_e, w) => {
        endResize(windowOf(_e), w);
    });
    // Keyboard focus lives with the active tab's view, so an inline input in the
    // chrome (folder rename, space name) gets a caret but receives no keystrokes
    // until the chrome itself is focused.
    ipcMain.on('chrome:focus', (_e) => {
        try { windowOf(_e)?.window?.webContents?.focus(); }
        catch (e) { log.debug('tabs', 'chrome:focus', e); }
    });
    // …and the inverse. Clicking a toolbar button leaves focus on that button,
    // so after Reload the keyboard was aimed at the chrome rather than at the
    // page — the next keystroke went nowhere. Every browser hands focus back.
    ipcMain.on('page:focus', (_e) => {
        try {
            const tabs = windowOf(_e)?.tabs;
            const wc = tabs && tabs.tab(tabs.activeTabIndex)?.view?.webContents;
            if (wc && !wc.isDestroyed())
                wc.focus();
        }
        catch (e) { log.debug('tabs', 'page:focus', e); }
    });
    // Chrome context menus are chrome DOM, but the page is a native view painted
    // over it — a click on the page never reaches the chrome, so the menu would
    // stay open. While one is up, watch the active tab's input stream and tell
    // the chrome to close on any press there.
    ipcMain.on('chrome-menu-open', (_e) => {
        const windowRecord = windowOf(_e);
        const tabs = windowRecord?.tabs;
        if (!tabs || tabs._menuWatch) return;
        const wc = tabs.tab(tabs.activeTabIndex)?.view?.webContents;
        // No active tab (an emptied space) means no page view to steal the
        // pointer, so the renderer's own pointermove/up drive the drag and there
        // is nothing to attach to here.
        if (!wc) return;
        const onInput = (_ev, input) => {
            if (input.type === 'mouseDown' || input.type === 'rawKeyDown')
                try { windowRecord.window.webContents.send('close-chrome-menus'); } catch (e) { log.debug('tabs', 'onInput', e); }
        };
        tabs._menuWatch = { wc, onInput };
        try { wc.on('input-event', onInput); } catch (e) { log.debug('tabs', 'onInput', e); }
    });
    ipcMain.on('chrome-menu-close', (_e) => {
        const tabs = windowOf(_e)?.tabs;
        if (!tabs?._menuWatch) return;
        try { tabs._menuWatch.wc.removeListener('input-event', tabs._menuWatch.onInput); } catch (e) { log.debug('tabs', 'chrome-menu-close', e); }
        tabs._menuWatch = null;
    });
    ipcMain.handle('sidebar:toggleCompact', forWindow((windowRecord) => { windowRecord.tabs?.toggleCompact(); }));
    // Compact mode's edge peek (features/tabs/sidebar-peek.js). Only the
    // window's own chrome asks for it.
    const peekTabs = (e) => {
        const windowRecord = windowOf(e);
        return windowRecord && e.sender === windowRecord.window.webContents ? windowRecord.tabs : null;
    };
    ipcMain.handle('sidebar:peek', (e, motion) => {
        try { return !!peekTabs(e)?.startSidebarPeek(motion || {}); }
        catch (err) { log.warn('tabs', 'sidebar peek', err); return false; }
    });
    ipcMain.on('sidebar:peek-end', (e) => {
        try { peekTabs(e)?.endSidebarPeek('chrome'); }
        catch (err) { log.warn('tabs', 'sidebar peek end', err); }
    });
}

module.exports = { register };
