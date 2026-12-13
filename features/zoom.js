/**
 * Northstar — per-site zoom
 *
 * Zoom used to be per-webContents and forgotten the moment you navigated: a
 * site you always read at 125% needed re-zooming every single visit, and a tab
 * restored from the last session came back at 100%.
 *
 * browsers remember the level per ORIGIN, so that is the key
 * here. Levels are Chromium's logarithmic scale (0 = 100%, ±0.5 steps), stored
 * as-is; only non-default levels are kept, so the file stays small and clearing
 * a site's zoom really removes it.
 *
 * Private tabs read the remembered level but never write one — a private
 * session should leave no trace of where you have been, and a zoom entry is a
 * record of a visit.
 */
'use strict';
const log = require('./log');

let persistence = null;
let levels = Object.create(null); // origin → zoom level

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

/** Remembered level for a url, or 0 (100%). */
function levelFor(url) {
    const origin = originOf(url);
    if (!origin)
        return 0;
    const v = levels[origin];
    return Number.isFinite(v) ? v : 0;
}

/** Record the level the user just set. `remember` is false for private tabs. */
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

/** Apply the remembered level to a webContents showing `url`. */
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

/* Ctrl+Plus / Ctrl+Minus walk Chrome's preset factors (as the native build,
   ops.rs ZOOM_STEPS), not ±0.5 levels (which gave 91%, 110%, 120%, 131%…). */
const ZOOM_FACTORS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

function factorOf(level) { return Math.pow(1.2, level); }
function levelOf(factor) { return Math.log(factor) / Math.log(1.2); }

/** The next preset factor from `current` in `dir` ('in' | 'out'); 1 for anything else. */
function stepFactor(current, dir) {
    const cur = Number.isFinite(current) && current > 0 ? current : 1;
    if (dir === 'in')
        return ZOOM_FACTORS.find(z => z > cur + 1e-3) ?? ZOOM_FACTORS[ZOOM_FACTORS.length - 1];
    if (dir === 'out')
        return [...ZOOM_FACTORS].reverse().find(z => z < cur - 1e-3) ?? ZOOM_FACTORS[0];
    return 1;
}

/** The zoom LEVEL (Chromium's log scale, what is stored) for the next step. */
function stepLevel(level, dir) {
    const f = stepFactor(factorOf(Number.isFinite(level) ? level : 0), dir);
    return f === 1 ? 0 : levelOf(f);
}

module.exports = { init, levelFor, remember, apply, all, clear, originOf, ZOOM_FACTORS, stepFactor, stepLevel };
