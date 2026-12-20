'use strict';
/**
 * Startup timing: how long a cold start takes to each milestone, measured from
 * the moment the process began (performance.now() counts from process start).
 *
 *   mark('ready')       — record a milestone (first call per name wins)
 *   done()              — log one line, once, when the first window is shown:
 *                         "startup: main 140ms · ready 410ms · window 520ms · shown 1180ms"
 *
 * Kept on in every build: one line per launch is cheap, and it is the number
 * to watch when something makes the browser slow to open.
 */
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
