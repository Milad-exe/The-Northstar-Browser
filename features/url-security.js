'use strict';
// sanitizeUrl: for tabs, about:blank for anything that could run code
// isBlockedProtocol: for a url a page wants to open
// isSafeExternal: for shell.openExternal, http(s) only
const BLOCKED_PROTOCOLS = new Set(['javascript:', 'data:', 'vbscript:']);
// false if it isn't a url at all
function isBlockedProtocol(url) {
    try { return BLOCKED_PROTOCOLS.has(new URL(url).protocol); }
    catch { return false; }
}
function sanitizeUrl(url, { allowData = false } = {}) {
    if (!url || typeof url !== 'string')
        return 'about:blank';
    const trimmed = url.trim();
    if (!trimmed || trimmed === 'newtab')
        return trimmed;
    try {
        const { protocol } = new URL(trimmed);
        if (BLOCKED_PROTOCOLS.has(protocol) && !(allowData && protocol === 'data:'))
            return 'about:blank';
    }
    catch {
        // not a url, e.g. a search, so the caller can deal with it
    }
    return trimmed;
}
function isSafeExternal(url) {
    if (!url || typeof url !== 'string')
        return false;
    try {
        const { protocol } = new URL(url.trim());
        return protocol === 'http:' || protocol === 'https:';
    }
    catch {
        return false;
    }
}

module.exports = { sanitizeUrl, isBlockedProtocol, isSafeExternal };
