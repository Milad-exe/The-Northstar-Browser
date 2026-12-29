'use strict';
// request filtering for normal tabs, private ones use private-session.js
// Electron only allows one listener per webRequest event and session, so it's all in one place
const log = require('./log');
const UserAgent = require('./user-agent');
const adBlocker = require('./ad-blocker');
const dnr = require('./dnr');
const sitePermissions = require('./site-permissions');
const { parse: parseTld } = require('tldts');
// ipc/settings.js replaces these with the saved ones at startup
const config = {
    adBlockEnabled: true,
    blockThirdPartyCookies: true, // only on tracking beacons, see BEACON_TYPES
    httpsUpgrade: true,
    stripTrackingParams: true, // utm_*, fbclid, gclid etc.
    privacySignals: true, // Sec-GPC + DNT
    trimReferrer: true,
};
const TRACKING_PARAMS = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
    'utm_id', 'utm_name', 'utm_cid', 'utm_reader', 'utm_referrer',
    'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
    'gclid', 'gclsrc', 'dclid', 'gbraid', 'wbraid', 'gad_source',
    'fbclid', 'msclkid', 'mc_eid', 'mc_cid', 'yclid', 'twclid', 'ttclid',
    'igshid', 'igsh', 'scid', 'vero_id', 'vero_conv',
    '_openstat', 'oly_anon_id', 'oly_enc_id', 'mkt_tok', 'hsa_cam', 'hsa_grp',
    'ref_src', 'ref_url', 'spm', 'wickedid',
]);
// fetch/XHR isn't in here, stripping cookies breaks video sites and DRM license requests
const BEACON_TYPES = new Set(['ping', 'cspReport']);
function isLocalHost(host) {
    return host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.endsWith('.localhost') ||
        host.endsWith('.onion');
}
// host -> eTLD+1, runs on every request. cleared when full
const ETLD_CACHE = new Map();
function etld1(host) {
    let v = ETLD_CACHE.get(host);
    if (v !== undefined)
        return v;
    try {
        v = parseTld(host, { allowPrivateDomains: true }).domain || host;
    }
    catch {
        v = host;
    }
    if (ETLD_CACHE.size > 2000)
        ETLD_CACHE.clear();
    ETLD_CACHE.set(host, v);
    return v;
}
// null if there was nothing to remove
function stripTrackingParams(urlStr) {
    try {
        const u = new URL(urlStr);
        if (![...u.searchParams.keys()].length)
            return null;
        let changed = false;
        for (const key of [...u.searchParams.keys()]) {
            if (TRACKING_PARAMS.has(key)) {
                u.searchParams.delete(key);
                changed = true;
            }
        }
        return changed ? u.toString() : null;
    }
    catch {
        return null;
    }
}
function setConfig(key, value) {
    if (key in config)
        config[key] = !!value;
    if (key === 'adBlockEnabled')
        adBlocker.setEnabled(!!value);
}
function getConfig() { return { ...config }; }
function getStats() {
    const s = adBlocker.getStats();
    return { ...s, config: { ...config } };
}
// call once, instead of UserAgent.setupSession and enableBlockingInSession
// the url itself for a page load, else the site of the page that asked
function pageSiteOf(details) {
    const src = details.resourceType === 'mainFrame'
        ? details.url
        : (details.referrer || details.url);
    try {
        return etld1(new URL(src).hostname);
    }
    catch {
        return null;
    }
}
function setup(sess) {
    sess.setUserAgent(UserAgent.generate());
    sess.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, cb) => {
        const { url, resourceType } = details;
        // extension blockers go first, and still work if you turn our protections off
        const ruled = dnr.onBeforeRequest(details);
        if (ruled)
            return cb(ruled);
        // checks the list first, so there's no url parsing while it's empty
        const shieldOff = sitePermissions.hasAnyProtectionOff() &&
            sitePermissions.isProtectionOff(pageSiteOf(details));
        if (!shieldOff && config.adBlockEnabled && adBlocker.shouldBlock(url, resourceType)) {
            adBlocker.recordBlock();
            return cb({ cancel: true });
        }
        if (shieldOff)
            return cb({});
        // redirecting a POST can lose its body
        const isGet = !details.method || details.method === 'GET';
        // pages and frames only, mixed content rules already cover the rest
        if (isGet && config.httpsUpgrade &&
            url.startsWith('http://') &&
            (resourceType === 'mainFrame' || resourceType === 'subFrame')) {
            try {
                if (!isLocalHost(new URL(url).hostname)) {
                    return cb({ redirectURL: 'https://' + url.slice(7) });
                }
            }
            catch (e) { log.debug('privacy', 'setup', e); }
        }
        if (isGet && config.stripTrackingParams && resourceType === 'mainFrame') {
            const cleaned = stripTrackingParams(url);
            if (cleaned && cleaned !== url)
                return cb({ redirectURL: cleaned });
        }
        cb({});
    });
    sess.webRequest.onBeforeSendHeaders((details, cb) => {
        const headers = { ...details.requestHeaders };
        // has to match the user agent, see user-agent.js
        UserAgent.applyClientHintHeaders(headers);
        dnr.modifyHeaders(details, headers, 'request');
        if (details.resourceType === 'mainFrame') {
            headers['Accept-Language'] = 'en-US,en;q=0.9';
        }
        if (sitePermissions.hasAnyProtectionOff() &&
            sitePermissions.isProtectionOff(pageSiteOf(details))) {
            return cb({ requestHeaders: headers });
        }
        // Global Privacy Control + the old Do Not Track
        if (config.privacySignals) {
            headers['Sec-GPC'] = '1';
            headers['DNT'] = '1';
        }
        if (details.resourceType !== 'mainFrame') {
            const referer = headers['Referer'] || headers['referer'] || '';
            const origin = headers['Origin'] || headers['origin'] || '';
            const context = referer || origin;
            if (context) {
                let crossSite = false;
                try {
                    crossSite = etld1(new URL(context).hostname) !==
                        etld1(new URL(details.url).hostname);
                }
                catch {
                    crossSite = false;
                }
                if (crossSite) {
                    // origin only. some CDNs reject requests w/o a Referer
                    if (config.trimReferrer && referer) {
                        try {
                            const originOnly = new URL(referer).origin + '/';
                            if ('Referer' in headers)
                                headers['Referer'] = originOnly;
                            if ('referer' in headers)
                                headers['referer'] = originOnly;
                        }
                        catch (e) { log.debug('privacy', 'setup', e); }
                    }
                    // beacons only, anything else breaks logins, CDNs and DRM
                    if (config.blockThirdPartyCookies && BEACON_TYPES.has(details.resourceType)) {
                        delete headers['Cookie'];
                        delete headers['cookie'];
                    }
                }
            }
        }
        cb({ requestHeaders: headers });
    });
    sess.webRequest.onHeadersReceived((details, cb) => {
        const isDoc = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame';
        // these apply to every request type, so check them before the document-only part
        if (!config.trimReferrer || !isDoc) {
            const headers = { ...details.responseHeaders };
            return cb(dnr.modifyHeaders(details, headers, 'response') ? { responseHeaders: headers } : {});
        }
        const headers = { ...details.responseHeaders };
        dnr.modifyHeaders(details, headers, 'response');
        headers['Referrer-Policy'] = ['strict-origin-when-cross-origin'];
        headers['X-DNS-Prefetch-Control'] = ['off'];
        cb({ responseHeaders: headers });
    });
}

module.exports = { setup, setConfig, getConfig, getStats, stripTrackingParams };