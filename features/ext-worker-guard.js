'use strict';
// starting extension workers can crash Electron, in C++ so we can't catch it
// - at quit, closing windows fires tabs.onRemoved, which starts a worker during shutdown
// - in normal use, an access violation while the worker process is being allocated
// - quitting while an extension is loading, or has a message in flight
// so: message a running worker directly, share one start per scope, start nothing once
// we're quitting, and unload every extension before the session goes away (holdQuit)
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
    // on Windows shutdown the windows close first and before-quit can come too late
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

const LOAD_WAIT_MS = 5000; // loading normally takes well under a second
const STOP_WAIT_MS = 2000; // stopping takes a few ms
const loading = new Set();
const guarded = new Set();
let leaving = false;

function guardLoads(session) {
    const api = session?.extensions || session;
    if (typeof api?.loadExtension !== 'function' || guarded.has(session))
        return;
    if (!guarded.size)
        require('electron').app.on('will-quit', holdQuit);
    guarded.add(session);
    // once we're quitting the caller hears nothing, or the store loader would carry on
    // and start the worker or the next extension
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

// true if it settles in time
function withTimeout(promise, ms) {
    let timer;
    const late = new Promise(r => { timer = setTimeout(() => r(false), ms); });
    return Promise.race([promise.then(() => true), late]).finally(() => clearTimeout(timer));
}

const extensionsIn = (session) => (session.extensions || session).getAllExtensions?.() || [];

// their saved data stays
function unloadAll(session) {
    const api = session.extensions || session;
    // our own listeners would think the user turned them off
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
        // exit(), not quit(), the quit handlers already ran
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

const starting = new WeakMap(); // session -> Map(scope -> Promise<ServiceWorkerMain>)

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
