'use strict';
// remembers for a minute that a desktop app wasn't found
// the library runs reg.exe twice per request, and 1Password asks on every tab switch,
// so w/o its app installed each switch started four programs
const log = require('./log');

const RETRY_MS = 60_000;
const missing = new Map(); // "extension id|app name" -> when we last looked

// `open()` resolves to { settled }, a promise for whether the app answered
// `refuse()` tells the extension the port closed
async function connect(key, open, refuse, now = Date.now) {
    const last = missing.get(key);
    if (last !== undefined && now() - last < RETRY_MS) {
        // after this reply, same as the library does it
        setImmediate(() => {
            try { refuse(); }
            catch (e) { log.debug('native-hosts', 'disconnect', e); }
        });
        return;
    }
    const { settled } = await open();
    // not awaited, it only settles once the app starts or we give up
    settled.then((connected) => {
        if (connected)
            missing.delete(key);
        else
            missing.set(key, now());
    }).catch((e) => log.debug('native-hosts', 'launch', e));
}

module.exports = { connect, RETRY_MS, _reset: () => missing.clear() };
