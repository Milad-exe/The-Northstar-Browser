const log = require('../features/log');
const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager, screen }) {
    const { windowOf, forWindow } = senderLookup(windowManager);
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
    // resizing a page relayouts all of it sync (electron #3615, wontfix), so heavy pages stutter
    // hide the page during the drag and relayout once at the end
    function applyWidthBlank(windowRecord, width) {
        const tabs = windowRecord.tabs;
        if (width === tabs.sidebarWidth) return;
        tabs.sidebarWidth = width;
        // the page is hidden, so only the sidebar moves. endResize takes care of the rest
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
        // use the width from the cursor poll, the renderer's own value is stale once
        // the cursor is over the page
        const final = clampWidth(tabs.sidebarWidth, windowRecord);
        try { windowManager.persistence.set('sidebarWidth', final); } catch (e) { log.debug('tabs', 'endResize', e); }
        for (const w of windowManager.windows.values()) {
            try {
                w.tabs.sidebarWidth = final;
                w.tabs.resizeAllTabs();
                w.window.webContents.send('sidebar-width-changed', final);
                // its pointerup never fires if the button was released over the page
                w.window.webContents.send('sidebar-resize-ended', final);
            }
            catch (e) { log.debug('tabs', 'endResize', e); }
        }
        // already has the right size from resizeAllTabs above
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
        // every page gets hidden, there's no good way to tell which ones are heavy
        tabs._sidebarBlankTab = null;
        try {
            const tab0 = tabs.tab(tabs.activeTabIndex)?.view;
            if (tab0 && tab0.webContents && !tab0.webContents.isDestroyed()) {
                tab0.setVisible(false);
                tabs._sidebarBlankTab = tab0;
            }
        }
        catch (e) { log.debug('tabs', 'resize-start blank', e); }
        // once the cursor crosses onto the page neither side gets its move events, so poll the OS cursor
        if (tabs._sidebarPoll) clearInterval(tabs._sidebarPoll);
        // the release can get lost too, so end it when the cursor hasn't moved for half a second
        let lastX = null, lastMoveAt = Date.now(), movedOnce = false;
        const IDLE_MS = 480;
        // ~60 fps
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
        // in case the cursor never moves at all, any movement arms the check above
        tabs._sidebarPollSafety = setTimeout(() => { if (tabs._sidebarResizing) endResize(windowRecord, tabs.sidebarWidth); }, 8000);
        // ends it right away if one of them does get the mouseUp
        // don't use mouseLeave, it fires as soon as the cursor crosses onto the page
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
        // this runs while the cursor is still over the sidebar, so it has to hide the
        // page just like the poll does
        const windowRecord = windowOf(_e);
        const tabs = windowRecord?.tabs;
        if (!tabs?._sidebarResizing) return;
        const width = clampWidth(w, windowRecord);
        tabs._sidebarBlankTab ? applyWidthBlank(windowRecord, width) : applyWidthLive(windowRecord, width);
    });
    ipcMain.handle('sidebar:resize-commit', (_e, w) => {
        endResize(windowOf(_e), w);
    });
    // a text field in the chrome gets a caret but no key presses until the chrome itself has focus
    ipcMain.on('chrome:focus', (_e) => {
        try { windowOf(_e)?.window?.webContents?.focus(); }
        catch (e) { log.debug('tabs', 'chrome:focus', e); }
    });
    // clicking a toolbar button leaves the focus on it, so give it back to the page
    ipcMain.on('page:focus', (_e) => {
        try {
            const tabs = windowOf(_e)?.tabs;
            const wc = tabs && tabs.tab(tabs.activeTabIndex)?.view?.webContents;
            if (wc && !wc.isDestroyed())
                wc.focus();
        }
        catch (e) { log.debug('tabs', 'page:focus', e); }
    });
    // clicks on the page never reach the chrome, so watch for them here to close its menu
    ipcMain.on('chrome-menu-open', (_e) => {
        const windowRecord = windowOf(_e);
        const tabs = windowRecord?.tabs;
        if (!tabs || tabs._menuWatch) return;
        const wc = tabs.tab(tabs.activeTabIndex)?.view?.webContents;
        // no page view, so the renderer gets all the pointer events itself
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
    // only from the window's own chrome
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
