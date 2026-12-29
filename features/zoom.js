// remembers the zoom per site. levels are Chromium's log scale, 0 = 100%
// only stores the ones that aren't 100%, and never writes from a private tab
'use strict';
const log = require('./log');

let persistence = null;
let levels = Object.create(null);

function originOf(url) {
    try {
        const u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
            return null;
        return u.origin;
    }
    catch {
        return null;
    }
}

function init(p) {
    persistence = p;
    try {
        const stored = p.get('siteZoom');
        levels = (stored && typeof stored === 'object') ? { ...stored } : Object.create(null);
    }
    catch (e) {
        log.warn('zoom', 'could not read saved zoom levels', e);
        levels = Object.create(null);
    }
}

function save() {
    try { persistence?.set('siteZoom', { ...levels }); }
    catch (e) { log.warn('zoom', 'could not save zoom levels', e); }
}

// 0 = nothing stored
function levelFor(url) {
    const origin = originOf(url);
    if (!origin)
        return 0;
    const v = levels[origin];
    return Number.isFinite(v) ? v : 0;
}

// `remember_` is false for private tabs
function remember(url, level, remember_ = true) {
    const origin = originOf(url);
    if (!origin || !remember_)
        return;
    if (!Number.isFinite(level) || Math.abs(level) < 0.001) {
        if (origin in levels) {
            delete levels[origin];
            save();
        }
        return;
    }
    if (levels[origin] === level)
        return;
    levels[origin] = level;
    save();
}

function apply(wc, url) {
    if (!wc || wc.isDestroyed())
        return;
    const level = levelFor(url);
    try {
        if (wc.getZoomLevel() !== level)
            wc.setZoomLevel(level);
    }
    catch (e) { log.debug('zoom', 'apply', e); }
}

function all() {
    return Object.entries(levels)
        .map(([origin, level]) => ({ origin, level, percent: Math.round(Math.pow(1.2, level) * 100) }))
        .sort((a, b) => a.origin.localeCompare(b.origin));
}

function clear(origin) {
    if (origin) {
        delete levels[origin];
    }
    else {
        levels = Object.create(null);
    }
    save();
}

// the usual steps, +-0.5 levels gives odd ones like 91% and 131%
const ZOOM_FACTORS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

function factorOf(level) { return Math.pow(1.2, level); }
function levelOf(factor) { return Math.log(factor) / Math.log(1.2); }

// `dir` is 'in' or 'out', anything else returns 1
function stepFactor(current, dir) {
    const cur = Number.isFinite(current) && current > 0 ? current : 1;
    if (dir === 'in')
        return ZOOM_FACTORS.find(z => z > cur + 1e-3) ?? ZOOM_FACTORS[ZOOM_FACTORS.length - 1];
    if (dir === 'out')
        return [...ZOOM_FACTORS].reverse().find(z => z < cur - 1e-3) ?? ZOOM_FACTORS[0];
    return 1;
}

// same as stepFactor, but as a level
function stepLevel(level, dir) {
    const f = stepFactor(factorOf(Number.isFinite(level) ? level : 0), dir);
    return f === 1 ? 0 : levelOf(f);
}

module.exports = { init, levelFor, remember, apply, all, clear, originOf, ZOOM_FACTORS, stepFactor, stepLevel };
