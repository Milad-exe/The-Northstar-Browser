'use strict';
// crash-safe writes for files the user would miss: settings, session, bookmarks, history, the key
// only needs fs and the logger, so anything can require it
const fs = require('fs');
const log = require('./log');

// temp file, flush, rename. the old copy stays as <file>.bak
// plain writeFileSync truncates first, a crash there left settings.json at 0 bytes
function atomicWriteFileSync(target, data, options) {
    const tmp = `${target}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', options?.mode);
    try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
    }
    finally { fs.closeSync(fd); }
    try {
        // no .bak for secrets, a stray copy of a key is a leak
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
// Windows won't rename onto a file antivirus or the indexer has open
// retry, then copy over it. not atomic, but the temp file is complete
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

let asyncWrites = 0; // in the temp name, so two writes at once don't share a file

// stillWanted() is asked right before the rename, a newer sync write (on quit) may have landed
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

// the store is about to save over a file it couldn't read, so keep a copy first
// returns the parsed .bak if `parse` accepts it, else null
function rescueUnreadable(file, parse, scope, err) {
    try { fs.copyFileSync(file, `${file}.unreadable-${Date.now()}`); }
    catch (e) {
        if (e.code === 'ENOENT')
            return null; // new user profile, not an error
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

// when something is deleted for good, its older copies have to go too
// `all` also drops the .unreadable- ones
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

// left by a process that got killed: <name>.<pid>[.<time>].tmp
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
