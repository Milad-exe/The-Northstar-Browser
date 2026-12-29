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
 *   name, isOpen(wd), close(wd), view(wd)
 *   also(wd)         other views that count as inside it
 *   anchor(wd)       its button's rect, or null; without the function, a press
 *                    in the chrome is not judged here
 *   onOwnPress(wd)   that button was pressed
 *   tooSoon(wd)      it came up this moment, so a press isn't about it
 *   keepOnBlur       going to another app and back must not lose it
 */
const POPUPS = [
    {
        // Extension action popups: child windows, so a press can never land
        // "inside" one from here. No anchor: a chrome press may be the action
        // button opening one, and the renderer owns that strip.
        name: 'action-popups',
        isOpen: wd => actionPopupsOf(wd).length > 0,
        view: () => null,
        close: wd => {
            for (const p of actionPopupsOf(wd)) {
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

/** Live extension action popups whose parent is `wd`'s window. */
function actionPopupsOf(wd) {
    try { return require('./extensions').popupsOf(wd.window); }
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

function closeOne(wd, p) {
    try { p.close(wd); }
    catch (e) { log.warn('popup-dismiss', `close ${p.name}`, e); }
}

/** Close every popup in `wd` (the OS-owned presses and window changes), but
 *  the one named `except`: it is opening. */
function dismissAll(wd, { blur = false, except = '' } = {}) {
    if (!wd)
        return;
    for (const p of POPUPS)
        if (p.name !== except && p.isOpen(wd) && !((blur || except) && p.keepOnBlur))
            closeOne(wd, p);
}

const PRESS = new Set(['mouseDown', 'touchStart', 'gestureTapDown']);

const anyOpen = wd => POPUPS.some(p => { try { return p.isOpen(wd); } catch { return false; } });

/** `wc` was pressed at input.x, input.y (its own coordinates). */
function onPress(wd, wc, input) {
    if (!wd.window || wd.window.isDestroyed())
        return;
    const fromChrome = wc === wd.window.webContents;
    for (const p of POPUPS) {
        if (!p.isOpen(wd) || p.tooSoon?.(wd) || (viewWc(p.view(wd)) === wc && !onShadow(p.view(wd), input))
            || (p.also && p.also(wd).some(v => viewWc(v) === wc)))
            continue; // closed, only just up, or the press is inside it
        if (fromChrome) {
            if (!p.anchor)
                continue;
            if (inRect(p.anchor(wd), input.x, input.y)) {
                p.onOwnPress?.(wd);
                continue;
            }
        }
        closeOne(wd, p);
    }
    if (!anyOpen(wd))
        disarm(wd);
}

/*
 * The press listeners are ARMED only while a popup is open. `input-event`
 * hands main every input event of a surface — each mouse move, wheel tick and
 * key — so a listener left on every tab all the time made the whole app lag.
 * Each popup's open path calls arm(wd); the listeners come off as soon as no
 * popup is open (checked on every press, and by a slow sweep for the popups
 * that close by other routes).
 */
let wmRef = null;
const armed = new Map(); // wd -> { wcs: Map<webContents, listener>, sweep }

function arm(wd) {
    if (!wmRef || !wd?.window || wd.window.isDestroyed())
        return;
    let st = armed.get(wd);
    if (!st) {
        st = { wcs: new Map(), sweep: null };
        st.sweep = setInterval(() => {
            try {
                if (wd.window.isDestroyed() || !anyOpen(wd))
                    disarm(wd);
            }
            catch (e) { log.debug('popup-dismiss', 'sweep', e); disarm(wd); }
        }, 500);
        armed.set(wd, st);
    }
    // Every surface of this window — re-collected on each arm, so tabs and
    // overlays created since the last one are covered too.
    for (const wc of webContents.getAllWebContents()) {
        if (st.wcs.has(wc))
            continue;
        try {
            if (wc.isDestroyed() || wmRef.getWindowByWebContents(wc) !== wd)
                continue;
        }
        catch (e) { log.debug('popup-dismiss', 'resolve surface', e); continue; }
        const fn = (_e, input) => {
            if (input && PRESS.has(input.type))
                onPress(wd, wc, input);
        };
        wc.on('input-event', fn);
        st.wcs.set(wc, fn);
    }
}

function disarm(wd) {
    const st = armed.get(wd);
    if (!st)
        return;
    armed.delete(wd);
    clearInterval(st.sweep);
    for (const [wc, fn] of st.wcs) {
        try {
            if (!wc.isDestroyed())
                wc.removeListener('input-event', fn);
        }
        catch (e) { log.debug('popup-dismiss', 'disarm', e); }
    }
}

function watchWindow(wm, win) {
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
                dismissAll(wm.getWindowByWebContents(win.webContents), { blur: true });
            }
            catch (e) { log.debug('popup-dismiss', 'window blur', e); }
        }, 60);
    });
}

/**
 * Start watching: every window's blur, and each new extension action popup.
 * Called once, from ipc/popup-dismiss.js's register(), with the WindowManager.
 */
function start(wm) {
    wmRef = wm;
    const { BrowserWindow } = require('electron');
    for (const w of BrowserWindow.getAllWindows())
        watchWindow(wm, w);
    app.on('browser-window-created', (_e, w) => watchWindow(wm, w));
    // An action popup is the one popup no ipc/ open path arms for.
    try {
        require('./extensions').onPopupCreated?.((popup) => {
            try { arm(wm.getWindowByWebContents(popup.parent?.webContents)); }
            catch (e) { log.debug('popup-dismiss', 'arm for action popup', e); }
        });
    }
    catch (e) { log.warn('popup-dismiss', 'could not watch extension popups', e); }
}

module.exports = { add, start, dismissAll, arm, anyOpen, pressed: onPress };
