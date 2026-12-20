'use strict';
/**
 * Encryption off the main thread, for the big stores (history can reach ~9 MB).
 * AES-256-GCM plus base64 of a store that size held the main process for
 * ~15 ms per write — every tab's input waits on that thread. A worker thread
 * does it instead and hands the result back; the format is exactly
 * features/encryption.js's, so either side can read what the other wrote.
 *
 * Fails safe: no worker, a worker error or a small payload → the synchronous
 * path in encryption.js, so a write is never lost to this optimisation.
 */
const log = require('./log');
const encryption = require('./encryption');

const MIN_ASYNC_BYTES = 256 * 1024; // below this a round trip costs more than it saves

const WORKER_SRC = `
const { parentPort, workerData } = require('worker_threads');
const crypto = require('crypto');
const key = Buffer.from(workerData.key);
parentPort.on('message', ({ id, op, text }) => {
    try {
        let out;
        if (op === 'enc') {
            const iv = crypto.randomBytes(12);
            const c = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
            const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
            out = JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
        } else {
            const { iv, tag, data } = JSON.parse(text);
            const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'), { authTagLength: 16 });
            d.setAuthTag(Buffer.from(tag, 'base64'));
            out = Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
        }
        parentPort.postMessage({ id, ok: true, out });
    } catch (e) {
        parentPort.postMessage({ id, ok: false, err: String(e && e.message || e) });
    }
});`;

let worker = null;
let broken = false;
let nextId = 1;
const pending = new Map();

function getWorker() {
    if (worker || broken)
        return worker;
    try {
        const { Worker } = require('worker_threads');
        worker = new Worker(WORKER_SRC, { eval: true, workerData: { key: encryption._key() } });
        worker.on('message', ({ id, ok, out, err }) => {
            const p = pending.get(id);
            if (!p)
                return;
            pending.delete(id);
            if (!pending.size) worker?.unref(); // idle: don't hold the process
            if (ok) p.resolve(out);
            else p.reject(new Error(err));
        });
        const fail = (e) => {
            log.warn('crypto-worker', 'worker stopped; using the main thread', e);
            broken = true;
            worker = null;
            for (const p of pending.values()) p.fallback();
            pending.clear();
        };
        worker.on('error', fail);
        worker.on('exit', (code) => { if (code !== 0) fail(new Error('exit ' + code)); else worker = null; });
        // After the listeners: adding a 'message' listener refs the port again,
        // and an idle worker must never keep the process (or a test run) alive.
        worker.unref();
    }
    catch (e) {
        log.warn('crypto-worker', 'no worker thread; using the main thread', e);
        broken = true;
        worker = null;
    }
    return worker;
}

function run(op, text, sync) {
    if (typeof text !== 'string' || text.length < MIN_ASYNC_BYTES)
        return Promise.resolve().then(() => sync(text));
    const w = getWorker();
    if (!w)
        return Promise.resolve().then(() => sync(text));
    return new Promise((resolve, reject) => {
        const id = nextId++;
        const fallback = () => { try { resolve(sync(text)); } catch (e) { reject(e); } };
        if (!pending.size) w.ref(); // a request in flight keeps the process up
        pending.set(id, { resolve, reject, fallback });
        try { w.postMessage({ id, op, text }); }
        catch (e) {
            pending.delete(id);
            log.debug('crypto-worker', 'post', e);
            fallback();
        }
    });
}

/** encryption.encrypt, off the main thread for big payloads. */
const encryptAsync = (plaintext) => run('enc', plaintext, encryption.encrypt);
/** encryption.decrypt, off the main thread for big payloads. */
const decryptAsync = (ciphertext) => run('dec', ciphertext, encryption.decrypt);

module.exports = { encryptAsync, decryptAsync, MIN_ASYNC_BYTES };
