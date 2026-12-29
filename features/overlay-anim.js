'use strict';
// signalEnter() tells a panel that was just shown to fade in, see surface-anim.js
// closing doesn't fade
const log = require('./log');

function signalEnter(view) {
    try { view.webContents.send('overlay:enter'); }
    catch (e) { log.debug('overlay-anim', 'signalEnter', e); }
}

// hides right away despite the name, and the returned cancel() does nothing
function playOutThenHide(view, onHidden) {
    try { view.setVisible(false); }
    catch (e) { log.debug('overlay-anim', 'hide', e); }
    if (onHidden) {
        try { onHidden(); }
        catch (e) { log.warn('overlay-anim', 'onHidden', e); }
    }
    return () => {};
}

module.exports = { signalEnter, playOutThenHide };
