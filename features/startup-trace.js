'use strict';
// how long startup takes, in ms since the process started
// done() logs one line: "startup: main 140ms · ready 410ms · window 520ms · shown 1180ms"
const { performance } = require('perf_hooks');

const marks = new Map();
let reported = false;

function mark(name) {
    if (!marks.has(name))
        marks.set(name, Math.round(performance.now()));
}

function summary() {
    return [...marks].map(([k, v]) => `${k} ${v}ms`).join(' · ');
}

function done() {
    if (reported)
        return;
    reported = true;
    mark('shown');
    try { require('./log').info('startup', summary()); }
    catch { /* logging must never break a launch */ }
    if (process.env.NORTHSTAR_STARTUP_TRACE)
        process.stdout.write(`NORTHSTAR_STARTUP ${JSON.stringify(Object.fromEntries(marks))}\n`);
}

module.exports = { mark, done, summary, _marks: marks };
