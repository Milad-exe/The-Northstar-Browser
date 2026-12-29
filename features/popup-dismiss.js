'use strict';
// closes popups when you click somewhere else
// every popup is its own view, so no page sees all the clicks. watch them from here instead
// - a click in any view closes all of them except the one that was clicked
// - a click on a panel's own button is left to the button
// - losing window focus closes them too, extension popups included
// - clicks the OS keeps (caption, borders) come in through dismissAll()
// - clicks a page reports come in through pressed()
const log = require('./log');
const { inShadow } = require('./overlay-bounds');
const { app, webContents } = require('electron');

const inRect = (r, x, y) => !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

// each popup adds itself with add()
// name, isOpen(windowRecord), close(windowRecord), view(windowRecord)
// extraViews(windowRecord): views that count as part of it
// anchor(windowRecord): rect of its button or null. w/o it clicks in the chrome are ignored
// onOwnPress(windowRecord): its button was clicked
// tooSoon(windowRecord): it only just opened, so ignore the click
// keepOnBlur: stays open when you switch apps
const POPUPS = [
    {
        // child windows, so clicks inside never show up here
        // no anchor, the click may be on the button that opens it and the renderer handles that
        name: 'action-popups',
        isOpen: windowRecord => actionPopupsOf(windowRecord).length > 0,
        view: () => null,
        close: windowRecord => {
            for (const p of actionPopupsOf(windowRecord)) {
                // the focus went into the popup
                if (p.browserWindow?.isFocused())
                    continue;
                try { p.destroy(); }
                catch (e) { log.debug('popup-dismiss', 'action popup', e); }
            }
        },
    },
];

const add = (popup) => { POPUPS.push(popup); };

function actionPopupsOf(windowRecord) {
    try { return require('./extensions').popupsOf(windowRecord.window); }
    catch { return []; }
}

function viewWc(view) {
    try { return view?.webContents || null; }
    catch { return null; }
}

// the shadow margin counts as outside
function onShadow(view, input) {
    try { return !!view?.castsShadow && inShadow(view.getBounds(), input.x, input.y); }
    catch (e) { log.debug('popup-dismiss', 'shadow margin', e); return false; }
}

function closeOne(windowRecord, p) {
    try { p.close(windowRecord); }
    catch (e) { log.warn('popup-dismiss', `close ${p.name}`, e); }
}

// `except` is the one that's opening
function dismissAll(windowRecord, { blur = false, except = '' } = {}) {
    if (!windowRecord)
        return;
    for (const p of POPUPS)
        if (p.name !== except && p.isOpen(windowRecord) && !((blur || except) && p.keepOnBlur))
            closeOne(windowRecord, p);
}

const PRESS = new Set(['mouseDown', 'touchStart', 'gestureTapDown']);

const isAnyOpen = windowRecord => POPUPS.some(p => { try { return p.isOpen(windowRecord); } catch { return false; } });

// x and y are relative to `wc`
function onPress(windowRecord, wc, input) {
    if (!windowRecord.window || windowRecord.window.isDestroyed())
        return;
    const fromChrome = wc === windowRecord.window.webContents;
    for (const p of POPUPS) {
        if (!p.isOpen(windowRecord) || p.tooSoon?.(windowRecord) || (viewWc(p.view(windowRecord)) === wc && !onShadow(p.view(windowRecord), input))
            || (p.extraViews && p.extraViews(windowRecord).some(v => viewWc(v) === wc)))
            continue; // closed, just opened, or clicked inside it
        if (fromChrome) {
            if (!p.anchor)
                continue;
            if (inRect(p.anchor(windowRecord), input.x, input.y)) {
                p.onOwnPress?.(windowRecord);
                continue;
            }
        }
        closeOne(windowRecord, p);
    }
    if (!isAnyOpen(windowRecord))
        disarm(windowRecord);
}

// only listen while a popup is open, input-event fires for every mouse move and lagged the app
let windowManager = null;
const armed = new Map(); // windowRecord -> { wcs: Map<webContents, listener>, sweep }

function arm(windowRecord) {
    if (!windowManager || !windowRecord?.window || windowRecord.window.isDestroyed())
        return;
    let state = armed.get(windowRecord);
    if (!state) {
        state = { wcs: new Map(), sweep: null };
        state.sweep = setInterval(() => {
            try {
                if (windowRecord.window.isDestroyed() || !isAnyOpen(windowRecord))
                    disarm(windowRecord);
            }
            catch (e) { log.debug('popup-dismiss', 'sweep', e); disarm(windowRecord); }
        }, 500);
        armed.set(windowRecord, state);
    }
    // again on every arm(), there may be new tabs or views
    for (const wc of webContents.getAllWebContents()) {
        if (state.wcs.has(wc))
            continue;
        try {
            if (wc.isDestroyed() || windowManager.getWindowByWebContents(wc) !== windowRecord)
                continue;
        }
        catch (e) { log.debug('popup-dismiss', 'resolve surface', e); continue; }
        const fn = (_e, input) => {
            if (input && PRESS.has(input.type))
                onPress(windowRecord, wc, input);
        };
        wc.on('input-event', fn);
        state.wcs.set(wc, fn);
    }
}

function disarm(windowRecord) {
    const state = armed.get(windowRecord);
    if (!state)
        return;
    armed.delete(windowRecord);
    clearInterval(state.sweep);
    for (const [wc, fn] of state.wcs) {
        try {
            if (!wc.isDestroyed())
                wc.removeListener('input-event', fn);
        }
        catch (e) { log.debug('popup-dismiss', 'disarm', e); }
    }
}

function watchWindow(windowManager, win) {
    if (!win || win.__northstarPopupBlur)
        return;
    win.__northstarPopupBlur = true;
    win.on('blur', () => {
        // opening a popup can blur the window for a moment, so check again
        setTimeout(() => {
            try {
                if (win.isDestroyed() || win.isFocused())
                    return;
                // a child window with the focus still counts as this window
                dismissAll(windowManager.getWindowByWebContents(win.webContents), { blur: true });
            }
            catch (e) { log.debug('popup-dismiss', 'window blur', e); }
        }, 60);
    });
}

// call once
function start(manager) {
    windowManager = manager;
    const { BrowserWindow } = require('electron');
    for (const w of BrowserWindow.getAllWindows())
        watchWindow(manager, w);
    app.on('browser-window-created', (_e, w) => watchWindow(manager, w));
    // extensions open these themselves, so nothing else calls arm() for them
    try {
        require('./extensions').onPopupCreated?.((popup) => {
            try { arm(manager.getWindowByWebContents(popup.parent?.webContents)); }
            catch (e) { log.debug('popup-dismiss', 'arm for action popup', e); }
        });
    }
    catch (e) { log.warn('popup-dismiss', 'could not watch extension popups', e); }
}

module.exports = { add, start, dismissAll, arm, isAnyOpen, pressed: onPress };
