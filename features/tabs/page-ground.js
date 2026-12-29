'use strict';
// the background behind a page
// see-through until the first paint, so a new tab doesn't flash white on a dark theme,
// then white because sites w/o a background expect that
// if the page never says it painted, it turns white shortly after loading
const log = require('../log');

const CLEAR = '#00000000';
const WHITE = '#ffffff';
const SETTLE_MS = 500;

function setBackground(tab, color) {
    try { tab.setBackgroundColor(color); }
    catch (e) { log.debug('page-ground', 'setBackgroundColor', e); }
}

function turnWhite(tab) {
    clearTimeout(tab._groundTimer);
    if (tab._groundReady || tab._groundInternal)
        return; // our own pages don't need one
    tab._groundReady = true;
    setBackground(tab, WHITE);
}

// a hidden page doesn't paint, so this waits until it's shown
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
    wc.ipc.on('page:painted', () => turnWhite(tab));
    wc.on('did-stop-loading', () => turnWhiteSoon(tab));
}

// our own pages stay see-through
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
            tab._groundReady = true; // or nothing would ever turn it white
        }
    }
    setBackground(tab, tab._groundReady ? WHITE : CLEAR);
}

// the renderer is gone, so there's no page behind it anymore
function reset(tab) {
    clearTimeout(tab._groundTimer);
    tab._groundReady = false;
    apply(tab, tab._groundInternal);
}

module.exports = { apply, turnWhite, turnWhiteSoon, reset, CLEAR, WHITE, SETTLE_MS };
