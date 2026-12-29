// created once per window and then shown/hidden, loadFile steals the focus from the
// address bar and eats a key press
const log = require('../features/log');
const { createOverlayView } = require('../features/overlay-view');
const ITEM_HEIGHT = 38;
// a view clips at its bounds, so the shadow needs room inside it: 20px each side, 26px below
// same numbers as the body padding in renderer/Suggestions/styles.css
// no room on top, that would push the card away from the address bar
const PAD_X = 20;
const PAD_BOTTOM = 26;
const LIST_CHROME = PAD_BOTTOM + 8; // bottom padding + the card's own
// 8 rows is the cap in renderer/lib/address-suggestions.js, so it never has to scroll
const MAX_HEIGHT = 8 * ITEM_HEIGHT + LIST_CHROME;
// always full height, a shorter panel would hide the last results
const PANEL_HEIGHT = MAX_HEIGHT;
async function ensureView(windowRecord) {
    if (windowRecord.suggestions) {
        if (windowRecord.suggestionsReady)
            await windowRecord.suggestionsReady;
        return windowRecord.suggestions;
    }
    // no radius on the view, it would clip the card's shadow at the corners
    const view = createOverlayView(windowRecord.window, {
        preload: 'suggestions-preload.js',
        page: 'renderer/Suggestions/index.html',
        radius: 0,
        hidden: true,
        logTag: 'suggestions',
    });
    windowRecord.suggestions = view;
    try {
        windowRecord.window.webContents.send('suggestions-created');
    }
    catch (e) { log.debug('suggestions', 'tell the chrome', e); }
    windowRecord.suggestionsReady = new Promise(res => view.webContents.once('did-finish-load', () => res()));
    await windowRecord.suggestionsReady;
    // loadFile steals the focus, so give it back
    try {
        windowRecord.window.webContents.focus();
    }
    catch (e) { log.debug('suggestions', 'focus the address bar', e); }
    return view;
}
function hideView(windowRecord) {
    if (!windowRecord.suggestions)
        return false;
    try {
        windowRecord.suggestions.setVisible(false);
        return true;
    }
    catch {
        return false;
    }
}
function register(ipcMain, { windowManager }) {
    // done while idle, so loadFile can't interrupt someone typing
    ipcMain.handle('suggestions-warm', async (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        try {
            await ensureView(windowRecord);
            return true;
        }
        catch (err) {
            console.error('suggestions-warm:', err);
            return false;
        }
    });
    ipcMain.handle('suggestions-open', async (_e, payload) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        const { bounds, items = [], activeIndex = -1, query = '', engine = '' } = payload || {};
        const turn = windowRecord.suggestionsTurn = (windowRecord.suggestionsTurn || 0) + 1;
        try {
            const view = await ensureView(windowRecord);
            // it may have been closed or reopened while the view was loading
            if (windowRecord.suggestionsTurn !== turn)
                return false;
            view.setBounds(itemBounds(bounds, items.length));
            // created once, so newer tabs end up above it
            // skip it if it's already on top, this runs on every key press and restacking takes ~5 ms
            try {
                const kids = windowRecord.window.contentView.children;
                if (kids[kids.length - 1] !== view) {
                    windowRecord.window.contentView.removeChildView(view);
                    windowRecord.window.contentView.addChildView(view);
                }
            }
            catch (e) { log.debug('suggestions', 'suggestions-open', e); }
            view.setVisible(true);
            view.webContents.send('suggestions-data', { items, activeIndex, query, engine });
            return true;
        }
        catch (err) {
            console.error('suggestions-open:', err);
            return false;
        }
    });
    ipcMain.handle('suggestions-update', async (_e, payload) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord || !windowRecord.suggestions)
            return false;
        const { bounds, items = [], activeIndex = -1, query = '', engine = '' } = payload || {};
        try {
            if (bounds && typeof bounds.left === 'number') {
                windowRecord.suggestions.setBounds(itemBounds(bounds, items.length));
            }
            windowRecord.suggestions.webContents.send('suggestions-data', { items, activeIndex, query, engine });
            return true;
        }
        catch (err) {
            console.error('suggestions-update:', err);
            return false;
        }
    });
    ipcMain.handle('suggestions-close', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        windowRecord.suggestionsTurn = (windowRecord.suggestionsTurn || 0) + 1;
        return hideView(windowRecord);
    });
    ipcMain.handle('suggestions-select', (_e, item) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        try {
            windowRecord.window.webContents.send('suggestion-selected', item);
            hideView(windowRecord);
            return true;
        }
        catch (err) {
            console.error('suggestions-select:', err);
            return false;
        }
    });
    // lets the chrome skip its hide-on-blur while the click goes through
    ipcMain.handle('suggestions-pointer-down', (_e) => {
        for (const w of windowManager.getAllWindows()) {
            if (w.suggestions?.webContents === _e.sender) {
                try {
                    w.window.webContents.send('suggestions-pointer-down');
                }
                catch (e) { log.debug('suggestions', 'suggestions-pointer-down', e); }
                break;
            }
        }
        return true;
    });
    // so Enter opens the row under the pointer
    ipcMain.handle('suggestions-hover', (_e, index) => {
        for (const w of windowManager.getAllWindows()) {
            if (w.suggestions?.webContents === _e.sender) {
                try { w.window.webContents.send('suggestion-hover', index); }
                catch (e) { log.debug('suggestions', 'suggestions-hover', e); }
                break;
            }
        }
        return true;
    });
}
// `bounds` is where the card goes, the view is bigger to fit the shadow
// x can go negative, only the shadow is off screen
function itemBounds(bounds, count) {
    // same height for any number of results, otherwise the panel resizes with every key press
    void count;
    return {
        x: Math.floor(bounds.left - PAD_X),
        y: Math.max(0, Math.floor(bounds.top)),
        width: Math.floor(bounds.width + PAD_X * 2),
        height: PANEL_HEIGHT,
    };
}

module.exports = { register, itemBounds, PAD_X, PAD_BOTTOM, ITEM_HEIGHT, LIST_CHROME, MAX_HEIGHT, PANEL_HEIGHT };