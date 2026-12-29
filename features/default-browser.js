// two halves: ask the OS to list us for http/https, then open the links it sends
// the OS has the final say, so status() reports what's actually set
// links come in through open-url on macOS, and argv of a second launch elsewhere
// either can also be in the first argv
'use strict';
const path = require('path');
const { app } = require('electron');
const log = require('./log');
const { sanitizeUrl } = require('./url-security');

const SCHEMES = ['http', 'https'];

// unpackaged, the OS has to be pointed at electron + this path
function clientArgs() {
    return (process.defaultApp && process.argv.length >= 2)
        ? [process.execPath, [path.resolve(process.argv[1])]]
        : [];
}

function registerProtocols() {
    for (const scheme of SCHEMES) {
        try { app.setAsDefaultProtocolClient(scheme, ...clientArgs()); }
        catch (e) { log.warn('default-browser', `could not register ${scheme}`, e); }
    }
}

function status() {
    const out = {};
    for (const scheme of SCHEMES) {
        try { out[scheme] = app.isDefaultProtocolClient(scheme, ...clientArgs()); }
        catch { out[scheme] = false; }
    }
    out.isDefault = SCHEMES.every(s => out[s]);
    out.canPrompt = process.platform !== 'linux';
    return out;
}

// macOS shows its own prompt, Windows only opens Default Apps, so the user has to finish there
async function makeDefault() {
    registerProtocols();
    if (process.platform === 'win32') {
        try {
            const { shell } = require('electron');
            await shell.openExternal('ms-settings:defaultapps');
            return { ...status(), openedSettings: true };
        }
        catch (e) {
            log.warn('default-browser', 'could not open the Default Apps pane', e);
        }
    }
    return status();
}

let opener = null; // (url) => void, set by init()

function firstUrlIn(argv) {
    for (const arg of argv || []) {
        if (typeof arg === 'string' && /^https?:\/\//i.test(arg))
            return arg;
    }
    return null;
}

function handleUrl(raw) {
    const url = sanitizeUrl(raw);
    if (!url || !opener)
        return;
    try { opener(url); }
    catch (e) { log.error('default-browser', 'could not open an external link', e); }
}

function init(windowManager) {
    opener = (url) => {
        const windowRecord = (windowManager.getMostRecentlyFocusedWindow && windowManager.getMostRecentlyFocusedWindow())
            || (windowManager.getPrimaryWindow && windowManager.getPrimaryWindow());
        if (!windowRecord?.tabs) {
            // cold start from a link, so make a window and try again once it's there
            const fresh = windowManager.createWindow();
            setTimeout(() => {
                try {
                    const idx = fresh.tabs.createTab(null, true);
                    fresh.tabs.loadUrl(idx, url);
                }
                catch (e) { log.error('default-browser', 'cold-start link failed', e); }
            }, 350);
            return;
        }
        const idx = windowRecord.tabs.createTab(null, true);
        windowRecord.tabs.loadUrl(idx, url);
        try {
            windowRecord.window.show();
            windowRecord.window.focus();
        }
        catch (e) { log.debug('default-browser', 'windowRecord', e); }
    };
    app.on('open-url', (event, url) => {
        event.preventDefault();
        handleUrl(url);
    });
    // the OS starts a second copy with the url in argv, the single-instance lock turns that into
    // this
    app.on('second-instance', (_event, argv) => {
        const url = firstUrlIn(argv);
        if (url)
            handleUrl(url);
    });
    const initial = firstUrlIn(process.argv.slice(1));
    if (initial)
        setTimeout(() => handleUrl(initial), 600);
}

module.exports = { registerProtocols, status, makeDefault, init, firstUrlIn, openInBrowser: (url) => handleUrl(url) };
