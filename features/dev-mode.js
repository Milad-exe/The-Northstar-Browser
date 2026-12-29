'use strict';
/**
 * Developer mode for local pages. A tab showing a server on this machine or
 * your network's dev names (localhost, 127.0.0.1, [::1], *.localhost, *.test,
 * *.local) gets:
 *  - a "Dev" chip in the address bar with the page's console-error count,
 *    which opens DevTools, the console, a hard reload, or copies the URL;
 *  - the full address at rest (port and path, never shortened);
 *  - immunity from tab sleep and auto-archive (a sleeping dev server tab
 *    loses its state, and a reload can re-run a build).
 * Nothing here is persisted.
 */
const log = require('./log');

const { devHost } = require('../renderer/lib/util');
const isDevUrl = (url) => !!devHost(url);

/**
 * Count a tab's console errors while it shows a dev page, and tell the chrome.
 * `send(count)` is called on every change (0 after a navigation). The count is
 * kept in `seen`, for a caller that watches the same page again.
 */
function watchConsole(wc, getUrl, send, seen = { count: 0 }) {
    const emit = () => { try { send(seen.count); } catch (e) { log.debug('dev-mode', 'send', e); } };
    wc.on('console-message', (e, level) => {
        // Electron 38 passes an event with .level ('error'); older, a number (3).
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

/** A chrome action on the active dev tab. */
function run(wc, action) {
    if (!wc || wc.isDestroyed())
        return false;
    switch (action) {
        case 'devtools':
            wc.openDevTools({ mode: 'right' });
            return true;
        case 'console':
            wc.openDevTools({ mode: 'bottom' });
            // Ask DevTools to show the console once it's up.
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
