'use strict';
/**
 * JsonStore — one small JSON file on disk, read once and written behind.
 *
 * The site-permission, password, container, profile and favicon stores each
 * used to hand-roll the same thing: find the file, read it (decrypting if it
 * is encrypted), write it back after every change. This is that, once:
 *
 *  - load(fallback): the parsed file, or `fallback` when there is none. A file
 *    that exists but can't be read or parsed is logged (invariant 11) and also
 *    yields `fallback`; what the store does then is its own business.
 *  - save(): schedule ONE write. Every change made before it fires rides
 *    along, so a burst of changes costs one write. `delayMs: 0` (the default)
 *    writes on the next turn of the event loop; a positive delay is a trailing
 *    debounce (each save() restarts the timer).
 *  - saveForgetting(): write now and keep no older copy, for a change that
 *    deletes something the user wants gone.
 *  - remove(): no file any more, nor any copy of it.
 *  - flushSync(): write a scheduled save now. Runs by itself on 'before-quit'
 *    and 'will-quit', so a scheduled write never dies with the process.
 *
 * The write itself is synchronous: a write is never half-done when the
 * process exits, and a quit flush can't race an in-flight async write.
 *
 * Each store keeps its own file name and on-disk format: `encrypted` wraps the
 * JSON with features/encryption.js (a legacy plaintext file still loads),
 * `indent` is JSON.stringify's third argument, and `mode` is the file mode on
 * creation.
 */
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const log = require('./log');
const { encrypt, decrypt, isEncrypted } = require('./encryption');
const { atomicWriteFileSync, rescueUnreadable, dropCopies } = require('./atomic-write');

/**
 * @param {object} options
 * @param {string} options.name            log scope, e.g. 'containers'
 * @param {() => string} options.file      absolute path; resolved once, on first use
 * @param {() => any} options.serialize    the value to write
 * @param {boolean} [options.encrypted]    wrap the JSON with features/encryption.js
 * @param {number} [options.indent]        JSON.stringify indent (omit for compact)
 * @param {number} [options.mode]          file mode when the file is created
 * @param {number} [options.delayMs]       0 = next turn; > 0 = trailing debounce
 */
function createJsonStore({ name, file, serialize, encrypted = false, indent, mode, delayMs = 0 }) {
    let filePath = null;
    let pending = null; // the scheduled write: an Immediate or a Timeout
    let quitHooked = false;

    const resolvePath = () => (filePath ??= file());

    function load(fallback) {
        let raw;
        try { raw = fs.readFileSync(resolvePath(), 'utf-8'); }
        catch (e) {
            if (e.code !== 'ENOENT')
                log.warn(name, 'store file could not be read', e);
            return fallback;
        }
        try {
            return JSON.parse(isEncrypted(raw) ? decrypt(raw) : raw);
        }
        catch (e) {
            // Damaged, or encrypted with a key that isn't available yet: keep
            // the original beside it before the store's next save replaces
            // it, and take the last good copy if there is one.
            const backup = rescueUnreadable(resolvePath(), (t) => JSON.parse(isEncrypted(t) ? decrypt(t) : t), name, e);
            return backup ?? fallback;
        }
    }

    function write() {
        const target = resolvePath();
        try {
            const json = JSON.stringify(serialize(), null, indent);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            atomicWriteFileSync(target, encrypted ? encrypt(json) : json, mode === undefined ? undefined : { mode });
        }
        catch (e) { log.error(name, 'store file could not be written — changes will be lost on restart', e); }
    }

    function hookQuit() {
        if (quitHooked)
            return;
        quitHooked = true;
        for (const event of ['before-quit', 'will-quit']) {
            try { app.on(event, flushSync); }
            catch (e) { log.warn(name, `could not hook the store flush on ${event}`, e); }
        }
    }

    function cancelPending() {
        if (delayMs > 0) clearTimeout(pending);
        else clearImmediate(pending);
        pending = null;
    }

    function save() {
        hookQuit();
        if (delayMs > 0) {
            cancelPending();
            pending = setTimeout(flushSync, delayMs);
            return;
        }
        pending ??= setImmediate(flushSync);
    }

    function flushSync() {
        if (!pending)
            return;
        cancelPending();
        write();
    }

    function saveForgetting() {
        cancelPending();
        write();
        dropCopies(resolvePath());
    }

    function remove() {
        cancelPending();
        try { fs.unlinkSync(resolvePath()); }
        catch (e) {
            if (e.code !== 'ENOENT')
                log.error(name, 'store file could not be deleted', e);
        }
        dropCopies(resolvePath(), { all: true });
    }

    return { load, save, saveForgetting, remove, flushSync };
}

module.exports = { createJsonStore };
