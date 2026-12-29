// network blocking from hosts/ABP lists, plus preload/ad-block-cosmetic.js to hide leftover ad
// boxes
// lists are cached on disk and refreshed in the background once they expire
// the hardcoded domains cover the first launch, before anything is downloaded
'use strict';
const log = require('./log');
const fs = require('fs');
const path = require('path');
const { app, net } = require('electron');
const { parse: parseTld } = require('tldts');
const HOSTS_URL = 'https://cdn.jsdelivr.net/gh/StevenBlack/hosts@master/hosts';
// ~80k rules
const EASYLIST_URL = 'https://easylist.to/easylist/easylist.txt';
// trackers, analytics and beacons
const EASYPRIVACY_URL = 'https://easylist.to/easylist/easyprivacy.txt';
const CACHE_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
const HARDCODED = [
    // Google ad infrastructure
    'doubleclick.net', 'ad.doubleclick.net', 'cm.g.doubleclick.net',
    'stats.g.doubleclick.net', 'securepubads.g.doubleclick.net',
    'adtrafficquality.google', 'googleadservices.com',
    'googlesyndication.com', 'pagead2.googlesyndication.com',
    'tpc.googlesyndication.com', 'googletagservices.com',
    // analytics / tracking
    'google-analytics.com', 'analytics.google.com',
    'googletagmanager.com',
    'scorecardresearch.com', 'comscore.com', 'quantserve.com',
    'chartbeat.com', 'chartbeat.net',
    'hotjar.com', 'static.hotjar.com',
    'demdex.net', 'omtrdc.net',
    // programmatic ad exchanges
    'adnxs.com', 'adnxs.net',
    'pubmatic.com', 'rubiconproject.com', 'openx.net', 'openx.com',
    'casalemedia.com', 'appnexus.com', 'advertising.com',
    'criteo.com', 'criteo.net',
    'amazon-adsystem.com',
    'moatads.com', 'ias.com', 'integral-ds.com',
    'adsafeprotected.com',
    // content recommendation / native ads
    'taboola.com', 'trc.taboola.com',
    'outbrain.com', 'widgets.outbrain.com',
    'revcontent.com',
    // social trackers
    'connect.facebook.net', // facebook pixel JS
    'tr.snapchat.com',
    'ct.pinterest.com',
    // misc tracking
    'bluekai.com', 'krxd.net',
    'rlcdn.com', 'crwdcntrl.net',
    'addthis.com', 'sharethis.com',
    'bat.bing.com', // Microsoft Ads tracking
    'mc.yandex.ru',
];
const NEVER_BLOCK = new Set([
    // YouTube core
    'youtube.com', 'youtu.be', 'youtube-nocookie.com',
    'googlevideo.com', // video streaming CDN
    'ytimg.com', // thumbnails & image sprites
    'yt3.ggpht.com', // channel avatars / thumbnails
    'gstatic.com', // Google static assets (fonts, icons)
    // Google sign-in (needed for YouTube login)
    'accounts.google.com',
    'accounts.youtube.com',
    'googleusercontent.com', // account avatars, Drive/Photos content
    // blocking this makes every Cloudflare-protected site loop on the challenge page
    'challenges.cloudflare.com',
    'hcaptcha.com',
    'recaptcha.net',
    // also serves the Bitmovin license endpoint, blocking it stops playback on Crunchyroll etc.
    'licensing.bitmovin.com',
]);
const URL_SUBSTRINGS = [
    '/pagead/js/',
    '/pagead/viewthroughconversion/',
    '/pagead/landing',
    '/adsense/domains/',
    '/api/stats/ads', // YouTube ad telemetry
    '/ptracking',
    '/pixel.gif',
    '/beacon.gif',
    '/collect?v=', // Google Analytics collect endpoint
    '/gtag/js',
    '/fbevents.js', // facebook pixel
    '/clarity.js', // Microsoft Clarity
    '/hotjar.com/c/hotjar-',
];
// host -> eTLD+1, cleared when full
const ETLD_CACHE = new Map();
class AdBlocker {
    enabled;
    initialized;
    blockedCount;
    blockedDomains;
    _cacheDir;
    constructor() {
        this.blockedDomains = new Set(HARDCODED);
        this.initialized = false;
        this.enabled = true;
        this.blockedCount = 0; // blocked requests this session
        this._cacheDir = null;
    }
    // call once after app.whenReady()
    async init() {
        this._cacheDir = path.join(app.getPath('userData'), 'northstar', 'adblock');
        try {
            fs.mkdirSync(this._cacheDir, { recursive: true });
        }
        catch (e) { log.debug('ad-blocker', 'init', e); }
        const hostsFile = path.join(this._cacheDir, 'hosts.txt');
        const easylistFile = path.join(this._cacheDir, 'easylist.txt');
        const easyprivacyFile = path.join(this._cacheDir, 'easyprivacy.txt');
        // yields between files so parsing ~250k rules doesn't block startup
        // not awaited before the first window, so a few hundred ms of requests go unfiltered
        const readIfExists = async (f) => { try {
            return await fs.promises.readFile(f, 'utf-8');
        }
        catch {
            return null;
        } };
        const yieldToEventLoop = () => new Promise(r => setImmediate(r));
        const hostsTxt = await readIfExists(hostsFile);
        const hostsCached = !!hostsTxt;
        if (hostsTxt) {
            try {
                await this._parseInSlices(hostsTxt, (t) => this._parseHosts(t));
            }
            catch (e) { log.debug('ad-blocker', 'yieldToEventLoop', e); }
        }
        await yieldToEventLoop();
        const easylistTxt = await readIfExists(easylistFile);
        const easylistCached = !!easylistTxt;
        if (easylistTxt) {
            try {
                await this._parseInSlices(easylistTxt, (t) => this._parseEasyList(t));
            }
            catch (e) { log.debug('ad-blocker', 'yieldToEventLoop', e); }
        }
        await yieldToEventLoop();
        const easyprivacyTxt = await readIfExists(easyprivacyFile);
        const easyprivacyCached = !!easyprivacyTxt;
        if (easyprivacyTxt) {
            try {
                await this._parseInSlices(easyprivacyTxt, (t) => this._parseEasyList(t));
            }
            catch (e) { log.debug('ad-blocker', 'yieldToEventLoop', e); }
        }
        this.initialized = true;
        this._maybeRefresh([
            { url: HOSTS_URL, file: hostsFile, loaded: hostsCached, parse: t => this._parseHosts(t), minSize: 50_000 },
            { url: EASYLIST_URL, file: easylistFile, loaded: easylistCached, parse: t => this._parseEasyList(t), minSize: 100_000 },
            { url: EASYPRIVACY_URL, file: easyprivacyFile, loaded: easyprivacyCached, parse: t => this._parseEasyList(t), minSize: 50_000 },
        ]).catch(() => { });
    }
    // `extensions: false` for private tabs: no extension rules there, and their urls
    // must not end up in what getMatchedRules returns
    enableBlockingInSession(sess, { extensions = true } = {}) {
        // lazy require, site-permissions requires us back
        const sitePermissions = require('./site-permissions');
        const dnr = require('./dnr');
        sess.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, cb) => {
            // a session only gets one onBeforeRequest handler, so extension rules run in here too
            const ruled = extensions ? dnr.onBeforeRequest(details) : null;
            if (ruled)
                return cb(ruled);
            // skip parsing the url while no site has protections off
            if (sitePermissions.hasAnyProtectionOff()) {
                const src = details.resourceType === 'mainFrame' ? details.url : (details.referrer || details.url);
                if (sitePermissions.isProtectionOff(sitePermissions.siteOf(src)))
                    return cb({});
            }
            if (this.enabled && this._shouldBlock(details.url, details.resourceType)) {
                this.blockedCount++;
                cb({ cancel: true });
            }
            else {
                cb({});
            }
        });
    }
    // for privacy.js, which owns the default session's onBeforeRequest
    shouldBlock(url, resourceType) { return this._shouldBlock(url, resourceType); }
    recordBlock() { this.blockedCount++; }
    setEnabled(v) { this.enabled = !!v; }
    getStats() {
        return {
            domains: this.blockedDomains.size,
            enabled: this.enabled,
            initialized: this.initialized,
            blocked: this.blockedCount,
        };
    }
    _shouldBlock(url, resourceType) {
        if (!this.initialized)
            return false;
        // only sub-resources, never the page itself
        if (resourceType === 'mainFrame')
            return false;
        try {
            const parsed = new URL(url);
            if (parsed.protocol === 'file:' ||
                parsed.protocol === 'chrome-extension:' ||
                parsed.protocol === 'devtools:')
                return false;
            const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
            if (NEVER_BLOCK.has(host))
                return false;
            if (this.blockedDomains.has(host))
                return true;
            // tldts handles .co.uk, .com.au etc.
            // cached because pages hit the same few hosts over and over
            let etld1 = ETLD_CACHE.get(host);
            if (etld1 === undefined) {
                etld1 = parseTld(host, { allowPrivateDomains: true }).domain || null;
                if (ETLD_CACHE.size > 2000)
                    ETLD_CACHE.clear();
                ETLD_CACHE.set(host, etld1);
            }
            if (etld1 && etld1 !== host && this.blockedDomains.has(etld1))
                return true;
            for (const sub of URL_SUBSTRINGS) {
                if (url.includes(sub))
                    return true;
            }
        }
        catch (e) { log.debug('ad-blocker', '_shouldBlock', e); }
        return false;
    }
    // a ~2 MB list in one go blocks the main process for ~30 ms
    // each line is parsed on its own, so slicing is safe
    async _parseInSlices(text, parse, lines = 4000) {
        let start = 0;
        while (start < text.length) {
            let end = start;
            for (let n = 0; n < lines && end !== -1; n++)
                end = text.indexOf('\n', end + 1);
            const stop = end === -1 ? text.length : end;
            parse(text.slice(start, stop));
            start = stop + 1;
            if (start < text.length)
                await new Promise((r) => setImmediate(r));
        }
    }
    _parseHosts(text) {
        const lines = text.split('\n');
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#'))
                continue;
            // "||domain^"
            if (trimmed.startsWith('||') && trimmed.endsWith('^')) {
                const domain = trimmed.slice(2, -1).toLowerCase();
                if (this._isValidDomain(domain)) {
                    this.blockedDomains.add(domain);
                }
                continue;
            }
            // "0.0.0.0 domain.com"
            const parts = trimmed.split(/\s+/);
            if (parts.length >= 2 && (parts[0] === '0.0.0.0' || parts[0] === '127.0.0.1')) {
                const domain = parts[1].toLowerCase();
                if (this._isValidDomain(domain)) {
                    this.blockedDomains.add(domain);
                }
            }
        }
    }
    _isValidDomain(domain) {
        return domain &&
            domain !== 'localhost' &&
            domain !== '0.0.0.0' &&
            !domain.startsWith('#') &&
            domain.includes('.') &&
            !domain.includes('/') &&
            !domain.includes('*');
    }
    // sources: [{ url, file, loaded, parse, minSize }]
    async _maybeRefresh(sources) {
        const fetches = sources
            .filter(s => !s.loaded || this._isStale(s.file))
            .map(s => this._fetch(s.url)
            .then((text) => {
            if (text && text.length > s.minSize) {
                fs.writeFileSync(s.file, text, 'utf-8');
                s.parse(text);
            }
        })
            .catch(() => { }));
        await Promise.allSettled(fetches);
    }
    _isStale(file) {
        try {
            return (Date.now() - fs.statSync(file).mtimeMs) > CACHE_TTL_MS;
        }
        catch {
            return true;
        }
    }
    // only takes rules that block a whole host: ||domain^ and ||domain^$third-party
    // anything with a path or $domain= targets one script on one site, blocking the
    // whole host for it breaks shared CDNs (it hid Shopify images)
    _parseEasyList(text) {
        for (const line of text.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed ||
                trimmed.startsWith('!') ||
                trimmed.startsWith('@') ||
                trimmed.includes('#'))
                continue;
            if (!trimmed.startsWith('||'))
                continue;
            const afterPipes = trimmed.slice(2);
            // $domain= rules only apply on some sites, so skip them
            const dollarIdx = afterPipes.indexOf('$');
            const pattern = dollarIdx === -1 ? afterPipes : afterPipes.slice(0, dollarIdx);
            const options = dollarIdx === -1 ? '' : afterPipes.slice(dollarIdx + 1);
            if (/(^|,)domain=/.test(options))
                continue;
            // a path or wildcard means it targets a url, not the host
            const m = pattern.match(/^([a-z0-9][a-z0-9.-]*\.[a-z0-9.-]+)\^?$/i);
            if (!m)
                continue;
            const domain = m[1].toLowerCase();
            if (this._isValidDomain(domain))
                this.blockedDomains.add(domain);
        }
    }
    _fetch(url) {
        return new Promise((resolve, reject) => {
            const req = net.request({ url, useSessionCookies: false });
            const chunks = [];
            req.on('response', (res) => {
                if (res.statusCode !== 200) {
                    reject(new Error(`HTTP ${res.statusCode}`));
                    return;
                }
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
                res.on('error', reject);
            });
            req.on('error', reject);
            req.end();
        });
    }
}

module.exports = new AdBlocker();