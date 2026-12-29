// chrome.identity: opens the provider's sign-in page and waits for the extension's redirect url
// getAuthToken needs a signed-in browser account and there isn't one, so it rejects
// and points to launchWebAuthFlow
'use strict';
const log = require('./log');
const { BrowserWindow } = require('electron');

const WINDOW_W = 480;
const WINDOW_H = 640;

// rejects if the user closes the window first
function launchWebAuthFlow(extensionId, { url, interactive = true } = {}, parentWindow, session) {
    if (!url)
        return Promise.reject(new Error('url is required'));
    // file: or javascript: would open local files or run script with the space's session
    let protocol = '';
    try { protocol = new URL(String(url)).protocol; }
    catch { return Promise.reject(new Error('url is not a valid URL')); }
    if (protocol !== 'https:' && protocol !== 'http:')
        return Promise.reject(new Error('url must be an http(s) URL'));
    // non-interactive means w/o showing anything, and we can't, so fail like it needs a sign-in
    if (!interactive)
        return Promise.reject(new Error('User interaction required.'));

    const redirectPrefix = `https://${extensionId}.chromiumapp.org/`;
    return new Promise((resolve, reject) => {
        const win = new BrowserWindow({
            width: WINDOW_W,
            height: WINDOW_H,
            parent: parentWindow || undefined,
            modal: !!parentWindow,
            autoHideMenuBar: true,
            title: 'Sign in',
            webPreferences: {
                ...(session ? { session } : {}),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
            },
        });
        let settled = false;
        const finish = (fn, arg) => {
            if (settled)
                return;
            settled = true;
            try { win.destroy(); }
            catch (e) { log.debug('ext-identity', 'finish', e); }
            fn(arg);
        };
        // the redirect host doesn't exist, so the load may fail instead of commit. watch for both
        const check = (candidate) => {
            if (typeof candidate === 'string' && candidate.startsWith(redirectPrefix))
                finish(resolve, candidate);
        };
        win.webContents.on('will-redirect', (_e, u) => check(u));
        win.webContents.on('will-navigate', (_e, u) => check(u));
        win.webContents.on('did-start-navigation', (_e, u) => check(u));
        win.webContents.on('did-fail-load', (_e, _code, _desc, u) => check(u));
        win.on('closed', () => {
            if (!settled) {
                settled = true;
                reject(new Error('The user did not approve access.'));
            }
        });
        win.loadURL(url).catch(() => { /* the redirect itself often fails to load */ });
    });
}

module.exports = { launchWebAuthFlow };
