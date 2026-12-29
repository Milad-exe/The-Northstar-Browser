'use strict';
/**
 * Remembers which desktop apps an extension asked for and could not reach.
 *
 * electron-chrome-extensions looks a native-messaging app up in the registry
 * by starting reg.exe, twice per request, and remembers nothing. 1Password
 * asks for its desktop app on every tab change, under two names: without that
 * app on the computer, each switch started four programs (220 over 100 tab
 * actions) and held the main process for each one.
 *
 * Only a failure is remembered, and only for a minute, so an app installed
 * while the browser is open is found on the next try after that. A request
 * that would have failed again gets the same answer the library gives it: the
 * port disconnects.
 */
const log = require('./log');

const RETRY_MS = 60_000;
const missing = new Map(); // "extension id|app name" → when it was last looked for

/**
 * One request. `open()` looks for the app and resolves to { settled }, itself a
 * promise of whether the app answered; `refuse()` says the port is closed.
 */
async function connect(key, open, refuse, now = Date.now) {
    const last = missing.get(key);
    if (last !== undefined && now() - last < RETRY_MS) {
        // After this reply, as the library's own answer is.
        setImmediate(() => {
            try { refuse(); }
            catch (e) { log.debug('native-hosts', 'disconnect', e); }
        });
        return;
    }
    const { settled } = await open();
    // Not awaited: it settles once the app has started or been given up on.
    settled.then((connected) => {
        if (connected)
            missing.delete(key);
        else
            missing.set(key, now());
    }).catch((e) => log.debug('native-hosts', 'launch', e));
}

module.exports = { connect, RETRY_MS, _reset: () => missing.clear() };
