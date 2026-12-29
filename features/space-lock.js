'use strict';
// locks a space behind Windows Hello or Touch ID
// locks again after 5 min w/o input, or when the PC locks or sleeps
// space 1 can't be locked, there has to be somewhere to go
// it only keeps people at your unlocked PC out, nothing gets encrypted
// any error counts as not verified
const { execFile } = require('child_process');
const { powerMonitor, systemPreferences } = require('electron');
const log = require('./log');

const IDLE_LOCK_SECONDS = 5 * 60;
const CHECK_MS = 30_000;
const DEFAULT_SPACE = '1';

const unlocked = new Set(); // unlocked in this run
let availability = null;    // cached promise
let pending = null;         // only one prompt at a time
let watching = false;
let verifierOverride = null; // for tests
let spacesRef = null;
let windowManager = null;

const spaces = () => spacesRef || (spacesRef = require('./spaces'));

function isLockedSpace(id) {
    id = String(id || DEFAULT_SPACE);
    if (id === DEFAULT_SPACE)
        return false;
    try { return !!spaces().getSpace(id)?.locked; }
    catch (e) { log.warn('space-lock', 'read lock flag', e); return true; } // can't tell, so treat it as locked
}

function isOpen(id) {
    return !isLockedSpace(id) || unlocked.has(String(id));
}

// `id` if it's open, else space 1
function safeSpace(id) {
    return isOpen(id) ? String(id || DEFAULT_SPACE) : DEFAULT_SPACE;
}

const PS_PRELUDE = `
$ErrorActionPreference = 'Stop'
$null = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime]
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
function Wait-Op($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait() | Out-Null; $t.Result }
`;

const psArgs = (script) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script];

function powershell(script, timeoutMs) {
    return new Promise((resolve) => {
        execFile('powershell.exe', psArgs(script),
            { windowsHide: true, timeout: timeoutMs }, (err, stdout) => {
                if (err) {
                    log.debug('space-lock', 'powershell', err);
                    resolve('');
                    return;
                }
                resolve(String(stdout || '').trim());
            });
    });
}

// starting PowerShell blocks the thread for ~300 ms, and this runs at launch
// so do it in a worker
const PS_WORKER = `
const { parentPort, workerData } = require('worker_threads');
require('child_process').execFile('powershell.exe', workerData.args, { windowsHide: true, timeout: workerData.timeout },
    (err, stdout) => parentPort.postMessage({ err: err ? String(err.message || err) : null, out: String(stdout || '').trim() }));`;

function powershellOffThread(script, timeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
        const fallback = (e) => {
            if (settled)
                return;
            log.debug('space-lock', 'no worker for powershell', e);
            finish(powershell(script, timeoutMs));
        };
        try {
            const { Worker } = require('worker_threads');
            const w = new Worker(PS_WORKER, { eval: true, workerData: { args: psArgs(script), timeout: timeoutMs } });
            w.once('message', ({ err, out }) => {
                if (err)
                    log.debug('space-lock', 'powershell', err);
                finish(err ? '' : out);
            });
            w.once('error', fallback);
            w.once('exit', (code) => fallback(new Error('worker exit ' + code)));
            w.unref(); // don't keep the app running for it
        }
        catch (e) { fallback(e); }
    });
}

function isAvailable() {
    if (availability)
        return availability;
    if (process.platform === 'darwin') {
        let ok = false;
        try { ok = !!systemPreferences.canPromptTouchID?.(); }
        catch (e) { log.debug('space-lock', 'touch id', e); }
        availability = Promise.resolve(ok);
    }
    else if (process.platform === 'win32') {
        availability = powershellOffThread(PS_PRELUDE +
            `Wait-Op ([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()) ([Windows.Security.Credentials.UI.UserConsentVerifierAvailability])`,
            15_000).then((out) => out === 'Available');
    }
    else {
        availability = Promise.resolve(false);
    }
    return availability;
}

function verify(reason) {
    if (verifierOverride)
        return Promise.resolve(verifierOverride(reason)).then((v) => v === true, () => false);
    if (pending)
        return pending; // share the prompt that's already up
    const message = String(reason || 'Unlock this space').replace(/[^\p{L}\p{N} .,:!?'“”‘’()-]/gu, '').slice(0, 120);
    let run;
    if (process.platform === 'darwin') {
        run = systemPreferences.promptTouchID(message).then(() => true, () => false);
    }
    else if (process.platform === 'win32') {
        const quoted = "'" + message.replace(/'/g, "''") + "'";
        run = powershell(PS_PRELUDE +
            `Wait-Op ([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync(${quoted})) ([Windows.Security.Credentials.UI.UserConsentVerificationResult])`,
            120_000).then((out) => out === 'Verified');
    }
    else {
        run = Promise.resolve(false);
    }
    pending = run.catch((e) => { log.warn('space-lock', 'verify', e); return false; })
        .finally(() => { pending = null; });
    return pending;
}

// resolves to whether it's open now
async function unlock(id, name) {
    id = String(id);
    if (isOpen(id))
        return true;
    const ok = await verify(`Unlock ${name || 'this space'}`);
    if (ok) {
        unlocked.add(id);
        watch();
    }
    return ok;
}

// windows showing one go to space 1
function relockAll(why) {
    if (!unlocked.size)
        return;
    unlocked.clear();
    log.info('space-lock', `spaces locked again (${why})`);
    for (const windowRecord of windowManager?.getAllWindows?.() || []) {
        const id = String(windowRecord.spaceId || DEFAULT_SPACE);
        if (!isOpen(id)) {
            try { windowManager.switchSpace(windowRecord, DEFAULT_SPACE); }
            catch (e) { log.warn('space-lock', 'leave locked space', e); }
        }
    }
}

// starts with the first unlock
function watch() {
    if (watching)
        return;
    watching = true;
    try {
        powerMonitor.on('lock-screen', () => relockAll('screen locked'));
        powerMonitor.on('suspend', () => relockAll('sleep'));
        const t = setInterval(() => {
            try {
                if (unlocked.size && powerMonitor.getSystemIdleTime() >= IDLE_LOCK_SECONDS)
                    relockAll('idle');
            }
            catch (e) { log.debug('space-lock', 'idle check', e); }
        }, CHECK_MS);
        t.unref?.();
    }
    catch (e) { log.warn('space-lock', 'watch', e); }
}

// asks you to verify either way. turning it on also proves you can open it again
async function setLocked(id, on) {
    id = String(id);
    if (id === DEFAULT_SPACE || !(await isAvailable()))
        return false;
    const name = spaces().getSpace(id)?.name || '';
    const ok = await verify(on ? `Lock ${name || 'this space'}` : `Stop locking ${name || 'this space'}`);
    if (!ok)
        return false;
    spaces().update(id, { locked: !!on });
    if (on) {
        unlocked.add(id); // you just verified, so leave it open for now
        watch();
    }
    else {
        unlocked.delete(id);
    }
    return true;
}

function bind(manager) { windowManager = manager; }

// null = the real prompt
function _setVerifier(fn) { verifierOverride = typeof fn === 'function' ? fn : null; }

// for tests
function _reset({ spacesStub = null } = {}) {
    unlocked.clear();
    spacesRef = spacesStub;
    availability = null;
    pending = null;
}

module.exports = {
    bind, isLockedSpace, isOpen, safeSpace, isAvailable, verify, unlock, setLocked, relockAll,
    IDLE_LOCK_SECONDS, _reset, _setVerifier, _unlocked: unlocked,
};
