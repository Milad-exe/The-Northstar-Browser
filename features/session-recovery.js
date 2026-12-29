'use strict';
/**
 * Session recovery: your tabs back after Northstar closed unexpectedly.
 *
 * With "Restore previous session" off, tabs-state.json holds only the pinned
 * tabs, so a crash lost everything else. While the browser runs, this keeps an
 * encrypted copy of every normal window's tabs (never private ones) and a small
 * marker saying "running". A normal close removes both. Finding the marker at
 * launch means the last session did not close properly: its copy is set aside
 * and one window offers to reopen the tabs (the notice bar). Saying no puts
 * them under Recently closed instead of throwing them away.
 *
 * Runs in the packaged app only. A source run shares the real profile and is
 * killed as a matter of routine (npm run dev, npm run smoke), which would look
 * like a crash every time. NORTHSTAR_RECOVERY=1 turns it on for tests.
 */
const fs = require('fs');
const path = require('path');
const log = require('./log');
const { atomicWriteFile } = require('./atomic-write');

const LOST = /^session-lost-(\d+)\.json$/;
const MAX_LOST = 3; // crashes in a row whose tabs are still on offer

let dir = null;          // null = off
let frozen = false;      // quitting: teardown must not rewrite the copy
let writing = false;
let pending = null;      // the newest copy waiting for the write in flight
let lost = null;         // the windows on offer, read once
let offeredTo = null;    // the window asking
const windows = new Map(); // window id → its tabs, as Tabs.buildSerializableState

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

/** Once, before any window exists. Returns true after an unexpected close. */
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
            // The new session writes the same file, so set the old one aside.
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
    // Signing out or shutting down Windows ends the app without a quit.
    app.on('browser-window-created', (_e, win) => win.on('session-end', finish));
    return crashed;
}

/** Closed: nothing to recover. */
function finish() {
    if (!dir)
        return;
    freeze();
    remove(recoveryFile());
    lostFiles().forEach(remove);
}
/** You chose to quit (Persistence.freeze: the session is saved, the windows are
 *  about to go). From here on it was not unexpected, even if the engine trips
 *  while shutting down. */
function freeze() {
    frozen = true;
    pending = null;
    if (dir)
        remove(markerFile());
}

/** A window's tabs changed. `state` null drops the window (closed by hand, or
 *  the normal session file already holds every tab). */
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

/* A blank tab holds nothing to bring back, and pinned tabs come back anyway. */
const isWorthRecovering = (t) => t && typeof t.url === 'string' && t.url && t.url !== 'newtab' && t.url !== 'home' && !t.pinned;

/** Pure: a saved window without the tabs that need no recovering. */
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

/** The offer for `windowRecord`'s chrome: how many tabs, or 0. One window asks. */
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
/** Drop the offer and its files (answered, or browsing data cleared). */
function forget() {
    lost = [];
    if (dir)
        lostFiles().forEach(remove);
}

/** "Reopen tabs" in `windowRecord`. */
function accept(windowManager, windowRecord) {
    const w = takeLostWindows();
    if (w.length)
        windowManager.reopenLostWindows(windowRecord, w);
    return w.length;
}
/** "Not now": still under Recently closed until the browser closes. */
function decline() {
    for (const w of takeLostWindows())
        require('./recently-closed').addWindow(w);
}

module.exports = { start, finish, freeze, record, countTabsToOffer, accept, decline, forget, keepRecoverableTabs };
