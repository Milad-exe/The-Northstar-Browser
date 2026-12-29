'use strict';
/**
 * What a page view shows BEHIND the page: its ground.
 *
 * A web page is drawn for the engine's white ground (a site that sets no
 * background of its own expects one), so that is where every web page ends up.
 * But until a view has painted its first frame there is no page yet, only the
 * ground: a new tab on a dark theme was a solid white card for as long as the
 * server took to answer and the stylesheet to load. So a fresh view starts
 * see-through, showing the chrome's own page card, and turns white when its
 * page first paints (preload/preload.js, 'page:painted').
 *
 * It fails towards white: a page that finishes loading without ever reporting
 * a setBackground (an empty document, no preload) gets its white ground shortly after.
 * Once turned, a view stays white: across later navigations Chromium keeps the
 * old page up until the new one paints. Only a discarded renderer starts over
 * (reset).
 */
const log = require('../log');

const CLEAR = '#00000000';
const WHITE = '#ffffff';
const SETTLE_MS = 500;

function setBackground(tab, color) {
    try { tab.setBackgroundColor(color); }
    catch (e) { log.debug('page-ground', 'setBackgroundColor', e); }
}

/** The page has a frame of its own (or never will): give it its ground. */
function turnWhite(tab) {
    clearTimeout(tab._groundTimer);
    if (tab._groundReady || tab._groundInternal)
        return; // an app page needs no ground, and says nothing of the next page
    tab._groundReady = true;
    setBackground(tab, WHITE);
}

/** Loaded and on screen with no setBackground reported: give the setBackground a moment, then
 *  stop waiting. A hidden view cannot setBackground, so it waits until it is shown. */
function turnWhiteSoon(tab) {
    clearTimeout(tab._groundTimer);
    if (!tab._groundArmed || tab._groundReady)
        return;
    tab._groundTimer = setTimeout(() => {
        try {
            const wc = tab.webContents;
            if (!wc || wc.isDestroyed() || wc.isLoading() || !tab.getVisible())
                return;
            turnWhite(tab);
        }
        catch (e) { log.debug('page-ground', 'turnWhiteSoon', e); }
    }, SETTLE_MS);
}

function watchFirstPaint(tab) {
    if (tab._groundArmed)
        return;
    tab._groundArmed = true;
    const wc = tab.webContents;
    // Scoped to this view: a page can only ever turn its own ground.
    wc.ipc.on('page:painted', () => turnWhite(tab));
    wc.on('did-stop-loading', () => turnWhiteSoon(tab));
}

/** Set `tab`'s ground for what it is showing. `internal` pages stay clear. */
function apply(tab, internal) {
    tab._groundInternal = !!internal;
    if (internal) {
        setBackground(tab, CLEAR);
        return;
    }
    if (!tab._groundReady) {
        try { watchFirstPaint(tab); }
        catch (e) {
            log.debug('page-ground', 'watchFirstPaint', e);
            tab._groundReady = true; // nothing would ever release it
        }
    }
    setBackground(tab, tab._groundReady ? WHITE : CLEAR);
}

/** The renderer was discarded: there is no page behind this view again. */
function reset(tab) {
    clearTimeout(tab._groundTimer);
    tab._groundReady = false;
    apply(tab, tab._groundInternal);
}

module.exports = { apply, turnWhite, turnWhiteSoon, reset, CLEAR, WHITE, SETTLE_MS };
