'use strict';
// offers your tabs back after a crash
// keeps an encrypted copy of the tabs and a "running" marker while we run, a normal quit
// deletes both. finding the marker at launch means it crashed
// packaged app only, killing a dev run would look like a crash.
// NORTHSTAR_RECOVERY=1 turns it on for tests
const fs = require('fs');
const path = require('path');
const log = require('./log');
const { atomicWriteFile } = require('./atomic-write');

const LOST = /^session-lost-(\d+)\.json$/;
const MAX_LOST = 3; // crashes in a row to keep tabs from

let dir = null;          // null = off
let frozen = false;      // set on quit, windows closing one by one shouldn't change the copy
let writing = false;
let pending = null;      // newest copy, waiting for the current write
let lost = null;         // windows we can offer, read once
let offeredTo = null;    // window that's asking
const windows = new Map(); // window id -> its tabs

const markerFile = () => path.join(dir, 'session-running.json');
const recoveryFile = () => path.join(dir, 'session-recovery.json');

function remove(file) {
    for (const f of [file, file + '.bak']) {
        try { fs.unlinkSync(f); }
        catch (e) {
            if (e.code !== 'ENOENT')
                log.warn('recovery', 'could not remove ' + path.basename(f), e);
        }
    }
}
function lostFiles() {
    try { return fs.readdirSync(dir).filter(n => LOST.test(n)).sort((a, b) => LOST.exec(b)[1] - LOST.exec(a)[1]).map(n => path.join(dir, n)); }
    catch (e) { log.warn('recovery', 'list lost sessions', e); return []; }
}

// call once before any window exists, true if it crashed last time
function start(app, { enabled = app.isPackaged || process.env.NORTHSTAR_RECOVERY === '1' } = {}) {
    if (!enabled)
        return false;
    dir = path.join(app.getPath('userData'), 'northstar');
    let crashed = false;
    try {
        fs.mkdirSync(dir, { recursive: true });
        let last = null;
        try { last = fs.readFileSync(markerFile(), 'utf8'); }
        catch (e) {
            if (e.code !== 'ENOENT')
                log.warn('recovery', 'marker unreadable', e);
        }
        if (last !== null) {
            crashed = true;
            let info = {};
            try { info = JSON.parse(last); }
            catch (e) { log.debug('recovery', 'marker cut short', e); }
            let saved = 'never';
            // this session writes the same file, so move the old one first
            try {
                saved = fs.statSync(recoveryFile()).mtime.toISOString();
                fs.renameSync(recoveryFile(), path.join(dir, `session-lost-${Date.now()}.json`));
            }
            catch (e) {
                if (e.code !== 'ENOENT')
                    log.warn('recovery', 'could not set the last session aside', e);
            }
            for (const f of lostFiles().slice(MAX_LOST))
                remove(f);
            log.error('recovery', `the last session closed unexpectedly: version ${info.version || '?'}, started ${info.started || '?'}, tabs last saved ${saved}`);
        }
        else
            lostFiles().forEach(remove);
        fs.writeFileSync(markerFile(), JSON.stringify({ version: app.getVersion(), started: new Date().toISOString() }));
    }
    catch (e) { log.warn('recovery', 'could not start', e); }
    app.on('before-quit', freeze);
    app.on('will-quit', finish);
    // signing out of Windows ends the app w/o a quit
    app.on('browser-window-created', (_e, win) => win.on('session-end', finish));
    return crashed;
}

// closed normally, nothing to recover
function finish() {
    if (!dir)
        return;
    freeze();
    remove(recoveryFile());
    lostFiles().forEach(remove);
}
// the user quit, so a crash after this doesn't count
function freeze() {
    frozen = true;
    pending = null;
    if (dir)
        remove(markerFile());
}

// `state` null = forget the window
function record(windowId, state) {
    if (!dir || frozen)
        return;
    if (state?.tabs?.length)
        windows.set(windowId, state);
    else if (!windows.delete(windowId))
        return;
    pending = [...windows.values()];
    if (!writing)
        write();
}
async function write() {
    writing = true;
    while (pending) {
        const w = pending;
        pending = null;
        try {
            const { encrypt } = require('./encryption');
            await atomicWriteFile(recoveryFile(), encrypt(JSON.stringify({ windows: w })), { stillWanted: () => !frozen });
        }
        catch (e) { log.warn('recovery', 'could not save the recovery copy', e); }
    }
    writing = false;
}

// blank tabs have nothing to bring back, pinned ones come back anyway
const isWorthRecovering = (t) => t && typeof t.url === 'string' && t.url && t.url !== 'newtab' && t.url !== 'home' && !t.pinned;

function keepRecoverableTabs(state) {
    const all = Array.isArray(state?.tabs) ? state.tabs : [];
    const tabs = all.filter(isWorthRecovering);
    return { ...state, tabs, activeIndex: Math.max(0, tabs.indexOf(all[state?.activeIndex])) };
}

function lostWindows() {
    if (lost)
        return lost;
    lost = [];
    for (const f of dir ? lostFiles() : []) {
        try {
            const { decrypt } = require('./encryption');
            const saved = JSON.parse(decrypt(fs.readFileSync(f, 'utf8')));
            lost.push(...(saved.windows || []).map(keepRecoverableTabs).filter(w => w.tabs.length));
        }
        catch (e) { log.warn('recovery', 'could not read a lost session', e); }
    }
    return lost;
}

// number of tabs, 0 = nothing to offer. only one window asks
function countTabsToOffer(windowRecord) {
    if (!windowRecord?.tabs || windowRecord.tabs.isPrivateWindow)
        return 0;
    if (offeredTo && offeredTo !== windowRecord && !offeredTo.window?.isDestroyed?.())
        return 0;
    const count = lostWindows().reduce((n, w) => n + w.tabs.length, 0);
    if (count)
        offeredTo = windowRecord;
    return count;
}

function takeLostWindows() {
    const w = lostWindows();
    forget();
    return w;
}
function forget() {
    lost = [];
    if (dir)
        lostFiles().forEach(remove);
}

function accept(windowManager, windowRecord) {
    const w = takeLostWindows();
    if (w.length)
        windowManager.reopenLostWindows(windowRecord, w);
    return w.length;
}
// they stay under Recently closed until you quit
function decline() {
    for (const w of takeLostWindows())
        require('./recently-closed').addWindow(w);
}

module.exports = { start, finish, freeze, record, countTabsToOffer, accept, decline, forget, keepRecoverableTabs };
