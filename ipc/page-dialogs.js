'use strict';
/**
 * Wires the page-facing ports of the native build's dialogs and notices
 * (auto-loaded by ipc/index.js):
 *   - features/page-dialogs.js — alert/confirm/prompt, "Leave site?", sign-in;
 *   - features/page-notify.js  — web notifications;
 *   - features/focus-return.js — the focus order a closing panel hands back to;
 *   - preload/page-shims.js    — the frame preload both page sides live in,
 *     registered on EVERY session (default, profiles, containers, private
 *     tabs) as it is created.
 */
const path = require('path');
const log = require('../features/log');
const pageDialogs = require('../features/page-dialogs');
const pageNotify = require('../features/page-notify');
const focusReturn = require('../features/focus-return');

const SHIM_ID = 'northstar-page-shims';
const SHIM_FILE = path.join(__dirname, '../preload/page-shims.js');

function attachSession(sess) {
    if (!sess || sess.__nsPageShims)
        return;
    sess.__nsPageShims = true;
    try { sess.registerPreloadScript({ type: 'frame', id: SHIM_ID, filePath: SHIM_FILE }); }
    catch (e) { log.warn('page-dialogs', 'registering the page shims', e); }
}

function register(ipcMain, { app, windowManager }) {
    focusReturn.bind(app);
    pageDialogs.bind({ ipcMain, app, windowManager });
    pageNotify.bind({ ipcMain, windowManager });
    app.on('session-created', attachSession);
    // The default session may already exist by the time this runs.
    app.whenReady().then(() => {
        try { attachSession(require('electron').session.defaultSession); }
        catch (e) { log.warn('page-dialogs', 'default session', e); }
    }).catch(e => log.error('page-dialogs', 'ready', e));
}

module.exports = { register, attachSession };
