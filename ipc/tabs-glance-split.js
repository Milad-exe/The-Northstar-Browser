/**
 * IPC handlers — Glance (a page previewed over the current tab) and split
 * view (divider resize, pane moves, drop zones).
 *
 * Split out of the former ipc/tabs.js; channel names are unchanged.
 */
const log = require('../features/log');
const { sanitizeUrl } = require('../features/url-security');
const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager }) {
    const { windowOf, forWindow } = senderLookup(windowManager);
    // ── Glance: peek a page in a floating preview over the current tab ──────────
    // Alt+click a link in a PAGE — the reference's primary Glance trigger. The
    // sender is the tab's webContents, not the chrome, so resolve its window.
    ipcMain.on('glance:from-page', (_e, url) => {
        const windowRecord = windowOf(_e);
        if (windowRecord?.tabs && /^https?:/i.test(url || '')) windowRecord.tabs.openGlance(sanitizeUrl(url));
    });
    ipcMain.handle('glance:open', (_e, url) => {
        const windowRecord = windowOf(_e);
        if (windowRecord?.tabs && url) windowRecord.tabs.openGlance(url);
    });
    ipcMain.handle('glance:close', forWindow((windowRecord) => {
        windowRecord.tabs?.closeGlance();
    }));
    // The glance header strip's two buttons.
    ipcMain.on('glance:bar-close', forWindow((windowRecord) => {
        windowRecord.tabs?.closeGlance();
    }));
    ipcMain.on('glance:bar-promote', forWindow((windowRecord) => {
        windowRecord.tabs?.promoteGlance();
    }));
    ipcMain.handle('tab:split', forWindow((windowRecord, index, position) => {
        windowRecord.tabs?.splitWithActive(Number(index), position || 'right');
    }));
    ipcMain.handle('tab:closeSplit', forWindow((windowRecord) => {
        windowRecord.tabs?.closeSplit();
    }));
    // ── Split view: divider resize, pane reposition, drop zones ───────────────
    // The divider is a thin overlay view, so the pointer is over a PAGE view for
    // all but the first pixel of the drag. Same trick as the sidebar resizer:
    // watch the panes' raw input streams and drive the ratio from there.
    function endSplitResize(tabs) {
        if (!tabs?._splitResize)
            return;
        for (const { wc, onInput } of tabs._splitResize)
            try { wc.removeListener('input-event', onInput); } catch (e) { log.debug('tabs', 'endSplitResize', e); }
        tabs._splitResize = null;
    }
    ipcMain.on('split:resize-start', (_e) => {
        const windowRecord = windowOf(_e);
        const tabs = windowRecord?.tabs;
        if (!tabs?.splitPair)
            return;
        endSplitResize(tabs);
        const hooks = [];
        tabs.splitPair.forEach((idx, i) => {
            const wc = tabs.tab(idx)?.view?.webContents;
            if (!wc)
                return;
            // input.x/y are relative to that pane's own top-left corner — and the
            // pane moves as the ratio changes, so re-read its bounds every event.
            const onInput = (_ev, input) => {
                if (input.type === 'mouseMove') {
                    const pane = tabs._splitHalves()[i];
                    const page = tabs.getTabBounds();
                    const r = tabs.splitOrient === 'col'
                        ? (pane.y + input.y - page.y) / Math.max(1, page.height)
                        : (pane.x + input.x - page.x) / Math.max(1, page.width);
                    tabs.setSplitRatio(r);
                }
                else if (input.type === 'mouseUp' || input.type === 'mouseLeave') {
                    endSplitResize(tabs);
                }
            };
            try { wc.on('input-event', onInput); } catch (e) { log.debug('tabs', 'onInput', e); }
            hooks.push({ wc, onInput });
        });
        tabs._splitResize = hooks.length ? hooks : null;
    });
    ipcMain.on('split:resize-end', (_e) => {
        endSplitResize(windowOf(_e)?.tabs);
    });
    ipcMain.on('split:move', forWindow((windowRecord, pane, dir) => {
        windowRecord.tabs?.moveSplitPane(Number(pane), dir);
    }));
    // A tab drag released over the page card (the chrome never sees that release
    // — the drop overlay does).
    ipcMain.on('split-drop:drop', (_e, zone) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs)
            return;
        windowRecord.tabs.handleSplitDrop(zone);
        try { windowRecord.window.webContents.send('tab-drag-ended'); } catch (e) { log.debug('tabs', 'split-drop:drop', e); }
    });
}

module.exports = { register };
