'use strict';
// a small JSON file, read once and written behind
// load(fallback): `fallback` if it's missing or unreadable
// save(): one write for a burst of changes, on the next tick or `delayMs` after the last one
// saveForgetting(): writes now and leaves no old copy, for deletes
// writes are sync so quitting can't cut one in half, pending ones get flushed on quit
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const log = require('./log');
const { encrypt, decrypt, isEncrypted } = require('./encryption');
const { atomicWriteFileSync, rescueUnreadable, dropCopies } = require('./atomic-write');

// name: for the log
// file: () => path, called once on first use
// serialize: () => what to write
// indent: passed to JSON.stringify
// mode: file mode if we create it
// delayMs: 0 = next tick, else a debounce
function createJsonStore({ name, file, serialize, encrypted = false, indent, mode, delayMs = 0 }) {
    let filePath = null;
    let pending = null; // an Immediate or a Timeout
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
            // broken, or the key isn't ready. keep the original before the next save overwrites it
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
