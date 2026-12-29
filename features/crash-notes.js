'use strict';
/**
 * Crash notes: what a native crash leaves in the log.
 *
 * log.js only sees errors our own JavaScript throws. When the engine itself dies
 * the process is simply gone: nothing in the log, and Windows records nothing
 * either. So Electron's crash reporter runs with uploading OFF, and its crash
 * files are read here for WHERE the crash was (exception code, address, the
 * return addresses under it), which goes in the log. The addresses are the same
 * in every run of a build, so two crashes can be told apart or matched up.
 *
 * The crash file itself is then deleted. It is a copy of the process's memory
 * and can hold pieces of any page that was open, private windows included; the
 * addresses hold nothing about what you were doing.
 */
const fs = require('fs');
const path = require('path');
const log = require('./log');

const FRAMES = 24;               // return addresses worth keeping
const MAX_FILE = 64 * 1024 * 1024;
const REREAD_MS = 3000;          // a page's crash file is complete by then

/* Not a crash: the engine also writes a file when it is told to end a page's
   process (forcefullyCrashRenderer: tab sleep, the task manager, a hung page). */
const ON_PURPOSE = '0x0517a7ed';
const ENDED = 2; // the exit code such a page's process reports

const X64_REGS = 0x78;           // CONTEXT.Rax; Rsp is 4 on, Rip 16 on

/** Pure: the labels the engine leaves in a minidump (stream `info`), by name. They can hold a page's address: log only what a reader below makes of one. */
function labelsOf(b, info) {
    const text = (at) => b.toString('utf8', at + 4, at + 4 + b.readUInt32LE(at));
    const out = {};
    const modules = info && b.readUInt32LE(info + 48);
    for (let i = 0; modules && i < b.readUInt32LE(modules); i++) {
        const labels = b.readUInt32LE(b.readUInt32LE(modules + 4 + i * 12 + 8) + 24);
        for (let k = 0; labels && k < b.readUInt32LE(labels); k++) {
            const at = labels + 4 + k * 12;
            out[text(b.readUInt32LE(at))] ??= text(b.readUInt32LE(at + 8));
        }
    }
    return out;
}

/** Pure: the engine's site description cut to what says nothing about where you were: an extension by its id, a website only as 'website', and the traits a process is chosen by. */
const TRAITS = ['empty site', 'empty lock', 'origin-keyed', 'sandboxed', 'cross-origin-isolated', 'guest', 'pdf', 'jitless'];
function siteKind(text) {
    const ext = /chrome-extension:\/\/([a-p]{32})/.exec(text);
    const scheme = /\b(https?|file|data|blob|about|northstar|devtools):/.exec(text)?.[1];
    const kind = ext ? `extension ${ext[1]}` : /^http/.test(scheme || '') ? 'website' : scheme || 'unknown';
    return [kind, ...TRAITS.filter(t => text.includes(t))].join(', ');
}

/** Pure: whose process it was, or was being chosen, as far as the labels say. */
function aboutOf(labels) {
    const out = [];
    for (const [key, name] of [['requested_site_info', 'wanted'], ['Bug40889283-site_info', 'site'], ['Bug40889283-process_lock', 'process']]) {
        if (labels[key])
            out.push(`${name}: ${siteKind(labels[key])}`);
    }
    const id = labels.process_type === 'renderer' && labels['num-extensions'] === '1' && /^[a-p]{32}$/.exec(labels['extension-1'] || '');
    if (id)
        out.push(`extension ${id[0]}`);
    return out.join('; ');
}

/** Pure: a minidump's crash site, or null when the buffer is not one. */
function parse(b) {
    if (b.length < 32 || b.toString('latin1', 0, 4) !== 'MDMP')
        return null;
    const streams = new Map();
    const dir = b.readUInt32LE(12);
    for (let i = 0; i < b.readUInt32LE(8); i++)
        streams.set(b.readUInt32LE(dir + i * 12), b.readUInt32LE(dir + i * 12 + 8));
    const modules = [];
    const list = streams.get(4);
    for (let i = 0; list && i < b.readUInt32LE(list); i++) {
        const at = list + 4 + i * 108;
        const name = b.readUInt32LE(at + 20);
        modules.push({
            base: b.readBigUInt64LE(at),
            size: BigInt(b.readUInt32LE(at + 8)),
            // The file name only: the folder can hold the user's name.
            name: b.toString('utf16le', name + 4, name + 4 + b.readUInt32LE(name)).split(/[\\/]/).pop(),
        });
    }
    const moduleAndOffset = (addr) => {
        const m = modules.find(x => addr >= x.base && addr < x.base + x.size);
        return m ? { module: m.name, offset: (addr - m.base).toString(16) } : null;
    };
    const exception = streams.get(6);
    if (!exception)
        return null;
    const thread = b.readUInt32LE(exception);
    const site = moduleAndOffset(b.readBigUInt64LE(exception + 24));
    const out = {
        code: '0x' + b.readUInt32LE(exception + 8).toString(16).padStart(8, '0'),
        at: site ? `${site.module}+0x${site.offset}` : 'unknown',
        process: null,
        about: '',
        age: null,
        stack: [],
    };
    try {
        const labels = labelsOf(b, streams.get(0x43500001));
        out.process = String(labels.process_type || '').replace(/[^\w-]/g, '').slice(0, 24) || null;
        out.about = aboutOf(labels);
    }
    catch (e) { log.debug('crash', 'labels', e); }
    // How long that process had been running, when the file says.
    const miscInfo = streams.get(15);
    if (miscInfo && b.readUInt32LE(miscInfo + 4) & 2)
        out.age = Math.max(0, b.readUInt32LE(4 + 16) - b.readUInt32LE(miscInfo + 12));
    // Values on the crashing thread's stack that point into the same module.
    const threads = streams.get(3);
    const context = b.readUInt32LE(exception + 164);
    if (process.arch !== 'x64' || !site || !threads || !context)
        return out;
    const rsp = b.readBigUInt64LE(context + X64_REGS + 4 * 8);
    for (let i = 0; i < b.readUInt32LE(threads); i++) {
        const at = threads + 4 + i * 48;
        if (b.readUInt32LE(at) !== thread)
            continue;
        const size = b.readUInt32LE(at + 32), data = b.readUInt32LE(at + 36);
        const skip = Number(rsp - b.readBigUInt64LE(at + 24));
        for (let o = Math.max(0, skip); o + 8 <= size && out.stack.length < FRAMES; o += 8) {
            const w = moduleAndOffset(b.readBigUInt64LE(data + o));
            if (w && w.module === site.module)
                out.stack.push(w.offset);
        }
    }
    return out;
}

let dir = null;

async function dumpFiles(folder) {
    const out = [];
    let entries;
    try { entries = await fs.promises.readdir(folder, { withFileTypes: true }); }
    catch (e) {
        if (e.code !== 'ENOENT')
            log.debug('crash', 'list crash files', e);
        return out;
    }
    for (const e of entries) {
        const p = path.join(folder, e.name);
        if (e.isDirectory())
            out.push(...await dumpFiles(p));
        else if (e.name.endsWith('.dmp'))
            out.push(p);
    }
    return out;
}

let running = null;
/** Write every waiting crash file's site to the log, and delete the file. One pass at a time: two would log each file twice. */
function collect() {
    running = (running || Promise.resolve()).then(collectOnce, collectOnce);
    return running;
}

async function collectOnce() {
    if (!dir)
        return 0;
    const files = await dumpFiles(dir);
    for (const file of files) {
        try {
            const state = await fs.promises.stat(file);
            const site = state.size <= MAX_FILE ? parse(await fs.promises.readFile(file)) : null;
            if (site?.code !== ON_PURPOSE)
                log.error('crash', site
                    ? `${site.process || 'unknown'} process crashed at ${state.mtime.toISOString()}${site.age === null ? '' : ` after ${site.age}s`}: ${site.code} at ${site.at}${site.about ? ` (${site.about})` : ''}; stack ${site.stack.join(' ') || 'unavailable'}`
                    : `crashed at ${state.mtime.toISOString()}: crash file unreadable (${state.size} bytes)`);
        }
        catch (e) { log.warn('crash', 'could not read a crash file', e); }
        // Even one that could not be read: it is never kept.
        await fs.promises.unlink(file).catch((e) => log.warn('crash', 'could not delete a crash file', e));
    }
    return files.length;
}

/** What a renderer was drawing: one of our own pages by name, else its kind. Never an address. */
function surfaceOf(wc) {
    let url = '';
    try { url = wc.getURL(); }
    catch (e) { log.debug('crash', 'surface', e); }
    const own = /^file:.*\/renderer\/([\w-]+)\//.exec(url);
    return own ? own[1] : url.startsWith('chrome-extension:') ? 'extension page' : 'page';
}

/** Before app 'ready'. Nothing is ever uploaded. */
function start({ app, crashReporter }) {
    try {
        dir = app.getPath('crashDumps');
        crashReporter.start({ uploadToServer: false });
    }
    catch (e) {
        log.warn('crash', 'crash reporter could not start', e);
        return;
    }
    const collectSoon = () => { setTimeout(() => collect().catch((e) => log.warn('crash', 'collect', e)), REREAD_MS).unref?.(); };
    app.whenReady().then(collectSoon);
    // Every renderer with something to show. A renderer crash with no line here
    // was an extension's background worker, which has no webContents.
    app.on('render-process-gone', (_e, wc, d) => {
        if (d?.reason === 'clean-exit')
            return;
        if (d?.exitCode !== ENDED)
            log.error('crash', `renderer process gone (${surfaceOf(wc)}): ${d?.reason} (exit ${d?.exitCode})`);
        collectSoon();
    });
    app.on('child-process-gone', (_e, d) => {
        if (!d || d.reason === 'clean-exit')
            return;
        log.error('crash', `${d.type} process gone: ${d.reason} (exit ${d.exitCode})`);
        collectSoon();
    });
}

module.exports = { start, collect, parse, surfaceOf, _setDir: (d) => { dir = d; } };
