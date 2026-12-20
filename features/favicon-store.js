'use strict';
/**
 * Persistent host → favicon (data-URL) cache.
 *
 * Favicons are fetched ONLY when you actually visit a site (remember(), driven by
 * page-favicon-updated in tabs.js) — a request to a site you're already connected
 * to. Everything else (omnibox suggestions, bookmark bar, bookmarks/history lists)
 * reads from this cache via getForHost() and makes NO network request: a host we
 * haven't visited simply shows a letter placeholder. This keeps typing in the
 * omnibox from firing a favicon request to every suggested (and possibly never-
 * visited) domain — which, besides the privacy win, avoids hammering sites like
 * github.com on each keystroke.
 *
 * Bounded (MAX_HOSTS, rough LRU by insertion order) and mirrored to disk
 * (debounced) so it survives restarts.
 */
const log = require('./log');
const path = require('path');
const { app, net } = require('electron');
const { createJsonStore } = require('./json-store');
const { getDomain } = require('tldts');

// Key by registrable domain (eTLD+1), not the full host, so youtube.com,
// www.youtube.com and m.youtube.com share one favicon — a site typed/bookmarked
// as the bare domain still finds the icon cached when you visited "www". Falls
// back to the host for things without a registrable domain (IPs, localhost).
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

const MAX_HOSTS = 1000;      // ~1000 data-URLs ≈ a few MB on disk/in memory
const FETCH_CAP = 256 * 1024; // ignore anything larger than a real favicon
const store = new Map();     // host → data-URL
const inflight = new Set();  // hosts currently being fetched (dedupe)
let loaded = false;
const SAVE_DELAY_MS = 3000; // trailing: a run of visits is one write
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
/** Cached favicon for a host (matched by registrable domain), or '' — never
 *  triggers a fetch. */
function getForHost(host) {
    load();
    const key = keyFor(host);
    return (key && store.get(key)) || '';
}

// Domain-favicon services, keyed by search engine so the party that sees your
// typed domains is the same one you already send your queries to. Chrome uses
// Google's; DuckDuckGo's is the privacy-leaning default for anything else.
const FAVICON_SERVICE = {
    google: (d) => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(d)}&sz=64`,
    duckduckgo: (d) => `https://icons.duckduckgo.com/ip3/${encodeURIComponent(d)}.ico`,
    bing: (d) => `https://www.google.com/s2/favicons?domain=${encodeURIComponent(d)}&sz=64`,
};
// Hosts whose remote lookup returned nothing this session — so typing doesn't
// re-request them on every keystroke. Not persisted (a site may gain an icon).
const remoteMisses = new Set();

/**
 * Cached favicon, else fetch it from the engine's favicon service (for domains
 * you haven't visited — omnibox suggestions). The result is cached like any
 * other. Caller decides when this is allowed (never for private windows).
 */
async function getForHostRemote(host, engine = 'duckduckgo') {
    load();
    const key = keyFor(host);
    if (!key)
        return '';
    const cached = store.get(key);
    if (cached)
        return cached;
    if (remoteMisses.has(key) || inflight.has(key))
        return '';
    inflight.add(key);
    try {
        const build = FAVICON_SERVICE[engine] || FAVICON_SERVICE.duckduckgo;
        const data = await fetchDataUrl(build(key));
        if (data) {
            store.set(key, data);
            while (store.size > MAX_HOSTS) {
                const oldest = store.keys().next().value;
                store.delete(oldest);
            }
            save();
            return data;
        }
        remoteMisses.add(key);
        return '';
    }
    finally {
        inflight.delete(key);
    }
}
/** Fetch one URL over Electron's net stack → data: URL (or '' on any failure). */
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
/**
 * Remember the favicon for a page you actually visited. faviconUrl is the site's
 * declared icon (page-favicon-updated); falls back to <origin>/favicon.ico.
 * No-op if the host is already cached (favicons rarely change).
 */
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
        // Touch for rough LRU (move to newest) — no refetch.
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

module.exports = { getForHost, getForHostRemote, remember };
