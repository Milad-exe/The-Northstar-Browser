'use strict';
// the "page isn't responding" prompt, one per window, only ever on the active tab
// "Stop page" crashes the renderer on purpose, the crash handler shows the recovery page
const log = require('./log');
const { createOverlayView } = require('./overlay-view');
const { cardTop, SHELL_PAD } = require('./overlay-bounds');
const { signalEnter, hideView } = require('./overlay-anim');

const WIDTH = 360;
const HEIGHT = 140;

function boundsFor(windowRecord) {
    // the page view's bounds are the card, so center on those, else on the window
    let area = windowRecord.window.getContentBounds();
    try {
        const pv = windowRecord.tabs?.tab(windowRecord.tabs.activeTabIndex)?.view;
        const r = pv?.getBounds?.();
        if (r && r.width)
            area = r;
    }
    catch (e) { log.debug('hang-prompt', 'bounds', e); }
    const w = Math.min(WIDTH, Math.max(240, area.width - 2 * SHELL_PAD));
    const x = Math.round(area.x + (area.width - w) / 2);
    const y = Math.round((area.y || 0) + SHELL_PAD) || cardTop();
    return { x, y, width: w, height: HEIGHT };
}

async function ensureView(windowRecord) {
    if (windowRecord.hangPrompt) {
        if (windowRecord.hangPromptReady)
            await windowRecord.hangPromptReady;
        return windowRecord.hangPrompt;
    }
    const view = createOverlayView(windowRecord.window, {
        preload: 'hang-prompt-preload.js',
        page: 'renderer/HangPrompt/index.html',
        hidden: true,
        logTag: 'hang-prompt',
    });
    windowRecord.hangPrompt = view;
    view.webContents.ipc.on('hang:wait', () => hide(windowRecord));
    view.webContents.ipc.on('hang:stop', () => {
        const ctx = windowRecord.hangPromptCtx;
        hide(windowRecord);
        if (!ctx) return;
        const tab = ctx.tabs?.tab(ctx.tabIndex)?.view;
        if (tab && tab.webContents && !tab.webContents.isDestroyed()) {
            tab._killedForHang = true;
            try { tab.webContents.forcefullyCrashRenderer(); }
            catch (e) { log.error('tabs', 'could not stop the hung page', e); }
        }
    });
    windowRecord.hangPromptReady = new Promise(res => view.webContents.once('did-finish-load', () => res()));
    await windowRecord.hangPromptReady;
    return view;
}

async function show(windowRecord, tabs, tabIndex, host) {
    if (!windowRecord) return;
    windowRecord.hangPromptCtx = { tabs, tabIndex };
    try {
        const view = await ensureView(windowRecord);
        view.setBounds(boundsFor(windowRecord));
        // above the page, otherwise you don't see it
        try {
            windowRecord.window.contentView.removeChildView(view);
            windowRecord.window.contentView.addChildView(view);
        }
        catch (e) { log.debug('hang-prompt', 'raise', e); }
        view.webContents.send('hang:data', { host });
        view.setVisible(true);
        windowRecord.hangPromptOpen = true;
        signalEnter(view); // fade in
        try { view.webContents.focus(); }
        catch (e) { log.debug('hang-prompt', 'focus', e); }
    }
    catch (e) { log.error('tabs', 'hang prompt show', e); }
}

function hide(windowRecord) {
    if (!windowRecord?.hangPrompt || !windowRecord.hangPromptOpen)
        return;
    windowRecord.hangPromptOpen = false;
    const ctx = windowRecord.hangPromptCtx;
    if (ctx) {
        const tab = ctx.tabs?.tab(ctx.tabIndex)?.view;
        if (tab) tab._hangPrompt = false;
    }
    const view = windowRecord.hangPrompt;
    hideView(view);
    try { require('./focus-return').handBack(windowRecord, view); }
    catch (e) { log.warn('hang-prompt', 'hand back focus', e); }
}

module.exports = { show, hide };
