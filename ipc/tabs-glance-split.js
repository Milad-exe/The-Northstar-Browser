const log = require('../features/log');
const { sanitizeUrl } = require('../features/url-security');
const { senderLookup } = require('./sender');
function register(ipcMain, { windowManager }) {
    const { windowOf, forWindow } = senderLookup(windowManager);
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
            // x/y are relative to the pane, and it moves during the drag, so read its bounds every time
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
    // released over the page, the chrome never sees this one
    ipcMain.on('split-drop:drop', (_e, zone) => {
        const windowRecord = windowOf(_e);
        if (!windowRecord?.tabs)
            return;
        windowRecord.tabs.handleSplitDrop(zone);
        try { windowRecord.window.webContents.send('tab-drag-ended'); } catch (e) { log.debug('tabs', 'split-drop:drop', e); }
    });
}

module.exports = { register };
