'use strict';
/**
 * Click-outside dismissal for every UI popup, in ONE place.
 *
 * Each popup (the panels of features/panel.js, the context menu) is its own
 * WebContentsView, and an extension's action popup is its own child window, so
 * no single DOM sees every click. This watches from main, where every surface
 * reports:
 *   - a mouse/touch press in ANY webContents of the window (page, overlay, side
 *     panel, find bar, …) closes every open popup except the one pressed in;
 *   - a press in the chrome closes a panel unless it lands on the panel's own
 *     button: that click is the button's to handle, and it closes the panel;
 *   - the window losing focus (another app, a second window) closes them all -
 *     extension action popups included, which their library deliberately keeps
 *     open when focus leaves the app (unless the popup itself took focus);
 *   - presses the OS keeps for itself (caption, drag regions, resize borders)
 *     arrive through dismissAll() from the window hooks in ipc/menu.js and
 *     features/window-manager.js;
 *   - a press the page itself reports (preload.js content-view-click), through
 *     pressed().
 * Closing twice is a no-op.
 */
const log = require('./log');
const { inShadow } = require('./overlay-bounds');
const { app, webContents } = require('electron');

const inRect = (r, x, y) => !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

/*
 * Every popup there is; each adds itself (add):
 *   name, isOpen(windowRecord), close(windowRecord), view(windowRecord)
 *   also(windowRecord)         other views that count as inside it
 *   anchor(windowRecord)       its button's rect, or null; without the function, a press
 *                    in the chrome is not judged here
 *   onOwnPress(windowRecord)   that button was pressed
 *   tooSoon(windowRecord)      it came up this moment, so a press isn't about it
 *   keepOnBlur       going to another app and back must not lose it
 */
const POPUPS = [
    {
        // Extension action popups: child windows, so a press can never land
        // "inside" one from here. No anchor: a chrome press may be the action
        // button opening one, and the renderer owns that strip.
        name: 'action-popups',
        isOpen: windowRecord => actionPopupsOf(windowRecord).length > 0,
        view: () => null,
        close: windowRecord => {
            for (const p of actionPopupsOf(windowRecord)) {
                // Focus moved INTO the popup: it is being used, not left.
                if (p.browserWindow?.isFocused())
                    continue;
                try { p.destroy(); }
                catch (e) { log.debug('popup-dismiss', 'action popup', e); }
            }
        },
    },
];

const add = (popup) => { POPUPS.push(popup); };

/** Live extension action popups whose parent is `windowRecord`'s window. */
function actionPopupsOf(windowRecord) {
    try { return require('./extensions').popupsOf(windowRecord.window); }
    catch { return []; }
}

function viewWc(view) {
    try { return view?.webContents || null; }
    catch { return null; }
}

/** A press on the see-through margin a panel keeps for its shadow is a press
 *  beside the panel, not in it (features/overlay-bounds.js SHADOW_GUTTER). */
function onShadow(view, input) {
    try { return !!view?.castsShadow && inShadow(view.getBounds(), input.x, input.y); }
    catch (e) { log.debug('popup-dismiss', 'shadow margin', e); return false; }
}

function closeOne(windowRecord, p) {
    try { p.close(windowRecord); }
    catch (e) { log.warn('popup-dismiss', `close ${p.name}`, e); }
}

/** Close every popup in `windowRecord` (the OS-owned presses and window changes), but
 *  the one named `except`: it is opening. */
function dismissAll(windowRecord, { blur = false, except = '' } = {}) {
    if (!windowRecord)
        return;
    for (const p of POPUPS)
        if (p.name !== except && p.isOpen(windowRecord) && !((blur || except) && p.keepOnBlur))
            closeOne(windowRecord, p);
}

const PRESS = new Set(['mouseDown', 'touchStart', 'gestureTapDown']);

const isAnyOpen = windowRecord => POPUPS.some(p => { try { return p.isOpen(windowRecord); } catch { return false; } });

/** `wc` was pressed at input.x, input.y (its own coordinates). */
function onPress(windowRecord, wc, input) {
    if (!windowRecord.window || windowRecord.window.isDestroyed())
        return;
    const fromChrome = wc === windowRecord.window.webContents;
    for (const p of POPUPS) {
        if (!p.isOpen(windowRecord) || p.tooSoon?.(windowRecord) || (viewWc(p.view(windowRecord)) === wc && !onShadow(p.view(windowRecord), input))
            || (p.extraViews && p.extraViews(windowRecord).some(v => viewWc(v) === wc)))
            continue; // closed, only just up, or the press is inside it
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

/*
 * The press listeners are ARMED only while a popup is open. `input-event`
 * hands main every input event of a surface — each mouse move, wheel tick and
 * key — so a listener left on every tab all the time made the whole app lag.
 * Each popup's open path calls arm(windowRecord); the listeners come off as soon as no
 * popup is open (checked on every press, and by a slow sweep for the popups
 * that close by other routes).
 */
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
    // Every surface of this window — re-collected on each arm, so tabs and
    // overlays created since the last one are covered too.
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
        // Opening a focused overlay churns focus and can blur the window for a
        // moment; only a window that is STILL unfocused shortly after has
        // really lost the user.
        setTimeout(() => {
            try {
                if (win.isDestroyed() || win.isFocused())
                    return;
                // A child window taking focus (an extension's action popup)
                // is still this window being used; the action-popups entry
                // keeps a focused popup open.
                dismissAll(windowManager.getWindowByWebContents(win.webContents), { blur: true });
            }
            catch (e) { log.debug('popup-dismiss', 'window blur', e); }
        }, 60);
    });
}

/**
 * Start watching: every window's blur, and each new extension action popup.
 * Called once, from ipc/popup-dismiss.js's register(), with the WindowManager.
 */
function start(manager) {
    windowManager = manager;
    const { BrowserWindow } = require('electron');
    for (const w of BrowserWindow.getAllWindows())
        watchWindow(manager, w);
    app.on('browser-window-created', (_e, w) => watchWindow(manager, w));
    // An action popup is the one popup no ipc/ open path arms for.
    try {
        require('./extensions').onPopupCreated?.((popup) => {
            try { arm(manager.getWindowByWebContents(popup.parent?.webContents)); }
            catch (e) { log.debug('popup-dismiss', 'arm for action popup', e); }
        });
    }
    catch (e) { log.warn('popup-dismiss', 'could not watch extension popups', e); }
}

module.exports = { add, start, dismissAll, arm, isAnyOpen, pressed: onPress };
