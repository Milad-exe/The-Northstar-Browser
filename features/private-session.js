'use strict';
// one in-memory session per private tab, so nothing is shared between tabs or saved
// setup(sess) only does the network part. use it instead of UserAgent.setupSession,
// Electron only keeps one listener per webRequest event
const log = require('./log');
const path = require('path');
const UserAgent = require('./user-agent');
const adBlocker = require('./ad-blocker');
const downloadManager = require('./download-manager');
const permissionPrompt = require('./permission-prompt');
function setup(sess, opts = {}) {
    const ua = UserAgent.generate();
    sess.setUserAgent(ua);
    // spaces use this too. extensions only run there, never in a private tab
    const dnr = opts.persist === true ? require('./dnr') : null;
    sess.webRequest.onBeforeSendHeaders((details, callback) => {
        const headers = { ...details.requestHeaders };
        // has to match the user agent. sites think you're a bot if they're missing
        UserAgent.applyClientHintHeaders(headers);
        dnr?.modifyHeaders(details, headers, 'request');
        headers['DNT'] = '1';
        headers['Sec-GPC'] = '1'; // Global Privacy Control
        headers['Accept-Language'] = 'en-US,en;q=0.9';
        // not deleted, some image and video CDNs reject requests w/o one
        if (details.resourceType !== 'mainFrame') {
            const referer = headers['Referer'] || '';
            if (referer) {
                try {
                    const reqOrigin = new URL(details.url).origin;
                    const refOrigin = new URL(referer).origin;
                    if (refOrigin !== reqOrigin)
                        headers['Referer'] = refOrigin + '/';
                }
                catch (e) { log.debug('private-session', 'setup', e); }
            }
        }
        callback({ requestHeaders: headers });
    });
    sess.webRequest.onHeadersReceived((details, callback) => {
        if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') {
            if (!dnr)
                return callback({});
            const sub = { ...details.responseHeaders };
            return callback(dnr.modifyHeaders(details, sub, 'response') ? { responseHeaders: sub } : {});
        }
        const headers = { ...details.responseHeaders };
        dnr?.modifyHeaders(details, headers, 'response');
        headers['Referrer-Policy'] = ['strict-origin-when-cross-origin'];
        headers['X-DNS-Prefetch-Control'] = ['off'];
        callback({ responseHeaders: headers });
    });
    permissionPrompt.attach(sess, { persist: opts.persist === true });
}
let seq = 0;
const liveSessions = new Set();
function createTabSession() {
    const { session } = require('electron');
    // never reused
    const sess = session.fromPartition(`private-tab-${process.pid}-${++seq}`, { cache: false });
    setup(sess);
    try {
        adBlocker.enableBlockingInSession(sess, { extensions: false });
    }
    catch (e) { log.debug('private-session', 'createTabSession', e); }
    try {
        downloadManager.attach(sess, { private: true });
    }
    catch (e) { log.debug('private-session', 'createTabSession', e); }
    for (const [id, file] of [
        ['chrome-spoof-private', 'chrome-spoof.js'],
        ['adblock-cosmetic-private', 'ad-block-cosmetic.js'],
        ['private-hardening', 'private-hardening.js'],
    ]) {
        try {
            sess.registerPreloadScript({ type: 'frame', id, filePath: path.join(__dirname, '../preload', file) });
        }
        catch (e) { log.debug('private-session', 'register a preload', e); }
    }
    liveSessions.add(sess);
    return sess;
}
function destroyTabSession(sess) {
    if (!sess)
        return;
    liveSessions.delete(sess);
    try {
        permissionPrompt.detach(sess);
    }
    catch (e) { log.debug('private-session', 'destroyTabSession', e); }
    try {
        sess.clearStorageData();
        sess.clearCache();
        sess.clearHostResolverCache();
        sess.clearAuthCache();
    }
    catch (e) { log.debug('private-session', 'destroyTabSession', e); }
}
function wipeAll() {
    for (const s of [...liveSessions])
        destroyTabSession(s);
}

module.exports = { setup, createTabSession, destroyTabSession, wipeAll };