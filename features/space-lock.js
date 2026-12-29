'use strict';
/**
 * Locked spaces (Zen's "lock a space"): a space can be locked behind Windows
 * Hello or Touch ID. Entering it asks the OS to verify you; it locks again
 * after 5 minutes with no input anywhere on the computer, when the computer
 * locks, or when it sleeps — and any window showing it moves to the first
 * space ("1", which can't be locked, so there is always somewhere to go).
 *
 * What it protects: the space's open tabs, folders and its own logins (each
 * space has its own cookie jar) from someone at your unlocked computer. What
 * it doesn't: history and bookmarks shared across spaces, or anyone with your
 * Windows account. It is a lock on a door, not encryption.
 *
 * Verification:
 *  - Windows: WinRT UserConsentVerifier (Windows Hello: face, fingerprint or
 *    PIN), driven from PowerShell — no native module.
 *  - macOS: systemPreferences.promptTouchID.
 *  - elsewhere: not available, and the option doesn't appear.
 * Anything that errors means "not verified" — a lock never opens on a failure.
 */
const { execFile } = require('child_process');
const { powerMonitor, systemPreferences } = require('electron');
const log = require('./log');

const IDLE_LOCK_SECONDS = 5 * 60;
const CHECK_MS = 30_000;
const DEFAULT_SPACE = '1';

const unlocked = new Set(); // space ids unlocked in this run
let availability = null;    // Promise<boolean>, cached
let pending = null;         // the verification in flight (one prompt at a time)
let watching = false;
let verifierOverride = null; // tests: stand in for the OS prompt
let spacesRef = null;
let windowManager = null;

const spaces = () => spacesRef || (spacesRef = require('./spaces'));

/** Is this space set to be locked? (Space 1 never is.) */
function isLockedSpace(id) {
    id = String(id || DEFAULT_SPACE);
    if (id === DEFAULT_SPACE)
        return false;
    try { return !!spaces().getSpace(id)?.locked; }
    catch (e) { log.warn('space-lock', 'read lock flag', e); return true; } // fail closed
}

/** May a window show this space right now without asking? */
function isOpen(id) {
    return !isLockedSpace(id) || unlocked.has(String(id));
}

/** A space a window may open in without asking: `id`, else space 1. */
function safeSpace(id) {
    return isOpen(id) ? String(id || DEFAULT_SPACE) : DEFAULT_SPACE;
}

// ── Windows Hello, through PowerShell's WinRT bridge ───────────────────────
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

/**
 * powershell(), started from a worker thread. Starting PowerShell holds the
 * thread that asks for ~300 ms (Windows scans it first), and the availability
 * check runs at launch: on the main thread that delayed the first window. The
 * worker ends with the command. No worker → the main thread, as before.
 */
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
            w.unref(); // never what keeps the browser running
        }
        catch (e) { fallback(e); }
    });
}

/** Can this computer verify you? Cached for the run. */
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

/** Ask the OS to verify you. Resolves true only on a positive answer. */
function verify(reason) {
    if (verifierOverride)
        return Promise.resolve(verifierOverride(reason)).then((v) => v === true, () => false);
    if (pending)
        return pending; // a second request joins the prompt already up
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

/** Verify, then mark `id` unlocked. Resolves whether it is open now. */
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

/** Lock every unlocked space again, moving windows that show one to space 1. */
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

/** Relock on idle, screen lock and sleep. Started on the first unlock. */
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

/**
 * Turn a space's lock on or off. Either way you verify first: turning it on
 * proves you can open it again; turning it off is opening it for good.
 */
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
        unlocked.add(id); // you just verified; it locks with the rest
        watch();
    }
    else {
        unlocked.delete(id);
    }
    return true;
}

function bind(manager) { windowManager = manager; }

/** Tests only: answer verification without the OS prompt (null = real). */
function _setVerifier(fn) { verifierOverride = typeof fn === 'function' ? fn : null; }

/** Tests only. */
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
