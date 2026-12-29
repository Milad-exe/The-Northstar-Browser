'use strict';
// the rules for Essentials, w/o Electron so they can be tested
// a tile always points at the same page, and links to other sites open as a glance over it
const { getDomain } = require('tldts');

function identity(url, profile) { return `${url}|${profile || ''}`; }

// a url can have a | in it too
function urlOfIdentity(key) {
    const cut = String(key || '').lastIndexOf('|');
    return cut === -1 ? String(key || '') : String(key).slice(0, cut);
}

// the tile is in every space but its tab isn't, so the key needs the space too
const KEY_SEPARATOR = '\u0000';
function bindingKey(space, key) { return `${space || '1'}${KEY_SEPARATOR}${key}`; }

// drops the space part
function keyOfBinding(composite) {
    const cut = String(composite || '').indexOf(KEY_SEPARATOR);
    return cut === -1 ? String(composite || '') : String(composite).slice(cut + KEY_SEPARATOR.length);
}

// '' if it doesn't have one
function site(url) {
    try {
        const u = new URL(url);
        if (!/^https?:$/.test(u.protocol))
            return '';
        return getDomain(u.hostname) || u.hostname.toLowerCase();
    }
    catch {
        return '';
    }
}

function sameSite(a, b) {
    const x = site(a);
    return !!x && x === site(b);
}

// sign-in and payment pages redirect back, that breaks if they open in a glance
const AUTH_PATH = /(^|\/)(oauth2?|openid|login|signin|sign-in|sso|saml|auth|authorize|checkout|connect)(\/|$)/i;
const AUTH_QUERY = /(^|[?&])(client_id|redirect_uri|response_type|oauth_token|sso|continue|returnTo|return_to)=/i;
function isHandoff(url) {
    try {
        const u = new URL(url);
        return AUTH_PATH.test(u.pathname) || AUTH_QUERY.test(u.search);
    }
    catch {
        return false;
    }
}

// only while the tab is still on its own site, or every click would open a glance
function shouldPeek(home, current, target) {
    if (!home || !target)
        return false;
    if (!site(home) || !site(target))
        return false;
    if (!sameSite(current || home, home))
        return false;
    if (sameSite(target, home))
        return false;
    return !isHandoff(target);
}

module.exports = { identity, urlOfIdentity, bindingKey, keyOfBinding, site, sameSite, isHandoff, shouldPeek };
