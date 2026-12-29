'use strict';
/**
 * Site styles: your own CSS for a site (Arc calls these Boosts) — hide a
 * sidebar on a news site, widen a column, change a font. Written in the site
 * info panel; applied to every page of that host as it loads.
 *
 * Keyed by host without "www." (news.example.com and example.com are
 * different sites). Stored in userData/site-styles.json (features/json-store.js),
 * so it's yours across restarts. A private window can't write one (private
 * means silent: it leaves nothing behind), but an existing style still applies
 * there — it's local CSS, nothing leaves the machine.
 *
 * Inserted as an author sheet after the page's own, so a rule of equal
 * specificity wins; use !important to beat the page's stronger rules. (Not a
 * user-origin sheet: Electron's removeInsertedCSS can't take one back out, so
 * an edited or cleared style would stay on the page until it reloaded.)
 */
const path = require('path');
const { app } = require('electron');
const log = require('./log');
const { createJsonStore } = require('./json-store');

const MAX_CSS = 50_000;

let styles = null; // host → css
const store = createJsonStore({
    name: 'site-styles',
    file: () => path.join(app.getPath('userData'), 'site-styles.json'),
    serialize: () => styles || {},
    indent: 2,
    delayMs: 400, // typing in the panel saves once it pauses
});
const inserted = new WeakMap(); // webContents → { key, css }

function load() {
    if (styles)
        return styles;
    const v = store.load({});
    styles = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    return styles;
}

/** The host a style is filed under: lower-case, no "www.", http(s) only. */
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

/** Save `css` for `host`; blank removes it. Returns what was stored. */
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

/* insertCSS is async: a dom-ready and an edit can overlap, and two applies
   that both saw "nothing inserted" would leave a sheet nobody can remove.
   Serialise per webContents. */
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

/** Put this page's site style in place (and take an old one out). */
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
    catch (e) { log.debug('site-styles', 'remove', e); } // a navigation already dropped it
    if (!css)
        return;
    try {
        const key = await wc.insertCSS(css);
        inserted.set(wc, { key, css });
    }
    catch (e) { log.debug('site-styles', 'insert', e); }
}

/** Follow a tab's webContents: re-apply on every new document. */
function attach(wc) {
    if (!wc || wc.isDestroyed() || wc.__siteStylesAttached)
        return;
    wc.__siteStylesAttached = true;
    wc.on('dom-ready', () => {
        inserted.delete(wc); // a new document dropped the old sheet
        apply(wc);
    });
    if (!wc.isLoading())
        apply(wc);
}

/** After an edit: re-apply on every open tab of that host, in every window. */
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
