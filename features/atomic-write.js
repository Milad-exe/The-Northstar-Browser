'use strict';
/**
 * Crash-safe file replacement for every file whose loss costs the user
 * something (settings, session, bookmarks, history, the encryption key).
 * Depends on nothing but fs and the logger, so any module may use it.
 */
const fs = require('fs');
const log = require('./log');

/**
 * Replace a file so that a crash mid-write can never leave it empty or cut
 * short: write a sibling temp file, flush it to disk, then rename it over the
 * target (atomic on the same volume). The copy being replaced is kept as
 * `<file>.bak`, the fallback when the live file turns out unreadable.
 * A plain writeFileSync truncates first, and a crash in that window left
 * settings.json at 0 bytes — every later launch then ran on defaults.
 */
function atomicWriteFileSync(target, data, options) {
    const tmp = `${target}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', options?.mode);
    try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
    }
    finally { fs.closeSync(fd); }
    try {
        // `backup: false` for secrets: a stray copy of a key is a leak.
        if (options?.backup !== false && fs.statSync(target).size > 0)
            fs.copyFileSync(target, `${target}.bak`);
    }
    catch (e) {
        if (e.code !== 'ENOENT')
            log.debug('atomic-write', 'backup before write', e);
    }
    replaceSync(tmp, target);
}

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
/* Windows refuses a rename onto a file another process holds open (antivirus,
   the search indexer) for a moment. Retry, then copy over it in place: less
   safe than a rename, but the temp file is complete, so the window for damage
   is a single copy, and the temp file is cleaned up either way. */
function replaceSync(tmp, target) {
    for (let i = 0; i < 3; i++) {
        try { fs.renameSync(tmp, target); return; }
        catch (e) {
            if (!BUSY.has(e.code))
                throw e;
        }
    }
    try { fs.copyFileSync(tmp, target); }
    finally {
        try { fs.unlinkSync(tmp); }
        catch (e) { log.debug('atomic-write', 'temp cleanup', e); }
    }
}
async function replaceAsync(tmp, target) {
    for (let i = 0; i < 5; i++) {
        try { await fs.promises.rename(tmp, target); return; }
        catch (e) {
            if (!BUSY.has(e.code))
                throw e;
            await new Promise((r) => setTimeout(r, 20 * (i + 1)));
        }
    }
    try { await fs.promises.copyFile(tmp, target); }
    finally { await fs.promises.unlink(tmp).catch((e) => log.debug('atomic-write', 'temp cleanup', e)); }
}

let asyncWrites = 0; // names each temp file: two writes at once must not share one

/** Async form of atomicWriteFileSync, for writes off the hot path.
 *  `stillWanted()` is asked just before the rename: a newer synchronous write
 *  (a quit flush) may have landed meanwhile, and this older copy must not
 *  replace it. */
async function atomicWriteFile(target, data, { stillWanted } = {}) {
    const tmp = `${target}.${process.pid}.${++asyncWrites}.tmp`;
    const file = await fs.promises.open(tmp, 'w');
    try {
        await file.writeFile(data);
        await file.sync();
    }
    finally { await file.close(); }
    try {
        if ((await fs.promises.stat(target)).size > 0)
            await fs.promises.copyFile(target, `${target}.bak`);
    }
    catch (e) {
        if (e.code !== 'ENOENT')
            log.debug('atomic-write', 'backup before write', e);
    }
    if (stillWanted && !stillWanted()) {
        await fs.promises.unlink(tmp).catch((e) => log.debug('atomic-write', 'temp cleanup', e));
        return;
    }
    await replaceAsync(tmp, target);
}

/**
 * A store file that exists but could not be read or parsed is about to be
 * replaced by whatever the store saves next — usually an empty list. Keep a
 * copy beside it first (`<file>.unreadable-<time>`), so the data is never
 * destroyed by the fallback, and return the parsed backup (`<file>.bak`) when
 * `parse` accepts it, else null.
 */
function rescueUnreadable(file, parse, scope, err) {
    try { fs.copyFileSync(file, `${file}.unreadable-${Date.now()}`); }
    catch (e) {
        if (e.code === 'ENOENT')
            return null; // nothing there: a fresh profile, not a failure
        log.warn(scope, 'could not keep a copy of the unreadable file', e);
    }
    try {
        const backup = parse(fs.readFileSync(`${file}.bak`, 'utf8'));
        log.warn(scope, 'file could not be read — restored the backup copy', err);
        return backup;
    }
    catch (e) {
        log.warn(scope, 'file could not be read and has no usable backup — starting empty (the original is kept beside it)', err);
        return null;
    }
}

/**
 * Something was deleted for good from `file`: its older copies must not keep
 * it. The backup goes; with `all`, so does every rescued unreadable copy.
 */
function dropCopies(file, { all = false } = {}) {
    const path = require('path');
    const base = path.basename(file);
    let names = [];
    try { names = fs.readdirSync(path.dirname(file)); }
    catch (e) { log.warn('atomic-write', 'list older copies', e); }
    for (const n of names) {
        if (n !== `${base}.bak` && !(all && n.startsWith(`${base}.unreadable-`)))
            continue;
        try { fs.unlinkSync(path.join(path.dirname(file), n)); }
        catch (e) { log.warn('atomic-write', 'older copy could not be deleted', e); }
    }
}

/** Remove temp files a killed process left behind in `dir` (another pid's
 *  `<name>.<pid>[.<time>].tmp`). Called once at startup. */
function cleanStaleTemps(dir) {
    let names;
    try { names = fs.readdirSync(dir); }
    catch (e) { log.debug('atomic-write', 'list for temp cleanup', e); return; }
    for (const n of names) {
        const m = /\.(\d+)(\.\d+)?\.tmp$/.exec(n);
        if (!m || Number(m[1]) === process.pid)
            continue;
        try { fs.unlinkSync(require('path').join(dir, n)); }
        catch (e) { log.debug('atomic-write', 'stale temp', e); }
    }
}

module.exports = { atomicWriteFileSync, atomicWriteFile, rescueUnreadable, dropCopies, cleanStaleTemps };
