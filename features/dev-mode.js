'use strict';
// extras for tabs on localhost, *.test, *.local etc: a "Dev" chip with the console error count,
// the full address, and no tab sleep or auto-archive (a reload can re-run a build)
// nothing gets saved
const log = require('./log');

const { devHost } = require('../renderer/lib/util');
const isDevUrl = (url) => !!devHost(url);

// calls send(count) on every change, 0 after a navigation
// pass the same `seen` to keep counting on a page you watched before
function watchConsole(wc, getUrl, send, seen = { count: 0 }) {
    const emit = () => { try { send(seen.count); } catch (e) { log.debug('dev-mode', 'send', e); } };
    wc.on('console-message', (e, level) => {
        // an event with .level since Electron 38, before that a number (3)
        const lvl = e && e.level !== undefined ? e.level : level;
        if (lvl !== 'error' && lvl !== 3)
            return;
        if (!isDevUrl(getUrl()))
            return;
        seen.count++;
        emit();
    });
    wc.on('did-start-navigation', (d) => {
        const main = d && d.isMainFrame !== undefined ? d.isMainFrame : true;
        if (!main || (d && d.isSameDocument))
            return;
        if (seen.count) { seen.count = 0; emit(); }
    });
}

function run(wc, action) {
    if (!wc || wc.isDestroyed())
        return false;
    switch (action) {
        case 'devtools':
            wc.openDevTools({ mode: 'right' });
            return true;
        case 'console':
            wc.openDevTools({ mode: 'bottom' });
            wc.once('devtools-opened', () => {
                try { wc.devToolsWebContents?.executeJavaScript("DevToolsAPI?.showPanel?.('console')"); }
                catch (e) { log.debug('dev-mode', 'console panel', e); }
            });
            if (wc.isDevToolsOpened()) {
                try { wc.devToolsWebContents?.executeJavaScript("DevToolsAPI?.showPanel?.('console')"); }
                catch (e) { log.debug('dev-mode', 'console panel', e); }
            }
            return true;
        case 'hard-reload':
            wc.reloadIgnoringCache();
            return true;
        default:
            return false;
    }
}

module.exports = { devHost, isDevUrl, watchConsole, run };
