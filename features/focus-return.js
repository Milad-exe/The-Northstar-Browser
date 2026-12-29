'use strict';
// gives the keyboard back when a panel closes
// when a focused view gets hidden Chromium leaves the focus in it and every key goes nowhere
// refocusPage: to the page, for panels that are done (bookmark saved, dialog answered)
// handBack: to whatever had it before the panel, unless something took it since
const log = require('./log');
const { overlayViewsOf } = require('./overlay-registry');

let seq = 0;
const stamps = new Map(); // webContents id -> focus order, higher = later

function track(wc) {
    if (!wc || typeof wc.on !== 'function')
        return;
    const id = wc.id;
    wc.on('focus', () => { stamps.set(id, ++seq); });
    // wait a bit, handBack still needs to look up a panel that was just destroyed
    wc.once('destroyed', () => { setTimeout(() => stamps.delete(id), 5000).unref?.(); });
}

let bound = false;
function bind(app) {
    if (bound || !app)
        return;
    bound = true;
    try {
        app.on('web-contents-created', (_e, wc) => track(wc));
        // bind() can run after the first window
        for (const wc of require('electron').webContents.getAllWebContents())
            track(wc);
    }
    catch (e) { log.warn('focus-return', 'bind', e); }
}

// candidates are { kind: 'chrome' | 'panel' | 'page', id }
// null if something else took the keyboard already, or nothing ever had it
function pickReturn(stampOf, hiddenId, candidates) {
    const s = (id) => stampOf(id) || 0;
    const hidden = s(hiddenId);
    if (!hidden)
        return null;
    // something took it after the panel, leave it there
    if (candidates.some(c => c.id !== hiddenId && s(c.id) > hidden))
        return null;
    let best = null;
    for (const c of candidates) {
        if (c.id === hiddenId)
            continue;
        if (!best || s(c.id) > s(best.id))
            best = c;
    }
    // nothing had it before, so the page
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
        return webContentsOf(windowRecord.appView); // a site app window only has one page
    const t = windowRecord?.tabs;
    return webContentsOf(t?.tab(t.activeTabIndex)?.view);
}

// or the chrome if there's no tab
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

// call it before destroying the view, handBack needs the id
function webContentsIdOf(view) {
    try { return view?.webContents?.id ?? null; }
    catch { return null; }
}

// takes a view, or the id it had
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
