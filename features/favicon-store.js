'use strict';
// host -> favicon as a data url, saved to disk
// only fetched when you visit a site. suggestions, bookmarks etc. just read from here,
// so typing never sends a request to a site or an icon service
const log = require('./log');
const path = require('path');
const { app, net } = require('electron');
const { createJsonStore } = require('./json-store');
const { getDomain } = require('tldts');

// by registrable domain, so youtube.com, www and m. share one
// IPs and localhost use the host
function keyFor(host) {
    if (!host)
        return '';
    try {
        return getDomain(host) || host;
    }
    catch {
        return host;
    }
}

const MAX_HOSTS = 1000;      // a few MB
const FETCH_CAP = 256 * 1024; // anything bigger isn't a favicon
const store = new Map();     // host -> data url
const inflight = new Set();  // hosts being fetched
let loaded = false;
const SAVE_DELAY_MS = 3000; // several visits, one write
const diskCache = createJsonStore({
    name: 'favicon-store',
    file: () => path.join(app.getPath('userData'), 'northstar', 'favicons.json'),
    serialize: () => Object.fromEntries(store),
    delayMs: SAVE_DELAY_MS,
});

function load() {
    if (loaded)
        return;
    loaded = true;
    for (const [h, d] of Object.entries(diskCache.load(null) || {}))
        store.set(h, d);
}
function save() { diskCache.save(); }
// '' if we don't have it, never fetches
function getForHost(host) {
    load();
    const key = keyFor(host);
    return (key && store.get(key)) || '';
}

// '' on any failure
function fetchDataUrl(url) {
    return new Promise((resolve) => {
        if (!/^https?:\/\//i.test(url))
            return resolve('');
        let done = false;
        const finish = (v) => { if (!done) { done = true; resolve(v); } };
        try {
            const req = net.request({ url, useSessionCookies: false });
            const chunks = [];
            let total = 0, ctype = '';
            req.on('response', (res) => {
                const s = res.statusCode || 0;
                ctype = String(res.headers['content-type'] || res.headers['Content-Type'] || '');
                if (s < 200 || s >= 300 || !ctype.includes('image')) {
                    res.on('data', () => { });
                    res.on('end', () => finish(''));
                    return;
                }
                res.on('data', (c) => {
                    total += c.length;
                    if (total > FETCH_CAP) { try { req.abort(); } catch (e) { log.debug('favicon-store', 'finish', e); } return finish(''); }
                    chunks.push(c);
                });
                res.on('end', () => {
                    if (!chunks.length)
                        return finish('');
                    const mime = (ctype.split(';')[0] || '').trim() || 'image/x-icon';
                    finish(`data:${mime};base64,${Buffer.concat(chunks).toString('base64')}`);
                });
            });
            req.on('error', () => finish(''));
            req.on('abort', () => finish(''));
            setTimeout(() => finish(''), 8000);
            req.end();
        }
        catch { finish(''); }
    });
}
// falls back to /favicon.ico, does nothing if we already have it
async function remember(pageUrl, faviconUrl) {
    let host, ico;
    try {
        const u = new URL(pageUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
            return;
        host = u.host;
        ico = (faviconUrl && /^https?:\/\//i.test(faviconUrl)) ? faviconUrl : `${u.origin}/favicon.ico`;
    }
    catch { return; }
    const key = keyFor(host);
    if (!key)
        return;
    load();
    if (store.has(key)) {
        // move to newest
        const v = store.get(key);
        store.delete(key);
        store.set(key, v);
        return;
    }
    if (inflight.has(key))
        return;
    inflight.add(key);
    try {
        const data = await fetchDataUrl(ico);
        if (data) {
            store.set(key, data);
            while (store.size > MAX_HOSTS) {
                const oldest = store.keys().next().value;
                store.delete(oldest);
            }
            save();
        }
    }
    finally {
        inflight.delete(key);
    }
}

module.exports = { getForHost, remember };
