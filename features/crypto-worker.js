'use strict';
// encrypts big stores in a worker, history can hit ~9 MB and that blocked the
// main process ~15 ms per write
// same format as encryption.js, and it falls back to that if the worker fails
const log = require('./log');
const encryption = require('./encryption');

const MIN_ASYNC_BYTES = 256 * 1024; // below this the round trip costs more than it saves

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
            if (!pending.size) worker?.unref(); // idle, don't keep the process alive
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
        // has to come after the listeners, adding a 'message' listener refs the port again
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
        if (!pending.size) w.ref(); // stay alive while something is in flight
        pending.set(id, { resolve, reject, fallback });
        try { w.postMessage({ id, op, text }); }
        catch (e) {
            pending.delete(id);
            log.debug('crypto-worker', 'post', e);
            fallback();
        }
    });
}

const encryptAsync = (plaintext) => run('enc', plaintext, encryption.encrypt);
const decryptAsync = (ciphertext) => run('dec', ciphertext, encryption.decrypt);

module.exports = { encryptAsync, decryptAsync, MIN_ASYNC_BYTES };
