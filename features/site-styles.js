'use strict';
// your own CSS per site, by host w/o www. saved in userData/site-styles.json
// private windows use it but can't change it
// goes in as an author sheet, so use !important to beat stronger rules
// (a user sheet can't be removed again w/o a reload)
const path = require('path');
const { app } = require('electron');
const log = require('./log');
const { createJsonStore } = require('./json-store');

const MAX_CSS = 50_000;

let styles = null; // host -> css
const store = createJsonStore({
    name: 'site-styles',
    file: () => path.join(app.getPath('userData'), 'site-styles.json'),
    serialize: () => styles || {},
    indent: 2,
    delayMs: 400, // wait for a pause in typing
});
const inserted = new WeakMap(); // webContents -> { key, css }

function load() {
    if (styles)
        return styles;
    const v = store.load({});
    styles = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    return styles;
}

// null unless it's http(s)
function hostOf(url) {
    try {
        const u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
            return '';
        return u.hostname.toLowerCase().replace(/^www\./, '');
    }
    catch { return ''; }
}

function get(host) {
    return (host && load()[host]) || '';
}

// blank removes it, returns what was stored
function set(host, css) {
    if (!host)
        return '';
    load();
    const v = String(css || '').slice(0, MAX_CSS);
    if (v.trim())
        styles[host] = v;
    else
        delete styles[host];
    store.save();
    return styles[host] || '';
}

// insertCSS is async, two at once would leave a sheet we can't remove
// so do them one at a time per page
const queue = new WeakMap();
function apply(wc) {
    if (!wc)
        return Promise.resolve();
    const run = (queue.get(wc) || Promise.resolve())
        .then(() => applyNow(wc))
        .catch((e) => log.debug('site-styles', 'apply', e));
    queue.set(wc, run);
    return run;
}

async function applyNow(wc) {
    if (!wc || wc.isDestroyed())
        return;
    let url = '';
    try { url = wc.getURL(); }
    catch (e) { log.debug('site-styles', 'url', e); return; }
    const css = get(hostOf(url));
    const prev = inserted.get(wc);
    if (prev && prev.css === css)
        return;
    inserted.delete(wc);
    try {
        if (prev?.key)
            await wc.removeInsertedCSS(prev.key);
    }
    catch (e) { log.debug('site-styles', 'remove', e); } // already gone after a navigation
    if (!css)
        return;
    try {
        const key = await wc.insertCSS(css);
        inserted.set(wc, { key, css });
    }
    catch (e) { log.debug('site-styles', 'insert', e); }
}

function attach(wc) {
    if (!wc || wc.isDestroyed() || wc.__siteStylesAttached)
        return;
    wc.__siteStylesAttached = true;
    wc.on('dom-ready', () => {
        inserted.delete(wc); // the new page doesn't have it
        apply(wc);
    });
    if (!wc.isLoading())
        apply(wc);
}

function applyToHost(windowManager, host) {
    for (const windowRecord of windowManager?.getAllWindows?.() || []) {
        for (const { view: tab } of windowRecord.tabs?.records?.values() || []) {
            const wc = tab?.webContents;
            try {
                if (wc && !wc.isDestroyed() && hostOf(wc.getURL()) === host)
                    apply(wc);
            }
            catch (e) { log.debug('site-styles', 'applyToHost', e); }
        }
    }
}

module.exports = { get, set, apply, attach, applyToHost, hostOf, MAX_CSS };
