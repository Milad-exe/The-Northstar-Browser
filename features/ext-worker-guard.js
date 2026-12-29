'use strict';
/**
 * Guard around how extension events wake an extension's service worker.
 *
 * electron-chrome-extensions delivers EVERY chrome.* event (tabs.onUpdated,
 * tabs.onRemoved, cookies.onChanged, …) to a worker by calling
 * session.serviceWorkers.startWorkerForScope() — once per event, per listener.
 * Crash dumps of the browser process (Nov 2026) show two failures on that path,
 * both inside Electron's C++ while a worker process is being allocated:
 *
 *  - at QUIT: closing the windows fires tabs.onRemoved, which starts a worker
 *    after shutdown has begun. Chromium's CHECK in
 *    RenderProcessHostImpl::GetProcessHostForSiteInstance then kills the app
 *    with a breakpoint (0x80000003) — the "exception Breakpoint" box Windows
 *    shows when the PC shuts down with Northstar open. (The same CHECK also
 *    fired in normal use; that one was the spare process a prefetch starts,
 *    turned off in main.js.)
 *  - in normal use: an access violation in
 *    ElectronBrowserClient::AppendExtraCommandLineSwitches during
 *    ServiceWorkerProcessManager::AllocateWorkerProcess — the browser closes
 *    "for no reason".
 *
 * Neither is fixable from JS, so this cuts how often that path runs
 * (features/ext-library.js hands it every event for a worker):
 *  1. Once the app is quitting (or Windows is ending the session) no worker is
 *     started or messaged. Nothing an extension could do with the event would
 *     survive the quit anyway.
 *  2. A worker that is already RUNNING is messaged directly instead of going
 *     through startWorkerForScope again.
 *  3. Starts are coalesced per scope: events that arrive while a worker is
 *     starting wait for that one start rather than each requesting their own.
 *
 * Two more, reproduced Dec 2026, both access violations at quit:
 *  - an extension is still being LOADED (the first seconds after launch).
 *    Electron reads it on another thread and finishes after the session is gone.
 *  - an extension has a message in flight, most often with several Spaces (each
 *    has its own copy). Electron ends the worker while it is taking the session
 *    down, and closing the message's channel reaches into what is already gone.
 * So the last step of a quit, windows already closed, lets loads finish and then
 * unloads every extension while its session is still whole (holdQuit).
 */
const log = require('./log');

let quitting = false;
let watching = false;

function watchQuit() {
    if (watching)
        return;
    watching = true;
    const { app } = require('electron');
    const stop = () => { quitting = true; };
    app.on('before-quit', stop);
    app.on('will-quit', stop);
    // Windows shutdown/log-off: WM_ENDSESSION reaches each window, and the
    // app's own 'before-quit' can come too late (the windows close first).
    app.on('browser-window-created', (_e, win) => {
        try { win.on('session-end', stop); }
        catch (e) { log.debug('ext-worker-guard', 'session-end', e); }
    });
    try {
        for (const win of require('electron').BrowserWindow.getAllWindows())
            win.on('session-end', stop);
    }
    catch (e) { log.debug('ext-worker-guard', 'existing windows', e); }
}

const LOAD_WAIT_MS = 5000; // a load takes well under a second
const STOP_WAIT_MS = 2000; // and a worker stops in a few milliseconds
const loading = new Set(); // loads Electron has not finished
const guarded = new Set(); // every session extensions are loaded into
let leaving = false;

/** Count `session`'s extension loads, and shut its extensions down before the app goes. */
function guardLoads(session) {
    const api = session?.extensions || session;
    if (typeof api?.loadExtension !== 'function' || guarded.has(session))
        return;
    if (!guarded.size)
        require('electron').app.on('will-quit', holdQuit);
    guarded.add(session);
    // Once leaving, a caller hears nothing more: the store loader would go on
    // to start the worker, or the next extension.
    const neverResolve = () => new Promise(() => {});
    const load = api.loadExtension.bind(api);
    api.loadExtension = (...args) => {
        if (leaving)
            return neverResolve();
        const p = load(...args);
        const done = () => { loading.delete(p); };
        loading.add(p);
        p.then(done, done);
        return p.then((ext) => (leaving ? neverResolve() : ext));
    };
}

/** Resolves true when `promise` settles within `ms`. */
function withTimeout(promise, ms) {
    let timer;
    const late = new Promise(r => { timer = setTimeout(() => r(false), ms); });
    return Promise.race([promise.then(() => true), late]).finally(() => clearTimeout(timer));
}

const extensionsIn = (session) => (session.extensions || session).getAllExtensions?.() || [];

/** Unload `session`'s extensions. What they have stored stays, as when one is turned off. */
function unloadAll(session) {
    const api = session.extensions || session;
    // Our own listeners would take this for the user turning them off (the
    // proxy handed back, toolbar buttons dropped).
    api.removeAllListeners?.('extension-unloaded');
    for (const ext of extensionsIn(session)) {
        try { api.removeExtension(ext.id); }
        catch (e) { log.warn('ext-worker-guard', `unload ${ext.id}`, e); }
    }
}

function workersRunning() {
    for (const session of guarded) {
        const running = Object.values(session.serviceWorkers?.getAllRunning?.() || {});
        if (running.some(w => String(w?.scope).startsWith('chrome-extension://')))
            return true;
    }
    return false;
}

function holdQuit(event) {
    if (leaving)
        return;
    leaving = true;
    if (!loading.size && ![...guarded].some(s => extensionsIn(s).length))
        return;
    event.preventDefault();
    shutDown()
        .catch((e) => log.warn('ext-worker-guard', 'shutting extensions down', e))
        // exit(), not quit(): every quit handler has already run once.
        .finally(() => require('electron').app.exit(0));
}

async function shutDown() {
    if (!await withTimeout(Promise.allSettled([...loading]), LOAD_WAIT_MS))
        log.warn('ext-worker-guard', 'an extension was still loading; quitting anyway');
    for (const session of guarded)
        unloadAll(session);
    const until = Date.now() + STOP_WAIT_MS;
    while (workersRunning() && Date.now() < until)
        await new Promise(r => setTimeout(r, 20));
}

/** The running worker for `scope` in `session`, or null. */
function runningWorker(session, scope) {
    try {
        const running = session.serviceWorkers.getAllRunning();
        for (const [versionId, info] of Object.entries(running || {})) {
            if (info && info.scope === scope)
                return session.serviceWorkers.getWorkerFromVersionID(Number(versionId)) || null;
        }
    }
    catch (e) { log.debug('ext-worker-guard', 'running lookup', e); }
    return null;
}

const starting = new WeakMap(); // session → Map(scope → Promise<ServiceWorkerMain>)

/** Send one event to an extension's worker, by the rules above. */
function deliver(session, extensionId, channel, args) {
    if (quitting)
        return;
    const scope = `chrome-extension://${extensionId}/`;
    const live = runningWorker(session, scope);
    if (live) {
        try { live.send(channel, ...args); }
        catch (e) { log.debug('ext-worker-guard', `send ${channel}`, e); }
        return;
    }
    if (!starting.has(session))
        starting.set(session, new Map());
    const starts = starting.get(session);
    let start = starts.get(scope);
    if (!start) {
        start = session.serviceWorkers.startWorkerForScope(scope).finally(() => starts.delete(scope));
        starts.set(scope, start);
    }
    start.then((sw) => {
        if (!quitting)
            sw.send(channel, ...args);
    }).catch((e) => log.debug('ext-worker-guard', `wake ${extensionId} for ${channel}`, e));
}

module.exports = { deliver, guardLoads, watchQuit, stopped: () => quitting };
