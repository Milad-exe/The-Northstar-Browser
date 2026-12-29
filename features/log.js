// logs to userData/logs and the console
// never log page content, query strings, passwords or cookies
'use strict';
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 512 * 1024;
const KEEP = 2; // current + one old one
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

let logDir = null;
let logPath = null;
let fd = null;     // written synchronously, see rotate
let size = 0;      // so we don't have to stat it for every line
let minLevel = LEVELS.info;
let failed = false; // logging must never break the browser
let consoleDead = false; // the process that launched us is gone
let writing = false; // stops the logger from logging itself

// if the script that launched us exits, console writes fail with EPIPE. main.js logs that,
// which writes to the console again, and so on. so stop writing to it on the first error
for (const s of [process.stdout, process.stderr]) {
    try {
        s?.on?.('error', () => { consoleDead = true; });
    }
    catch { consoleDead = true; }
}

function init() {
    if (logDir || failed)
        return;
    try {
        const { app } = require('electron');
        logDir = path.join(app.getPath('userData'), 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        logPath = path.join(logDir, 'northstar.log');
        if (process.env.NORTHSTAR_LOG_LEVEL && LEVELS[process.env.NORTHSTAR_LOG_LEVEL])
            minLevel = LEVELS[process.env.NORTHSTAR_LOG_LEVEL];
    }
    catch {
        failed = true;
    }
}

function openLog() {
    fd = fs.openSync(logPath, 'a');
    size = fs.fstatSync(fd).size;
}

// close it synchronously, Windows can't rename an open file. a stream's end() closes too late
function rotate() {
    if (size < MAX_BYTES)
        return;
    try {
        if (fd != null) {
            fs.closeSync(fd);
            fd = null;
        }
        for (let i = KEEP - 1; i >= 1; i--) {
            const from = i === 1 ? logPath : `${logPath}.${i - 1}`;
            const to = `${logPath}.${i}`;
            if (fs.existsSync(from))
                fs.renameSync(from, to);
        }
    }
    catch {  }
    // rename failed, so start over rather than let it grow
    try {
        fd = fs.openSync(logPath, size >= MAX_BYTES * 4 ? 'w' : 'a');
        size = fs.fstatSync(fd).size;
    }
    catch { fd = null; }
}

function write(level, scope, message, err) {
    init();
    if (failed || writing || LEVELS[level] < minLevel)
        return;
    writing = true;
    try { writeLine(level, scope, message, err); }
    finally { writing = false; }
}

function writeLine(level, scope, message, err) {
    const stamp = new Date().toISOString();
    let line = `${stamp} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}`;
    if (err) {
        const detail = err instanceof Error ? (err.stack || err.message) : String(err);
        line += `\n    ${String(detail).split('\n').join('\n    ')}`;
    }
    if (!consoleDead) {
        try {
            if (level === 'error' || level === 'warn')
                console[level === 'error' ? 'error' : 'warn'](line);
            else if (process.env.NORTHSTAR_LOG_LEVEL)
                console.log(line);
        }
        catch { consoleDead = true; }
    }
    try {
        if (fd == null)
            openLog();
        rotate();
        if (fd == null)
            return;
        const buf = Buffer.from(line + '\n');
        fs.writeSync(fd, buf);
        size += buf.length;
    }
    catch {
        failed = true; // disk full or read-only
    }
}

const log = {
    debug: (scope, message, err) => write('debug', scope, message, err),
    info: (scope, message, err) => write('info', scope, message, err),
    warn: (scope, message, err) => write('warn', scope, message, err),
    error: (scope, message, err) => write('error', scope, message, err),
    path() {
        init();
        return logPath;
    },
    // for the About page
    tail(n = 200) {
        init();
        try {
            const text = fs.readFileSync(logPath, 'utf-8');
            const lines = text.split('\n');
            return lines.slice(Math.max(0, lines.length - n)).join('\n');
        }
        catch {
            return '';
        }
    },
};

module.exports = log;
