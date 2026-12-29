'use strict';
// signalEnter() tells a panel that was just shown to fade in, see surface-anim.js
// closing doesn't fade
const log = require('./log');

function signalEnter(view) {
    try { view.webContents.send('overlay:enter'); }
    catch (e) { log.debug('overlay-anim', 'signalEnter', e); }
}

function hideView(view) {
    try { view.setVisible(false); }
    catch (e) { log.debug('overlay-anim', 'hide', e); }
}

module.exports = { signalEnter, hideView };
