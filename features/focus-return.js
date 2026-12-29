'use strict';
/**
 * Where the keyboard goes when a panel closes (the native build's
 * ops.rs refocus_page / hand_back_keyboard).
 *
 * Every surface is its own webContents, and Chromium does not pass focus on
 * when the focused view is hidden: the keyboard stayed in the hidden panel
 * (every key went nowhere), or callers handed it to the CHROME, which left the
 * address field focused after a bookmark was saved, so Space and Page Down
 * went nowhere either.
 *
 *   - refocusPage(windowRecord): the active page gets the keyboard (the chrome when the
 *     space has no tab). For a panel that finished its job on the page — a
 *     saved bookmark, an address entered, a page dialog answered.
 *   - handBack(windowRecord, view): `view` was hidden. If it still had the keyboard, it
 *     goes back to whichever surface had it before — the chrome (a menu
 *     opened from the address field), another panel still showing, or the
 *     page. Not when something has taken it since (a click on the page that
 *     closed the panel already moved it there).
 *
 * Who-had-it-when comes from each webContents' own 'focus' event, stamped in
 * order (track(), installed for every webContents by bind()).
 */
const log = require('./log');
const { overlayViewsOf } = require('./overlay-registry');

let seq = 0;
const stamps = new Map(); // webContents id → focus order (higher = later)

function track(wc) {
    if (!wc || typeof wc.on !== 'function')
        return;
    const id = wc.id;
    wc.on('focus', () => { stamps.set(id, ++seq); });
    // Kept a moment past 'destroyed': a panel closed by destroying its view
    // still has to be found as the one that had the keyboard (handBack).
    wc.once('destroyed', () => { setTimeout(() => stamps.delete(id), 5000).unref?.(); });
}

let bound = false;
function bind(app) {
    if (bound || !app)
        return;
    bound = true;
    try {
        app.on('web-contents-created', (_e, wc) => track(wc));
        // Any already alive (the module can be bound after the first window).
        for (const wc of require('electron').webContents.getAllWebContents())
            track(wc);
    }
    catch (e) { log.warn('focus-return', 'bind', e); }
}

/**
 * Pure: whom to hand the keyboard to after `hiddenId` was hidden.
 * `candidates` are { kind: 'chrome' | 'panel' | 'page', id } — the chrome,
 * the panels STILL showing, and the pages. Returns the candidate that had the
 * keyboard last, or null when the hidden view no longer had it (someone took
 * it since) or nothing ever had it.
 */
function pickReturn(stampOf, hiddenId, candidates) {
    const s = (id) => stampOf(id) || 0;
    const hidden = s(hiddenId);
    if (!hidden)
        return null;
    // Someone took the keyboard after the panel did: leave it there.
    if (candidates.some(c => c.id !== hiddenId && s(c.id) > hidden))
        return null;
    let best = null;
    for (const c of candidates) {
        if (c.id === hiddenId)
            continue;
        if (!best || s(c.id) > s(best.id))
            best = c;
    }
    // Nothing had it before the panel: the page (as the native build).
    if (best && !s(best.id))
        return candidates.find(c => c.kind === 'page') || best;
    return best;
}

function webContentsOf(view) {
    try { return view?.webContents && !view.webContents.isDestroyed() ? view.webContents : null; }
    catch { return null; }
}

function isShown(view) {
    try { return typeof view.getVisible === 'function' ? view.getVisible() : true; }
    catch { return false; }
}

function activePageWc(windowRecord) {
    if (windowRecord?.appView)
        return webContentsOf(windowRecord.appView); // a site app's window: its one page
    const t = windowRecord?.tabs;
    return webContentsOf(t?.tab(t.activeTabIndex)?.view);
}

/** The keyboard goes to the active page, or the chrome when there is none. */
function refocusPage(windowRecord) {
    if (!windowRecord?.window || windowRecord.window.isDestroyed())
        return;
    try {
        const page = activePageWc(windowRecord);
        if (page)
            page.focus();
        else
            windowRecord.window.webContents.focus();
    }
    catch (e) { log.debug('focus-return', 'refocus page', e); }
}

/** A view's webContents id — take it BEFORE destroying a view, for handBack. */
function webContentsIdOf(view) {
    try { return view?.webContents?.id ?? null; }
    catch { return null; }
}

/** `view` (or the webContents id it had) was just hidden or destroyed: hand
 *  the keyboard back if it still had it. */
function handBack(windowRecord, view) {
    if (!windowRecord?.window || windowRecord.window.isDestroyed())
        return;
    const hiddenId = typeof view === 'number' ? view : webContentsIdOf(view);
    if (hiddenId == null)
        return;
    try {
        const chrome = windowRecord.window.webContents;
        const candidates = [{ kind: 'chrome', id: chrome.id, wc: chrome }];
        for (const v of overlayViewsOf(windowRecord)) {
            const wc = webContentsOf(v);
            if (wc && wc.id !== hiddenId && isShown(v))
                candidates.push({ kind: 'panel', id: wc.id, wc });
        }
        const page = activePageWc(windowRecord);
        for (const { view: t } of windowRecord.tabs?.records?.values() || []) {
            const wc = webContentsOf(t);
            if (wc)
                candidates.push({ kind: 'page', id: wc.id, wc: page || wc });
        }
        const to = pickReturn(id => stamps.get(id), hiddenId, candidates);
        if (!to)
            return;
        if (to.kind === 'page')
            refocusPage(windowRecord);
        else
            to.wc.focus();
    }
    catch (e) { log.debug('focus-return', 'hand back', e); }
}

module.exports = { bind, track, pickReturn, refocusPage, handBack, webContentsIdOf, activePageWc };
